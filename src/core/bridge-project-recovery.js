// Live project-only adapter for existing combined recovery records.
// No implicit migration, no invented checkpoint dates, no media activation.
import { BridgeCombinedStore } from './bridge-combined-store.js';
import { encodeBridgeBundle, decodeBridgeBundle } from './bridge-bundle.js';
import { validateProject } from './project.js';
import { MediaRecoveryError, isToken } from './snapshot-recovery.js';

export class BridgeProjectRecoveryStore {
  constructor(session) { this.combined = new BridgeCombinedStore(session, { projectOnly: true }); }
  async read() {
    const pair = await this.combined.readPair();
    const project = entry => entry ? { project: entry.bundle.project, savedAt: null } : null;
    return { token: pair.token, latest: project(pair.latest), previous: project(pair.previous) };
  }
  async saveIfCurrent(project, expected) {
    if (!isToken(expected?.token) || !expected.latest)
      throw new Error('Combined recovery must be explicitly initialized and reviewed before saving.');
    const validated = validateProject(project);
    const token = await this.combined.save(encodeBridgeBundle(validated, null), expected.token);
    if (token === expected.token) return expected;
    // The CAS transaction rotates the reviewed latest, not a later reread.
    return { token, latest: { project: validated, savedAt: null }, previous: expected.latest };
  }
  async close() { await this.combined.close(); }
}


// Whole-state controller contract over the SAME combined database and token.
// This adapter cannot silently migrate, initialize, or repair a fallback.
// It is not selected by the live controller until media adoption is safe.
function wholeSnapshot(bundle) {
  return { project: bundle.project, mediaBytes: bundle.mediaBytes, savedAt: null };
}

// A token detects normal writers, but storage corruption can change a
// generation without advancing it. Compare the reviewed decoded state as
// well, so a no-op cannot acknowledge a previous bundle that no longer exists.
function matchesReviewed(entry, reviewed) {
  if (!entry || !reviewed) return !entry && reviewed === null;
  const { project, mediaBytes } = entry.bundle;
  if (JSON.stringify(project) !== JSON.stringify(reviewed.project)) return false;
  if (mediaBytes === null) return reviewed.mediaBytes === null;
  if (!(reviewed.mediaBytes instanceof ArrayBuffer) ||
      mediaBytes.byteLength !== reviewed.mediaBytes.byteLength) return false;
  const right = new Uint8Array(reviewed.mediaBytes);
  return new Uint8Array(mediaBytes).every((byte, i) => byte === right[i]);
}

export class BridgeWholeStateRecoveryStore {
  constructor(session) {
    this.combined = new BridgeCombinedStore(session, { requireValidLatest: true });
  }

  async read() {
    const pair = await this.combined.readPair();
    const snapshot = entry => entry ? wholeSnapshot(entry.bundle) : null;
    return { token: pair.token, latest: snapshot(pair.latest), previous: snapshot(pair.previous) };
  }

  async saveIfCurrent(state, expected) {
    // No project-only overload: omitted media is not equivalent to detach.
    if (!state || !Object.hasOwn(state, 'mediaBytes'))
      throw new TypeError('Whole-state checkpoint requires explicit media bytes or null.');
    if (!isToken(expected?.token) || !expected.latest ||
        !Object.hasOwn(expected.latest, 'mediaBytes') ||
        (expected.previous !== null && (!expected.previous || !Object.hasOwn(expected.previous, 'mediaBytes'))))
      throw new Error('Combined recovery must be explicitly initialized and reviewed before saving whole state.');

    // Snapshot both the new state and the reviewed generations before await.
    // Return our own transaction result rather than a later read of another
    // writer's checkpoint. Underlying CAS also rejects a corrupt latest.
    const bytes = encodeBridgeBundle(state.project, state.mediaBytes);
    const latest = wholeSnapshot(decodeBridgeBundle(bytes));
    const reviewed = structuredClone(expected);
    const token = await this.combined.save(bytes, reviewed.token, current => {
      if (!matchesReviewed(current.latest, reviewed.latest) ||
          !matchesReviewed(current.previous, reviewed.previous))
        throw new MediaRecoveryError('Combined recovery generations changed. Review the committed project before retrying.', 'conflict');
    });
    if (token === reviewed.token) return reviewed;
    return { token, latest, previous: reviewed.latest };
  }

  async close() { await this.combined.close(); }
}
