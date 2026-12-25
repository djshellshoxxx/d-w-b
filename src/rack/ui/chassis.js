// RackView: the rack chassis. Cabinets fill the viewport (geometry.computeLayout), units flip between
// FRONT and REAR (CSS 3D, crossfade under reduced motion), keyed DOM diff on every state update, drag /
// keyboard Move with an insertion marker, device menu, selection, roving tabindex and a cable layer.
// No app logic: every change goes through the injected dispatch(cmd). MIT licence.
import { previewRemove } from '../core/rack-state.js';
import { getKind } from '../core/device-kinds.js';
import { portOf } from '../core/patch-graph.js';
import { GESTURE_MS } from '../core/history.js';
import {
  planRack, earPx, effectiveSide, insertionFor, keyboardMove, stepMove, moveStops, indexCables, describeRemoval, portPhrase, keyedDiff
} from './model.js';
import { h, icon, ensureDefs } from './kit.js';
import { sameReading, setAttr, setProp } from './dom.js';
import { panel, rearPanel, blankPanel, placeholderPanel } from './panel.js';
import { CableLayer } from './cables.js';
import { ConnectionsPanel } from './connections.js';

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
/** A unit whose reading changed, or that was just used, gets every update for this long: peak holds fall back and refused toggles return. */
const AWAKE_MS = 2000;
/** Any other unit gets one now and then, in case something else touched its face. */
const REFRESH_MS = 1000;
const INTERACTIVE = 'button, [role="slider"], input, select, textarea, a, .dwb-jack, .dwb-cable, .dwb-menu, .dwb-screen';

/**
 * Undo metadata of one knob or fader edit: edits of the same control merge while they belong to one gesture.
 * @param {string} id device id
 * @param {string} param
 * @returns {{coalesce:string, coalesceMs:number}}
 */
export const knobEdit = (id, param) => ({ coalesce: `param:${id}:${param}`, coalesceMs: GESTURE_MS });

/**
 * @typedef {object} RackViewOptions
 * @property {() => object} getState latest validated rack state (authoritative)
 * @property {(cmd: object, meta?: {label?: string, coalesce?: string, coalesceMs?: number}) => any} dispatch apply a rack command; may return a result or throw
 * @property {(device: object, ctx: object) => (HTMLElement|null)} renderFront faceplate builder; `ctx = {state, device, descriptor, dispatch, setParam, compact, live}`
 * @property {(device: object, ctx: object) => (HTMLElement|null)} [renderRear] optional rear override (default: auto-generated rearPanel)
 * @property {{plain?: boolean, contrast?: 'normal'|'high', motion?: 'auto'|'reduce'}} [theme]
 * @property {(device: object, action: string, value: number) => void} [onAction] panel button actions (`{type:'button', action}`)
 * @property {(device: object, descriptor: object) => void} [onOpen] "Open close-up" menu entry
 * @property {boolean} [dock=true] floating FRONT/REAR + cables + connections controls
 * @property {boolean} [hotkeys=true] key R toggles FRONT/REAR
 */

/**
 * Do two device `plugin` descriptors describe the same plugin build? A face is rebuilt when the plugin changes, but
 * NOT when only its stored `state` blob changed: the host stores the state of a running plugin (editor close, save,
 * persist before export) and a rebuilt face would tear its editor down.
 * @param {{pluginId?:string,version?:string,assetSha256?:string}|null|undefined} a
 * @param {{pluginId?:string,version?:string,assetSha256?:string}|null|undefined} b
 * @returns {boolean}
 */
export function samePlugin(a, b) {
  if (a === b) return true;
  return Boolean(a && b && a.pluginId === b.pluginId && a.version === b.version && a.assetSha256 === b.assetSha256);
}

/**
 * The rack view controller.
 */
export class RackView {
  #opts; #state = null; #live = null; #units = new Map(); #cabs = []; #plan = null; #ro; #ac = new AbortController();
  #liveRegion; #dock = null; #drawer = null; #conn = null; #cables; #menu = null; #press = null; #drag = null; #kmove = null;
  #flipping = 0; #focusId = null; #layoutKey = ''; #size = { w: 0, h: 0 }; #raf = 0; #dirty = true; #lastView = null; #autoscroll = 0; #announceTimer = 0;

