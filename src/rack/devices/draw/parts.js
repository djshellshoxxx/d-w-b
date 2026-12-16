// Shared building blocks for the rack device fronts: action routing, panel lifecycle wiring (params + live
// telemetry), knob scale numerals, key glyphs, openable screens, disabled keys, scroll rails and the
// "panel with composite controls" helpers. DOM + kit only, no app logic. MIT licence.
import { h, knob, fader, button, led, ladder, legend, segment, lcd, screen, jack, paramDef, formatValue } from '../../ui/kit.js';
import { panel } from '../../ui/panel.js';
import { sanitizeLive, sanitizeMeter } from '../live-contract.js';
import { ensureDeviceStyles } from './css.js';
import { EM_DASH } from './scene.js';

export { h, knob, fader, button, led, ladder, legend, segment, lcd, screen, jack, panel, paramDef, formatValue, EM_DASH, ensureDeviceStyles };

/** Action name every tool-representing screen emits. */
export const OPEN_ACTION = 'open';

/**
 * Deliver a device action as DOM events when the app gave no `ctx.action`: a bubbling `input` event with
 * `{action, value}` (the rack chassis forwards it to `onAction`) and a `dwb-device-action` event that also
 * carries the payload.
 * @param {HTMLElement|null} el any element inside the unit
 * @param {string} name
 * @param {object} [payload]
 */
export function emitAction(el, name, payload = {}) {
  if (!el || typeof el.dispatchEvent !== 'function') return;
  const value = Number.isFinite(payload?.value) ? payload.value : 1;
  el.dispatchEvent(new CustomEvent('input', { bubbles: true, detail: { action: name, value, norm: value, source: 'screen', payload } }));
  el.dispatchEvent(new CustomEvent('dwb-device-action', { bubbles: true, detail: { action: name, payload } }));
}

/**
 * The action emitter for a front: `ctx.action(name, payload)` when the app provided one, else DOM events
 * from the panel element (resolved late, once the panel exists).
 * @param {{action?:Function}} ctx
 * @param {()=>HTMLElement|null} getEl
 * @returns {(name:string, payload?:object)=>void}
 */
export function makeAction(ctx, getEl) {
  return (name, payload = {}) => {
    if (typeof ctx?.action === 'function') ctx.action(name, payload);
    else emitAction(getEl(), name, payload);
  };
}

/**
 * Per-device telemetry and meters from the live snapshot, sanitised. `t` is null when the app supplied
 * nothing for this device (the front then shows its honest no-data state).
 * @param {{telemetry?:object,meters?:object}|null|undefined} live
 * @param {string} id device id
 * @param {string} kind
 * @returns {{t:object|null, m:{peak?:number,rms?:number}|null}}
 */
export function readLive(live, id, kind) {
  const raw = live?.telemetry && Object.hasOwn(live.telemetry, id) ? live.telemetry[id] : undefined;
  const meter = live?.meters && Object.hasOwn(live.meters, id) ? live.meters[id] : undefined;
  return { t: raw === undefined || raw === null ? null : sanitizeLive(kind, raw), m: meter === undefined || meter === null ? null : sanitizeMeter(meter) };
}

/**
 * Wire a built panel to the chassis lifecycle: `dwbUpdate(device, live)` (state change) and
 * `dwbLive(live, id)` (every frame) both run `paint(device, t, m)` after the standard param sync.
 * @param {HTMLElement} el panel element from `panel()`
 * @param {object} device
 * @param {string} kind
 * @param {(device:object, t:object|null, m:object|null)=>void} paint
 * @param {()=>void} [dispose] extra cleanup
 */
export function wireLifecycle(el, device, kind, paint, dispose) {
  const base = el.dwbUpdate;
  let current = device;
  const run = live => { const { t, m } = readLive(live, current.id, kind); paint(current, t, m); };
  el.dwbUpdate = (next, live) => { if (next) current = next; base(current, undefined); run(live); };
  el.dwbLive = live => run(live);
  const destroy = el.dwb.destroy;
  el.dwb.destroy = () => { try { dispose?.(); } finally { destroy(); } };
  el.dataset.dev = kind;
}

/**
 * The items container of the n-th spec section (skipping the brand section).
 * @param {HTMLElement} el panel element
 * @param {number} index section index in the spec
 * @returns {HTMLElement}
 */
export function sectionItems(el, index) {
  const body = el.querySelector('.dwb-panel__body');
  const hasBrand = body.firstElementChild?.classList.contains('dwb-section--brand');
  return body.children[index + (hasBrand ? 1 : 0)].querySelector('.dwb-section__items');
}

/**
 * Register a composite control (built with the kit outside the spec) so `el.dwb.update` and `set` reach it.
 * @param {HTMLElement} el panel element
 * @param {string} param descriptor parameter id
 * @param {{set:Function}} control kit control
 */
