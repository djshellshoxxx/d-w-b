// Explicit authority selection and one-time migration, not live activation.
import { BridgeCombinedStore } from './bridge-combined-store.js';
import { SnapshotStore } from './persistence.js';
import { encodeBridgeBundle, decodeBridgeBundle } from './bridge-bundle.js';

export class BridgeRecoveryAuthority {
  constructor(session) {
    this.combined = new BridgeCombinedStore(session);
    this.legacy = new SnapshotStore('bridge:' + session);
  }

  // The caller must hold the session Web Lock and supply a synchronous ownership
  // guard. Any failed combined read is a blocker, not proof of an absent record.
  async inspect(assertOwner) {
    assertOwner();
    const combined = await this.combined.read();
    assertOwner();
    if (combined.token !== null) {
      return { kind: 'combined', ...combined, requiresReview: combined.recoveredPrevious };
    }
    const snapshots = await this.legacy.read();
    assertOwner();
    return {
      kind: snapshots.latest || snapshots.previous ? 'legacy' : 'empty',
      snapshots,
      requiresReview: !snapshots.latest && !!snapshots.previous,
    };
  }

  // Only migrate a reviewed valid latest legacy snapshot. Preserve its previous
  // checkpoint in the same transaction, and leave the legacy database intact.
  // Never attach separately staged media implicitly. The caller must drain this
  // promise before releasing the lock and recheck ownership before live adoption.
  async migrate(reviewed, assertOwner) {
    assertOwner();
    if (reviewed?.kind !== 'legacy' || reviewed.requiresReview || !reviewed.snapshots?.latest)
      throw new Error('Select and review a valid latest legacy checkpoint before migration.');
    const expected = JSON.stringify(reviewed.snapshots);
    const current = await this.inspect(assertOwner);
    if (current.kind !== 'legacy' || current.requiresReview || JSON.stringify(current.snapshots) !== expected)
      throw new Error('Bridge recovery changed. Review the current recovery before migration.');
    const bytes = encodeBridgeBundle(current.snapshots.latest.project, null);
    const previous = current.snapshots.previous
      ? encodeBridgeBundle(current.snapshots.previous.project, null) : undefined;
    const bundle = decodeBridgeBundle(bytes);
    assertOwner();
    const token = await this.combined.initializePair(bytes, previous);
    // Return the actual committed result, without reading another writer's state.
    return { kind: 'combined', token, bytes, bundle, recoveredPrevious: false, requiresReview: false };
  }

  async close() {
    await Promise.all([this.combined.close(), this.legacy.close()]);
  }
}
