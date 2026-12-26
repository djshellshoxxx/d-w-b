import { ProjectController, downloadBlob } from './project-controller.js';
import { encodeBridgeBundle, readBridgeBundle } from './bridge-bundle.js';
import { MEDIA_MIX_LIMITS } from './media-mix.js';
import { validateProject } from './project.js';
import { SessionHost, safeSession } from './session.js';
import { BridgeWholeStateRecoveryStore } from './bridge-project-recovery.js';
import { BridgeRecoveryAuthority } from './bridge-recovery-authority.js';
import { BridgeCombinedStore } from './bridge-combined-store.js';
import { renderBridgeBundleWav } from './engine.js';
import { BridgeStateHistory } from './bridge-state-history.js';
import { isMediaControlCommand, validateMediaCommand, assertMediaRevision } from './media-controls.js';

const emit = (target, type) => target.dispatchEvent(new Event(type));
const steps = (count, place, kind) => count ? [`${count === 1 ? '' : count + ' '}${place} ${kind} step${count === 1 ? '' : 's'}`] : [];

export class BridgeController extends ProjectController {
  #stateHistory;
  #engineEvents = null;
  #undoNote = '';

  constructor(session = 'main') {
    const id = safeSession(session);
    super(`bridge:${id}`);
    this.session = id;
    this.mode = 'bridge';
    this.writable = false;
    this.bridgeClosed = false;
    this.migrating = false;
    this.recoveryBackups = null;
    // Recovery must not overwrite an unread or externally changed snapshot.
    this.guardRecovery = true;
    this.legacyStore = this.store;
    this.combinedStore = new BridgeWholeStateRecoveryStore(id);
    this.#stateHistory = new BridgeStateHistory(this.project);
  }
  async init() {
    // Do not display a legacy snapshot before the locked authority decision.
    this.engine.setProject(this.project);
    await this.claim();
    return this;
  }
  async saveBundle() {
    this.assertWritable();
    const { project, mediaBytes } = this.captureCheckpoint(this.combinedStore);
    const bytes = encodeBridgeBundle(project, mediaBytes);
    const name = this.project.name.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 80) || 'daewaeb-project';
    downloadBlob(new Blob([bytes], { type: 'application/octet-stream' }), name + '.daewaeb-bridge');
    this.report(mediaBytes ? 'Complete bundle downloaded with its attached audio.' : 'Project-only bundle downloaded. Keep it as a portable backup.');
  }

  async loadBundle(file) {
    const assertCurrent = this.captureReplacementGuard();
    const bundle = await readBridgeBundle(file, { audio: false }); // The engine decodes the mix when it adopts it.
    assertCurrent();
    const label = bundle.mediaBytes ? 'Media bundle' : 'Project-only bundle';
    await this.replaceWholeState(bundle, label + ' loaded. Playback is stopped.');
  }

  get hasAttachedMix() { return this.#stateHistory.hasMedia; }
  get mediaControls() { return this.#stateHistory.mediaControls; }

  async dispatch(command) {
    if (!isMediaControlCommand(command)) return super.dispatch(command);
    this.assertWritable();
    const checked = validateMediaCommand(command);
    // A queued peer request may acquire a newer envelope revision before it
    // sends. The gesture's pinned revision must still match before any decode.
    assertMediaRevision(checked.expectedRevision, this.revision);
    if (this.store !== this.combinedStore) throw new Error('Attached media controls require combined recovery.');
    if (this.engine.hasMedia !== this.#stateHistory.hasMedia ||
        JSON.stringify(this.project) !== JSON.stringify(this.#stateHistory.project))
      throw new Error('Bridge audio or project state changed outside history; media edit was not applied.');
    this.#commitStage(this.#stateHistory.prepareMediaCommand(checked));
  }

  async attachMix(file) {
    const assertCurrent = this.captureReplacementGuard();
    if (this.store !== this.combinedStore)
      throw new Error('Save a checkpoint and migrate recovery before attaching a mix.');
    const size = file?.size;
    if (!Number.isSafeInteger(size) || size < 1 || size > MEDIA_MIX_LIMITS.maxPackageBytes)
      throw new Error('Mix file is outside supported limits.');
    const bytes = await file.arrayBuffer();
    assertCurrent();
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== size)
      throw new Error('Mix file could not be read completely.');
    await this.replaceWholeState({project: this.project, mediaBytes: bytes}, 'Mix attached. Playback is stopped.');
  }

  async detachMix() {
    this.assertWritable();
    if (!this.hasAttachedMix) return;
    await this.replaceWholeState({project: this.project, mediaBytes: null}, 'Mix detached. Undo restores the original audio.');
  }

  async exportWav() {
    if (!this.hasAttachedMix) return super.exportWav();
    this.assertWritable();
    const state = this.captureCheckpoint(this.combinedStore);
    const file = new Blob([encodeBridgeBundle(state.project, state.mediaBytes)]);
    await this.exportBundleWav(file);
  }

  // Rendering a selected local file needs no session ownership: it never
  // touches live transport, peer messages, recovery, or current project state.
  async exportBundleWav(file) {
    if (this.bridgeClosed) throw new Error('Bridge is closed.');
    const { name, blob } = await renderBridgeBundleWav(file);
    if (this.bridgeClosed) throw new Error('Bridge closed before bundle export completed.');
    const safe = name.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 60) || 'daewaeb';
    downloadBlob(blob, safe + '-bundle-mix.wav');
    this.report('Bundle WAV exported. Current project and recovery are unchanged.');
  }

  captureExportProject() {
    this.assertWritable();
    const project = this.#stateHistory.project;
    if (this.#stateHistory.hasMedia || this.engine.hasMedia)
      throw new Error('Project-only export cannot preserve attached audio. Use a complete Bridge bundle.');
    if (JSON.stringify(project) !== JSON.stringify(this.project))
      throw new Error('Bridge project state changed outside history; export was not started.');
    return project;
  }

  capturePeerSnapshot() {
    // Peers receive composition and completeness metadata, never audio bytes.
    return { project: this.#stateHistory.project, revision: this.revision, stats: this.getStats(),
      mediaAttached: this.#stateHistory.hasMedia || this.engine.hasMedia,
      mediaControls: this.mediaControls };
  }

  captureCheckpoint(store) {
    if (this.engine.hasMedia !== this.#stateHistory.hasMedia)
      throw new Error('Bridge audio state changed outside history; recovery was not written.');
    if (store === this.combinedStore) {
      const project = this.#stateHistory.project;
      if (JSON.stringify(project) !== JSON.stringify(this.project))
        throw new Error('Bridge project state changed outside history; recovery was not written.');
      const media = this.#stateHistory.captureMedia();
      const state = {project, get mediaBytes() { return media.read(); }};
      // Not enumerable: a copy of this state carries the bytes themselves, and only this one vouches for them by key.
      return Object.defineProperty(state, 'mediaKey', {value: media.key});
    }
    if (this.#stateHistory.hasMedia)
      throw new Error('Project-only recovery cannot preserve attached audio.');
    return super.captureCheckpoint(store);
  }

  #validateState(state, combined) {
    if (!state || !Object.hasOwn(state, 'mediaBytes') || state.mediaBytes === undefined)
      throw new TypeError('Bridge replacement requires explicit media bytes or null.');
    const project = validateProject(state.project);
    if (state.mediaBytes !== null) {
      if (!combined) throw new Error('This project contains audio media. Save a checkpoint and migrate recovery before opening it.');
      if (!(state.mediaBytes instanceof ArrayBuffer)) throw new TypeError('Invalid Bridge media bytes.');
    }
    return {project, mediaBytes: state.mediaBytes};
  }

  #recoveryState(snapshot, combined) {
    const state = combined || Object.hasOwn(snapshot, 'mediaBytes')
      ? snapshot : {project: snapshot.project, mediaBytes: null};
    return this.#validateState(state, combined);
  }

  async replaceProject(project, message) {
    return this.replaceWholeState({project, mediaBytes: null}, message);
  }

  async replaceWholeState(state, message) {
    this.assertWritable();
    const target = this.#validateState(state, this.store === this.combinedStore);
    const stage = this.#stateHistory.prepareReplace(target.project, target.mediaBytes);
    return this.replaceWithBackup(() => this.#commitStage(stage, true), message);
  }

  async checkpoint() {
    const { damagedPrevious } = this.snapshots;
    await super.checkpoint();
    // What was said when the session opened is no longer true.
    if (damagedPrevious && !this.snapshots.damagedPrevious)
      this.report(`Saved. The previous project "${damagedPrevious.project.name}", whose audio mix could not be read, has been replaced.`);
  }

  async restore(which = 'previous') {
    const assertCurrent = this.captureReplacementGuard();
    if (which !== 'latest' && which !== 'previous') throw new Error('Invalid recovery generation.');
    const store = this.store;
    const stored = await store.read();
    // A mix that could not be read when the session was opened can be read now: this is the pair the next save replaces.
    if (this.snapshots.damagedPrevious && !stored.damagedPrevious && stored.token === this.snapshots.token) this.snapshots = stored;
    const snapshot = stored[which];
    // The read may have found that the browser lost a mix which this page still has. Only a save that changes nothing
    // else may put it back when there is nothing to restore: another one would replace the project that was asked for.
    if (store.needsRewrite && (snapshot || !this.dirty)) await this.checkpoint();
    assertCurrent();
    if (!snapshot) throw new Error(which === 'previous' && stored.damagedPrevious
      ? 'The audio mix of the previous project could not be read from browser storage, so nothing was restored. Try again, or download that project without its mix.'
      : 'No recovery snapshot is available.');
    const state = this.#recoveryState(snapshot, store === this.combinedStore);
    await this.replaceWholeState(state, `Restored ${which} checkpoint. Playback is stopped.`);
  }

  get undoDepth() { return this.#stateHistory.undoDepth; }
  get redoDepth() { return this.#stateHistory.redoDepth; }

  forwardEngineEvent(type, detail) {
    // setProject/stop emit synchronously. Defer MIDI cancellation messages
    // and coalesce status until the project, revision and history agree.
    if (this.#engineEvents !== null) {
      if (type === 'midi') this.#engineEvents.push(detail);
      return;
    }
    super.forwardEngineEvent(type, detail);
  }

  #withEngineEvents(operation) {
    const midi = [];
    this.#engineEvents = midi;
    try {
      operation();
    } finally {
      this.#engineEvents = null;
      for (const detail of midi) super.forwardEngineEvent('midi', detail);
      super.forwardEngineEvent('status', this.statusText);
    }
  }

  #commitStage(stage, stop = false) {
    this.assertWritable();
    if (!stage) {
      if (stop) {
        this.host?.invalidateTransport?.();
        this.engine.stop();
      }
      return;
    }
    if (stage.hasMedia && this.store !== this.combinedStore)
      throw new Error('Attached audio requires combined recovery.');
    // Whole-state changes that stop audio also invalidate queued peer starts.
    if (stop || stage.mediaChanged ||
        (stage.hasMedia && stage.project.transport.bpm !== this.project.transport.bpm))
      this.host?.invalidateTransport?.();
    this.#withEngineEvents(() => {
      if (stop) this.engine.stop();
      // Retain the decoded mix during ordinary note or gain edits.
      const media = stage.mediaChanged ? stage.readMedia() : undefined;
      this.engine.setProject(stage.project, stage.hasMedia ? media : null);
      const { undo, redo } = stage.commit(), dropped = [...steps(undo, 'oldest', 'undo'), ...steps(redo, 'furthest', 'redo')];
      if (dropped.length) this.#undoNote = `The ${dropped.join(' and the ')} ${undo + redo === 1 ? 'was' : 'were'} dropped: the audio in the undo history reached its size limit.`;
      this.project = stage.project;
      this.revision++;
      this.dirty = true;
      this.queueSave();
      emit(this, 'change');
      this.host?.publish();
    });
    // A replacement reports its own result next, and that message carries the note.
    if (this.#undoNote && !stop) this.report('');
  }

  // The tray shows one message at a time, so lost undo or redo steps are told together with whatever is reported first.
  report(message) {
    const note = this.#undoNote;
    this.#undoNote = '';
    super.report(note ? `${message} ${note}`.trim() : message);
  }

  commitEdit(project, { stop = false } = {}) {
    this.assertWritable();
    this.#commitStage(this.#stateHistory.prepareReplace(project), stop);
  }

  async undo() {
    this.assertWritable();
    this.#commitStage(this.#stateHistory.prepareUndo());
  }

  async redo() {
    this.assertWritable();
    this.#commitStage(this.#stateHistory.prepareRedo());
  }

  assertWritable() {
    super.assertWritable();
    if (this.#engineEvents !== null) throw new Error('Bridge project adoption is in progress. Retry after it finishes.');
    if (this.migrating) throw new Error('Recovery migration is in progress. Retry after it finishes.');
  }

  canMigrateRecovery() {
    return Boolean(this.writable && this.host?.active && !this.bridgeClosed && !this.migrating &&
      this.recoveryBaselineKnown && this.store === this.legacyStore && !this.dirty &&
      this.snapshots.latest && JSON.stringify(this.project) === JSON.stringify(this.snapshots.latest.project));
  }

  // Review the exact saved pair, not unsaved edits. Reserve the transition
  // synchronously and include it in the ownership-drained checkpoint queue.
  async migrateRecovery(reviewed) {
    this.assertWritable();
    if (!this.canMigrateRecovery() || JSON.stringify(reviewed) !== JSON.stringify(this.snapshots))
      throw new Error('Save a checkpoint and review the current legacy recovery pair before migration.');
    const expected = structuredClone(reviewed);
    const { host, revision, project } = this;
    const epoch = host.epoch;
    const preceding = this._saveQueue;
    const assertOwner = () => {
      if (!this.writable || this.bridgeClosed || this.host !== host || !host.active || host.epoch !== epoch ||
          this.revision !== revision || this.project !== project || this.dirty ||
          this.store !== this.legacyStore || JSON.stringify(this.snapshots) !== JSON.stringify(expected))
        throw new Error('Bridge ownership or recovery changed during migration. Review the current checkpoints.');
    };
    this.migrating = true;
    const operation = Promise.resolve().then(async () => {
      const authority = new BridgeRecoveryAuthority(this.session);
      try {
        // Quiesce audio before waiting for a possibly stalled checkpoint.
        // The migration flag and reserved save queue already fence new edits.
        // Even if cancellation fails, drain preceding writes before releasing ownership.
        try {
          assertOwner();
          host.invalidateTransport?.();
          this.engine.stop();
          host.publish();
        } finally {
          await preceding;
        }
        assertOwner();
        clearTimeout(this.saveTimer);
        this.saveTimer = null;
        const committed = await authority.migrate({ kind: 'legacy', snapshots: expected, requiresReview: false }, assertOwner);
        assertOwner();
        this.store = this.combinedStore;
        this.requireRecoveryBackup = true;
        this.snapshots = {
          token: committed.token,
          latest: { project: committed.bundle.project, mediaBytes: null, savedAt: null },
          previous: expected.previous ? { project: expected.previous.project, mediaBytes: null, savedAt: null } : null,
        };
        // Invalidate reads and peer edits started against the old authority.
        this.revision++;
        this.saveStatus = 'Migrated combined checkpoint · time unavailable';
        this.report('Recovery migrated. Legacy checkpoints preserved; playback stopped.');
        host.publish();
      } catch (error) {
        // A failed initialization may mean a competing combined record now
        // exists. Do not resume legacy writes without a new locked inspection.
        if (!this.bridgeClosed && this.host === host) {
          this.writable = false;
          // A second Stop can succeed after the first retired a graph. Check
          // retirement state as well as the cancellation result before release.
          let cancellationFailed = false;
          try { this.engine.stop(); }
          catch { cancellationFailed = true; }
          const recovery = this.engine.getStats().recoveryState;
          if (cancellationFailed || recovery === 'closing' || recovery === 'failed') {
            // Reuse terminal shutdown's success-only ownership gate. Do not
            // await it here: shutdown drains this very migration operation.
            this.close().catch(() => {});
            this.report('Migration not adopted. Close this Bridge page and reopen to inspect recovery.');
          } else if (!this.bridgeClosed) {
            host.close(this._saveQueue);
            this.report('Migration not adopted. Claim control to inspect recovery again.');
          }
        }
        throw error;
      } finally {
        await authority.close().catch(() => {});
        this.migrating = false;
        if (!this.bridgeClosed) emit(this, 'change');
      }
    });
    this._saveQueue = operation;
    emit(this, 'change');
    return operation;
  }

  #cancelTransport(action, fence = true) {
    // Cancellation changes no project/recovery data. Keep it available to
    // the active owner during a migration or pending file operation.
    if (!this.writable || this.bridgeClosed || !this.host?.active || this.#engineEvents !== null)
      throw new Error('Only the active Bridge owner can cancel playback.');
    if (fence) this.host.invalidateTransport();
    this.engine[action]();
    this.host.publish();
    if (action === 'panic') this.report('All notes stopped.');
  }

  pause() { this.#cancelTransport('pause'); }
  stop() { this.#cancelTransport('stop'); }
  panic() { this.#cancelTransport('panic'); }

  async handleAction(action, payload) {
    if (action === 'play') {
      if (this.getStats().state !== 'running') throw new Error('Press Play in the Bridge once to enable its audio output.');
      await this.play();
    } else if (['pause', 'stop', 'panic'].includes(action)) {
      // SessionHost has already advanced the fence before calling this lane.
      this.#cancelTransport(action, false);
    }
    else if (action === 'preview') {
      if (this.getStats().state !== 'running') throw new Error('Enable audio in the Bridge first.');
      if (!payload || !Number.isFinite(payload.pitch) || payload.pitch < 48 || payload.pitch > 84 || !Number.isFinite(payload.velocity) || payload.velocity < 0 || payload.velocity > 1 || !Number.isFinite(payload.duration) || payload.duration < 0.02 || payload.duration > 4) throw new Error('Invalid note preview.');
      await this.preview(payload.pitch, payload.velocity, payload.duration);
    } else throw new Error('Unknown session action.');
  }
  // A blocked claim may expose exact inspected bundles as read-only backups.
  // A project whose mix cannot be read is offered without it, and named so.
  // Never advertise ownership, adopt project data, or write recovery here.
  async inspectBlockedRecovery(host) {
    const source = new BridgeCombinedStore(this.session);
    try {
      const pair = await source.readPair();
      if (this.bridgeClosed || host.closed || this.host !== host) return;
      const { withoutMix } = pair, copy = which => (pair[which] ?? withoutMix?.[which])?.snapshot.bytes.slice(0) ?? null;
      this.recoveryBackups = { latest: copy('latest'), previous: copy('previous'),
        withoutMix: ['latest', 'previous'].filter(which => withoutMix?.[which]) };
    } finally { await source.close(); }
  }
  hasRecoveryBackup(which) {
    if (this.writable) return which === 'previous' && Boolean(this.snapshots.damagedPrevious);
    return !this.bridgeClosed && !this._claimPromise &&
      (which === 'latest' || which === 'previous') && this.recoveryBackups?.[which] instanceof ArrayBuffer;
  }
  async downloadRecoveryBackup(which) {
    if (!this.hasRecoveryBackup(which)) throw new Error('No inspected recovery bundle is available. Claim control to inspect again.');
    const bytes = this.writable ? encodeBridgeBundle(this.snapshots.damagedPrevious.project, null) : this.recoveryBackups[which];
    const partial = this.writable || this.recoveryBackups.withoutMix.includes(which);
    downloadBlob(new Blob([bytes], { type: 'application/octet-stream' }), `daewaeb-recovery-${which}${partial ? '-without-mix' : ''}.daewaeb-bridge`);
    this.report(partial ? `The ${which} project was downloaded without its attached mix, which could not be read. No project was opened or modified.`
      : `Inspected ${which} recovery bundle downloaded. No project was opened or modified.`);
  }
  async claim() {
    if (this.bridgeClosed || this.migrating) return false;
    if (!this._claimPromise) {
      if (this.host?.active && this.writable) return true;
      this.writable = false;
      this.recoveryBackups = null;
      this._claimPromise = this.claimOwner().finally(() => {
        this._claimPromise = null;
        if (!this.bridgeClosed) emit(this, 'change');
      });
    }
    // The internal claim settles before close drains it. Public callers must
    // not observe a cancelled claim as complete while shutdown still owns the
    // session; waiting here (not inside _claimPromise) avoids a circular wait.
    const started = await this._claimPromise;
    if (this.bridgeClosed) {
      await this._bridgeClose?.catch(() => {});
      return false;
    }
    return started;
  }
  async claimOwner() {
    const host = new SessionHost({
      session: this.session,
      getSnapshot: () => this.capturePeerSnapshot(),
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
        let combined;
        try { combined = await this.combinedStore.read(); }
        catch (error) {
          // Only an explicitly unsupported/fallback record permits a rescue
          // read. Storage denial and invalid records are not absent records.
          if (['media-unsupported', 'review-required'].includes(error?.code) &&
              !this.bridgeClosed && !host.closed && this.host === host) {
            try { await this.inspectBlockedRecovery(host); }
            catch { this.recoveryBackups = null; }
          }
          throw error;
        }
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
        const isCombined = this.store === this.combinedStore;
        let latest, previous;
        try {
          latest = stored.latest ? this.#recoveryState(stored.latest, isCombined) : null;
          previous = stored.previous ? this.#recoveryState(stored.previous, isCombined) : null;
        } catch (error) {
          // Preserve valid inspected generations if live-state validation
          // rejects recovery; never claim ownership or discard its media.
          if (isCombined) await this.inspectBlockedRecovery(host);
          throw error;
        }
        const snapshot = stored.latest || stored.previous;
        const recovered = latest || previous;
        this.#withEngineEvents(() => {
          if (recovered) {
            const history = new BridgeStateHistory(recovered.project, recovered.mediaBytes);
            this.engine.setProject(recovered.project, recovered.mediaBytes);
            this.project = recovered.project;
            this.#stateHistory = history;
          } else {
            // A new ownership epoch cannot retain undo from a prior owner.
            this.#stateHistory = new BridgeStateHistory(this.project);
          }
          this.snapshots = stored;
          this.saveStatus = snapshot ? (stored.token ? 'Recovered combined checkpoint · time unavailable' : 'Recovered browser checkpoint') : 'Not yet saved';
          this.recoveryBaselineKnown = true;
        });
      });
      if (this.bridgeClosed || host.closed || this.host !== host) return false;
      this.writable = started && host.active;
      this.recoveryBlocked = false;
      if (this.writable && this.store.needsRewrite)
        this.checkpoint().catch(error => this.report(`Recovery save failed: ${error.message} Download a portable backup.`));
      const lost = this.snapshots.damagedPrevious?.project.name;
      if (!this.writable) this.report('Another Bridge controls this session. Close it, then choose Claim control here.');
      else if (recoveryError) this.report(`Bridge ready; browser recovery is unavailable: ${recoveryError.message}`);
      else if (lost !== undefined) this.report(`Bridge ready, but the browser failed to read the audio mix of the previous project "${lost}". The next save replaces that project: download it without the mix under Checkpoints and recovery if you need it.`);
      else this.report(this.snapshots.latest || this.snapshots.previous ? 'Bridge ready. Recovered project is stopped; press Play to resume.' : 'Bridge ready. Open a tool and choose Connect to Bridge.');
    } catch (error) {
      this.writable = false;
      this.recoveryBlocked = true;
      host.close();
      const rescue = this.recoveryBackups?.withoutMix.length ? ' Download it without the mix under Checkpoints and recovery.' : '';
      if (!this.bridgeClosed) this.report(`Bridge recovery unavailable: ${error.message}${rescue}`);
    }
    if (!this.bridgeClosed) emit(this, 'change');
    return this.writable;
  }
  close() {
    if (this._bridgeClose) return this._bridgeClose;
    // Install the shared promise before the engine can synchronously notify observers.
    let finish;
    this._bridgeClose = new Promise(resolve => { finish = resolve; });
    this._bridgeClose.catch(() => {}); // pagehide callers may ignore the result
    this.bridgeClosed = true;
    this.recoveryBackups = null;
    this.writable = false;
    // Stop peer work now, but do not release the Web Lock until the old audio
    // context is closed AND the recovery operations have settled. SessionHost
    // releases on either resolution or rejection, so give it a success-only gate.
    const heldOwnership = Boolean(this.host?.release);
    let release;
    const ownershipDrain = new Promise(resolve => { release = resolve; });
    this.host?.close(ownershipDrain);
    const audioClose = super.close();
    const recoveryDrain = Promise.allSettled([this._claimPromise, this._saveQueue]);
    this._recoveryClose = recoveryDrain
      .then(() => Promise.allSettled([this.legacyStore.close(), this.combinedStore.close()]));
    Promise.all([audioClose, recoveryDrain]).then(release, error => {
      // An unconfirmed audio shutdown is not safe for another live owner.
      // Browser teardown releases the lock when this document is destroyed.
      if (heldOwnership) this.report(`Audio cleanup failed: ${error.message}. Close this Bridge page before claiming control elsewhere.`);
    });
    finish(Promise.all([audioClose, this._recoveryClose]).then(() => undefined));
    return this._bridgeClose;
  }
}
