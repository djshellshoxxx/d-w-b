// Session host: the Bridge's project session as the rack page uses it. Wraps a BridgeController (ownership election,
// peers, transport, recovery, files) with the page-level plumbing the old Bridge page had: one pending action at a
// time per control, an exclusive "replacing" state for whole-project changes, error notices, MIDI statistics,
// coalesced project edits (one undo step per knob gesture) and the unload guard. Takes the controller as a seam, so
// the logic runs in node against a fake. MIT licence.
import { GESTURE_MS } from '../core/history.js';
import { RateCounter } from './live.js';

/** Messages the controller reports that mean something went wrong (same rule as the old Bridge page). */
export const ERROR_STATUS = /failed|unavailable|did not respond|invalid/i;

const MIDI_LOG = 8;
export { GESTURE_MS }; // one gesture = one project undo step
const hex = byte => byte.toString(16).padStart(2, '0').toUpperCase();

/**
 * What the page may do right now. Pure: every flag comes from the controller's own state.
 * @param {object|null} controller BridgeController (or a fake)
 * @param {{ready:boolean, pending?:Set<string>, replacing?:boolean}} flags
 * @returns {Record<string, boolean>} true = allowed
 */
export function availability(controller, { ready, pending = new Set(), replacing = false }) {
  const writable = Boolean(ready && controller?.writable);
  const editable = writable && !controller.migrating && !replacing;
  const attached = Boolean(controller?.hasAttachedMix);
  const idle = name => !pending.has(name);
  const a = {
    edit: editable,
    transport: editable,
    play: editable && idle('play'),
    save: writable && !attached && idle('save'),
    saveBundle: writable && idle('saveBundle'),
    open: editable && idle('open'),
    openBundle: editable && idle('openBundle'),
    new: editable && idle('new'),
    checkpoint: editable && idle('checkpoint'),
    exportWav: writable && idle('exportWav'),
    loop: editable,
    attachMix: editable && Boolean(controller?.store) && controller.store === controller.combinedStore && idle('attachMix'),
    detachMix: editable && attached && idle('detachMix'),
    claim: Boolean(ready && controller && !controller.migrating) && idle('claim'),
    renderBundle: Boolean(ready) && idle('renderBundle'),
    migrate: editable && Boolean(controller?.canMigrateRecovery?.()) && idle('migrate'),
    restore: editable && Boolean(controller?.snapshots?.previous ?? controller?.snapshots?.damagedPrevious) && idle('restore'),
    // Cancellation changes no recovery data and must remain reachable while
    // the active owner is migrating or replacing a project (#62 contract).
    panic: writable && Boolean(controller?.host?.active) && !controller.bridgeClosed,
    undo: editable && (controller?.undoDepth ?? 0) > 0,
    redo: editable && (controller?.redoDepth ?? 0) > 0
  };
  for (const which of ['latest', 'previous']) {
    a[`rescue-${which}`] = Boolean(ready && controller?.hasRecoveryBackup?.(which)) && idle(`rescue-${which}`);
  }
  return a;
}

/**
 * Peer summary for the session panel and the lamps: only handshake facts the host recorded.
 * @param {object|null} controller
 * @param {boolean} ready
 * @returns {Array<{id:string, kind:string, state:string, lastSeen:number, commands:number, midiEvents:number}>}
 */
export function peerEntries(controller, ready) {
  if (!ready || !controller?.host?.active) return [];
  return [...controller.host.peers.values()].map(peer => ({
    id: String(peer.id), kind: String(peer.kind), state: String(peer.state),
    lastSeen: Number(peer.lastSeen) || 0, commands: Number(peer.commands) || 0, midiEvents: Number(peer.midiEvents) || 0
  }));
}

/**
 * Text of one MIDI log line.
 * @param {{data:number[], timestamp:number, source:string}} entry
 * @returns {{time:string, bytes:string, source:string}}
 */
export function formatMidi(entry) {
  return {
    time: Number.isFinite(entry.timestamp) ? entry.timestamp.toFixed(3) : '—',
    bytes: entry.data.map(hex).join(' '),
    source: entry.source
  };
}

/**
 * The page's view of the project session. Events: `change` (project or ownership), `peers`, `midi`, `busy`
 * (pending actions changed) and `notice` (`detail: {message, severity}`).
 */
export class SessionHost extends EventTarget {
  #controller = null;
  #ready = false;
  #disposed = false;
  #replacing = false;
  #pending = new Set();
  #lastStatus = '';
  #rate = new RateCounter();
  #log = [];
  #frozen = false;
  #gesture = { key: null, revision: -1, at: 0 };
  #chain = Promise.resolve();
  #now;