export function register(el, param, control) { el.dwb.controls.set(param, control); }

/**
 * Build a param-bound kit control from a descriptor parameter definition.
 * @param {'knob'|'fader'|'button'} type
 * @param {object} descriptor kind descriptor
 * @param {string} param
 * @param {object} [o] kit options (label, size, style, cap, ...)
 * @param {object} [device] initial values from `device.params`
 * @returns {object} kit control
 */
export function control(type, descriptor, param, o = {}, device) {
  const def = descriptor.params[param];
  const value = device?.params && Number.isFinite(device.params[param]) ? device.params[param] : undefined;
  if (type === 'fader') return fader({ param, def, value, ...o });
  if (type === 'button') return button({ param, mode: 'toggle', on: (value ?? def.initial) >= 0.5, ...o });
  return knob({ param, def, value, ...o });
}

/**
 * Printed numerals / marks around a knob ("0 .. 10", "-12 +12", "SIN TRI SAW SQR"). Positions run along
 * the real 270 degree sweep. Decorative: hidden from assistive tech, the slider carries the value.
 * @param {{el:HTMLElement,control:HTMLElement}} knobCtl kit knob
 * @param {Array<{at:number,text:string}>} marks `at` 0..1 along the sweep
 * @param {{radius?:number, size?:'s'|'m'}} [o] radius as percent of the knob box (default 66)
 */
export function decorateKnob(knobCtl, marks, o = {}) {
  const r = o.radius ?? 66;
  const ring = h('span', { class: 'dwb-dev-ticks', 'aria-hidden': 'true', 'data-size': o.size ?? 'm' });
  for (const m of marks.slice(0, 16)) {
    const a = (-135 + 270 * Math.min(1, Math.max(0, m.at))) * Math.PI / 180;
    ring.append(h('i', { style: { '--x': `${(50 + r * Math.sin(a)).toFixed(2)}%`, '--y': `${(50 - r * Math.cos(a)).toFixed(2)}%` }, text: m.text }));
  }
  knobCtl.control.append(ring);
  knobCtl.el.classList.add('dwb-dev-decorated');
}

/** Evenly spaced numeral marks `0..n` for a 0..10 style scale. */
export const scaleMarks = (n = 10, every = 1) => Array.from({ length: Math.floor(n / every) + 1 }, (_, i) => ({ at: (i * every) / n, text: String(i * every) }));

/** Marks for a stepped selector knob (options evenly along the sweep). */
export const stepMarks = labels => labels.map((text, i) => ({ at: labels.length === 1 ? 0.5 : i / (labels.length - 1), text }));

const GLYPH = {
  play: 'M4 2.5 13 8 4 13.5z', pause: 'M4 2.5h3v11H4zM9 2.5h3v11H9z', stop: 'M3.5 3.5h9v9h-9z', rec: 'M8 2.5a5.5 5.5 0 1 0 .01 0z',
  rew: 'M7.5 3 2 8l5.5 5zM14 3 8.5 8 14 13z', ff: 'M2 3l5.5 5L2 13zM8.5 3 14 8l-5.5 5z',
  loop: 'M3 7V6a3 3 0 0 1 3-3h5V1l3.5 3.5L11 8V6H6a1 1 0 0 0-1 1v0zM13 9v1a3 3 0 0 1-3 3H5v2L1.5 11.5 5 8v2h5a1 1 0 0 0 1-1z',
  click: 'M8 1.5 12 14H4zM8 5.5 8 11M8 11l3-5', panic: 'M8 1.5 15 14H1zM7.2 6h1.6v4H7.2zM7.2 11h1.6v1.6H7.2z',
  undo: 'M6 3 2 7l4 4V8c3 0 5 .5 6 4 0-4-2-7-6-7z', redo: 'M10 3l4 4-4 4V8c-3 0-5 .5-6 4 0-4 2-7 6-7z',
  mic: 'M8 1.5a2.5 2.5 0 0 0-2.5 2.5v4a2.5 2.5 0 0 0 5 0V4A2.5 2.5 0 0 0 8 1.5zM3.5 7.5a4.5 4.5 0 0 0 9 0h-1.2a3.3 3.3 0 0 1-6.6 0zM7.4 12h1.2v2.5H7.4z'
};
/** Names accepted by {@link keyGlyph}. */
export const GLYPHS = Object.freeze(Object.keys(GLYPH));

/**
 * Print a pictogram on a key cap (play triangle, stop square, ...). Decorative; the key keeps its label.
 * @param {{control:HTMLElement}} keyCtl kit button
 * @param {string} name one of GLYPHS
 */
