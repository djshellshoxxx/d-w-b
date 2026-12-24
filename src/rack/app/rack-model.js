// Rack model: the rack state the page owns (RackHistory), its durable copy (RackStore) and the one undo rule that
// spans rack edits and project edits. Pure logic plus store calls; no DOM, no audio. Project-owned parameters never
// pass through here (see mappings.js). MIT licence.
import { RackHistory, createDefaultRack, validateRack } from '../core/rack-state.js';
import { readRackFile } from '../store.js';
import { isTransientCommand } from './mappings.js';

/** Which edit stack an undo or redo acts on. */
export const DOMAINS = Object.freeze(['rack', 'project']);

/**
 * The undo rule: "Undo applies to the focused domain".
 *  - focus inside the rack's structural controls (dock, drawer, menus, jacks, cables, ears) or the rear view means
 *    the rack domain;
 *  - otherwise the domain of the last edit made on this page decides (the project when nothing was edited yet);
 *  - a domain with nothing to undo (or redo) hands over to the other one, so the single affordance never dead-ends.
 * @param {{focus?:'rack'|'project'|null, last?:'rack'|'project'|null, canRack:boolean, canProject:boolean}} input
 * @returns {'rack'|'project'|null} null when neither domain has anything to do
 */
export function chooseDomain({ focus = null, last = null, canRack, canProject }) {
  const want = focus === 'rack' || focus === 'project' ? focus : last === 'rack' ? 'rack' : 'project';
  const other = want === 'rack' ? 'project' : 'rack';
  const can = { rack: Boolean(canRack), project: Boolean(canProject) };
  if (can[want]) return want;
  return can[other] ? other : null;
}

/**
 * The domain a DOM focus target belongs to, by what it is inside.
 * @param {Element|null} element focused element
 * @param {boolean} [rear=false] true when the focused unit shows its rear panel
 * @returns {'rack'|'project'|null} null when focus says nothing (use the last edit's domain)
 */
export function focusDomain(element, rear = false) {
  if (!element || typeof element.closest !== 'function') return null;
  if (rear) return 'rack';
  if (element.closest('.dwb-dock, .dwb-drawer, .dwb-menu, [role="menu"], [data-jack], [data-cable], .dwb-ear, [data-ear]')) return 'rack';
  return null;
}

const label = command => ({
  addDevice: 'Add unit', removeDevice: 'Remove unit', moveDevice: 'Move unit', insertIntoChain: 'Insert unit',
  connect: 'Patch cable', disconnect: 'Remove cable', bypass: 'Bypass', collapse: 'Collapse', duplicate: 'Duplicate unit',
  rename: 'Rename unit', setParam: 'Adjust control', group: 'Group units', ungroup: 'Ungroup units', autoConnect: 'Auto patch',
  addCabinet: 'Add cabinet', removeCabinet: 'Remove cabinet', setPlugin: 'Set plug-in', batch: 'Edit rack', restore: 'Restore rack'
}[command?.type] ?? 'Edit rack');

/** Why a page refuses rack edits. */
export const READ_ONLY_MESSAGE = 'This page is read-only because another Bridge page owns this rack. Claim control to edit.';

/**
 * The rack state of one page. Emits `change` (`detail: {reason, command?, transient?}`) after every state change
 * and `save-error` (`detail: Error`) when a save request is refused synchronously.
 */
export class RackModel extends EventTarget {
  #store;
  #history = null;
  #loaded = null;
  #closed = false;
  // Holding the lock is not enough to write: not while the stored rack is being read, nor while handing it back.
  #held = false;
  #handover = 0;

  /**
   * @param {{store: import('../store.js').RackStore}} options
   */
  constructor({ store }) {
    super();
    if (!store) throw new TypeError('RackModel needs a RackStore.');
    this.#store = store;
  }