  /**
   * @param {HTMLElement} root element that becomes the rack (`.dwb-rack`, 100dvh grid)
   * @param {RackViewOptions} opts
   */
  constructor(root, opts) {
    if (!(root instanceof HTMLElement)) throw new TypeError('RackView needs a root element.');
    for (const key of ['getState', 'dispatch', 'renderFront']) if (typeof opts?.[key] !== 'function') throw new TypeError(`RackView option "${key}" must be a function.`);
    this.#opts = opts;
    this.el = root;
    ensureDefs(root.ownerDocument);
    root.classList.add('dwb-rack');
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Studio rack');
    this.#applyTheme(opts.theme ?? {});
    this.#liveRegion = h('div', { class: 'dwb-sr', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
    root.append(this.#liveRegion);
    this.#cables = new CableLayer({ root, getState: () => this.#opts.getState(), run: (cmd, meta) => this.#run(cmd, meta), announce: t => this.announce(t), reducedMotion: this.#reduced() });
    this.#buildChrome();
    const { signal } = this.#ac;
    root.addEventListener('input', e => this.#onInput(e), { signal });
    // Capture: the app's action routing stops the event before it bubbles up to here.
    root.addEventListener('input', e => { const rec = this.#units.get(this.#unitOf(e.target)?.dataset.device); if (rec) rec.awake = performance.now(); }, { capture: true, signal });
    root.addEventListener('click', e => this.#onClick(e), { signal });
    root.addEventListener('keydown', e => this.#onKey(e), { signal });
    root.addEventListener('pointerdown', e => this.#onPointerDown(e), { signal });
    root.addEventListener('pointermove', e => this.#onPointerMove(e), { signal });
    root.addEventListener('pointerup', e => this.#onPointerUp(e), { signal });
    root.addEventListener('pointercancel', () => this.#cancelDrag(), { signal });
    root.addEventListener('focusin', e => this.#onFocusIn(e), { signal });
    root.addEventListener('contextmenu', e => { const btn = e.target.closest?.('.dwb-ear__btn[data-act="handle"]'); if (btn) { e.preventDefault(); this.openMenu(btn.closest('.dwb-unit').dataset.device, btn); } }, { signal });
    if (opts.hotkeys !== false) root.ownerDocument.addEventListener('keydown', e => this.#onGlobalKey(e), { signal });
    this.#ro = new ResizeObserver(() => this.#requestLayout());
    this.#ro.observe(root);
    const mq = root.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
    mq?.addEventListener?.('change', () => this.#cables.invalidate(), { signal });
  }

  // ------------------------------------------------------------------ public API

  /** Cable layer (mode, selection, cancel). */
  get cables() { return this.#cables; }

  /** Connections panel (null when the dock is disabled). */
  get connections() { return this.#conn; }

  /** The planned layout of the last layout pass (cabinets, slots, scales). */
  get layout() { return this.#plan; }

  /**
   * Push a new rack state (and optional live telemetry). Keyed diff: unchanged devices keep their DOM. The same state
   * object again only updates the units whose readings changed.
   * @param {object} state validated rack state
   * @param {{meters?:object,status?:object,telemetry?:object}} [live] real analyser/engine data only
   */
  update(state, live) {
    const prev = this.#state;
    this.#state = state;
    if (live !== undefined) this.#live = live;
    const changed = state !== prev || this.#dirty;
    if (changed) this.#syncState(state, prev);
    if (this.#live) for (const rec of this.#units.values()) this.#syncLive(rec);
    if (!changed) return;
    // Fronts that read the cables (patchbay point lamps, link lamps) learn about every cable change through dwbState.
    for (const rec of this.#units.values()) {
      if (rec.cablesSeen === state.cables || typeof rec.front?.dwbState !== 'function') continue;
      rec.cablesSeen = state.cables;
      try { rec.front.dwbState(state); } catch (error) { console.error(`dwbState of ${rec.id} failed`, error); }
    }
    this.#cables.update(state);
    this.#conn?.update(state);
    this.#syncDock();
  }

  /** Devices, layout, sides and unit chrome of a new state. */
  #syncState(state, prev) {
    const diff = prev ? keyedDiff(prev.devices, state.devices) : { added: state.devices.map(d => d.id), removed: [], changed: [], order: false };
    for (const id of diff.removed) {
      if (this.#menu?.id === id) this.closeMenu(false);
      if (this.#press?.id === id || this.#drag?.id === id) this.#cancelDrag();
      this.#destroyUnit(id);
      if (this.#kmove?.id === id) this.#clearKeyboardMove(true);
    }
    for (const device of state.devices) {
      let rec = this.#units.get(device.id);
      if (!rec) { rec = this.#createUnit(device); this.#units.set(device.id, rec); }
      else if (rec.device !== device) this.#syncDevice(rec, device);
    }
    const key = this.#structureKey(state);
    if (key !== this.#layoutKey || this.#dirty) { this.#layoutKey = key; this.#dirty = false; this.#layout(); }
    const view = state.view;
    for (const device of state.devices) this.#applySide(this.#units.get(device.id), effectiveSide(device, view), prev !== null && this.#lastView !== null);
    this.#lastView = view;
    setProp(this.el.dataset, 'view', view);
    this.#refreshUnits();
    if (!prev || prev.cables !== state.cables) this.#syncRear();
  }

  /** Hand a unit its readings, unless they equal the ones its face already shows. */
  #syncLive(rec) {
    const paint = rec.front?.dwbLive;
    if (!paint) return;
    const { telemetry, meters, status } = this.#live, id = rec.device.id, now = performance.now();
    const reading = [telemetry?.[id], meters?.[id], status?.[id]];
    const seen = rec.live;
    // A caller that hands in the same object again may have written into it: that cannot be told apart from no change.
    const fresh = !seen || seen.paint !== paint || seen.source === this.#live || !sameReading(seen.reading, reading);
    if (fresh) rec.awake = now;
    else if (now - rec.awake > AWAKE_MS && now - seen.at < REFRESH_MS) { seen.source = this.#live; return; }
    rec.live = { paint, source: this.#live, reading, at: now };
    paint.call(rec.front, this.#live, id);
  }

  /**
   * Switch the global view (clears per-unit flips). Dispatches setView.
   * @param {'front'|'rear'} view
   */
  setView(view) {
    const state = this.#opts.getState();
    const commands = [{ type: 'setView', view }, ...state.devices.filter(d => d.side !== undefined).map(d => ({ type: 'flip', id: d.id, side: null }))];
    this.#run(commands.length === 1 ? commands[0] : { type: 'batch', commands });
    this.announce(`${view === 'rear' ? 'Rear' : 'Front'} view`);
  }

  /** Toggle FRONT/REAR. */
  toggleView() { this.setView(this.#opts.getState().view === 'rear' ? 'front' : 'rear'); }

  /**
   * Flip one unit.
   * @param {string} id
   */
  flipUnit(id) {
    const state = this.#opts.getState();
    const device = state.devices.find(d => d.id === id);
    if (!device) return;
    const next = effectiveSide(device, state.view) === 'front' ? 'rear' : 'front';
    this.#run({ type: 'flip', id, side: next === state.view ? null : next });
  }

  /**
   * Move keyboard focus to a unit.
   * @param {string} id
   */
  focusUnit(id) { this.#units.get(id)?.el.focus({ preventScroll: false }); }

  /**
   * Speak a message through the polite live region.
   * @param {string} text
   */
  announce(text) {
    clearTimeout(this.#announceTimer);
    this.#liveRegion.textContent = '';
    this.#announceTimer = setTimeout(() => { this.#liveRegion.textContent = text; }, 30);
  }

  /**
   * Open the device menu (Move, Flip, Bypass, Collapse, Duplicate, Rename, Remove).
   * @param {string} id
   * @param {HTMLElement} anchor element that gets focus back on close
   */
  openMenu(id, anchor) {
    this.closeMenu(false);
    const state = this.#opts.getState();
    const device = state.devices.find(d => d.id === id);
    if (!device) return;
    const descriptor = getKind(device.kind);
    const rec = this.#units.get(id);
    const side = rec?.side ?? 'front';
    const items = [
      ['move', 'Move…', () => this.startKeyboardMove(id)],
      ['flip', side === 'front' ? 'Flip to rear' : 'Flip to front', () => this.flipUnit(id)],
      ['bypass', device.bypassed ? 'Enable (power on)' : 'Bypass (power off)', () => this.#run({ type: 'bypass', id })],
      ['collapse', device.collapsed ? 'Expand' : 'Collapse to 1U', () => this.#run({ type: 'collapse', id })],
      ...(descriptor?.tool && this.#opts.onOpen ? [['open', 'Open close-up', () => this.#opts.onOpen(device, descriptor)]] : []),
      ['duplicate', 'Duplicate', () => this.#run({ type: 'duplicate', id, routing: 'none' })],
      ['duplicate-cables', 'Duplicate with cables', () => this.#run({ type: 'duplicate', id, routing: 'both' })],
      ['rename', 'Rename…', () => this.#renameDialog(device)],
      ['remove', 'Remove…', () => this.#removeDialog(device), true]
    ];
    const coarse = this.el.ownerDocument.defaultView?.matchMedia?.('(pointer: coarse)')?.matches || this.el.querySelector('.dwb-cabinet[data-layout="compact"]') !== null;
    const menu = h('div', { class: 'dwb-menu', role: 'menu', 'aria-label': `${device.name} actions`, 'data-sheet': coarse ? '1' : undefined }, h('h2', { text: device.name }));
    for (const [key, label, fn, danger] of items) {
      const b = h('button', { type: 'button', role: 'menuitem', 'data-key': key, 'data-danger': danger ? '' : undefined, tabindex: '-1', text: label });
      b.addEventListener('click', () => { this.closeMenu(false); fn(); });
      menu.append(b);
    }
    menu.addEventListener('keydown', e => {
      const list = [...menu.querySelectorAll('button')];
      const at = list.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.closeMenu(true); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); list[(at + 1) % list.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); list[(at - 1 + list.length) % list.length].focus(); }
      else if (e.key === 'Home') { e.preventDefault(); list[0].focus(); }
      else if (e.key === 'End') { e.preventDefault(); list[list.length - 1].focus(); }
      else if (e.key === 'Tab') { e.preventDefault(); this.closeMenu(true); }
    });
    this.el.append(menu);
    const r = anchor.getBoundingClientRect();
    if (!coarse) {
      const mw = 220;
      menu.style.left = `${Math.max(4, Math.min(innerWidth - mw - 4, r.right + 6 + mw > innerWidth ? r.left - mw - 6 : r.right + 6))}px`;
      menu.style.top = `${Math.max(4, Math.min(innerHeight - 380, r.top))}px`;
    }
    this.#menu = { id, el: menu, anchor, outside: e => { if (!menu.contains(e.target)) this.closeMenu(false); } };
    setTimeout(() => this.el.ownerDocument.addEventListener('pointerdown', this.#menu?.outside, true), 0);
    menu.querySelector('button').focus();
  }

  /**
   * Close the device menu.
   * @param {boolean} restoreFocus
   */
  closeMenu(restoreFocus) {
    if (!this.#menu) return;
    const { el, anchor, outside } = this.#menu;
    this.el.ownerDocument.removeEventListener('pointerdown', outside, true);
    el.remove();
    this.#menu = null;
    if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
  }

  /**
   * Start the keyboard Move action for a unit: arrows move the insertion marker, Enter confirms, Escape cancels.
   * @param {string} id
   */
  startKeyboardMove(id) {
    const state = this.#opts.getState();
    const cab = state.cabinets.find(c => c.slots.includes(id));
    if (!cab) return;
    this.#kmove = { id, pending: { cabinet: cab.id, boundary: cab.slots.indexOf(id) } };
    this.#units.get(id).el.focus({ preventScroll: true });
    this.#drawMarkerFor(this.#kmove.pending);
    this.announce(`Moving ${this.#nameOf(id)}. Use the arrow keys to choose a position, Enter to drop, Escape to cancel.`);
  }

  /** Toggle the Connections drawer. @param {boolean} [force] */
  toggleConnections(force) {
    if (!this.#drawer) return;
    const open = force ?? this.#drawer.hidden;
    this.#drawer.hidden = !open;
    const btn = this.#dock?.querySelector('[data-act="connections"]');
    btn?.setAttribute('aria-pressed', String(open));
    btn?.setAttribute('aria-expanded', String(open));
    if (open) this.#drawer.querySelector('select, button')?.focus();
    else btn?.focus();
  }

  /** Tear down listeners, observers and DOM added by the view. */
  destroy() {
    this.#ac.abort();
    this.#ro.disconnect();
    cancelAnimationFrame(this.#raf);
    this.closeMenu(false);
    this.#cancelDrag();
    this.#cables.destroy();
    this.#conn?.destroy();
    for (const id of [...this.#units.keys()]) this.#destroyUnit(id);
    this.el.replaceChildren();
    this.el.classList.remove('dwb-rack');
  }

  // ------------------------------------------------------------------ plumbing

  #reduced() {
    const win = this.el?.ownerDocument?.defaultView;
    return this.el?.dataset?.motion === 'reduce' || win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
  }

  #applyTheme(theme) {
    const r = this.el;
    if (theme.plain) r.dataset.plain = '1'; else delete r.dataset.plain;
    if (theme.contrast === 'high') r.dataset.contrast = 'high'; else delete r.dataset.contrast;
    if (theme.motion === 'reduce') r.dataset.motion = 'reduce'; else delete r.dataset.motion;
  }

  /**
   * Change plain-screen / contrast / motion modes at run time.
   * @param {{plain?:boolean,contrast?:'normal'|'high',motion?:'auto'|'reduce'}} theme
   */
  setTheme(theme) { this.#applyTheme(theme); this.#cables.invalidate(); }

  #nameOf(id) { return this.#opts.getState().devices.find(d => d.id === id)?.name ?? id; }

  /** Run a command; never throws. Failures are announced. */
  #run(cmd, meta) {
    try {
      const result = this.#opts.dispatch(cmd, meta);
      if (result && (result.ok === false || result.error)) { this.announce(result.error?.message ?? 'That change was not allowed.'); return { ok: false, error: result.error }; }
      return result ?? { ok: true };
    } catch (error) {
      this.announce(error?.message ? String(error.message) : 'That change was not allowed.');
      return { ok: false, error };
    }
  }

  #structureKey(state) {
    return `${state.cabinets.map(c => `${c.id}:${c.slots.join(',')}`).join('|')}#${state.devices.map(d => (d.collapsed ? 'c' : 'o') + d.id).join(',')}`;
  }

  // ------------------------------------------------------------------ chrome (dock, drawer)

  #buildChrome() {
    if (this.#opts.dock === false) return;
    const mk = (act, text, extra = {}) => h('button', { type: 'button', 'data-act': act, text, ...extra });
    const front = mk('front', 'Front', { 'aria-pressed': 'true' }), rear = mk('rear', 'Rear', { 'aria-pressed': 'false' });
    const select = h('select', { 'aria-label': 'Cable display', 'data-act': 'cables' },
      ...[['all', 'All cables'], ['dim', 'Dim others'], ['selected', 'Selected only'], ['hidden', 'Hide cables']].map(([v, t]) => h('option', { value: v, text: t })));
    const conn = h('button', { type: 'button', 'data-act': 'connections', 'aria-pressed': 'false', 'aria-expanded': 'false', 'aria-controls': 'dwb-connections' }, icon('cable'), h('span', { text: ' Connections' }));
    this.#dock = h('div', { class: 'dwb-dock', role: 'toolbar', 'aria-label': 'Rack controls' }, h('div', { class: 'seg', role: 'group', 'aria-label': 'Rack view' }, front, rear), select, conn);
    front.addEventListener('click', () => this.setView('front'));
    rear.addEventListener('click', () => this.setView('rear'));
    select.addEventListener('change', () => { this.#cables.mode = select.value; this.announce(`${select.selectedOptions[0].text}`); });
    conn.addEventListener('click', () => this.toggleConnections());
    this.#conn = new ConnectionsPanel({ getState: () => this.#opts.getState(), run: (c, m) => this.#run(c, m), announce: t => this.announce(t), onSelect: id => this.#cables.select(id) });
    const closeBtn = h('button', { type: 'button', text: 'Close' });
    closeBtn.addEventListener('click', () => this.toggleConnections(false));
    this.#drawer = h('aside', { class: 'dwb-drawer', id: 'dwb-connections', 'aria-label': 'Connections', hidden: '' }, h('header', {}, h('h2', { text: 'Connections' }), closeBtn), this.#conn.el);
    this.#drawer.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); this.toggleConnections(false); } });
    this.el.append(this.#dock, this.#drawer);
  }

  #syncDock() {
    if (!this.#dock) return;
    const rear = this.#state.view === 'rear';
    setAttr(this.#dock.querySelector('[data-act="front"]'), 'aria-pressed', !rear);
    setAttr(this.#dock.querySelector('[data-act="rear"]'), 'aria-pressed', rear);
  }

  // ------------------------------------------------------------------ units

  #createUnit(device) {
    const descriptor = getKind(device.kind);
    const el = h('div', { class: 'dwb-unit', role: 'group', tabindex: '-1', 'aria-roledescription': 'rack unit', 'data-device': device.id, 'data-kind': device.kind, 'data-u': descriptor?.units ?? 1, 'data-side': 'front', 'data-settled': '1' });
    const flipper = h('div', { class: 'dwb-unit__flipper' });
    const front = h('div', { class: 'dwb-face dwb-face--front' }), rear = h('div', { class: 'dwb-face dwb-face--rear' });
    flipper.append(front, rear);
    el.append(flipper);
    flipper.addEventListener('transitionend', e => { if (e.target === flipper && e.propertyName === 'transform') this.#settle(rec); });
    const rec = { id: device.id, device, el, flipper, faces: { front, rear }, front: null, rear: null, side: 'front', timer: 0, token: 0, cablesSeen: null, live: null, awake: 0 };
    return rec;
  }

  #destroyUnit(id) {
    const rec = this.#units.get(id);
    if (!rec) return;
    this.#settle(rec);
    rec.front?.dwb?.destroy?.();
    rec.el.remove();
    this.#units.delete(id);
    this.#cables.invalidate();
  }

  #syncDevice(rec, device) {
    const old = rec.device;
    rec.device = device;
    if (old.kind !== device.kind || old.name !== device.name || old.collapsed !== device.collapsed || !samePlugin(old.plugin, device.plugin)) { this.#resetFaces(rec); return; }
    if (old.params !== device.params && JSON.stringify(old.params) !== JSON.stringify(device.params)) {
      if (rec.front?.dwbUpdate) rec.front.dwbUpdate(device, this.#live);
      else if (!rec.el.querySelector('[data-active]')) this.#resetFaces(rec);
    } else rec.front?.dwbUpdate?.(device, this.#live);
    if (old.bypassed !== device.bypassed) rec.front?.dwbUpdate?.(device, this.#live);
  }

  #resetFaces(rec) {
    rec.front?.dwb?.destroy?.();
    rec.front = rec.rear = null;
    rec.cablesSeen = rec.live = null;
    rec.faces.front.replaceChildren();
    rec.faces.rear.replaceChildren();
    rec.token++;
    this.#cables.invalidate();
  }

  /** Ensure the face for `side` exists (lazy) and decorated with ear controls. */
  #ensureFace(rec, side) {
    if (rec[side]) return rec[side];
    const state = this.#opts.getState();
    const device = rec.device;
    const descriptor = getKind(device.kind);
    let node = null;
    const compact = this.#plan?.cabinets.find(c => c.slots.some(s => s.deviceId === device.id))?.layout === 'compact';
    const ctx = { state, device, descriptor, dispatch: (c, m) => this.#run(c, m), setParam: (param, value) => this.#run({ type: 'setParam', id: device.id, param, value }, knobEdit(device.id, param)), compact, live: this.#live };
    try {
      if (side === 'front') node = device.collapsed ? this.#collapsedPanel(device, descriptor) : this.#opts.renderFront(device, ctx);
      else node = device.collapsed ? this.#collapsedPanel(device, descriptor) : (this.#opts.renderRear?.(device, ctx) ?? rearPanel(descriptor, device, indexCables(state), { state, number: state.devices.findIndex(d => d.id === device.id) + 1 }));
    } catch (error) {
      console.error(`Faceplate for ${device.id} failed`, error);
      this.announce(`${device.name} faceplate failed to load`);
      node = null;
    }
    if (!node) node = placeholderPanel(device, descriptor ?? { model: '', units: 1, hardwareRef: '' });
    const shell = this.#shell(node, rec, side);
    rec[side] = shell;
    rec.faces[side].replaceChildren(shell);
    if (side === 'front') shell.dwbUpdate?.(device, this.#live);
    this.#cables.invalidate();
    return shell;
  }

  #collapsedPanel(device, descriptor) {
    return panel({ units: 1, name: device.name, model: descriptor?.model, deviceId: device.id, theme: { finish: 'black' }, sections: [{ grow: 1, items: [{ type: 'legend', text: 'Collapsed' }, { type: 'button', action: 'chassis:expand', label: 'Expand', w: 14, h: 6, legend: 'cap' }] }] });
  }

  /** Make sure a face is a `.dwb-panel` with ears, then add the ear controls once. */
  #shell(node, rec, side) {
    let shell = node;
    if (!node.classList?.contains('dwb-panel')) {
      shell = h('div', { class: 'dwb-panel', 'data-finish': 'black', 'data-units': getKind(rec.device.kind)?.units ?? 1 }, h('div', { class: 'dwb-ear', 'data-side': 'left' }), h('div', { class: 'dwb-panel__face' }, node), h('div', { class: 'dwb-ear', 'data-side': 'right' }));
    }
    const name = rec.device.name;
    const [left, right] = [shell.querySelector(':scope > .dwb-ear[data-side="left"]'), shell.querySelector(':scope > .dwb-ear[data-side="right"]')];
    if (left && !left.querySelector('.dwb-ear__btn')) left.append(h('button', { type: 'button', class: 'dwb-ear__btn', 'data-act': 'handle', 'aria-haspopup': 'menu', 'aria-label': `${name}: actions and move. Drag to move, Enter for the menu.` }, icon('grip')));
    if (right && !right.querySelector('.dwb-ear__btn')) {
      right.append(h('button', { type: 'button', class: 'dwb-ear__btn', 'data-act': 'flip', 'aria-label': `${name}: show ${side === 'front' ? 'rear' : 'front'}` }, icon('flip')),
        h('button', { type: 'button', class: 'dwb-ear__btn', 'data-act': 'power', 'aria-pressed': String(!rec.device.bypassed), 'aria-label': `${name}: power`, 'data-lit': rec.device.bypassed ? '0' : '1' }, icon('power')));
    }
    return shell;
  }

  #refreshUnits() {
    const state = this.#state;
    const selected = new Set(state.selection ?? []);
    const cableIndex = indexCables(state);
    let first = null;
    for (const device of state.devices) {
      const rec = this.#units.get(device.id);
      const descriptor = getKind(device.kind);
      const side = rec.side;
      setProp(rec.el.dataset, 'selected', selected.has(device.id) ? '1' : '0');
      setProp(rec.el.dataset, 'bypassed', device.bypassed ? '1' : '0');
      setProp(rec.el.dataset, 'collapsed', device.collapsed ? '1' : '0');
      setAttr(rec.el, 'aria-label', `${device.name}${descriptor ? `, ${descriptor.model}` : ''}, ${device.collapsed ? 1 : descriptor?.units ?? 1}U, ${side}${device.bypassed ? ', bypassed' : ''}${selected.has(device.id) ? ', selected' : ''}`);
      for (const shellSide of ['front', 'rear']) {
        const shell = rec[shellSide];
        if (!shell) continue;
        const power = shell.querySelector('.dwb-ear__btn[data-act="power"]');
        if (power) { setAttr(power, 'aria-pressed', !device.bypassed); setProp(power.dataset, 'lit', device.bypassed ? '0' : '1'); setAttr(power, 'aria-label', `${device.name}: ${device.bypassed ? 'bypassed, press to enable' : 'on, press to bypass'}`); }
        const flip = shell.querySelector('.dwb-ear__btn[data-act="flip"]');
        if (flip) setAttr(flip, 'aria-label', `${device.name}: show ${shellSide === 'front' ? 'rear' : 'front'}`);
        if (shellSide === 'rear' && shell.dwbUpdate) shell.dwbUpdate(device, this.#live, cableIndex, state);
      }
      first ??= device.id;
    }
    if (!this.#focusId || !this.#units.has(this.#focusId)) this.#focusId = first;
    this.#roveUnits();
  }

  /** One unit is the tab stop. */
  #roveUnits() { for (const [id, rec] of this.#units) setProp(rec.el, 'tabIndex', id === this.#focusId ? 0 : -1); }

  #syncRear() { for (const rec of this.#units.values()) if (rec.rear?.dwbUpdate) rec.rear.dwbUpdate(rec.device, this.#live, indexCables(this.#state), this.#state); this.#cables.invalidate(); }

  /** Show `side` for a unit, building the face first; animate when requested. */
  #applySide(rec, side, animate) {
    if (!rec) return;
    this.#ensureFace(rec, side === 'front' ? 'front' : 'rear');
    if (rec.side === side && rec.el.dataset.side === side) return;
    const motion = animate && !this.#reduced() && rec.el.isConnected && rec.el.offsetParent !== null;
    this.#ensureFace(rec, side);
    rec.side = side;
    // A second update can come before the first frame of the turn: the unit still counts as one that is turning.
    const turning = () => { this.el.dataset.flipping = '1'; if (!rec.pending) this.#flipping++; rec.pending = true; };
    if (motion) {
      rec.el.dataset.settled = '0';
      turning();
      clearTimeout(rec.timer);
      requestAnimationFrame(() => {
        rec.el.dataset.side = rec.side;
        clearTimeout(rec.timer);
        rec.timer = setTimeout(() => this.#settle(rec), 620);
      });
    } else {
      rec.el.dataset.side = side;
      rec.el.dataset.settled = animate ? '0' : '1';
      if (animate) { turning(); clearTimeout(rec.timer); rec.timer = setTimeout(() => this.#settle(rec), 200); }
    }
    this.#cables.invalidate();
  }

  #settle(rec) {
    clearTimeout(rec.timer);
    // The browser pauses the turn of a unit that is out of view, and its cables would keep ending at jacks in mid-turn.
    for (const turn of rec.flipper.getAnimations?.() ?? []) turn.finish();
    rec.el.dataset.settled = '1';
    if (rec.pending) { rec.pending = false; this.#flipping = Math.max(0, this.#flipping - 1); }
    if (this.#flipping === 0) delete this.el.dataset.flipping;
    this.#cables.invalidate();
  }

  // ------------------------------------------------------------------ layout

  #requestLayout() {
    if (this.#raf) return;
    this.#raf = requestAnimationFrame(() => { this.#raf = 0; this.#layout(); });
  }

  #viewport() {
    const cs = getComputedStyle(this.el);
    const px = v => Number.parseFloat(v) || 0;
    return { w: this.el.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight), h: this.el.clientHeight - px(cs.paddingTop) - px(cs.paddingBottom) };
  }

  #layout() {
    if (!this.#state) return;
    const vp = this.#viewport();
    if (!(vp.w > 0) || !(vp.h > 0)) return;
    this.#size = vp;
    const state = this.#state;
    const plan = planRack({ viewportW: vp.w, viewportH: vp.h, devices: state.devices, cabinets: state.cabinets, mode: state.view });
    this.#plan = plan;
    setProp(this.el.dataset, 'layout', plan.compact ? 'compact' : 'rack');
    this.el.style.gridTemplateColumns = plan.cabinets.map(c => `${c.w}px`).join(' ');
    this.el.style.gridTemplateRows = '100%';
    while (this.#cabs.length > plan.cabinets.length) this.#cabs.pop().el.remove();
    plan.cabinets.forEach((c, i) => {
      let cab = this.#cabs[i];
      if (!cab) { cab = this.#buildCabinet(i); this.#cabs[i] = cab; this.el.insertBefore(cab.el, this.#cabs[i + 1]?.el ?? this.#liveRegion); }
      this.#styleCabinet(cab, c);
      this.#placeUnits(cab, c);
    });
    this.#cables.schedule();
  }

  #buildCabinet(index) {
    const scroll = h('div', { class: 'dwb-cabinet__scroll' });
    const el = h('section', { class: 'dwb-cabinet', 'data-index': index }, scroll, h('div', { class: 'dwb-cheek', 'data-side': 'left', 'aria-hidden': 'true' }), h('div', { class: 'dwb-cheek', 'data-side': 'right', 'aria-hidden': 'true' }),
      ...['tl', 'tr', 'bl', 'br'].map(pos => h('i', { class: 'dwb-corner', 'data-pos': pos, 'aria-hidden': 'true' })),
      h('i', { class: 'dwb-latch', 'data-side': 'left', 'aria-hidden': 'true', style: { top: '34%' } }), h('i', { class: 'dwb-latch', 'data-side': 'right', 'aria-hidden': 'true', style: { top: '34%' } }),
      h('i', { class: 'dwb-latch', 'data-side': 'left', 'aria-hidden': 'true', style: { top: '66%' } }), h('i', { class: 'dwb-latch', 'data-side': 'right', 'aria-hidden': 'true', style: { top: '66%' } }));
    scroll.addEventListener('scroll', () => this.#cables.schedule(), { passive: true });
    return { el, scroll, fillers: new Map() };
  }

  #styleCabinet(cab, c) {
    const s = cab.el.style;
    s.setProperty('--mm', `${c.mm}px`);
    s.setProperty('--cheek', `${c.cheek}px`);
    s.setProperty('--ear', `${earPx(c.mm, c.layout === 'compact')}px`);
    setProp(cab.el.dataset, 'layout', c.layout);
    setProp(cab.el.dataset, 'scroll', c.scroll || c.layout === 'compact' ? '1' : '0');
    setAttr(cab.el, 'aria-label', `Cabinet ${c.sources.join(' and ')}`);
  }

  #placeUnits(cab, c) {
    const desired = [];
    const fillers = new Map();
    for (const slot of c.slots) {
      if (!slot.deviceId) { desired.push(this.#fillerFor(cab, fillers, slot, c)); continue; }
      const rec = this.#units.get(slot.deviceId);
      if (!rec) continue;
      const compact = c.layout === 'compact';
      rec.el.style.height = compact ? 'auto' : `${slot.h}px`;
      rec.el.style.setProperty('--minh', compact ? `${Math.max(slot.h, 112)}px` : '0px');
      rec.el.style.containIntrinsicSize = `auto ${slot.h}px`;
      desired.push(rec.el);
    }
    const parent = cab.scroll;
    desired.forEach((node, i) => { if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] ?? null); });
    while (parent.children.length > desired.length) parent.lastElementChild.remove();
    cab.fillers = fillers;
  }

  /** Blank slot or trailing filler: stacked 1U vented blank panels (reused by key between layouts). */
  #fillerFor(cab, fresh, slot, c) {
    const n = Math.max(1, Math.round(slot.h / c.unitPx));
    const key = `${slot.h}:${n}:${slot.cabinet ?? ''}:${slot.index ?? ''}`;
    const old = cab.fillers?.get(key);
    if (old) { fresh.set(key, old); return old; }
    const el = h('div', { class: 'dwb-filler', 'aria-hidden': 'true', style: { height: `${slot.h}px` } });
    const each = Math.floor(slot.h / n);
    for (let i = 0; i < n; i++) el.append(h('div', { class: 'dwb-unit', style: { height: `${i === n - 1 ? slot.h - each * (n - 1) : each}px`, contentVisibility: 'visible' } }, blankPanel(1)));
    fresh.set(key, el);
    return el;
  }

  // ------------------------------------------------------------------ events

  #unitOf(target) { return target?.closest?.('.dwb-unit[data-device]') ?? null; }

  #onInput(e) {
    if (!(e instanceof CustomEvent) || !e.detail) return;
    const unit = this.#unitOf(e.target);
    if (!unit) return;
    const id = unit.dataset.device;
    const device = this.#opts.getState().devices.find(d => d.id === id);
    if (!device) return;
    const { param, action, value } = e.detail;
    if (action === 'chassis:expand') { e.stopPropagation(); if (value === 1) this.#run({ type: 'collapse', id, value: false }); return; }
    if (action) { this.#opts.onAction?.(device, action, value); this.el.dispatchEvent(new CustomEvent('dwb-action', { detail: { id, action, value } })); return; }
    if (param === 'power') { this.#run({ type: 'bypass', id, value: value < 0.5 }); return; }
    if (param && Object.hasOwn(getKind(device.kind)?.params ?? {}, param) && Number.isFinite(value)) this.#run({ type: 'setParam', id, param, value }, { label: `Set ${param}`, ...knobEdit(id, param) });
  }

  #onClick(e) {
    const btn = e.target.closest?.('.dwb-ear__btn');
    const unit = this.#unitOf(e.target);
    if (btn && unit) {
      const id = unit.dataset.device;
      if (btn.dataset.act === 'flip') this.flipUnit(id);
      else if (btn.dataset.act === 'power') this.#run({ type: 'bypass', id });
      else if (btn.dataset.act === 'handle' && !this.#press?.suppressClick) this.openMenu(id, btn);
      if (this.#press) this.#press.suppressClick = false;
      return;
    }
    if (unit && !e.target.closest(INTERACTIVE)) {
      const id = unit.dataset.device;
      const state = this.#opts.getState();
      const sel = new Set(state.selection ?? []);
      if (e.ctrlKey || e.metaKey || e.shiftKey) { if (sel.has(id)) sel.delete(id); else sel.add(id); } else { sel.clear(); sel.add(id); }
      this.#run({ type: 'select', ids: [...sel] });
    } else if (!unit && !e.target.closest(INTERACTIVE) && !e.target.closest('.dwb-dock, .dwb-drawer, .dwb-menu')) this.#run({ type: 'select', ids: [] });
  }

  #onFocusIn(e) {
    const unit = this.#unitOf(e.target);
    if (!unit) return;
    this.#focusId = unit.dataset.device;
    this.#roveUnits();
  }

  #onGlobalKey(e) {
    if (e.key.toLowerCase() !== 'r' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
    const t = e.target;
    if (t?.closest?.(EDITABLE) || this.el.ownerDocument.querySelector('dialog[open], .dwb-closeup:not([hidden])')) return;
    e.preventDefault();
    this.toggleView();
  }

  #onKey(e) {
    if (this.#kmove) { this.#keyboardMoveKey(e); return; }
    if (e.key === 'Escape' && this.#drag) { e.preventDefault(); this.#cancelDrag(); return; }
    const handle = e.target.closest?.('.dwb-ear__btn[data-act="handle"]');
    if (handle && e.altKey) {
      const dir = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[e.key];
      if (dir) {
        e.preventDefault();
        const id = handle.closest('.dwb-unit').dataset.device;
        const move = keyboardMove(this.#opts.getState(), id, dir);
        if (move) { this.#run({ type: 'moveDevice', ...move }, { label: 'Move device' }); this.announce(`${this.#nameOf(id)} moved ${dir}`); setTimeout(() => this.#units.get(id)?.el.querySelector('.dwb-face:not([style*="hidden"]) .dwb-ear__btn[data-act="handle"]')?.focus(), 0); }
        else this.announce(`${this.#nameOf(id)} is already at the ${dir} edge`);
        return;
      }
    }
    if (e.target.classList?.contains('dwb-unit')) this.#unitKey(e);
  }

  #unitKey(e) {
    const rec = this.#units.get(e.target.dataset.device);
    if (!rec) return;
    const list = this.#navOrder();
    const at = list.indexOf(rec.id);
    let next = null;
    const col = this.#plan?.cabinets.findIndex(c => c.slots.some(s => s.deviceId === rec.id)) ?? 0;
    if (e.key === 'ArrowDown') next = list[at + 1];
    else if (e.key === 'ArrowUp') next = list[at - 1];
    else if (e.key === 'Home') next = list[0];
    else if (e.key === 'End') next = list[list.length - 1];
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const target = this.#plan?.cabinets[col + (e.key === 'ArrowRight' ? 1 : -1)];
      const y = rec.el.getBoundingClientRect().top;
      const slots = target?.slots.filter(s => s.deviceId) ?? [];
      next = slots.map(s => s.deviceId).sort((a, b) => Math.abs(this.#units.get(a).el.getBoundingClientRect().top - y) - Math.abs(this.#units.get(b).el.getBoundingClientRect().top - y))[0];
    } else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.#toggleSelect(rec.id, e.ctrlKey || e.metaKey || e.shiftKey); return; }
    else if (e.key.toLowerCase() === 'm') { e.preventDefault(); this.openMenu(rec.id, rec.el); return; }
    else if (e.key.toLowerCase() === 'f') { e.preventDefault(); this.flipUnit(rec.id); return; }
    else if (e.key.toLowerCase() === 'b') { e.preventDefault(); this.#run({ type: 'bypass', id: rec.id }); return; }
    else if (e.key === 'Delete') { e.preventDefault(); this.#removeDialog(rec.device); return; }
    if (next) { e.preventDefault(); this.#units.get(next)?.el.focus(); }
  }

  #toggleSelect(id, additive) {
    const sel = new Set(additive ? this.#opts.getState().selection ?? [] : []);
    if (additive && sel.has(id)) sel.delete(id); else sel.add(id);
    this.#run({ type: 'select', ids: [...sel] });
  }

  #navOrder() { return (this.#plan?.cabinets ?? []).flatMap(c => c.slots.filter(s => s.deviceId).map(s => s.deviceId)); }

  // ------------------------------------------------------------------ drag move (pointer) and keyboard move

  #onPointerDown(e) {
    const handle = e.target.closest?.('.dwb-ear__btn[data-act="handle"]');
    if (!handle || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const unit = this.#unitOf(handle);
    this.#press = { id: unit.dataset.device, pointer: e.pointerId, x: e.clientX, y: e.clientY, btn: handle, suppressClick: false };
    handle.setPointerCapture?.(e.pointerId);
  }

  #onPointerMove(e) {
    const p = this.#press;
    if (!p || e.pointerId !== p.pointer) return;
    if (!this.#drag) {
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < 6) return;
      this.#startDrag(p, e);
    }
    this.#dragMove(e);
  }

  #onPointerUp(e) {
    const p = this.#press;
    if (!p || e.pointerId !== p.pointer) return;
    p.btn.releasePointerCapture?.(e.pointerId);
    if (this.#drag) { p.suppressClick = true; const target = this.#drag.target; this.#endDrag(); if (target) this.#run({ type: 'moveDevice', id: p.id, cabinet: target.cabinet, index: target.index }, { label: 'Move device' }); }
    setTimeout(() => { if (this.#press === p) this.#press = null; }, 0);
  }

  #startDrag(p) {
    this.closeMenu(false);
    this.#cables.cancel();
    const name = this.#nameOf(p.id);
    const ghost = h('div', { class: 'dwb-ghost', text: name });
    const marker = h('div', { class: 'dwb-insert', 'aria-hidden': 'true' });
    this.el.append(ghost, marker);
    this.#units.get(p.id).el.dataset.dragging = '1';
    p.btn.dataset.grabbing = '1';
    this.#drag = { id: p.id, ghost, marker, target: null, x: 0, y: 0 };
    this.announce(`Dragging ${name}. Release over the rack to drop, Escape to cancel.`);
    const tick = () => { if (!this.#drag) return; this.#autoscrollStep(); this.#autoscroll = requestAnimationFrame(tick); };
    this.#autoscroll = requestAnimationFrame(tick);
  }

  #dragMove(e) {
    const d = this.#drag;
    if (!d) return;
    d.x = e.clientX; d.y = e.clientY;
    d.ghost.style.left = `${e.clientX + 14}px`;
    d.ghost.style.top = `${e.clientY + 10}px`;
    this.#updateDragTarget();
  }

  #updateDragTarget() {
    const d = this.#drag;
    const cabs = this.#cabs.map((c, i) => ({ c, i, r: c.scroll.getBoundingClientRect() }));
    let hit = cabs.find(({ r }) => d.x >= r.left && d.x < r.right) ?? cabs.reduce((best, cur) => (Math.abs(d.x - (cur.r.left + cur.r.width / 2)) < Math.abs(d.x - (best.r.left + best.r.width / 2)) ? cur : best), cabs[0]);
    const planCab = this.#plan.cabinets[hit.i];
    const units = planCab.slots.filter(s => s.deviceId).map(s => { const r = this.#units.get(s.deviceId).el.getBoundingClientRect(); return { deviceId: s.deviceId, top: r.top, height: r.height, cabinet: s.cabinet, index: s.index }; });
    if (!units.length) { d.target = null; d.marker.style.display = 'none'; return; }
    const res = insertionFor({ id: planCab.id, top: hit.r.top, units }, d.y);
    d.target = res;
    const y = hit.r.top + res.y;
    d.marker.style.display = '';
    d.marker.style.left = `${hit.r.left + 4}px`;
    d.marker.style.width = `${hit.r.width - 8}px`;
    d.marker.style.top = `${Math.max(hit.r.top, Math.min(hit.r.bottom, y))}px`;
  }

  #autoscrollStep() {
    const d = this.#drag;
    if (!d) return;
    for (const c of this.#cabs) {
      const r = c.scroll.getBoundingClientRect();
      if (d.x < r.left || d.x > r.right || c.scroll.scrollHeight <= c.scroll.clientHeight + 1) continue;
      const edge = 48;
      if (d.y < r.top + edge) c.scroll.scrollTop -= Math.ceil((r.top + edge - d.y) / 4);
      else if (d.y > r.bottom - edge) c.scroll.scrollTop += Math.ceil((d.y - (r.bottom - edge)) / 4);
      else continue;
      this.#updateDragTarget();
    }
  }

  #endDrag() {
    const d = this.#drag;
    if (!d) return;
    cancelAnimationFrame(this.#autoscroll);
    d.ghost.remove(); d.marker.remove();
    const rec = this.#units.get(d.id);
    if (rec) delete rec.el.dataset.dragging;
    for (const b of this.el.querySelectorAll('.dwb-ear__btn[data-grabbing]')) delete b.dataset.grabbing;
    this.#drag = null;
  }

  #cancelDrag() {
    if (this.#drag) { this.#endDrag(); this.announce('Move cancelled'); }
    this.#press = null;
    this.#clearKeyboardMove(false);
  }

  #keyboardMoveKey(e) {
    const km = this.#kmove;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.#clearKeyboardMove(true); return; }
    if (e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation();
      const { id, pending } = km;
      this.#clearKeyboardMove(false);
      this.#run({ type: 'moveDevice', id, cabinet: pending.cabinet, index: pending.boundary }, { label: 'Move device' });
      this.announce(`${this.#nameOf(id)} moved`);
      setTimeout(() => this.#units.get(id)?.el.focus({ preventScroll: true }), 0);
      return;
    }
    const dir = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[e.key];
    if (!dir) return;
    e.preventDefault(); e.stopPropagation();
    km.pending = stepMove(this.#opts.getState(), km.id, km.pending, dir);
    this.#drawMarkerFor(km.pending);
    const stops = moveStops(this.#opts.getState(), km.id, km.pending.cabinet);
    this.announce(`Cabinet ${km.pending.cabinet}, position ${stops.indexOf(km.pending.boundary) + 1} of ${stops.length}`);
  }

  #clearKeyboardMove(announce) {
    if (!this.#kmove) return;
    this.#kmove.marker?.remove();
    const id = this.#kmove.id;
    this.#kmove = null;
    if (announce) { this.announce('Move cancelled'); this.#units.get(id)?.el.focus({ preventScroll: true }); }
  }

  #drawMarkerFor(pending) {
    const km = this.#kmove;
    if (!km) return;
    km.marker ??= (() => { const m = h('div', { class: 'dwb-insert', 'aria-hidden': 'true' }); this.el.append(m); return m; })();
    const planCab = this.#plan?.cabinets.find(c => c.slots.some(s => s.cabinet === pending.cabinet && !s.filler));
    const hostCab = planCab ? this.#cabs[this.#plan.cabinets.indexOf(planCab)] : null;
    if (!planCab || !hostCab) { km.marker.style.display = 'none'; return; }
    const mine = planCab.slots.filter(s => s.cabinet === pending.cabinet && s.deviceId);
    const rectOf = s => this.#units.get(s.deviceId).el.getBoundingClientRect();
    const at = mine.find(s => s.index === pending.boundary);
    const y = at ? rectOf(at).top : rectOf(mine[mine.length - 1]).bottom;
    const r = hostCab.scroll.getBoundingClientRect();
    km.marker.style.display = '';
    km.marker.style.left = `${r.left + 4}px`; km.marker.style.width = `${r.width - 8}px`;
    km.marker.style.top = `${Math.max(r.top, Math.min(r.bottom, y))}px`;
    if (at) this.#units.get(at.deviceId).el.scrollIntoView({ block: 'nearest' });
  }

  // ------------------------------------------------------------------ dialogs

  #dialog(title, build) {
    const dlg = h('dialog', { class: 'dwb-dialog', 'aria-label': title });
    const form = h('form', { method: 'dialog' }, h('h2', { text: title }));
    build(form, dlg);
    dlg.append(form);
    const opener = this.el.ownerDocument.activeElement;
    dlg.addEventListener('close', () => { dlg.remove(); if (opener?.isConnected) opener.focus({ preventScroll: true }); });
    this.el.append(dlg);
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
    return dlg;
  }

  #renameDialog(device) {
    this.#dialog(`Rename ${device.name}`, (form, dlg) => {
      const input = h('input', { type: 'text', value: device.name, maxlength: '64', 'aria-label': 'New name', required: '' });
      const msg = h('p', { role: 'alert', class: 'msg' });
      const ok = h('button', { type: 'submit', text: 'Rename', 'data-primary': '' }), cancel = h('button', { type: 'button', text: 'Cancel' });
      cancel.addEventListener('click', () => dlg.close());
      form.addEventListener('submit', e => {
        e.preventDefault();
        const result = this.#run({ type: 'rename', id: device.id, name: input.value });
        if (result?.ok === false) { msg.textContent = result.error?.message ?? 'That name is not allowed.'; return; }
        dlg.close();
      });
      form.append(input, msg, h('div', { class: 'row' }, cancel, ok));
      queueMicrotask(() => { input.focus(); input.select(); });
    });
  }

  #removeDialog(device) {
    const state = this.#opts.getState();
    let plan;
    try { plan = previewRemove(state, device.id); } catch { return; }
    const phrase = ref => portPhrase(state, ref);
    const info = describeRemoval(plan, phrase);
    this.#dialog(`Remove ${device.name}?`, (form, dlg) => {
      form.append(h('p', { text: info.summary }));
      if (info.lines.length) form.append(h('ul', {}, ...info.lines.map(l => h('li', { text: l }))));
      const cancel = h('button', { type: 'button', text: 'Cancel', autofocus: '' });
      const rm = h('button', { type: 'button', text: 'Remove', 'data-danger': '' });
      const keep = info.canReconnect ? h('button', { type: 'button', text: 'Remove and reconnect', 'data-primary': '' }) : null;
      cancel.addEventListener('click', () => dlg.close());
      rm.addEventListener('click', () => { dlg.close(); this.#run({ type: 'removeDevice', id: device.id }, { label: 'Remove device' }); this.announce(`${device.name} removed`); });
      keep?.addEventListener('click', () => { dlg.close(); this.#run({ type: 'removeDevice', id: device.id, closeGap: true }, { label: 'Remove device' }); this.announce(`${device.name} removed and cables reconnected`); });
      form.append(h('div', { class: 'row' }, cancel, rm, keep));
    });
  }
}

export { portOf };