export function keyGlyph(keyCtl, name) {
  const d = GLYPH[name];
  if (!d) return;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('class', 'dwb-dev-glyph'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
  const p = document.createElementNS(NS, 'path'); p.setAttribute('d', d); svg.append(p);
  keyCtl.control.append(svg);
}

/**
 * Enable / disable a kit button. A disabled key ignores pointer and keyboard activation (capture guard)
 * and says so to assistive tech.
 * @param {{control:HTMLButtonElement}} keyCtl
 * @param {boolean} disabled
 * @param {string} [why] tooltip explaining why
 */
export function setKeyDisabled(keyCtl, disabled, why) {
  const c = keyCtl.control;
  if (!c.dataset.guard) {
    c.dataset.guard = '1';
    for (const type of ['pointerdown', 'click', 'keydown', 'keyup']) c.addEventListener(type, e => { if (c.dataset.disabled === '1') { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
  }
  c.dataset.disabled = disabled ? '1' : '0';
  c.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  if (why) c.title = why; else c.removeAttribute('title');
}

/**
 * Make a screen's glass an "open the live close-up" button: click, Enter and Space emit `open`
 * with `{tool}`. Hardware knobs and keys around the screen keep working.
 * @param {{slot:HTMLElement,el:HTMLElement}} scr kit screen
 * @param {(name:string,payload?:object)=>void} act action emitter from {@link makeAction}
 * @param {string} tool tool id from the descriptor
 * @param {string} label accessible name, e.g. "Piano Roll screen"
 */
export function openableScreen(scr, act, tool, label) {
  const slot = scr.slot;
  slot.setAttribute('role', 'button');
  slot.tabIndex = 0;
  slot.setAttribute('aria-label', `${label}: open close-up`);
  slot.dataset.open = tool;
  const go = () => act(OPEN_ACTION, { tool });
  slot.addEventListener('click', go);
  slot.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); go(); } });
}

/**
 * Forward kit control `input` events that have no descriptor param (tool-local settings such as snap)
 * to an action.
 * @param {{control:HTMLElement}} ctl
 * @param {(value:number)=>void} fn
 */
export function onInput(ctl, fn) { ctl.control.addEventListener('input', e => { e.stopPropagation(); fn(e.detail.value); }); }

/**
 * Horizontal scroll rail for repeated strips. Fits without scrolling in rack mode; scrolls inside the
 * unit in compact mode. Focusable and labelled so keyboard users can scroll it.
 * @param {HTMLElement[]} children
 * @param {string} label
 * @returns {HTMLElement}
 */
export function rail(children, label) {
  return h('div', { class: 'dwb-dev-rail', role: 'group', tabindex: '0', 'aria-label': label }, ...children);
}

/**
 * Row of indicator LEDs with printed numbers under each.
 * @param {number} n
 * @param {{color?:string,size?:number,columns?:number,names?:string[],marks?:string[]}} [o] `names` = accessible names, `marks` = printed text
 * @returns {{el:HTMLElement,leds:object[],set:(i:number,on:boolean,title?:string)=>void}}
 */
export function ledRow(n, o = {}) {
  const leds = [];
  const cells = [];
  for (let i = 0; i < n; i++) {
    const l = led({ color: o.color ?? 'green', size: o.size ?? 2.8, on: false, label: o.names?.[i] ?? `${i + 1}` });
    leds.push(l);
    cells.push(h('span', { class: 'dwb-dev-ledcell' }, l.el, h('i', { 'aria-hidden': 'true', text: o.marks?.[i] ?? String(i + 1) })));
  }
  const el = h('div', { class: 'dwb-dev-ledrow', style: { '--cols': o.columns ?? n } }, ...cells);
  return { el, leds, set(i, on, title) { const l = leds[i]; if (!l) return; l.set(on); if (title !== undefined) cells[i].title = title; } };
}

/**
 * Small status chip (text + dot) with a data-state attribute for styling.
 * @param {string} text initial text
 * @returns {{el:HTMLElement,set:(text:string,state?:string)=>void}}
 */
export function chip(text = '') {
  const label = h('span', { text });
  const el = h('span', { class: 'dwb-dev-chip', 'data-state': 'off', role: 'status' }, h('i', { 'aria-hidden': 'true' }), label);
  return { el, set(next, state = 'off') { if (label.textContent !== next) label.textContent = next; if (el.dataset.state !== state) el.dataset.state = state; } };
}

/**
 * Link / engine status label and lamp state for a tool unit, per the PLUGIN_CRT_SPEC state table:
 * connected and active glows green with its label; connecting / suspended are amber; disconnected,
 * standalone and unknown stay dark.
 * @param {object|null} t sanitised telemetry (`link`, `engine`, `status`)
 * @returns {{text:string,state:'on'|'warn'|'off'}}
 */
