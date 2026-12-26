// Status tray: the visible, hardware-style place where the rack tells the truth about itself. A small LCD strip
// with a status lamp shows the most important message (store warnings such as "saved rack unreadable, default
// shown", session notices such as "Another Bridge controls this session", errors) and opens a list of every
// message still standing. Nothing disappears silently: an error stays until the user dismisses it or the
// problem is fixed. `TrayModel` is pure (node-tested); `StatusTray` is the DOM view. MIT licence.
import { h } from '../ui/kit.js';

/** Severities, least to most important. */
export const SEVERITIES = Object.freeze(['info', 'warning', 'error']);
const RANK = Object.freeze({ info: 0, warning: 1, error: 2 });
const MAX_ENTRIES = 24;
const MAX_MESSAGE = 400;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

const clean = (value, max) => String(value ?? '').replace(CONTROL, ' ').trim().slice(0, max);

/**
 * @typedef {object} TrayEntry
 * @property {number} id unique, increasing
 * @property {string} code stable slug of the kind of message (store codes, `notice`, `audio`, ...)
 * @property {'info'|'warning'|'error'} severity
 * @property {string} message user-readable
 * @property {number} count how many times the same code + message was posted
 * @property {string|null} slot entries with a slot replace each other (the session notice line)
 * @property {{label:string, id:string}|null} action optional single action button (e.g. claim control)
 */

/**
 * Bounded list of tray messages. Posting the same code and message again only raises its count.
 */
export class TrayModel extends EventTarget {
  #entries = [];
  #nextId = 1;
  #max;

  /** @param {{max?:number}} [options] */
  constructor({ max = MAX_ENTRIES } = {}) {
    super();
    this.#max = Math.max(1, Math.min(MAX_ENTRIES, max));
  }

