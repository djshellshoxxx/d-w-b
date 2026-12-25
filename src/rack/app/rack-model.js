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

/** Why a page refuses rack edits: it does not own the rack, it is reading it, or it waits for the page that still holds it. */
export const READ_ONLY_MESSAGE = 'This page is read-only because another Bridge page owns this rack. Claim control to edit.';
export const STARTING_MESSAGE = 'The rack is still starting on this page. Try again in a moment.';
export const RACK_HELD_MESSAGE = 'Another page of this session still holds the rack. Close it to edit the rack here.';

/** A rack as text without what each page looks at for itself (view, selection, flipped units). */
function contentOf(rack) {
  const { view, selection, devices, ...rest } = validateRack(rack);
  return JSON.stringify([rest, devices.map(({ side, ...device }) => device)]);
}

/**
 * The rack state of one page. Emits `change` (`detail: {reason, command?, transient?}`) after every state change,
 * `save-error` (`detail: Error`) when a save request is refused synchronously and `discarded` (`detail: string`, what to
 * tell the user) when unsaved edits of this page gave way to the saved rack.
 */
export class RackModel extends EventTarget {
  #store;
  #history = null;
  #loaded = null;
  #closed = false;
  // Holding the lock is not enough to write: not while the stored rack is being read, nor while handing it back.
  #held = false;
  #handover = 0;
  #taking = null;
  #waiting = false;
  // The rack on screen was read, or written, under the lock this page holds now.
  #current = false;
  // Loaded without the lock and not yet told who owns it. Edits are taken but stay in this page (`#unsaved`) until then.
  #starting = false;
  #unsaved = false;
  // The last read of the stored rack failed. Nothing can be saved: edits stay in this page (`#unsaved`) until
  // `takeOver` has read it.
  #unread = false;
  // Every replacement of the whole rack since the undo history began: `stands` until it is undone, `kept` once the store
  // has the backup of the `rack` that it replaced.
  #replacements = [];
  // A replacement changed nothing on screen, but may still replace a stored rack that this page has not read.
  #blind = false;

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