  /**
   * @param {object} options
   * @param {(session:string)=>object} options.create controller factory (BridgeController in the app)
   * @param {string} options.session
   * @param {()=>number} [options.now] monotonic clock (ms)
   */
  constructor({ create, session, now = () => performance.now() }) {
    super();
    this.session = session;
    this.#now = now;
    this.#controller = create(session);
    const c = this.#controller;
    c.addEventListener('change', () => this.#emit('change'));
    c.addEventListener('status', () => this.#onStatus());
    c.addEventListener('peers', () => this.#emit('peers'));
    c.addEventListener('midi', event => this.#onMidi(event.detail));
  }

  #emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  /** The controller (read access for the panels). */
  get controller() { return this.#controller; }
  get ready() { return this.#ready; }
  get disposed() { return this.#disposed; }
  get project() { return this.#controller.project; }
  get writable() { return Boolean(this.#ready && this.#controller.writable); }
  get busy() { return this.#pending.size > 0 || this.#replacing; }

  /**
   * Whether a named action is running.
   * @param {string} name
   * @returns {boolean}
   */
  isPending(name) { return this.#pending.has(name); }
  get midiTotal() { return this.#rate.total; }
  get midiLog() { return this.#log; }
  get midiFrozen() { return this.#frozen; }

  /** True when this page is the session owner (holds the lock and the heartbeat is live). */
  get owner() { return Boolean(this.#ready && this.#controller.host?.active && this.#controller.writable); }

  /** Allowed actions right now (see {@link availability}). */
  can() { return availability(this.#controller, { ready: this.#ready, pending: this.#pending, replacing: this.#replacing }); }

  /** Peer handshake entries. */
  peers() { return peerEntries(this.#controller, this.#ready); }

  /** `engine.getStats()` of the controller (never throws). */
  stats() {
    try { return this.#controller.getStats(); } catch { return null; }
  }

  /** MIDI events in the last second. */
  midiRate() { return this.#rate.rate(this.#now()); }

  /**
   * Start the controller (ownership election).
   * @returns {Promise<void>}
   */
  async start() {
    try {
      await this.#controller.init();
      if (this.#disposed) { this.#controller.close(); return; }
      this.#ready = true;
      this.#onStatus(true);
      this.#emit('change');
      this.#emit('peers');
    } catch (error) {
      this.#notice(error instanceof Error ? error.message : 'Bridge could not start.', 'error');
      this.#emit('change');
    }
  }

  #notice(message, severity = 'info') { this.#emit('notice', { message, severity }); }

  #onStatus(force = false) {
    const text = this.#controller.statusText;
    if (text && (force || text !== this.#lastStatus)) {
      this.#lastStatus = text;
      this.#notice(text, ERROR_STATUS.test(text) ? 'error' : 'info');
    }
    this.#emit('change');
  }

  #onMidi(detail) {
    if (!detail || !Array.isArray(detail.data) || !detail.data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) return;
    this.#rate.push(this.#now());
    this.#log.unshift({ data: detail.data.slice(0, 16), timestamp: detail.timestamp, source: String(detail.source || 'unknown').slice(0, 40) });
    if (this.#log.length > MIDI_LOG) this.#log.length = MIDI_LOG;
    if (!this.#frozen) this.#emit('midi');
  }

  /** Freeze or resume the MIDI log display. */
  freezeMidi(frozen = !this.#frozen) { this.#frozen = Boolean(frozen); this.#emit('midi'); return this.#frozen; }

  /** Clear the MIDI log and counters. */
  clearMidi() { this.#log = []; this.#rate.clear(); this.#emit('midi'); }

  /**
   * Run one controller action. A control that already has an action running ignores a second request; an
   * `exclusive` action (whole-project replacement, claim) also blocks every other edit while it runs. Errors become
   * notices, never throw.
   * @param {()=>Promise<unknown>|unknown} action
   * @param {{name?:string, exclusive?:boolean}} [options] `name` identifies the control for the pending state
   * @returns {Promise<boolean>} true when the action completed (a `settled` event reports `{name, ok}`)
   */
  async perform(action, { name = '', exclusive = false } = {}) {
    if (this.#disposed || (name && this.#pending.has(name)) || (exclusive && this.#replacing)) return false;
    if (name) this.#pending.add(name);
    if (exclusive) this.#replacing = true;
    if (name === 'claim') this.#lastStatus = ''; // whoever asks again gets an answer, also when it is the same one
    this.#emit('busy');
    let ok = false;
    try {
      await action();
      const text = this.#controller.statusText;
      if (text && ERROR_STATUS.test(text) && text !== this.#lastStatus) this.#onStatus();
      ok = true;
    } catch (error) {
      this.#lastStatus = this.#controller.statusText;
      this.#notice(error instanceof Error ? error.message : 'This action could not be completed.', 'error');
    } finally {
      if (name) this.#pending.delete(name);
      if (exclusive) this.#replacing = false;
      this.#emit('settled', { name, ok });
      this.#emit('busy');
      this.#emit('change');
    }
    return ok;
  }

  /**
   * One project edit. Edits sharing a `key` while nothing else changed the project replace each other, so a knob
   * drag is a single undo step in the project history.
   * @param {object} command project command
   * @param {string} [key] gesture key (see mappings.coalesceKey)
   * @returns {Promise<boolean>} true when the controller accepted the command
   */
  edit(command, key = '') {
    const c = this.#controller;
    // One edit at a time, in order: the undo-then-apply of a gesture must not interleave with the next edit.
    const run = this.#chain.then(() => this.perform(async () => {
      const g = this.#gesture;
      const continuing = key && g.key === key && g.revision === c.revision && c.undoDepth > 0 && this.#now() - g.at < GESTURE_MS;
      if (continuing) await c.undo();
      const before = c.revision;
      await c.dispatch(command);
      // Back at the start value the undo above removed the gesture's own step and the command changed nothing. The
      // gesture ends here, or its next move would undo the edit made before it.
      this.#gesture = c.revision === before
        ? { key: null, revision: -1, at: 0 }
        : { key: key || null, revision: c.revision, at: this.#now() };
    }));
    this.#chain = run.catch(() => false);
    return run;
  }

  /**
   * Whether closing the page would lose work: unsaved project changes, an attached mix that the browser has lost and
   * only this page still holds, an action still running or a recovery migration in flight.
   * @returns {boolean}
   */
  hasUnsavedWork() {
    const c = this.#controller;
    if (this.#disposed || !this.#ready) return false;
    return Boolean(c.writable && (c.dirty || c.store?.needsRewrite)) || this.busy || Boolean(c.migrating);
  }

  /**
   * Stop the session: closes the controller (which releases ownership and flushes through its own pagehide
   * handlers) and ignores everything after.
   */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#ready = false;
    try { this.#controller.close(); } catch { /* already closed */ }
  }
}