export function linkStatus(t) {
  const link = t?.link, status = t?.status;
  if (!t || (link === undefined && status === undefined && t.engine === undefined)) return { text: `${EM_DASH} no link data`, state: 'off' };
  if (link === 'connecting') return { text: 'Connecting', state: 'warn' };
  if (link === 'disconnected') return { text: 'Disconnected', state: 'off' };
  if (link === 'standalone') return { text: 'Standalone', state: 'off' };
  if (t.engine === 'suspended' || status === 'suspended') return { text: 'Connected, suspended', state: link === 'connected' ? 'warn' : 'off' };
  if (link === 'connected') return { text: `Connected, ${status ?? 'ready'}`, state: 'on' };
  return { text: status ?? EM_DASH, state: 'off' };
}

/**
 * Key whose lamp shows real state (not the press): momentary key with its own LED above and a printed
 * legend below. `setLamp(on)` is the only thing that lights it.
 * @param {{label:string,action?:string,param?:string,glyph?:string,lamp?:string|null,key?:string,w?:number,h?:number,legend?:'below'|'above'|'cap'}} o
 * @returns {{el:HTMLElement,btn:object,lamp:object|null,setLamp:(on:boolean)=>void}}
 */
export function stateKey(o) {
  const btn = button({ action: o.action, param: o.param, label: o.label, mode: 'momentary', key: o.key ?? 'black', w: o.w ?? 11, h: o.h ?? 7, legend: 'cap' });
  const text = btn.control.querySelector('.dwb-btn__text');
  text?.remove();
  if (o.glyph) keyGlyph(btn, o.glyph);
  const lamp = o.lamp ? led({ color: o.lamp, size: 2.8, on: false }) : null;
  const el = h('div', { class: 'dwb-cell', 'data-type': 'button', 'data-led': lamp ? '1' : undefined }, lamp?.el ?? null, btn.control, o.legend === 'cap' ? null : legend(o.label));
  return { el, btn, lamp, setLamp(on) { lamp?.set(on); } };
}

/**
 * Tint the panel surface beyond the stock finishes (inline custom properties on the panel element).
 * @param {HTMLElement} el
 * @param {{top?:string,bottom?:string,ear?:string,ear2?:string,ink?:string,inkRgb?:string}} c
 */
export function tintPanel(el, c) {
  const set = (k, v) => { if (v) el.style.setProperty(k, v); };
  set('--p1', c.top); set('--p2', c.bottom); set('--ear1', c.ear); set('--ear2', c.ear2); set('--ink', c.ink); set('--ink-rgb', c.inkRgb);
}

/**
 * Wrap an element in a darker inset sub-panel (e.g. the black control field on a champagne unit).
 * @param {HTMLElement} sectionEl a `.dwb-section__items` container or any element
 * @returns {HTMLElement}
 */
export function subpanel(sectionEl) {
  const section = sectionEl.closest('.dwb-section') ?? sectionEl;
  section.classList.add('dwb-dev-sub');
  return section;
}

/**
 * Build the VFD / LCD style readout block used by the Bridge and Recorder screens.
 * @param {Array<{key:string,cls?:string,text?:string}>} rows
 * @returns {{el:HTMLElement,set:(key:string,text:string)=>void,node:(key:string)=>HTMLElement|undefined}}
 */
export function readout(rows) {
  const nodes = new Map();
  const el = h('div', { class: 'dwb-dev-readout' });
  for (const r of rows) { const n = h('span', { class: `dwb-dev-r ${r.cls ?? ''}`.trim(), 'data-k': r.key, text: r.text ?? '' }); nodes.set(r.key, n); el.append(n); }
  return { el, set(key, text) { const n = nodes.get(key); if (n && n.textContent !== text) n.textContent = text; }, node: key => nodes.get(key) };
}

/**
 * Swap the face of a built panel for another's (used when a lazily loaded front replaces the generic one).
 * Keeps the target's ears (the chassis decorates them) and re-points the lifecycle hooks.
 * @param {HTMLElement} target current `.dwb-panel`
 * @param {HTMLElement} source new `.dwb-panel`
 */
export function swapFace(target, source) {
  const face = source.querySelector(':scope > .dwb-panel__face');
  const old = target.querySelector(':scope > .dwb-panel__face');
  if (!face || !old) return;
  old.replaceWith(face);
  for (const a of ['data-finish', 'data-units', 'aria-label', 'data-dev']) { const v = source.getAttribute(a); if (v !== null) target.setAttribute(a, v); }
  target.setAttribute('style', source.getAttribute('style') ?? '');
  target.dwb = source.dwb; target.dwbUpdate = source.dwbUpdate; target.dwbLive = source.dwbLive;
}

export { panel as buildPanel };
