import { createProject, validateProject, applyCommand } from './project.js';
import { PersistenceError, SnapshotStore, downloadProject, readProjectFile } from './persistence.js';
import { AudioEngine, renderWav } from './engine.js';

const emit = (target, type, detail) => target.dispatchEvent(new CustomEvent(type, { detail }));
const copy = value => structuredClone(value);
const timeLabel = value => value == null ? 'checkpoint (time unavailable)' : new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export class ProjectController extends EventTarget {
  constructor(scope) {
    super();
    this.project = createProject();
    this.revision = 0;
    this.engine = new AudioEngine();
    this.store = new SnapshotStore(scope);
    this.guardRecovery = scope.startsWith('tool:');
    this.recoveryBaselineKnown = false;
    this.snapshots = { latest: null, previous: null };
    this.mode = 'standalone';
    this.statusText = 'Ready. Press Play to enable audio.';
    this.saveStatus = 'Not yet saved';
    this.history = [];
    this.future = [];
    this.dirty = false;
    this.writable = true;
    this._saveQueue = Promise.resolve();
    this.engine.addEventListener('midi', event => this.forwardEngineEvent('midi', event.detail));
    this.engine.addEventListener('statechange', () => this.forwardEngineEvent('status', this.statusText));
    this.onVisibility = () => {
      if (document.hidden && ['standalone', 'bridge'].includes(this.mode) && this.dirty && this.project.settings.autosave && this.writable && this.shouldAutosaveOnVisibility()) {
        this.checkpoint().catch(error => this.report(error.message));
      }
    };
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  async init() {
    try {
      this.snapshots = await this.store.read();
      this.recoveryBaselineKnown = true;
      const snapshot = this.snapshots.latest || this.snapshots.previous;
      if (snapshot) {
        this.project = validateProject(snapshot.project);
        this.saveStatus = `Recovered ${timeLabel(snapshot.savedAt)}`;
        this.statusText = 'Recovered the last saved snapshot. Playback is stopped.';
      }
    } catch (error) {
      this.saveStatus = 'Storage unavailable';
      this.statusText = `Browser recovery unavailable: ${error.message} Use Save project to keep a file.`;
    }
    this.engine.setProject(this.project);
    emit(this, 'change');
    emit(this, 'status');
    return this;
  }

  forwardEngineEvent(type, detail) { emit(this, type, detail); }

  report(message) { this.statusText = message; emit(this, 'status', message); }
  assertWritable() { if (!this.writable) throw new Error('This Bridge is a viewer. The session is controlled by another Bridge page.'); }

  rememberProject() {
    this.history.push(copy(this.project));
    if (this.history.length > 50) this.history.shift();
  }

  async dispatch(command) {
    this.assertWritable();
    const next = applyCommand(this.project, command);
    // A validated no-op must not consume undo history, discard redo,
    // restart an engine update, increment the revision or enqueue a save.
    if (JSON.stringify(next) === JSON.stringify(this.project)) return;
    this.commitEdit(next);
  }

  commitEdit(project, { stop = false } = {}) {
    const history = [...this.history, copy(this.project)].slice(-50);
    this.adopt(project, { history, future: [], stop });
  }

  adopt(project, { history = this.history, future = this.future, stop = false } = {}) {
    const next = validateProject(project);
    if (stop) this.engine.stop();
    // Keep the authoritative project and both history stacks unchanged until
    // the engine accepts the candidate. A failed audio update is not an edit.
    this.engine.setProject(next);
    this.project = next;
    this.history = history;
    this.future = future;
    this.revision++;
    this.dirty = true;
    this.queueSave();
    emit(this, 'change');
    this.host?.publish();
  }

  async undo() {
    this.assertWritable();
    if (!this.history.length) return;
    const history = this.history.slice(0, -1);
    const future = [...this.future, copy(this.project)];
    this.adopt(this.history.at(-1), { history, future });
  }

  async redo() {
    this.assertWritable();
    if (!this.future.length) return;
    const history = [...this.history, copy(this.project)].slice(-50);
    const future = this.future.slice(0, -1);
    this.adopt(this.future.at(-1), { history, future });
  }

  shouldAutosaveOnVisibility() { return true; }

  queueSave() {
    if (!this.project.settings.autosave) {
      clearTimeout(this.saveTimer); this.saveTimer = null;
      this.saveStatus = 'Autosave off · unsaved changes';
      emit(this, 'status'); return;
    }
    this.saveStatus = 'Saving soon…';
    if (this.saveTimer) return;
    // Bound the delay from the first edit; continuous edits must not starve autosave.
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.checkpoint().catch(error => this.report(`Recovery save failed: ${error.message} Download a portable backup.`));
    }, this.project.settings.autosaveMs);
  }

  // Capture the selected store's explicit state contract before the write queue.
  captureCheckpoint(store) { return copy(this.project); }

  async checkpoint() {
    this.assertWritable();
    clearTimeout(this.saveTimer); this.saveTimer = null;
    const revision = this.revision;
    // Capture the destination and ownership context, not the CAS baseline:
    // earlier queued writes must still advance that baseline in order.
    const { store, host, engine, client, guardRecovery } = this;
    const epoch = host?.epoch;
    const snapshot = this.captureCheckpoint(store);
    const sameContext = () => this.store === store && this.host === host &&
      this.host?.epoch === epoch && this.engine === engine && this.client === client &&
      this.guardRecovery === guardRecovery;
    const contextError = () => new PersistenceError('Recovery ownership or destination changed. Review the current project before retrying.', 'conflict');
    const assertDestination = () => {
      this.assertWritable();
      if (!sameContext() || host?.active === false) throw contextError();
    };
    const operation = this._saveQueue.catch(() => {}).then(async () => {
      assertDestination();
      this.saveStatus = 'Saving…'; emit(this, 'status');
      // A status listener may synchronously close or change ownership.
      assertDestination();
      let committed;
      if (guardRecovery) {
        if (!this.recoveryBaselineKnown) throw new PersistenceError('Local recovery was not read safely. Download your project before reloading.', 'unknown-baseline');
        // Use the latest acknowledged pair from this serialized queue.
        committed = await store.saveIfCurrent(snapshot, this.snapshots);
      } else {
        await store.save(snapshot);
        committed = await store.read();
      }
      // An already-started write may finish on close (the Bridge drains it).
      // Never adopt its result into a different owner or recovery destination.
      if (!sameContext()) throw contextError();
      this.snapshots = committed;
      if (this.revision === revision) this.dirty = false;
      this.saveStatus = `${this.dirty ? 'New edits · ' : 'Saved '}${timeLabel(this.snapshots.latest.savedAt)}`;
      emit(this, 'status');
    }).catch(error => {
      if (sameContext()) { this.saveStatus = 'Save failed'; emit(this, 'status'); }
      throw error;
    });
    this._saveQueue = operation;
    return operation;
  }

  // Subclasses must refuse representations that cannot contain their state.
  captureExportProject() { return copy(this.project); }

  async save() { downloadProject(this.captureExportProject()); this.report('Project file downloaded. Keep it for portable backup.'); }

  // Capture the replacement context before the first asynchronous read.
  // Comparing identity as well as revision prevents a connect/detach cycle
  // with a coincidentally equal revision from accepting a stale operation.
  captureReplacementGuard() {
    this.assertWritable();
    const { project, revision, mode, host, engine, client, store } = this;
    const epoch = host?.epoch;
    return () => {
      this.assertWritable();
      if (this.project !== project || this.revision !== revision || this.mode !== mode ||
          this.host !== host || this.host?.epoch !== epoch || this.engine !== engine || this.client !== client || this.store !== store) {
        throw new Error('The project or connection changed while saving. Please try again.');
      }
    };
  }

  async replaceProject(project, message) {
    this.assertWritable();
    const validated = validateProject(project);
    return this.replaceWithBackup(() => this.commitEdit(validated, { stop: true }), message);
  }

  // One backup/adoption transaction for project-only and explicit-state owners.
  async replaceWithBackup(adopt, message) {
    const assertCurrent = this.captureReplacementGuard();
    const wasDirty = this.dirty;
    let backupError = null;
    try {
      await this.checkpoint();
    } catch (error) {
      // With unsaved edits, a failed backup must never discard the current work.
      if (wasDirty || this.dirty || this.requireRecoveryBackup) throw error;
      backupError = error;
    }
    // Saving is asynchronous: a new local edit or lost ownership invalidates
    // the operation rather than allowing it to overwrite newer work.
    assertCurrent();
    adopt();
    try {
      await this.checkpoint();
    } catch (error) {
      // The replacement has already happened; report its actual state and
      // leave the project dirty instead of implying that the load failed.
      this.report(`${message} Browser recovery unavailable: ${error.message} Download a portable backup to keep your work.`);
      return;
    }
    if (backupError) {
      this.report(`${message} Previous recovery checkpoint unavailable: ${backupError.message} The previous project remains in undo history.`);
    } else this.report(message);
  }

  async load(file) {
    const assertCurrent = this.captureReplacementGuard();
    const project = await readProjectFile(file);
    assertCurrent();
    await this.replaceProject(project, 'Project loaded. Playback is stopped.');
  }
  async newProject() { await this.replaceProject(createProject(), 'New project opened. Playback is stopped.'); }
  async restore(which = 'previous') {
    const assertCurrent = this.captureReplacementGuard();
    const stored = await this.store.read();
    assertCurrent();
    const target = stored[which];
    if (!target) throw new Error('No recovery snapshot is available.');
    await this.replaceProject(target.project, `Restored ${which} checkpoint. Playback is stopped.`);
  }

  async play() { this.assertWritable(); await this.engine.start(); this.host?.publish(); emit(this, 'status'); }
  pause() { this.assertWritable(); this.engine.pause(); this.host?.publish(); }
  stop() { this.assertWritable(); this.engine.stop(); this.host?.publish(); }
  panic() { this.assertWritable(); this.engine.panic(); this.host?.publish(); this.report('All notes stopped.'); }
  async preview(pitch, velocity = 0.8, duration = 0.3) { this.assertWritable(); await this.engine.preview(pitch, velocity, duration); }
  getStats() { return this.engine.getStats(); }
  async exportWav() {
    const project = this.captureExportProject();
    const blob = await renderWav(project);
    downloadBlob(blob, `${project.name.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0,60) || 'daewaeb'}-mix.wav`);
    this.report('WAV exported: one eight-beat sequence plus its release tail.');
  }

  close() {
    this.writable = false;
    clearTimeout(this.saveTimer);
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (!this._engineClose) {
      // Pagehide callers intentionally do not await cleanup. Observe failures
      // without swallowing the rejection for callers that do await it.
      // Install the shared promise before the engine emits synchronous events.
      let resolve, reject;
      this._engineClose = new Promise((accept, fail) => { resolve = accept; reject = fail; });
      this._engineClose.catch(error => this.report(`Audio cleanup failed: ${error.message}`));
      try { resolve(this.engine.close()); } catch (error) { reject(error); }
    }
    return this._engineClose;
  }
}