  /**
   * Add a message (or bump an identical one).
   * @param {{code:string, severity?:string, message:string, slot?:string, action?:{label:string,id:string}}} item
   * @returns {TrayEntry|null} null for an empty message
   */
  post({ code, severity = 'info', message, slot = null, action = null }) {
    const text = clean(message, MAX_MESSAGE);
    if (!text) return null;
    const level = Object.hasOwn(RANK, severity) ? severity : 'info';
    const kind = clean(code, 48) || 'notice';
    const key = typeof slot === 'string' && slot ? clean(slot, 24) : null;
    let entry;
    if (key) entry = this.#entries.find(e => e.slot === key);
    else entry = this.#entries.find(e => e.slot === null && e.code === kind && e.message === text && e.severity === level);
    if (entry && !key) {
      entry.count++;
      this.#entries = [entry, ...this.#entries.filter(e => e !== entry)];
    } else {
      if (entry) this.#entries = this.#entries.filter(e => e !== entry);
      entry = { id: this.#nextId++, code: kind, severity: level, message: text, count: 1, slot: key, action: action && typeof action.label === 'string' && typeof action.id === 'string' ? { label: clean(action.label, 24), id: clean(action.id, 32) } : null };
      this.#entries.unshift(entry);
      if (this.#entries.length > this.#max) {
        // Drop the oldest least-important entry, never an error while a lesser one exists.
        const victim = [...this.#entries].reverse().sort((a, b) => RANK[a.severity] - RANK[b.severity])[0];
        this.#entries = this.#entries.filter(e => e !== victim);
      }
    }
    this.#changed();
    return entry;
  }

  /**
   * Remove one entry.
   * @param {number} id
   * @returns {boolean}
   */
  dismiss(id) {
    const before = this.#entries.length;
    this.#entries = this.#entries.filter(e => e.id !== id);
    if (this.#entries.length !== before) this.#changed();
    return this.#entries.length !== before;
  }

  /**
   * Remove every entry with this code (the problem was fixed) or this slot.
   * @param {string} codeOrSlot
   * @returns {number} how many entries were removed
   */
  clear(codeOrSlot) {
    const before = this.#entries.length;
    this.#entries = this.#entries.filter(e => e.code !== codeOrSlot && e.slot !== codeOrSlot);
    if (this.#entries.length !== before) this.#changed();
    return before - this.#entries.length;
  }

  /** @returns {TrayEntry[]} newest first (copies) */
  get entries() { return this.#entries.map(e => ({ ...e })); }

  /** @returns {number} entries standing */
  get size() { return this.#entries.length; }

  /**
   * The entry the strip shows: the most severe one, newest first among equals.
   * @returns {TrayEntry|null}
   */
  get headline() {
    let best = null;
    for (const e of this.#entries) if (!best || RANK[e.severity] > RANK[best.severity]) best = e;
    return best ? { ...best } : null;
  }

  /** @returns {'info'|'warning'|'error'|null} the worst severity standing */
  get worst() { return this.headline?.severity ?? null; }

  #changed() { this.dispatchEvent(new Event('change')); }
}

const LAMP_LABEL = Object.freeze({ info: 'Status', warning: 'Warning', error: 'Error' });

/**
 * DOM view of a TrayModel: a lamp, the headline, a count and a details toggle with the full list.
 */
export class StatusTray {
  #model; #root; #lamp; #line; #count; #toggle; #act; #list; #open = false; #onAction; #off;

  /**
   * @param {HTMLElement} parent where the tray is appended
   * @param {TrayModel} model
   * @param {{onAction?:(id:string, entry:TrayEntry)=>void}} [options] handler of entry action buttons
   */
  constructor(parent, model, { onAction } = {}) {
    this.#model = model;
    this.#onAction = onAction ?? (() => {});
    this.#lamp = h('span', { class: 'dwb-tray__lamp', 'aria-hidden': 'true' });
    this.#line = h('span', { class: 'dwb-tray__line', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
    this.#count = h('span', { class: 'dwb-tray__count', 'aria-hidden': 'true' });
    this.#act = h('button', { type: 'button', class: 'dwb-tray__act', hidden: '' });
    this.#toggle = h('button', { type: 'button', class: 'dwb-tray__toggle', 'aria-expanded': 'false', 'aria-controls': 'dwb-tray-list', text: 'Details' });
    this.#list = h('ul', { class: 'dwb-tray__list', id: 'dwb-tray-list', hidden: '', 'aria-label': 'Status messages' });
    this.#toggle.addEventListener('click', () => this.toggle());
    this.#root = h('section', { class: 'dwb-tray', 'aria-label': 'Rack status', 'data-level': 'none', hidden: '' }, h('div', { class: 'dwb-tray__bar' }, this.#lamp, this.#line, this.#act, this.#count, this.#toggle), this.#list);
    this.#root.addEventListener('keydown', e => { if (e.key === 'Escape' && this.#open) { e.stopPropagation(); this.toggle(false); this.#toggle.focus(); } });
    parent.append(this.#root);
    const listener = () => this.render();
    model.addEventListener('change', listener);
    this.#off = () => model.removeEventListener('change', listener);
    this.render();
  }

  /** @returns {HTMLElement} the tray element */
  get el() { return this.#root; }

  /**
   * Show or hide the full list.
   * @param {boolean} [force]
   */
  toggle(force) {
    this.#open = force === undefined ? !this.#open : force === true;
    this.render();
  }

  /** Repaint from the model (called on every model change). */
  render() {
    const head = this.#model.headline;
    const size = this.#model.size;
    this.#root.hidden = size === 0;
    this.#root.dataset.level = head?.severity ?? 'none';
    this.#lamp.dataset.level = head?.severity ?? 'none';
    this.#line.setAttribute('role', head?.severity === 'error' ? 'alert' : 'status');
    this.#line.textContent = head ? `${LAMP_LABEL[head.severity]}: ${head.message}` : '';
    this.#count.textContent = size > 1 ? `+${size - 1}` : '';
    const action = head?.action ?? null;
    this.#act.hidden = !action;
    this.#act.textContent = action?.label ?? '';
    this.#act.onclick = action ? () => this.#onAction(action.id, head) : null;
    this.#toggle.hidden = size < 1;
    this.#toggle.setAttribute('aria-expanded', String(this.#open && size > 0));
    this.#list.hidden = !(this.#open && size > 0);
    this.#list.replaceChildren(...this.#model.entries.map(entry => this.#row(entry)));
  }

  #row(entry) {
    const dismiss = h('button', { type: 'button', 'aria-label': `Dismiss: ${entry.message.slice(0, 60)}`, text: 'Dismiss' });
    dismiss.addEventListener('click', () => { this.#model.dismiss(entry.id); });
    const kids = [h('span', { class: 'dwb-tray__lamp', 'data-level': entry.severity, 'aria-hidden': 'true' }),
      h('span', { class: 'dwb-tray__text', text: `${LAMP_LABEL[entry.severity]}: ${entry.message}${entry.count > 1 ? ` (x${entry.count})` : ''}` })];
    if (entry.action) {
      const act = h('button', { type: 'button', text: entry.action.label });
      act.addEventListener('click', () => this.#onAction(entry.action.id, entry));
      kids.push(act);
    }
    kids.push(dismiss);
    return h('li', { 'data-level': entry.severity }, ...kids);
  }

  /** Remove the tray and its listeners. */
  destroy() { this.#off(); this.#root.remove(); }
}
