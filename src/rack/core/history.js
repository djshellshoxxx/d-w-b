// Generic bounded undo/redo over immutable snapshots, with transactions and coalescing.
// Command-agnostic: the caller injects `apply(state, command) -> {state, transient?}`. MIT licence.

/** Longest pause between two edits of one control that still belong to the same gesture. */
export const GESTURE_MS = 600;

/**
 * Bounded snapshot history. States must be treated as immutable values.
 */
export class History {
  #state;
  #undo = [];
  #redo = [];
  #limit;
  #apply;
  #preserve;
  #diff;
  #depth = 0;
  #txBefore = null;
  #txDirty = false;
  #txLabel = '';

  /**
   * @param {object} initial starting state
   * @param {object} options
   * @param {(state:object, command:object)=>{state:object, transient?:boolean}} options.apply command executor; may throw
   * @param {number} [options.limit=100] maximum undo steps kept (1..1000)
   * @param {(current:object, target:object)=>object} [options.preserve] merges session-only fields
   *   (view, selection) of `current` into the snapshot being restored by undo/redo
   * @param {(prev:object, next:object)=>Array} [options.diff] change summariser used for undo/redo results
   */
  constructor(initial, options = {}) {
    if (typeof options.apply !== 'function') throw new TypeError('History needs an apply function.');
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('History limit must be an integer in 1..1000.');
    this.#state = initial;
    this.#limit = limit;
    this.#apply = options.apply;
    this.#preserve = options.preserve ?? ((_, target) => target);
    this.#diff = options.diff ?? (() => []);
  }

  /** Current state. */
  get state() { return this.#state; }
  get canUndo() { return this.#depth === 0 && this.#undo.length > 0; }
  get canRedo() { return this.#depth === 0 && this.#redo.length > 0; }
  get undoDepth() { return this.#undo.length; }
  get redoDepth() { return this.#redo.length; }
  get inTransaction() { return this.#depth > 0; }
  /** Labels of undo steps, oldest first. */
  get labels() { return this.#undo.map(entry => entry.label); }

  /**
   * Apply a command. A throwing command leaves state and history untouched.
   * @param {object} command
   * @param {{label?:string, coalesce?:string, coalesceMs?:number, mark?:any}} [options] `coalesce`: consecutive commands
   *   with the same key merge into one undo step (knob drags). `coalesceMs`: merge only when the previous merge
   *   is more recent than this; without it the key alone decides. Undo and redo always end a merge. `mark` comes back
   *   from every undo and redo of this step.
   * @returns {object} the apply result
   */
  apply(command, options = {}) {
    const before = this.#state;
    const result = this.#apply(before, command);
    if (result.state === before) return result;
    this.#state = result.state;
    if (result.transient) return result;
    if (this.#depth > 0) { this.#txDirty = true; return result; }
    this.#record(before, result.state, options.label ?? command?.type ?? '', options.coalesce, options.coalesceMs, options.mark);
    return result;
  }

  #record(before, after, label, key, windowMs = Infinity, mark = undefined) {
    const top = this.#undo[this.#undo.length - 1];
    this.#redo.length = 0;
    const at = performance.now();
    if (key !== undefined && top && top.key === key && top.after === before && at - top.at < windowMs) { top.after = after; top.at = at; return; }
    this.#undo.push({ before, after, label, key, at, mark });
    if (this.#undo.length > this.#limit) this.#undo.shift();
  }

  /**
   * Start a transaction; every command until the matching end() becomes one undo step. Nestable.
   * @param {string} [label]
   */
  begin(label = '') {
    if (this.#depth === 0) { this.#txBefore = this.#state; this.#txDirty = false; this.#txLabel = label; }
    this.#depth++;
  }

  /** Finish the outermost transaction, recording one undo step if anything changed. */
  end() {
    if (this.#depth === 0) throw new Error('No transaction to end.');
    this.#depth--;
    if (this.#depth > 0) return;
    if (this.#txDirty) this.#record(this.#txBefore, this.#state, this.#txLabel);
    this.#txBefore = null;
    this.#txDirty = false;
  }

  /** Abandon the open transaction and restore the state it began with (session fields preserved). */
  cancel() {
    if (this.#depth === 0) return;
    this.#state = this.#preserve(this.#state, this.#txBefore);
    this.#depth = 0;
    this.#txBefore = null;
    this.#txDirty = false;
  }

  /**
   * Run `fn` inside a transaction; an exception rolls everything back and rethrows.
   * @param {() => any} fn
   * @param {string} [label]
   * @returns {any} fn's return value
   */
  transaction(fn, label = '') {
    this.begin(label);
    try {
      const value = fn(this);
      this.end();
      return value;
    } catch (error) {
      this.cancel();
      throw error;
    }
  }

  #step(from, to, label) {
    if (this.#depth > 0) throw new Error(`Cannot ${label} during a transaction.`);
    const entry = from.pop();
    if (!entry) return null;
    const prev = this.#state;
    this.#state = this.#preserve(prev, label === 'undo' ? entry.before : entry.after);
    to.push(entry);
    if (to.length > this.#limit) to.shift();
    const top = this.#undo[this.#undo.length - 1];
    if (top) top.key = undefined;
    return { state: this.#state, changes: this.#diff(prev, this.#state), label: entry.label, ...(entry.mark === undefined ? {} : { mark: entry.mark }) };
  }

  /** @returns {{state:object, changes:Array, label:string, mark?:any}|null} null when nothing to undo */
  undo() { return this.#step(this.#undo, this.#redo, 'undo'); }

  /** @returns {{state:object, changes:Array, label:string, mark?:any}|null} null when nothing to redo */
  redo() { return this.#step(this.#redo, this.#undo, 'redo'); }

  /**
   * Drop all history, optionally replacing the current state.
   * @param {object} [state]
   */
  clear(state) {
    if (this.#depth > 0) throw new Error('Cannot clear during a transaction.');
    if (state !== undefined) this.#state = state;
    this.#undo.length = 0;
    this.#redo.length = 0;
  }
}
