import { ProjectController, downloadBlob } from './project-controller.js';
import { encodeBridgeBundle, readBridgeBundle } from './bridge-bundle.js';
import { validateProject } from './project.js';
import { SessionHost, safeSession } from './session.js';
import { BridgeProjectRecoveryStore } from './bridge-project-recovery.js';

const emit = (target, type) => target.dispatchEvent(new Event(type));

export class BridgeController extends ProjectController {
  constructor(session = 'main') {
    const id = safeSession(session);
    super(`bridge:${id}`);
    this.session = id;
    this.mode = 'bridge';
    this.writable = false;
    this.bridgeClosed = false;
    // Recovery must not overwrite an unread or externally changed snapshot.
    this.guardRecovery = true;
    this.legacyStore = this.store;
    this.combinedStore = new BridgeProjectRecoveryStore(id);
  }
  async init() {
    // Do not display a legacy snapshot before the locked authority decision.
    this.engine.setProject(this.project);
    await this.claim();
    return this;
  }
  // A project-only bundle is an explicitly labelled portable backup. Do not
  // accept media-bearing bundles until the controller can preserve and render
  // the complete media state. The legacy JSON controls remain available.
  async saveBundle() {
    this.assertWritable();
    const bytes = encodeBridgeBundle(this.project, null);
    const name = this.project.name.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 80) || 'daewaeb-project';
    downloadBlob(new Blob([bytes], { type: 'application/octet-stream' }), name + '.daewaeb-bridge');
    this.report('Project-only bundle downloaded. Keep it as a portable backup.');
  }

  async loadBundle(file) {
    const assertCurrent = this.captureReplacementGuard();
    const bundle = await readBridgeBundle(file);
    assertCurrent();
    if (bundle.mediaBytes !== null)
      throw new Error('This bundle contains audio media. Media-bearing Bridge projects are not supported yet; the current project and original file are unchanged.');
    await this.replaceProject(bundle.project, 'Project-only bundle loaded. Playback is stopped.');
  }

  async handleAction(action, payload) {
    if (action === 'play') {
      if (this.getStats().state !== 'running') throw new Error('Press Play in the Bridge once to enable its audio output.');
      await this.play();
    } else if (action === 'pause') this.pause();
    else if (action === 'stop') this.stop();
    else if (action === 'panic') this.panic();
    else if (action === 'preview') {
      if (this.getStats().state !== 'running') throw new Error('Enable audio in the Bridge first.');
      if (!payload || !Number.isFinite(payload.pitch) || payload.pitch < 48 || payload.pitch > 84 || !Number.isFinite(payload.velocity) || payload.velocity < 0 || payload.velocity > 1 || !Number.isFinite(payload.duration) || payload.duration < 0.02 || payload.duration > 4) throw new Error('Invalid note preview.');
      await this.preview(payload.pitch, payload.velocity, payload.duration);
    } else throw new Error('Unknown session action.');
  }
  async claim() {
    if (this.bridgeClosed) return false;
    if (this._claimPromise) return this._claimPromise;
    if (this.host?.active && this.writable) return true;
    this.writable = false;
    this._claimPromise = this.claimOwner().finally(() => { this._claimPromise = null; });
    return this._claimPromise;
  }
  async claimOwner() {
    const host = new SessionHost({
      session: this.session,
      getSnapshot: () => ({ project: this.project, revision: this.revision, stats: this.getStats() }),
      onCommand: command => this.dispatch(command),
      onAction: (action, payload) => this.handleAction(action, payload)
    });
    this.host = host;
    host.addEventListener('peers', () => emit(this, 'peers'));
    host.addEventListener('error', event => this.report(event.detail));
    let recoveryError = null;
    try {
      const started = await host.start(async () => {
        this.recoveryBaselineKnown = false;
        // Combined read failure is not evidence of absence. Fail closed before
        // advertising a session, and do not consult or write legacy storage.
        const combined = await this.combinedStore.read();
        if (this.bridgeClosed || host.closed || this.host !== host) return;
        let stored;
        if (combined.token !== null) {
          this.store = this.combinedStore;
          this.requireRecoveryBackup = true;
          stored = combined;
        } else {
          this.store = this.legacyStore;
          this.requireRecoveryBackup = false;
          try { stored = await this.store.read(); }
          catch (error) { recoveryError = error; return; }
        }
        if (this.bridgeClosed || host.closed || this.host !== host) return;
        const snapshot = stored.latest || stored.previous;
        if (snapshot) {
          this.project = validateProject(snapshot.project);
          this.engine.setProject(this.project);
        }
        this.snapshots = stored;
        this.saveStatus = snapshot ? (stored.token ? 'Recovered combined checkpoint · time unavailable' : 'Recovered browser checkpoint') : 'Not yet saved';
        this.recoveryBaselineKnown = true;
      });
      if (this.bridgeClosed || host.closed || this.host !== host) return false;
      this.writable = started && host.active;
      if (!this.writable) this.report('Another Bridge controls this session. Close it, then choose Claim control here.');
      else if (recoveryError) this.report(`Bridge ready; browser recovery is unavailable: ${recoveryError.message}`);
      else this.report(this.snapshots.latest || this.snapshots.previous ? 'Bridge ready. Recovered project is stopped; press Play to resume.' : 'Bridge ready. Open a tool and choose Connect to Bridge.');
    } catch (error) {
      this.writable = false;
      host.close();
      if (!this.bridgeClosed) this.report(`Bridge recovery unavailable: ${error.message}`);
    }
    if (!this.bridgeClosed) emit(this, 'change');
    return this.writable;
  }
  close() {
    this.bridgeClosed = true;
    this.writable = false;
    // An in-flight checkpoint must finish before another Bridge can recover.
    // Queued writes recheck writable and reject instead of starting after close.
    this.host?.close(this._saveQueue);
    super.close();
    // Close the read connections only after the claim and queued writes settle.
    if (!this._recoveryClose) this._recoveryClose = Promise.allSettled([this._claimPromise, this._saveQueue])
      .then(() => Promise.allSettled([this.legacyStore.close(), this.combinedStore.close()]));
  }
}
