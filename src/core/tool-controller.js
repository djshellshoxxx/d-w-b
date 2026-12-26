import { ProjectController } from './project-controller.js';
import { validateProject } from './project.js';
import { AudioEngine } from './engine.js';
import { SessionClient, safeSession } from './session.js';
import { isMediaControlCommand, validateMediaCommand, assertMediaRevision } from './media-controls.js';
const emit = (target, type, detail) => target.dispatchEvent(new CustomEvent(type, { detail }));

export class ToolController extends ProjectController {
  #mediaAttached = false;
  #mediaControls = null;
  #localAudioClosed = false;
  #detachedAwaitingEdit = false;
  constructor(kind) {
    super(`tool:${kind}`);
    this.kind = kind;
    this.session = safeSession(new URLSearchParams(location.search).get('session') || 'main');
  }
  connect(sessionId = this.session) {
    if (this._closedTool) return Promise.reject(new Error('This tool has been closed.'));
    if (this._connection) return this._connection;
    if (this.mode === 'connected') return Promise.resolve();
    const priorMode = this.mode;
    // Claim the transition before any asynchronous storage or audio work.
    this.mode = 'connecting';
    const operation = Promise.resolve().then(() => this._attach(sessionId, priorMode));
    this._connection = operation.finally(() => { this._connection = null; });
    this.report('Preparing to connect to Bridge…');
    emit(this, 'change');
    return this._connection;
  }
  async _attach(sessionId, priorMode) {
    let closingEngine = false;
    try {
      if (this._closedTool) throw new Error('This tool has been closed.');
      if (priorMode === 'standalone') {
        // An untouched detached copy is the Bridge's project, not the musician's
        // work: saving it here would push their own recovery out.
        if (!this.untouchedCopy) await this.checkpoint();
        if (this._closedTool) throw new Error('This tool has been closed.');
        this.standaloneProject = structuredClone(this.project);
      }
      closingEngine = true;
      if (!this.#localAudioClosed) {
        this.engine.stop();
        await this.engine.close();
        this.#localAudioClosed = true;
      }
      if (this._closedTool) throw new Error('This tool has been closed.');
      const previousClient = this.client;
      this.client = null;
      previousClient?.close();
      this.session = safeSession(sessionId);
      const client = new SessionClient(this.kind, this.session);
      this.client = client;
      this.report(this.untouchedCopy
        ? 'Connecting to Bridge… The unedited copy was not saved.'
        : 'Connecting to Bridge… Local work has a recovery checkpoint.');
      client.addEventListener('snapshot', event => {
        if (this.client !== client || this._closedTool) return;
        this.project = validateProject(event.detail.project);
        this.#mediaAttached = event.detail.mediaAttached !== false;
        this.#mediaControls = client.mediaControls;
        this.revision = event.detail.revision;
        emit(this, 'change');
      });
      client.addEventListener('status', event => {
        if (this.client !== client || this._closedTool) return;
        this.mode = client.mode;
        this.report(event.detail);
        emit(this, 'change');
      });
      await client.connect();
      if (this._closedTool || this.client !== client || client.mode !== 'connected') throw new Error('Bridge connection ended.');
      this.mode = 'connected';
      this.report(`Connected to Bridge · ${this.session}. Its clock and project are in control.`);
    } catch (error) {
      if (!this._closedTool) {
        if (closingEngine) {
          const client = this.client;
          this.client = null;
          client?.close();
        }
        // A failed checkpoint must not close the working standalone engine.
        this.mode = closingEngine ? 'disconnected' : priorMode;
        this.report(error.message);
      }
      throw error;
    } finally {
      if (!this._closedTool) emit(this, 'change');
    }
  }
  async detach() {
    if (this.mode === 'standalone') return;
    if (this._closedTool || this._connection) throw new Error('Wait for the connection attempt to finish before detaching.');
    if (!this.#localAudioClosed) throw new Error('Local audio cleanup did not complete. Reconnect after cleanup or reload the page before detaching.');
    this.assertCompleteProject();
    const snapshot = validateProject(this.project);
    const previousClient = this.client;
    this.client = null;
    previousClient?.close();
    this.engine = new AudioEngine();
    this.#localAudioClosed = false;
    this.engine.addEventListener('midi', event => emit(this, 'midi', event.detail));
    this.engine.addEventListener('statechange', () => emit(this, 'status'));
    this.mode = 'standalone';
    this.project = snapshot;
    // The last local checkpoint may belong to a different project. A detached
    // copy is not saved merely because the pre-attachment checkpoint succeeded.
    const saved = this.recoveryBaselineKnown ? this.snapshots.latest?.project : null;
    this.#detachedAwaitingEdit = !saved || JSON.stringify(saved) !== JSON.stringify(snapshot);
    if (this.#detachedAwaitingEdit) {
      this.dirty = true;
      this.saveStatus = 'Detached copy · unsaved changes';
    } else if (this.dirty) {
      // Left over from an earlier untouched copy; this one equals the saved work.
      this.dirty = false;
      this.saveStatus = 'Saved';
    }
    this.engine.setProject(snapshot);
    this.history = []; this.future = [];
    this.report(this.#detachedAwaitingEdit
      ? 'Detached with an unsaved local copy. Playback is stopped. Previous standalone recovery is retained until you edit or checkpoint this copy. Download a portable backup before replacing saved work.'
      : 'Detached with a local copy. Playback is stopped.');
    emit(this, 'change');
  }
  // Merely taking a stopped copy must not replace the pre-attach recovery
  // when the tab is hidden. A real edit restores normal autosave behavior.
  shouldAutosaveOnVisibility() { return !this.#detachedAwaitingEdit; }
  /** True while a detached Bridge copy has been neither edited nor saved. */
  get untouchedCopy() { return this.#detachedAwaitingEdit && this.dirty; }
  /**
   * Save now what autosave would save soon (this page is about to be closed). Manual-save
   * projects and an untouched copy stay unsaved; the unload guard covers them.
   */
  async flushAutosave() {
    if (!this.dirty || !this.project.settings.autosave || this.untouchedCopy) return;
    if (this.mode === 'connecting') await this._saveQueue; // connecting already saves this work
    else if (this.mode === 'standalone') await this.checkpoint();
  }
  queueSave() {
    this.#detachedAwaitingEdit = false;
    return super.queueSave();
  }
  assertWritable() {
    if (this._closedTool) throw new Error('This tool has been closed.');
    super.assertWritable();
  }
  get hasAttachedMix() { return this.#mediaAttached; }
  get mediaControls() { return structuredClone(this.#mediaControls); }

  assertCompleteProject() {
    if (this.#mediaAttached || this.engine.hasMedia)
      throw new Error('This project has attached audio that the tool cannot preserve. Use the Bridge for a complete backup or export.');
  }
  captureExportProject() {
    this.assertWritable();
    if (this.mode === 'connecting') throw new Error('Wait for the connection attempt before exporting.');
    this.assertCompleteProject();
    return super.captureExportProject();
  }
  captureCheckpoint(store) {
    this.assertCompleteProject();
    return super.captureCheckpoint(store);
  }
  async replaceProject(project, message) {
    if (this.mode !== 'standalone') throw new Error('Reconnect or detach before replacing a local project.');
    return super.replaceProject(project, message);
  }
  async undo() {
    if (this.mode !== 'standalone') throw new Error('Use the Bridge to undo connected edits.');
    return super.undo();
  }
  async redo() {
    if (this.mode !== 'standalone') throw new Error('Use the Bridge to redo connected edits.');
    return super.redo();
  }
  async dispatch(command) {
    if (this._closedTool) throw new Error('This tool has been closed.');
    if (this.mode === 'connected') {
      if (isMediaControlCommand(command)) {
        const checked = validateMediaCommand(command);
        assertMediaRevision(checked.expectedRevision, this.revision);
        if (this.#mediaControls === null)
          throw new Error('Attached media controls are unavailable. Reload Bridge and reconnect to use a supporting host.');
        // The command retains the gesture revision even if earlier queued
        // requests update the envelope revision before this request sends.
        return this.client.request('command', checked);
      }
      return this.client.request('command', command);
    }
    if (this.mode !== 'standalone') throw new Error('Reconnect or detach to a local copy before editing.');
    return super.dispatch(command);
  }
  remote(action, payload, local) {
    if (this._closedTool) return Promise.reject(new Error('This tool has been closed.'));
    if (this.mode === 'connected') return this.client.request(action, payload);
    if (this.mode !== 'standalone') return Promise.reject(new Error('Reconnect or detach before using playback.'));
    return local();
  }
  play() { return this.remote('play', undefined, () => super.play()); }
  pause() { return this.remote('pause', undefined, () => super.pause()); }
  stop() { return this.remote('stop', undefined, () => super.stop()); }
  panic() { return this.remote('panic', undefined, () => super.panic()); }
  preview(pitch, velocity = 0.8, duration = 0.3) { return this.remote('preview', { pitch, velocity, duration }, () => super.preview(pitch, velocity, duration)); }
  getStats() {
    if (this.mode === 'connected') return this.client.stats || { state: 'idle', playing: false, beat: 0, bpm: this.project.transport.bpm, activeVoices: 0, peak: 0 };
    if (this.mode !== 'standalone') return { state: 'disconnected', playing: false, beat: 0, bpm: this.project.transport.bpm, activeVoices: 0, peak: 0 };
    return super.getStats();
  }
  async load(file) {
    if (this.mode !== 'standalone') throw new Error('Load connected projects from the Bridge, or detach first.');
    return super.load(file);
  }
  close() {
    this._closedTool = true;
    const client = this.client;
    this.client = null;
    const cleanup = super.close();
    client?.close();
    return cleanup;
  }
}
