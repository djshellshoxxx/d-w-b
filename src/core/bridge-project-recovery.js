// Live project-only adapter for existing combined recovery records.
// No implicit migration, no invented checkpoint dates, no media activation.
import { BridgeCombinedStore } from './bridge-combined-store.js';
import { encodeBridgeBundle, decodeBridgeBundle } from './bridge-bundle.js';
import { sameBytes } from './media-mix.js';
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
    const reviewed = structuredClone(expected);
    // Apply the same reviewed-generation check as the whole-state adapter.
    // The project-only store still refuses media in either generation.
    const explicit = entry => entry ? { ...entry, mediaBytes: null } : null;
    const token = await this.combined.save(encodeBridgeBundle(validated, null), reviewed.token, current => {
      assertReviewedPair(current, { latest: explicit(reviewed.latest), previous: explicit(reviewed.previous) });
    });
    if (token === reviewed.token) return reviewed;
    // The CAS transaction rotates the reviewed latest, not a later reread.
    return { token, latest: { project: validated, savedAt: null }, previous: reviewed.latest };
  }
  async close() { await this.combined.close(); }
}


// Whole-state controller contract over the SAME combined database and token.
// This adapter cannot silently migrate, initialize, or repair a fallback.
// The live controller may select this contract with the project-only gate
// retained at the storage boundary; media adoption is a separate decision.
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
  return reviewed.mediaBytes instanceof ArrayBuffer && sameBytes(mediaBytes, reviewed.mediaBytes);
}

function assertReviewedPair(current, { latest, previous, damagedPrevious = null }) {
  // The mix of the previous project could not be read when the pair was reviewed, and can be read now. The user has
  // been told of that project, and that the next save replaces it.
  const reappeared = previous === null && damagedPrevious !== null && current.previous &&
    JSON.stringify(current.previous.bundle.project) === JSON.stringify(damagedPrevious.project);
  if (!matchesReviewed(current.latest, latest) || !matchesReviewed(reappeared ? null : current.previous, previous))
    throw new MediaRecoveryError('Combined recovery generations changed. Review the committed project before retrying.', 'conflict');
}

export class BridgeWholeStateRecoveryStore {
  constructor(session, {projectOnly = false} = {}) {
    this.combined = new BridgeCombinedStore(session, { projectOnly, requireValidLatest: true });
  }

  async read() {
    const pair = await this.combined.readPair();
    const snapshot = entry => entry ? wholeSnapshot(entry.bundle) : null;
    const read = { token: pair.token, latest: snapshot(pair.latest), previous: snapshot(pair.previous) };
    // Not a generation to restore or to review, but the owner has to hear of it before the next save replaces it.
    if (pair.withoutMix.previous) read.damagedPrevious = { project: pair.withoutMix.previous.project };
    return read;
  }

  /** See {@link BridgeCombinedStore#needsRewrite}. */
  get needsRewrite() { return this.combined.needsRewrite; }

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
    // A mix that was saved before is recognized by its key: a project edit then
    // does not touch the audio at all.
    const prepared = this.combined.prepare(state.project, state.mediaKey);
    const value = prepared ?? encodeBridgeBundle(state.project, state.mediaBytes);
    const latest = wholeSnapshot(decodeBridgeBundle(prepared?.projectBytes ?? value, { audio: false }));
    if (prepared) latest.mediaBytes = prepared.mix.bytes;
    else if (latest.mediaBytes !== null) latest.mediaBytes = this.combined.keep(latest.mediaBytes, state.mediaKey);
    const reviewed = { token: expected.token, latest: this.#review(expected.latest), previous: this.#review(expected.previous) };
    if (expected.damagedPrevious) reviewed.damagedPrevious = expected.damagedPrevious;
    const token = await this.combined.save(value, reviewed.token, current => { assertReviewedPair(current, reviewed); });
    if (token === reviewed.token) return reviewed;
    return { token, latest, previous: reviewed.latest };
  }

  // Copy what the caller could still change. The store's own review copies are never written to.
  #review(entry) {
    if (entry === null || this.combined.keeps(entry.mediaBytes)) return entry && { ...entry, project: structuredClone(entry.project) };
    return structuredClone(entry);
  }

  async close() { await this.combined.close(); }
}