  /**
   * What the last load found: `{rack, source, needsSave, persistence, warnings}` (null before load). When it could not
   * read the stored rack, `rack` is the one this page showed before its unsaved edits.
   */
  get loaded() { return this.#loaded; }

  /** True when this page may change the rack (it holds the store's write lock and the rack it shows is current). */
  get writable() { return !this.#closed && !this.#held && this.#store.writer; }

  /** True while the stored rack could not be read, so that nothing is saved. `takeOver` tries again. */
  get unread() { return this.#unread; }

  /** True from a load without the lock until `takeOver` or `release` has settled who may write. */
  get starting() { return this.#starting; }

  get #editable() { return this.writable || this.#starting; }
  get canUndo() { return Boolean(this.#history?.canUndo) && this.#editable; }
  get canRedo() { return Boolean(this.#history?.canRedo) && this.#editable; }
  get undoDepth() { return this.#history?.undoDepth ?? 0; }
  get redoDepth() { return this.#history?.redoDepth ?? 0; }
  /** True while this page shows edits that are not saved. */
  get dirty() { return this.#store.dirty || this.#unsaved; }

  #emit(reason, extra = {}) {
    this.dispatchEvent(new CustomEvent('change', { detail: { reason, ...extra } }));
  }

  /** The replacements that the rack on screen contains. */
  get #replaced() { return this.#replacements.filter(item => item.stands); }

  /** Save the rack on screen. Resolves with the store's commit, or null when it was not saved. */
  async #persist(options = {}) {
    if (this.#starting || this.#unread) {
      this.#unsaved = this.#blind || this.#replaced.some(item => !item.kept) || contentOf(this.#history.state) !== contentOf(this.#loaded.rack);
      return null;
    }
    if (!this.writable || !this.#history) return null;
    try { return await this.#store.save(this.#history.state, { ...options, replaced: this.#replaced }); } catch (error) {
      if (['read-only', 'not-loaded', 'conflict', 'closed'].includes(error?.code)) {
        this.dispatchEvent(new CustomEvent('save-error', { detail: error }));
      }
      return null;
    }
  }

  #assertWritable(allowed = this.writable) {
    if (allowed) return;
    const message = this.#waiting ? RACK_HELD_MESSAGE : this.#starting || this.#taking ? STARTING_MESSAGE : READ_ONLY_MESSAGE;
    throw Object.assign(new Error(message), { code: 'read-only' });
  }

  /**
   * Take the write lock (when free) and read the saved rack. A rack that is shown but not yet saved (migration,
   * recovery, default after corruption) is saved at once, which also keeps the unreadable copy as a labelled backup.
   * @param {{write?:boolean}} [options] `write: false` only reads: no lock, nothing saved. Edits are then taken and kept
   *   in this page until `takeOver` saves them, or `release` puts the saved rack back
   * @returns {Promise<object>} the store's load result
   */
  async load({ write = true } = {}) {
    if (write) await this.#store.acquireWriter();
    const result = this.#adopt(await this.#store.load());
    this.#starting = !write;
    return result;
  }

  /**
   * Become the writer, once this page owns the session: wait for the previous writer to let go, then read what it
   * saved before anything here may write. When that is the rack this page shows, or the one its edits since the start
   * were made on, the page keeps its rack, view and undo history. Calls made while one is running share it.
   * @returns {Promise<object|null>} the load result, or null when `release` or `close` came first
   */
  takeOver() {
    if (this.#taking) return this.#taking;
    const attempt = this.#takeOver(++this.#handover).finally(() => { if (this.#taking === attempt) this.#taking = null; });
    this.#taking = attempt;
    return attempt;
  }

  async #takeOver(handover) {
    const superseded = () => handover !== this.#handover;
    // A release that could not save, or has not finished, kept the lock: this page still has the newest rack.
    if (this.#current) { this.#held = false; return this.#loaded; }
    // Nothing is saved before the stored rack has been read, so edits can go on while that is tried again.
    this.#held = !this.#unread;
    if (!(await this.#store.acquireWriter())) {
      if (superseded()) return null;
      // Its holder may still save, so nothing more is taken here until that has been read.
      this.#starting = false;
      this.#waiting = true;
      const acquired = await this.#store.acquireWriter({ wait: true });
      if (superseded()) return null;
      this.#waiting = false;
      if (!acquired) return null;
    }
    if (superseded()) return null;
    const pending = this.#store.dirty;
    const result = await this.#store.load({ discardPending: true });
    if (superseded()) return null;
    if (!result.persistence.available) return this.#keepUnread(result, pending);
    const saved = contentOf(result.rack);
    const keep = saved === contentOf(this.#history.state) || (this.#unsaved && saved === contentOf(this.#loaded.rack));
    const lost = !keep && (pending || this.#unsaved);
    this.#held = false;
    this.#adopt(result, keep);
    if (lost) this.#discarded('The stored rack is a different one, so it is shown now. Unsaved rack changes made on this page were not kept.');
    return result;
  }

  /**
   * Stop writing, save what is pending and free the lock (this page does not own the session). Ends a wait too.
   * @returns {Promise<void>} rejects when the pending rack could not be saved; the lock and the rack are then kept,
   *   except after a `conflict`: a newer rack is saved, so the lock is freed and only the rack on screen is kept
   */
  async release() {
    const handover = ++this.#handover;
    this.#taking = null;
    this.#waiting = false;
    this.#starting = false;
    this.#held = true;
    let conflict = null;
    if (this.#store.writer) {
      try { await this.#store.flush(); } catch (error) {
        // A newer saved rack wins: retrying can never succeed, so let go. The pending rack stays in this page.
        if (error?.code !== 'conflict') throw error;
        conflict = error;
      }
    }
    if (handover === this.#handover) {
      this.#current = false;
      this.#store.releaseWriter();
      // While storage cannot be read, this page has the only copy of its edits: they stay on screen, as unsaved ones.
      if (this.#unsaved && !this.#unread) {
        this.#adopt(this.#loaded);
        this.#discarded('This page does not control the session. Its unsaved rack changes were not kept.');
      }
    }
    if (conflict) throw conflict;
  }

  /** The stored rack could not be read: nothing says that the one on screen is out of date, so it stays. */
  #keepUnread(result, pending) {
    this.#unsaved ||= pending;
    const again = this.#unread;
    this.#loaded = Object.freeze({ ...result, rack: this.#unsaved ? this.#loaded.rack : this.#history.state });
    this.#starting = this.#held = this.#current = false;
    this.#unread = true;
    if (!again) this.#emit('load');
    return this.#loaded;
  }

  #adopt(result, keep = false) {
    const edited = keep && this.#unsaved;
    this.#loaded = result;
    this.#starting = this.#unsaved = this.#blind = false;
    this.#unread = !result.persistence.available;
    this.#current = this.#store.writer && !this.#unread;
    if (!keep) { this.#history = new RackHistory(result.rack); this.#replacements = []; }
    else if (!edited) for (const item of this.#replaced) item.kept = true; // the stored rack is the one on screen
    if (result.needsSave || edited) this.#persist({ immediate: true });
    this.#emit('load');
    return result;
  }

  #discarded(message) { this.dispatchEvent(new CustomEvent('discarded', { detail: message })); }

  /**
   * Apply a rack command. Transient commands (select, setView, flip) are allowed on a read-only page and are neither
   * recorded nor saved.
   * @param {object} command
   * @param {{label?:string, coalesce?:string, coalesceMs?:number}} [meta]
   * @returns {{changed:boolean, transient:boolean}}
   * @throws {Error} code `read-only` when this page may not change the rack; RackError for invalid commands
   */
  apply(command, meta = {}) {
    if (!this.#history) throw new Error('The rack has not loaded yet.');
    const transient = isTransientCommand(command);
    if (!transient) this.#assertWritable(this.#editable);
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
    if (result.mark) result.mark.stands = which === 'redo';
    this.#persist();
    this.#emit(which);
    return { label: result.label ?? '' };
  }

  /**
   * Replace the whole rack with a rack file. The replaced rack is kept in a labelled `pre-import` backup and the
   * replacement is one undo step.
   * @param {{size:number, arrayBuffer:()=>Promise<ArrayBuffer>}} file
   * @returns {Promise<{migrated:boolean, saved:boolean, backup:boolean}>} `saved`: the new rack is stored; `backup`: with a
   *   backup of the replaced one (none when both are the same)
   * @throws {Error} RackError for a hostile or invalid file, `read-only`, or why the rack on screen could not be saved
   *   first (nothing changes)
   */
  async importFile(file) {
    this.#assertWritable();
    const { rack, migrated } = await readRackFile(file);
    return { migrated, ...await this.#replace(rack, 'Import rack') };
  }

  /**
   * Put the default rack back (one undo step; the replaced rack is kept as a backup).
   * @returns {Promise<{saved:boolean, backup:boolean}>} as {@link RackModel#importFile}, which also says when it throws
   */
  async resetToDefault() { return this.#replace(createDefaultRack(), 'Reset rack'); }

  async #replace(rack, name) {
    const state = validateRack(rack);
    // The backup is a copy of the stored rack, so the rack on screen has to be that one.
    try {
      do await this.#store.flush(); while (this.#store.dirty);
      if (this.#unread && this.#unsaved) throw Object.assign(new Error('The stored rack could not be read.'), { code: 'storage-failed' });
    } catch (error) {
      throw Object.assign(new Error(`The rack was not replaced, because its last changes could not be saved first. ${error.message}`, { cause: error }), { code: error.code });
    }
    this.#assertWritable();
    const mark = { rack: this.#history.state, stands: true, kept: false };
    this.#history.apply({ type: 'restore', state }, { label: name, mark });
    if (contentOf(this.#history.state) !== contentOf(mark.rack)) this.#replacements.push(mark);
    else this.#blind = this.#unread;
    const saving = this.#persist({ immediate: true });
    this.#emit('replace');
    const commit = await saving;
    return { saved: commit !== null, backup: Boolean(commit?.backups.some(item => item.reason === 'pre-import')) };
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
    this.#handover++;
    await this.#store.close().catch(() => {});
    this.#closed = true;
  }
}