  /** The durable store. */
  get store() { return this.#store; }

  /** Rack state as saved and undone (without project overlays). Null before load. */
  get state() { return this.#history?.state ?? null; }

  /** What the last load found: `{source, needsSave, persistence, warnings}` (null before load). */
  get loaded() { return this.#loaded; }

  /** True when this page may change the rack (it holds the store's write lock and the rack it shows is current). */
  get writable() { return !this.#closed && !this.#held && this.#store.writer; }

  get canUndo() { return Boolean(this.#history?.canUndo) && this.writable; }
  get canRedo() { return Boolean(this.#history?.canRedo) && this.writable; }
  get undoDepth() { return this.#history?.undoDepth ?? 0; }
  get redoDepth() { return this.#history?.redoDepth ?? 0; }
  get dirty() { return this.#store.dirty; }

  #emit(reason, extra = {}) {
    this.dispatchEvent(new CustomEvent('change', { detail: { reason, ...extra } }));
  }

  #persist(options = {}) {
    if (!this.writable || !this.#history) return;
    this.#store.save(this.#history.state, options).catch(error => {
      if (['read-only', 'not-loaded', 'conflict', 'closed'].includes(error?.code)) {
        this.dispatchEvent(new CustomEvent('save-error', { detail: error }));
      }
    });
  }

  /**
   * Take the write lock (when free) and read the saved rack. A rack that is shown but not yet saved (migration,
   * recovery, default after corruption) is saved at once, which also keeps the unreadable copy as a labelled backup.
   * @param {{write?:boolean}} [options] `write: false` only reads: no lock, nothing saved
   * @returns {Promise<object>} the store's load result
   */
  async load({ write = true } = {}) {
    if (write) await this.#store.acquireWriter();
    return this.#adopt(await this.#store.load());
  }

  /**
   * Become the writer, once this page owns the session: wait for the previous writer to let go, then read what it
   * saved before anything here may write. A page that still holds the lock keeps its own, newer rack.
   * @returns {Promise<object|null>} the load result, or null when the wait was ended by `release` or `close`
   */
  async takeOver() {
    this.#handover++;
    if (this.#store.writer) {
      this.#held = false;
      return this.#loaded;
    }
    this.#held = true;
    if (!(await this.#store.acquireWriter({ wait: true }))) return null;
    const result = await this.#store.load({ discardPending: true });
    if (!this.#store.writer) return null;
    this.#held = false;
    return this.#adopt(result);
  }

  /**
   * Stop writing, save what is pending and free the lock (this page no longer owns the session). Ends a wait too.
   * @returns {Promise<void>} rejects when the pending rack could not be saved; the lock and the rack are then kept
   */
  async release() {
    const handover = ++this.#handover;
    this.#held = true;
    if (this.#store.writer) {
      try { await this.#store.flush(); } catch (error) {
        // A newer saved rack wins: retrying can never succeed, so let go. The pending rack stays in this page.
        if (error?.code !== 'conflict') throw error;
        if (handover === this.#handover) this.#store.releaseWriter();
        throw error;
      }
    }
    if (handover === this.#handover) this.#store.releaseWriter();
  }

  #adopt(result) {
    this.#loaded = result;
    this.#history = new RackHistory(result.rack);
    if (result.needsSave) this.#persist({ immediate: true });
    this.#emit('load');
    return result;
  }

  /**
   * Apply a rack command. Transient commands (select, setView, flip) are allowed on a read-only page and are neither
   * recorded nor saved.
   * @param {object} command
   * @param {{label?:string, coalesce?:string, coalesceMs?:number}} [meta]
   * @returns {{changed:boolean, transient:boolean}}
   * @throws {Error} code `read-only` when this page does not own the rack; RackError for invalid commands
   */
  apply(command, meta = {}) {
    if (!this.#history) throw new Error('The rack has not loaded yet.');
    const transient = isTransientCommand(command);
    if (!transient && !this.writable) {
      const error = new Error(READ_ONLY_MESSAGE);
      error.code = 'read-only';
      throw error;
    }
    const before = this.#history.state;
    const result = this.#history.apply(command, { label: meta.label ?? label(command), ...(meta.coalesce ? { coalesce: meta.coalesce, coalesceMs: meta.coalesceMs } : {}) });
    const changed = this.#history.state !== before;
    if (changed) {
      if (!result.transient && !transient) this.#persist();
      this.#emit('command', { command, transient: Boolean(result.transient || transient) });
    }
    return { changed, transient: Boolean(result.transient || transient) };
  }

  /**
   * Undo the last rack edit.
   * @returns {{label:string}|null} null when there was nothing to undo
   */
  undo() { return this.#step('undo'); }

  /** Redo the last undone rack edit. @returns {{label:string}|null} */
  redo() { return this.#step('redo'); }

  #step(which) {
    if (!this.canUndo && which === 'undo') return null;
    if (!this.canRedo && which === 'redo') return null;
    const result = this.#history[which]();
    if (!result) return null;
    this.#persist();
    this.#emit(which);
    return { label: result.label ?? '' };
  }

  /**
   * Replace the whole rack with a rack file. The replaced rack is kept in a labelled `pre-import` backup and the
   * replacement is one undo step.
   * @param {{size:number, arrayBuffer:()=>Promise<ArrayBuffer>}} file
   * @returns {Promise<{migrated:boolean}>}
   * @throws {RackError} hostile or invalid file (nothing changes)
   */
  async importFile(file) {
    if (!this.writable) throw Object.assign(new Error(READ_ONLY_MESSAGE), { code: 'read-only' });
    const { rack, migrated } = await readRackFile(file);
    this.#replace(rack, 'Import rack');
    return { migrated };
  }

  /** Put the default rack back (one undo step; the replaced rack is kept as a backup). */
  resetToDefault() {
    if (!this.writable) throw Object.assign(new Error(READ_ONLY_MESSAGE), { code: 'read-only' });
    this.#replace(createDefaultRack(), 'Reset rack');
  }

  #replace(rack, name) {
    const state = validateRack(rack);
    this.#history.apply({ type: 'restore', state }, { label: name });
    this.#persist({ immediate: true, backup: 'pre-import' });
    this.#emit('replace');
  }

  /** Portable file text of the rack as it is now. */
  exportText() { return this.#store.exportFile(this.state); }

  /** Write pending changes now. */
  flush() { return this.#store.flush(); }

  /**
   * Flush and release the store.
   * @returns {Promise<void>}
   */
  async close() {
    if (this.#closed) return;
    await this.#store.close().catch(() => {});
    this.#closed = true;
  }
}
