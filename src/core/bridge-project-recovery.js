// Live project-only adapter for existing combined recovery records.
// No implicit migration, no invented checkpoint dates, no media activation.
import { BridgeCombinedStore } from './bridge-combined-store.js';
import { encodeBridgeBundle } from './bridge-bundle.js';
import { validateProject } from './project.js';
import { isToken } from './snapshot-recovery.js';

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
