// Rack UI kit: declarative hardware component factories (knob, fader, button, led, lcd, segment,
// ladder meter, screen, jack, screw, ear, handle, vents, legend, nameplate, caption). Every size is
// authored in millimetres and resolved by CSS against the cabinet scale `--mm`, so one variable
// scales the whole panel exactly. Components return `{el, set(), get(), destroy()}` and emit
// bubbling `input`/`change` CustomEvents `{param, value, norm}`. DOM+SVG only, zero dependencies. MIT licence.
import {
  paramDef, valueToNorm, normToValue, formatValue, parseValue, dragNorm, keyNorm, wheelNorm, nudgeValue, jackShape, PORT_STYLE
} from './model.js';
import { setAttr, setProp, setStyle, setText } from './dom.js';

export { paramDef, valueToNorm, normToValue, formatValue, parseValue };
export { panel, rearPanel, blankPanel, placeholderPanel } from './panel.js';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function apply(node, attrs) {
  if (!attrs) return node;
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.setAttribute('class', value);
    else if (key === 'style' && typeof value === 'object') for (const [p, v] of Object.entries(value)) { if (v !== undefined && v !== null && v !== false) node.style.setProperty(p, String(v)); }
    else if (key === 'text') node.textContent = String(value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  return node;
}

/**
 * Create an HTML element. Children may be nodes or strings (strings become text nodes, never markup).
 * @param {string} tag
 * @param {object} [attrs] `class`, `style` (object; custom properties allowed), `text`, any attribute
 * @param {...(Node|string|null)} kids
 * @returns {HTMLElement}
 */
export function h(tag, attrs, ...kids) {
  const node = apply(document.createElementNS(HTML_NS, tag), attrs);
  for (const kid of kids) if (kid !== null && kid !== undefined) node.append(kid);
  return node;
}

/**
 * Create an SVG element (same attribute rules as {@link h}).
 * @param {string} tag
 * @param {object} [attrs]
 * @param {...Node} kids
 * @returns {SVGElement}
 */
export function s(tag, attrs, ...kids) {
  const node = apply(document.createElementNS(SVG_NS, tag), attrs);
  for (const kid of kids) if (kid) node.append(kid);
  return node;
}

const use = (id, attrs) => s('use', { href: `#${id}`, ...attrs });

// ------------------------------------------------------------------ shared SVG defs

const scalePath = () => {
  const pt = (a, r) => `${(r * Math.sin(a * Math.PI / 180)).toFixed(2)} ${(-r * Math.cos(a * Math.PI / 180)).toFixed(2)}`;
  let major = '', minor = '';
  for (let i = 0; i <= 10; i++) { const a = -135 + i * 27; major += `M${pt(a, 39)}L${pt(a, 48)}`; if (i < 10) minor += `M${pt(a + 13.5, 43)}L${pt(a + 13.5, 48)}`; }
  return { major, minor };
};

const hexNut = r => Array.from({ length: 6 }, (_, i) => `${(r * Math.cos(i * Math.PI / 3 + Math.PI / 6) + 50).toFixed(1)},${(r * Math.sin(i * Math.PI / 3 + Math.PI / 6) + 50).toFixed(1)}`).join(' ');

const DEFS = () => {
  const { major, minor } = scalePath();
  return `<svg xmlns="${SVG_NS}" class="dwb-defs" width="0" height="0" aria-hidden="true" focusable="false" style="position:absolute;width:0;height:0;overflow:hidden">
<defs>
<linearGradient id="dwb-g-nut" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f4f5f7"/><stop offset=".45" stop-color="#9ea3ab"/><stop offset=".55" stop-color="#d9dce1"/><stop offset="1" stop-color="#5d6168"/></linearGradient>
<linearGradient id="dwb-g-rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6b7078"/><stop offset=".5" stop-color="#2c2f34"/><stop offset="1" stop-color="#a3a8b0"/></linearGradient>
<radialGradient id="dwb-g-bore" cx=".42" cy=".38" r=".7"><stop offset="0" stop-color="#2b2d31"/><stop offset=".55" stop-color="#0b0c0e"/><stop offset="1" stop-color="#000"/></radialGradient>
<radialGradient id="dwb-g-metal" cx=".35" cy=".3" r=".9"><stop offset="0" stop-color="#fff"/><stop offset=".5" stop-color="#b5b9c0"/><stop offset="1" stop-color="#6a6e75"/></radialGradient>
</defs>
<symbol id="dwb-scale" viewBox="-50 -50 100 100"><path d="${minor}" fill="none" stroke="currentColor" stroke-width=".9" vector-effect="non-scaling-stroke" opacity=".7"/><path d="${major}" fill="none" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke"/></symbol>
<symbol id="dwb-jk-trs" viewBox="0 0 100 100"><polygon points="${hexNut(48)}" fill="url(#dwb-g-nut)" stroke="#2a2c30" stroke-width="1.2"/><circle cx="50" cy="50" r="33" fill="url(#dwb-g-rim)"/><circle cx="50" cy="50" r="27" fill="url(#dwb-g-metal)"/><circle cx="50" cy="50" r="21" fill="url(#dwb-g-bore)"/><circle cx="50" cy="50" r="9" fill="#17181b" stroke="#888d95" stroke-width="2.5"/></symbol>
<symbol id="dwb-jk-mini" viewBox="0 0 100 100"><circle cx="50" cy="50" r="46" fill="url(#dwb-g-nut)" stroke="#2a2c30" stroke-width="1.5"/><circle cx="50" cy="50" r="34" fill="var(--jack-ring,#e6b422)" opacity=".9"/><circle cx="50" cy="50" r="27" fill="url(#dwb-g-bore)"/><circle cx="50" cy="50" r="10" fill="#202226" stroke="#9aa0a8" stroke-width="3"/></symbol>
<symbol id="dwb-jk-xlr" viewBox="0 0 100 100"><circle cx="50" cy="50" r="48" fill="url(#dwb-g-nut)" stroke="#23252a" stroke-width="1.5"/><circle cx="50" cy="50" r="40" fill="url(#dwb-g-rim)"/><circle cx="50" cy="50" r="35" fill="url(#dwb-g-bore)"/><circle cx="50" cy="34" r="6" fill="#b9bec6"/><circle cx="34" cy="60" r="6" fill="#b9bec6"/><circle cx="66" cy="60" r="6" fill="#b9bec6"/><rect x="45" y="6" width="10" height="9" rx="2" fill="#0b0c0e" stroke="#8e939b" stroke-width="1.5"/></symbol>
<symbol id="dwb-jk-din5" viewBox="0 0 100 100"><circle cx="50" cy="50" r="48" fill="url(#dwb-g-nut)" stroke="#23252a" stroke-width="1.5"/><circle cx="50" cy="50" r="40" fill="url(#dwb-g-rim)"/><circle cx="50" cy="50" r="35" fill="url(#dwb-g-bore)"/><path d="M50 12v8" stroke="#9aa0a8" stroke-width="5" stroke-linecap="round"/><circle cx="20" cy="52" r="4.2" fill="#c7ccd3"/><circle cx="29" cy="31" r="4.2" fill="#c7ccd3"/><circle cx="50" cy="25" r="4.2" fill="#c7ccd3"/><circle cx="71" cy="31" r="4.2" fill="#c7ccd3"/><circle cx="80" cy="52" r="4.2" fill="#c7ccd3"/></symbol>
<symbol id="dwb-jk-rca" viewBox="0 0 100 100"><circle cx="50" cy="50" r="48" fill="url(#dwb-g-nut)" stroke="#23252a" stroke-width="1.5"/><circle cx="50" cy="50" r="36" fill="url(#dwb-g-bore)"/><circle cx="50" cy="50" r="22" fill="none" stroke="#b8bdc5" stroke-width="5"/><circle cx="50" cy="50" r="9" fill="#d9a441"/></symbol>
<symbol id="dwb-jk-bnc" viewBox="0 0 100 100"><circle cx="50" cy="50" r="48" fill="url(#dwb-g-nut)" stroke="#23252a" stroke-width="1.5"/><circle cx="50" cy="50" r="34" fill="url(#dwb-g-rim)"/><circle cx="50" cy="50" r="27" fill="url(#dwb-g-bore)"/><circle cx="50" cy="50" r="8" fill="#d9a441"/><rect x="2" y="44" width="12" height="12" rx="3" fill="#8a8f97"/><rect x="86" y="44" width="12" height="12" rx="3" fill="#8a8f97"/></symbol>
<symbol id="dwb-jk-rj" viewBox="0 0 100 100"><rect x="6" y="18" width="88" height="64" rx="8" fill="url(#dwb-g-nut)" stroke="#23252a" stroke-width="1.5"/><rect x="14" y="26" width="72" height="48" rx="4" fill="url(#dwb-g-bore)"/><path d="M24 48h52M24 56h52M24 64h52" stroke="#c7ccd3" stroke-width="3" stroke-dasharray="3 3"/><rect x="40" y="19" width="20" height="7" fill="#0b0c0e"/></symbol>
<symbol id="dwb-jk-iec" viewBox="0 0 100 70"><path d="M6 6h88v34l-14 24H20L6 40Z" fill="#111214" stroke="#5a5e66" stroke-width="3"/><path d="M14 12h72v26l-10 18H24L14 38Z" fill="#050506"/><rect x="26" y="22" width="9" height="20" rx="2" fill="#b9bec6"/><rect x="65" y="22" width="9" height="20" rx="2" fill="#b9bec6"/><rect x="45.5" y="32" width="9" height="18" rx="2" fill="#b9bec6"/></symbol>
<symbol id="dwb-i-flip" viewBox="0 0 24 24"><path d="M4 9h13l-3-3M20 15H7l3 3" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></symbol>
<symbol id="dwb-i-power" viewBox="0 0 24 24"><path d="M12 3v8M7 6.5a7 7 0 1 0 10 0" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></symbol>
<symbol id="dwb-i-grip" viewBox="0 0 24 24"><g fill="currentColor"><circle cx="9" cy="6" r="1.7"/><circle cx="15" cy="6" r="1.7"/><circle cx="9" cy="12" r="1.7"/><circle cx="15" cy="12" r="1.7"/><circle cx="9" cy="18" r="1.7"/><circle cx="15" cy="18" r="1.7"/></g></symbol>
<symbol id="dwb-i-menu" viewBox="0 0 24 24"><g fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></g></symbol>
<symbol id="dwb-i-cable" viewBox="0 0 24 24"><path d="M3 6c0 10 8 10 9 10s9 0 9-10" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><circle cx="3" cy="5" r="2" fill="currentColor"/><circle cx="21" cy="5" r="2" fill="currentColor"/></symbol>
<symbol id="dwb-i-close" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></symbol>
<symbol id="dwb-i-pop" viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></symbol>
</svg>`;
};

/**
 * Insert the shared SVG `<defs>`/`<symbol>` block (gradients, jack shapes, icons) once per document.
 * Components call this themselves; call it explicitly only when rendering into a detached document.
 * @param {Document} [doc]
 */
export function ensureDefs(doc = document) {
  if (doc.getElementById('dwb-defs')) return;
  const tpl = doc.createElement('template');
  tpl.innerHTML = DEFS();
  const svg = tpl.content.firstElementChild;
  svg.id = 'dwb-defs';
  doc.body.prepend(svg);
}

/**
 * Small inline icon from the shared symbols (`flip`, `power`, `grip`, `menu`, `cable`, `close`, `pop`).
 * @param {string} name
 * @returns {SVGElement}
 */
export function icon(name) {
  ensureDefs();
  return s('svg', { class: 'dwb-icon', viewBox: name === 'iec' ? '0 0 100 70' : '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' }, use(`dwb-i-${name}`));
}

// ------------------------------------------------------------------ common plumbing

function emitter(el) {
  const fire = (type, detail) => el.dispatchEvent(new CustomEvent(type, { bubbles: true, detail }));
  const on = (type, fn) => { el.addEventListener(type, fn); return () => el.removeEventListener(type, fn); };
  return { fire, on };
}

const uid = (() => { let n = 0; return prefix => `${prefix}${++n}`; })();

/**
 * Silkscreen legend text (uppercase, condensed).
 * @param {string} text
 * @param {{size?:'s'|'m'|'l', tone?:'ink'|'accent'}} [o]
 * @returns {HTMLElement}
 */
export function legend(text, o = {}) { return h('span', { class: 'dwb-legend', 'data-size': o.size ?? 'm', 'data-tone': o.tone, text }); }

/**
 * Section caption with silkscreen rules either side.
 * @param {string} text
 * @returns {HTMLElement}
 */
export function caption(text) { return h('div', { class: 'dwb-caption' }, h('span', { text })); }

/**
 * Engraved name plate.
 * @param {string} text
 * @param {string} [sub] smaller second line (model)
 * @returns {HTMLElement}
 */
export function nameplate(text, sub) {
  return h('div', { class: 'dwb-nameplate' }, h('strong', { text }), sub ? h('small', { text: sub }) : null);
}

/**
 * Screw head with optional black cup washer and a fixed per-instance slot angle.
 * @param {{rot?:number, washer?:boolean, size?:number}} [o] size in mm (default 9)
 * @returns {HTMLElement}
 */
export function screw(o = {}) {
  return h('span', { class: 'dwb-screw', 'data-washer': o.washer === false ? 'no' : 'yes', 'aria-hidden': 'true', style: { '--rot': `${o.rot ?? (uid('s').length * 37) % 180}deg`, '--sz': o.size ?? 9 } });
}

/**
 * Rack ear (mounting flange) with oval slotted holes and cup-washer screws. Controls (flip button,
 * handle) are appended by the chassis.
 * @param {'left'|'right'} side
 * @param {{u?:number, screws?:boolean}} [o]
 * @returns {HTMLElement}
 */
export function ear(side, o = {}) {
  const el = h('div', { class: 'dwb-ear', 'data-side': side });
  if (o.screws !== false) for (const pos of ['top', 'bottom']) {
    el.append(h('span', { class: 'dwb-hole', 'data-pos': pos, 'aria-hidden': 'true' }, screw({ rot: pos === 'top' ? 28 : 112 })));
  }
  return el;
}

/**
 * Chrome rack handle (from 2U up).
 * @returns {HTMLElement}
 */
export function handle() { return h('div', { class: 'dwb-handle', 'aria-hidden': 'true' }, h('i'), h('i'), h('b')); }

/**
 * Vent grille (slots).
 * @param {{w?:number,h?:number}} [o] mm
 * @returns {HTMLElement}
 */
export function vents(o = {}) { return h('div', { class: 'dwb-vents', 'aria-hidden': 'true', style: { '--w': o.w ?? 40, '--h': o.h ?? 8 } }); }

// ------------------------------------------------------------------ LED

/**
 * Indicator lamp.
 * @param {{color?:string,on?:boolean,size?:number,label?:string}} [o] size in mm
 * @returns {{el:HTMLElement,set:(on:boolean|number)=>void,get:()=>boolean,destroy:()=>void}}
 */
export function led(o = {}) {
  let on = o.on === true;
  const el = h('span', { class: 'dwb-led', 'data-color': o.color ?? 'red', 'data-on': on ? '1' : '0', style: { '--sz': o.size ?? 3.2 }, role: o.label ? 'img' : undefined, 'aria-label': o.label ? `${o.label}: ${on ? 'on' : 'off'}` : undefined, 'aria-hidden': o.label ? undefined : 'true' });
  return {
    el,
    set(v) { on = v === true || (typeof v === 'number' && v > 0); setProp(el.dataset, 'on', on ? '1' : '0'); if (o.label) setAttr(el, 'aria-label', `${o.label}: ${on ? 'on' : 'off'}`); },
    get: () => on,
    destroy() {}
  };
}

// ------------------------------------------------------------------ disabled controls

/** Keys a kit control acts on. Others (Tab, page shortcuts) pass through a disabled control. */
const CONTROL_KEYS = new Set([' ', 'Enter', 'F2', 'Delete', 'Backspace', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End']);
const GUARDED = new WeakSet();

/**
 * Enable / disable a kit knob, fader or key. A disabled control stays focusable so it can explain itself, but
 * ignores pointer, wheel, key and double-click input and tells assistive tech.
 * @param {{control:HTMLElement}} ctl
 * @param {boolean} disabled
 * @param {string} [why] tooltip explaining why
 */
export function setControlDisabled(ctl, disabled, why) {
  const c = ctl.control;
  if (!GUARDED.has(c)) {
    GUARDED.add(c);
    const off = () => c.dataset.disabled === '1';
    for (const type of ['pointerdown', 'click', 'dblclick']) c.addEventListener(type, e => { if (off()) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
    // Not cancelled: the page may still scroll.
    c.addEventListener('wheel', e => { if (off()) e.stopImmediatePropagation(); }, { capture: true, passive: true });
    for (const type of ['keydown', 'keyup']) c.addEventListener(type, e => {
      if (!off() || !CONTROL_KEYS.has(e.key)) return;
      e.stopImmediatePropagation();
      if (e.key === 'Enter' || e.key === ' ') e.preventDefault(); // a button would turn these into a click
    }, true);
  }
  setProp(c.dataset, 'disabled', disabled ? '1' : '0');
  setAttr(c, 'aria-disabled', disabled ? 'true' : 'false');
  if (why) setProp(c, 'title', why); else if (c.title) c.removeAttribute('title');
}

// ------------------------------------------------------------------ knob

/**
 * Knob with value ring. Pointer-capture vertical drag (Shift = fine), wheel, arrows / PageUp / PageDown /
 * Home / End, double-click or Enter for typed entry, Delete resets. `role=slider`, 24 px hit area on
 * fine pointers and 44 px on coarse pointers/compact panels even when drawn small.
 * @param {{param?:string,label?:string,size?:number,style?:'skirt'|'pointer'|'chicken'|'encoder'|'rubber',cap?:string,
 *   ring?:boolean,value?:number,min?:number,max?:number,step?:number,initial?:number,unit?:string,curve?:string,options?:string[],
 *   def?:object,labelPos?:'above'|'below',format?:(v:number)=>string}} [opts]
 * @returns {{el:HTMLElement,control:HTMLElement,param:string,kind:'knob',set:(v:number,o?:{silent?:boolean})=>void,get:()=>number,on:Function,destroy:()=>void}}
 */
export function knob(opts = {}) {
  ensureDefs();
  const def = paramDef({ ...(opts.def ?? {}), min: opts.min ?? opts.def?.min, max: opts.max ?? opts.def?.max, step: opts.step ?? opts.def?.step, initial: opts.initial ?? opts.def?.initial, unit: opts.unit ?? opts.def?.unit, curve: opts.curve ?? opts.def?.curve, options: opts.options ?? opts.def?.options });
  const style = opts.style ?? 'skirt';
  const d = opts.size ?? 12;
  const ring = opts.ring === false || style === 'encoder' ? 0 : 9;
  const label = opts.label ?? opts.param ?? 'Value';
  let value = clamp(Number.isFinite(opts.value) ? opts.value : def.initial, def.min, def.max);
  const fmt = opts.format ?? (v => formatValue(v, def));
  const ac = new AbortController();
  const { signal } = ac;

  const track = s('circle', { class: 'track', r: 34, pathLength: 100, 'stroke-dasharray': '75 100', transform: 'rotate(135)' });
  const arc = s('circle', { class: 'arc', r: 34, pathLength: 100, 'stroke-dasharray': '0 100', transform: 'rotate(135)' });
  const scale = ring ? s('svg', { class: 'dwb-knob__scale', viewBox: '-50 -50 100 100', 'aria-hidden': 'true', focusable: 'false' }, use('dwb-scale', { x: -50, y: -50, width: 100, height: 100 }), track, arc) : null;
  const readout = h('span', { class: 'dwb-readout', 'aria-hidden': 'true' });
  const ptr = h('i', { class: 'dwb-knob__ptr' });
  const control = h('div', {
    class: 'dwb-knob', role: 'slider', tabindex: '0', 'data-style': style, 'data-cap': opts.cap ?? 'black', 'data-param': opts.param,
    'aria-label': label, 'aria-valuemin': def.min, 'aria-valuemax': def.max, style: { '--d': d, '--ring': ring }
  },
  h('span', { class: 'dwb-hit' }), scale, h('span', { class: 'dwb-knob__well' }), h('span', { class: 'dwb-knob__skirt' }), h('span', { class: 'dwb-knob__cap' }, ptr), readout);
  const cell = h('div', { class: 'dwb-cell', 'data-type': 'knob', 'data-label-pos': opts.labelPos ?? 'below' }, control, label && opts.label ? legend(opts.label) : null);
  const bus = emitter(control);
  let acc = 0;

  const paint = () => {
    const norm = valueToNorm(value, def);
    const angle = style === 'encoder' ? acc % 360 : -135 + 270 * norm;
    control.style.setProperty('--a', `${angle.toFixed(2)}deg`);
    control.style.setProperty('--n', norm.toFixed(4));
    control.setAttribute('aria-valuenow', String(value));
    control.setAttribute('aria-valuetext', fmt(value));
    readout.textContent = fmt(value);
    if (scale) arc.setAttribute('stroke-dasharray', `${(norm * 75).toFixed(2)} 100`);
  };

  const commit = (next, source = 'user') => {
    const v = clamp(next, def.min, def.max);
    if (v === value) return;
    if (style === 'encoder') acc += (v - value) / (def.max - def.min) * 1440;
    value = v;
    paint();
    bus.fire('input', { param: opts.param, value, norm: valueToNorm(value, def), source });
  };
  const commitNorm = norm => commit(normToValue(norm, def));

  let drag = null, longPress = 0, entry = null;
  const endDrag = (e, cancelled) => {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    clearTimeout(longPress);
    if (control.hasPointerCapture?.(drag.id)) control.releasePointerCapture(drag.id);
    const moved = drag.moved;
    drag = null;
    delete control.dataset.active;
    if (moved && !cancelled) bus.fire('change', { param: opts.param, value });
  };
  control.addEventListener('pointerdown', e => {
    if (entry || (e.pointerType === 'mouse' && e.button !== 0)) return;
    control.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, startY: e.clientY, startNorm: valueToNorm(value, def), shift: e.shiftKey, coarse: e.pointerType === 'touch', moved: false, x: e.clientX, y: e.clientY };
    control.dataset.active = '1';
    control.focus({ preventScroll: true });
    if (e.pointerType === 'touch') longPress = setTimeout(() => { if (drag && !drag.moved) { endDrag(null, true); openEntry(); } }, 450);
    e.preventDefault();
  }, { signal });
  control.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 3) { drag.moved = true; clearTimeout(longPress); }
    if (e.shiftKey !== drag.shift) { drag.shift = e.shiftKey; drag.startY = e.clientY; drag.startNorm = valueToNorm(value, def); }
    if (drag.moved) commitNorm(dragNorm({ startNorm: drag.startNorm, startY: drag.startY, y: e.clientY, shift: drag.shift, coarse: drag.coarse }));
  }, { signal });
  control.addEventListener('pointerup', e => endDrag(e, false), { signal });
  control.addEventListener('pointercancel', e => endDrag(e, true), { signal });
  control.addEventListener('lostpointercapture', e => endDrag(e, false), { signal });
  control.addEventListener('wheel', e => {
    if (e.deltaY === 0) return;
    e.preventDefault();
    commit(nudgeValue(value, wheelNorm({ norm: valueToNorm(value, def), deltaY: e.deltaY, def, fine: e.shiftKey || e.ctrlKey }), def));
    bus.fire('change', { param: opts.param, value });
  }, { passive: false, signal });
  control.addEventListener('keydown', e => {
    if (entry) return;
    if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); openEntry(); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); commit(def.initial); bus.fire('change', { param: opts.param, value }); return; }
    const next = keyNorm(e.key, { norm: valueToNorm(value, def), def, shift: e.shiftKey });
    if (next === null || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    commit(nudgeValue(value, next, def));
    bus.fire('change', { param: opts.param, value });
  }, { signal });
  control.addEventListener('dblclick', e => { e.preventDefault(); openEntry(); }, { signal });
  control.addEventListener('focus', () => { control.dataset.focus = '1'; }, { signal });
  control.addEventListener('blur', () => { delete control.dataset.focus; }, { signal });

  function openEntry() {
    if (entry) return;
    entry = h('input', { class: 'dwb-knob__entry', type: 'text', inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', 'aria-label': `${label}, type a value${def.unit ? ` in${def.unit}` : ''}`, value: fmt(value), maxlength: '16' });
    control.append(entry);
    entry.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); closeEntry(true); }
      else if (e.key === 'Escape') { e.preventDefault(); closeEntry(false); }
    });
    entry.addEventListener('input', e => e.stopPropagation());
    entry.addEventListener('pointerdown', e => e.stopPropagation());
    entry.addEventListener('blur', () => closeEntry(true, !document.hasFocus())); // left for another control, not for another window
    entry.focus();
    entry.select();
  }
  function closeEntry(accept, refocus = true) {
    if (!entry) return;
    const box = entry;
    entry = null;
    const parsed = accept ? parseValue(box.value, def) : null;
    box.remove();
    if (parsed !== null) { commit(parsed); bus.fire('change', { param: opts.param, value }); }
    if (refocus) control.focus({ preventScroll: true });
  }

  paint();
  return {
    el: cell, control, param: opts.param ?? '', kind: 'knob', on: bus.on,
    set(v, o = {}) { if (!Number.isFinite(v)) return; const before = value; value = clamp(v, def.min, def.max); if (value !== before) { if (style === 'encoder') acc += (value - before) / (def.max - def.min) * 1440; paint(); } if (o.silent === false) bus.fire('input', { param: opts.param, value, norm: valueToNorm(value, def), source: 'api' }); },
    get: () => value,
    destroy() { ac.abort(); clearTimeout(longPress); }
  };
}

// ------------------------------------------------------------------ fader

/**
 * Slide fader with slot, printed scale and grip cap. Same keys/wheel as the knob; pointer maps the
 * pointer position to the value (grab offset kept when dragging the cap).
 * @param {{param?:string,label?:string,throw?:number,horizontal?:boolean,cap?:string,value?:number,min?:number,max?:number,step?:number,initial?:number,unit?:string,curve?:string,options?:string[],def?:object,format?:(v:number)=>string}} [opts] `throw` in mm
 * @returns {{el:HTMLElement,control:HTMLElement,param:string,kind:'fader',set:Function,get:()=>number,on:Function,destroy:()=>void}}
 */
export function fader(opts = {}) {
  const def = paramDef({ ...(opts.def ?? {}), min: opts.min ?? opts.def?.min, max: opts.max ?? opts.def?.max, step: opts.step ?? opts.def?.step, initial: opts.initial ?? opts.def?.initial, unit: opts.unit ?? opts.def?.unit, curve: opts.curve ?? opts.def?.curve, options: opts.options ?? opts.def?.options });
  const horizontal = opts.horizontal === true;
  const label = opts.label ?? opts.param ?? 'Level';
  const fmt = opts.format ?? (v => formatValue(v, def));
  let value = clamp(Number.isFinite(opts.value) ? opts.value : def.initial, def.min, def.max);
  const ac = new AbortController();
  const { signal } = ac;
  const capEl = h('span', { class: 'dwb-fader__cap' }, h('i'));
  const slot = h('span', { class: 'dwb-fader__slot' });
  const readout = h('span', { class: 'dwb-readout', 'aria-hidden': 'true' });
  const control = h('div', {
    class: 'dwb-fader', role: 'slider', tabindex: '0', 'data-orient': horizontal ? 'h' : 'v', 'data-cap': opts.cap ?? 'white', 'data-param': opts.param,
    'aria-label': label, 'aria-orientation': horizontal ? 'horizontal' : 'vertical', 'aria-valuemin': def.min, 'aria-valuemax': def.max, style: { '--throw': opts.throw ?? 40 }
  }, h('span', { class: 'dwb-hit' }), h('span', { class: 'dwb-fader__scale' }), slot, capEl, readout);
  const cell = h('div', { class: 'dwb-cell', 'data-type': 'fader' }, control, opts.label ? legend(opts.label) : null);
  const bus = emitter(control);
  const paint = () => {
    setStyle(control, '--p', valueToNorm(value, def).toFixed(4));
    setAttr(control, 'aria-valuenow', value);
    setAttr(control, 'aria-valuetext', fmt(value));
    setText(readout, fmt(value));
  };
  const commit = next => {
    const v = clamp(next, def.min, def.max);
    if (v === value) return;
    value = v; paint();
    bus.fire('input', { param: opts.param, value, norm: valueToNorm(value, def), source: 'user' });
  };
  let drag = null;
  const posNorm = (e, grab) => {
    const r = slot.getBoundingClientRect(), c = capEl.getBoundingClientRect();
    const cap = horizontal ? c.width : c.height, span = (horizontal ? r.width : r.height) - cap;
    if (span <= 0) return 0;
    const at = horizontal ? e.clientX - r.left - cap / 2 - grab : r.bottom - e.clientY - cap / 2 - grab;
    return clamp(at / span, 0, 1);
  };
  control.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    control.setPointerCapture(e.pointerId);
    const c = capEl.getBoundingClientRect();
    const onCap = e.target.closest?.('.dwb-fader__cap');
    const center = horizontal ? c.left + c.width / 2 : c.top + c.height / 2;
    drag = { id: e.pointerId, grab: onCap ? (horizontal ? e.clientX - center : center - e.clientY) : 0 };
    control.dataset.active = '1';
    control.focus({ preventScroll: true });
    commit(normToValue(posNorm(e, drag.grab), def));
    e.preventDefault();
  }, { signal });
  control.addEventListener('pointermove', e => { if (drag && e.pointerId === drag.id) commit(normToValue(posNorm(e, drag.grab), def)); }, { signal });
  const end = e => { if (drag && e.pointerId === drag.id) { drag = null; delete control.dataset.active; bus.fire('change', { param: opts.param, value }); } };
  control.addEventListener('pointerup', end, { signal });
  control.addEventListener('pointercancel', end, { signal });
  control.addEventListener('wheel', e => { if (!e.deltaY) return; e.preventDefault(); commit(nudgeValue(value, wheelNorm({ norm: valueToNorm(value, def), deltaY: e.deltaY, def, fine: e.shiftKey || e.ctrlKey }), def)); }, { passive: false, signal });
  control.addEventListener('keydown', e => {
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); commit(def.initial); return; }
    const next = keyNorm(e.key, { norm: valueToNorm(value, def), def, shift: e.shiftKey });
    if (next === null || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault(); commit(nudgeValue(value, next, def)); bus.fire('change', { param: opts.param, value });
  }, { signal });
  paint();
  return {
    el: cell, control, param: opts.param ?? '', kind: 'fader', on: bus.on,
    set(v, o = {}) { if (!Number.isFinite(v)) return; value = clamp(v, def.min, def.max); paint(); if (o.silent === false) bus.fire('input', { param: opts.param, value, norm: valueToNorm(value, def), source: 'api' }); },
    get: () => value,
    destroy() { ac.abort(); }
  };
}

// ------------------------------------------------------------------ button

/**
 * Rubber / membrane key, round key or rocker with optional LED. `momentary` emits 1 on press and 0 on
 * release; `toggle` flips and uses `aria-pressed`. Space/Enter work.
 * @param {{param?:string,action?:string,label?:string,mode?:'momentary'|'toggle',shape?:'rubber'|'round'|'rocker'|'square',key?:string,
 *   led?:string|boolean,legend?:'cap'|'above'|'below',w?:number,h?:number,on?:boolean}} [opts]
 * @returns {{el:HTMLElement,control:HTMLElement,led:object|null,param:string,kind:'button',set:Function,get:()=>boolean,on:Function,destroy:()=>void}}
 */
export function button(opts = {}) {
  const toggle = opts.mode === 'toggle';
  const label = opts.label ?? opts.param ?? 'Button';
  let on = opts.on === true;
  const where = opts.legend ?? 'below';
  const lamp = opts.led ? led({ color: opts.led === true ? 'green' : opts.led, on }) : null;
  const capText = where === 'cap' ? h('span', { class: 'dwb-btn__text', text: label }) : null;
  const control = h('button', {
    type: 'button', class: 'dwb-btn', 'data-shape': opts.shape ?? 'rubber', 'data-key': opts.key ?? 'grey', 'data-param': opts.param, 'data-action': opts.action,
    'aria-label': label, 'aria-pressed': toggle ? String(on) : undefined, style: { '--w': opts.w ?? 12, '--h': opts.h ?? 7 }
  }, h('span', { class: 'dwb-hit' }), capText);
  if (on) control.dataset.on = '1';
  const cell = h('div', { class: 'dwb-cell', 'data-type': 'button', 'data-led': lamp ? '1' : undefined },
    where === 'above' && opts.label ? legend(opts.label) : null, lamp?.el ?? null, control, where === 'below' && opts.label ? legend(opts.label) : null);
  const bus = emitter(control);
  const ac = new AbortController();
  const { signal } = ac;
  const paint = () => { setProp(control.dataset, 'on', on ? '1' : '0'); if (toggle) setAttr(control, 'aria-pressed', on); lamp?.set(on); };
  const press = v => { if (on === v) return; on = v; paint(); bus.fire('input', { param: opts.param, action: opts.action, value: on ? 1 : 0, norm: on ? 1 : 0, source: 'user' }); };
  if (toggle) {
    control.addEventListener('click', () => { press(!on); bus.fire('change', { param: opts.param, value: on ? 1 : 0 }); }, { signal });
  } else {
    control.addEventListener('pointerdown', e => { if (e.pointerType === 'mouse' && e.button !== 0) return; control.setPointerCapture(e.pointerId); press(true); e.preventDefault(); }, { signal });
    const up = () => press(false);
    control.addEventListener('pointerup', up, { signal });
    control.addEventListener('pointercancel', up, { signal });
    control.addEventListener('keydown', e => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); press(true); } }, { signal });
    control.addEventListener('keyup', e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); press(false); } }, { signal });
    control.addEventListener('blur', up, { signal });
    control.addEventListener('click', e => e.preventDefault(), { signal });
  }
  paint();
  return {
    el: cell, control, led: lamp, param: opts.param ?? '', kind: 'button', on: bus.on,
    set(v) { on = v === true || v === 1 || (typeof v === 'number' && v >= 0.5); paint(); },
    get: () => on,
    destroy() { ac.abort(); }
  };
}

// ------------------------------------------------------------------ LCD (dot matrix)

const FONT_ROWS = {
  ' ': '0 0 0 0 0 0 0', '!': '4 4 4 4 4 0 4', '"': '10 10 10 0 0 0 0', '#': '10 10 31 10 31 10 10', $: '4 15 20 14 5 30 4', '%': '24 25 2 4 8 19 3', '&': '12 18 20 8 21 18 13', "'": '12 4 8 0 0 0 0',
  '(': '2 4 8 8 8 4 2', ')': '8 4 2 2 2 4 8', '*': '0 4 21 14 21 4 0', '+': '0 4 4 31 4 4 0', ',': '0 0 0 0 12 4 8', '-': '0 0 0 31 0 0 0', '.': '0 0 0 0 0 12 12', '/': '0 1 2 4 8 16 0',
  0: '14 17 19 21 25 17 14', 1: '4 12 4 4 4 4 14', 2: '14 17 1 2 4 8 31', 3: '31 2 4 2 1 17 14', 4: '2 6 10 18 31 2 2', 5: '31 16 30 1 1 17 14', 6: '6 8 16 30 17 17 14', 7: '31 1 2 4 8 8 8', 8: '14 17 17 14 17 17 14', 9: '14 17 17 15 1 2 12',
  ':': '0 12 12 0 12 12 0', ';': '0 12 12 0 12 4 8', '<': '2 4 8 16 8 4 2', '=': '0 0 31 0 31 0 0', '>': '8 4 2 1 2 4 8', '?': '14 17 1 2 4 0 4', '@': '14 17 1 13 21 21 14',
  A: '14 17 17 31 17 17 17', B: '30 17 17 30 17 17 30', C: '14 17 16 16 16 17 14', D: '28 18 17 17 17 18 28', E: '31 16 16 30 16 16 31', F: '31 16 16 30 16 16 16', G: '14 17 16 23 17 17 15', H: '17 17 17 31 17 17 17',
  I: '14 4 4 4 4 4 14', J: '7 2 2 2 2 18 12', K: '17 18 20 24 20 18 17', L: '16 16 16 16 16 16 31', M: '17 27 21 21 17 17 17', N: '17 17 25 21 19 17 17', O: '14 17 17 17 17 17 14', P: '30 17 17 30 16 16 16',
  Q: '14 17 17 17 21 18 13', R: '30 17 17 30 20 18 17', S: '15 16 16 14 1 1 30', T: '31 4 4 4 4 4 4', U: '17 17 17 17 17 17 14', V: '17 17 17 17 17 10 4', W: '17 17 17 21 21 21 10', X: '17 17 10 4 10 17 17',
  Y: '17 17 10 4 4 4 4', Z: '31 1 2 4 8 16 31', '[': '14 8 8 8 8 8 14', '\\': '0 16 8 4 2 1 0', ']': '14 2 2 2 2 2 14', '^': '4 10 17 0 0 0 0', _: '0 0 0 0 0 0 31', '|': '4 4 4 4 4 4 4',
  '°': '6 9 9 6 0 0 0', '█': '31 31 31 31 31 31 31', '▶': '8 12 14 15 14 12 8', '■': '0 14 14 14 14 14 0', '→': '0 4 2 31 2 4 0'
};
const GLYPHS = new Map(Object.entries(FONT_ROWS).map(([ch, rows]) => [ch, rows.split(' ').map(Number)]));

/**
 * Dot positions (x,y in dot cells) of a text laid out on a cols x rows 5x7 grid. Pure; exported for tests.
 * @param {string} text rows separated by "\n"; longer lines are clipped
 * @param {number} cols
 * @param {number} rows
 * @returns {string} SVG path data of zero-length segments (round caps draw dots)
 */
export function lcdDots(text, cols, rows) {
  const lines = String(text).split('\n').slice(0, rows);
  if (lines.length === 1 && lines[0].length > cols) { lines.length = 0; for (let i = 0; i < rows && i * cols < text.length; i++) lines.push(String(text).slice(i * cols, (i + 1) * cols)); }
  let d = '';
  lines.forEach((line, r) => {
    for (let c = 0; c < Math.min(cols, line.length); c++) {
      const glyph = GLYPHS.get(line[c].toUpperCase()) ?? GLYPHS.get('?');
      for (let y = 0; y < 7; y++) for (let x = 0; x < 5; x++) if (glyph[y] & (16 >> x)) d += `M${c * 6 + x + 0.5} ${r * 8 + y + 0.5}h0`;
    }
  });
  return d;
}

/**
 * Dot-matrix character LCD / VFD. One SVG path of dots over a CSS ghost-dot grid; real text mirrored
 * for screen readers.
 * @param {{cols?:number,rows?:number,tint?:'stn'|'blue'|'amber'|'vfd'|'red'|'green',text?:string,label?:string}} [opts]
 * @returns {{el:HTMLElement,set:(text:string)=>void,get:()=>string,kind:'lcd',destroy:()=>void}}
 */
export function lcd(opts = {}) {
  const cols = clamp(Math.round(opts.cols ?? 16), 1, 64), rows = clamp(Math.round(opts.rows ?? 2), 1, 12);
  const lit = s('path', { class: 'lit' });
  const svg = s('svg', { viewBox: `0 0 ${cols * 6} ${rows * 8}`, preserveAspectRatio: 'xMidYMid meet', 'aria-hidden': 'true', focusable: 'false' }, lit);
  const sr = h('span', { class: 'dwb-sr' });
  const el = h('div', { class: 'dwb-lcd', role: 'group', 'aria-label': opts.label ?? 'Display', 'data-tint': opts.tint ?? 'stn', style: { '--gc': cols * 6, '--gr': rows * 8, '--cols': cols, '--rows': rows } }, h('div', { class: 'dwb-lcd__glass' }, svg), sr);
  let text = null;
  const set = next => { if (String(next ?? '') === text) return; text = String(next ?? ''); lit.setAttribute('d', lcdDots(text, cols, rows)); sr.textContent = text.replace(/\n/g, ', '); };
  set(opts.text ?? '');
  return { el, set, get: () => text, kind: 'lcd', destroy() {} };
}

// ------------------------------------------------------------------ 7-segment

const SEG = {
  a: 'M1.4 .8 2.2 0H7.8L8.6 .8 7.8 1.6H2.2Z', g: 'M1.4 9 2.2 8.2H7.8L8.6 9 7.8 9.8H2.2Z', d: 'M1.4 17.2 2.2 16.4H7.8L8.6 17.2 7.8 18H2.2Z',
  f: 'M.8 1.4 1.6 2.2V7.8L.8 8.6 0 7.8V2.2Z', b: 'M9.2 1.4 10 2.2V7.8L9.2 8.6 8.4 7.8V2.2Z', e: 'M.8 9.4 1.6 10.2V15.8L.8 16.6 0 15.8V10.2Z', c: 'M9.2 9.4 10 10.2V15.8L9.2 16.6 8.4 15.8V10.2Z'
};
const SEG_MASK = {
  0: 'abcdef', 1: 'bc', 2: 'abdeg', 3: 'abcdg', 4: 'bcfg', 5: 'acdfg', 6: 'acdefg', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg', A: 'abcefg', B: 'cdefg', C: 'adef', D: 'bcdeg', E: 'adefg', F: 'aefg',
  G: 'acdef', H: 'bcefg', I: 'ef', J: 'bcde', L: 'def', N: 'ceg', O: 'cdeg', P: 'abefg', R: 'eg', S: 'acdfg', T: 'defg', U: 'bcdef', Y: 'bcdfg', '-': 'g', _: 'd', '=': 'dg'
};
const SEG_ALL = Object.values(SEG).join('');

/**
 * Lay a string out on a seven-segment row: right-aligned, "." attaches to the previous digit.
 * @param {string} text
 * @param {number} digits
 * @returns {Array<{ch:string,dp:boolean}>} exactly `digits` cells
 */
export function segmentCells(text, digits) {
  const cells = [];
  for (const raw of String(text).toUpperCase()) {
    if (raw === '.' && cells.length && !cells[cells.length - 1].dp) cells[cells.length - 1].dp = true;
    else cells.push({ ch: raw === '.' ? ' ' : raw, dp: raw === '.' });
  }
  const cut = cells.slice(-digits);
  while (cut.length < digits) cut.unshift({ ch: ' ', dp: false });
  return cut;
}

/**
 * Seven-segment readout with ghost segments.
 * @param {{digits?:number,color?:string,text?:string,label?:string}} [opts]
 * @returns {{el:HTMLElement,set:(text:string|number)=>void,get:()=>string,kind:'segment',destroy:()=>void}}
 */
export function segment(opts = {}) {
  const digits = clamp(Math.round(opts.digits ?? 3), 1, 12);
  const pitch = 13;
  const svg = s('svg', { viewBox: `0 0 ${digits * pitch} 18`, 'aria-hidden': 'true', focusable: 'false' });
  const sr = h('span', { class: 'dwb-sr' });
  const el = h('div', { class: 'dwb-seg', role: 'group', 'aria-label': opts.label ?? 'Readout', 'data-color': opts.color ?? 'red', style: { '--digits': digits } }, svg, sr);
  // Segment paths are relative to a digit origin, so each digit is translated inside a group.
  const gGhost = s('g', { class: 'ghost' }), gLit = s('g', { class: 'lit' });
  for (let i = 0; i < digits; i++) gGhost.append(s('path', { d: SEG_ALL, transform: `translate(${i * pitch} 0)` }), s('circle', { cx: i * pitch + 11.6, cy: 17.2, r: 0.9 }));
  svg.append(gGhost, gLit);
  let text = null;
  const set = next => {
    if (String(next ?? '') === text) return;
    text = String(next ?? '');
    gLit.replaceChildren();
    segmentCells(text, digits).forEach((cell, i) => {
      const mask = SEG_MASK[cell.ch];
      if (mask) gLit.append(s('path', { d: [...mask].map(k => SEG[k]).join(''), transform: `translate(${i * pitch} 0)` }));
      if (cell.dp) gLit.append(s('circle', { cx: i * pitch + 11.6, cy: 17.2, r: 0.9 }));
    });
    sr.textContent = text;
  };
  set(opts.text ?? '');
  return { el, set, get: () => text, kind: 'segment', destroy() {} };
}

// ------------------------------------------------------------------ ladder meter

/**
 * Lit segment count for a level (pure; exported for tests).
 * @param {number} level linear amplitude 0..1 (or 0..1 position when scale is 'linear')
 * @param {{segments:number,rangeDb:number,scale:'db'|'linear'}} cfg
 * @returns {number} 0..segments
 */
export function ladderLit(level, { segments, rangeDb, scale }) {
  if (!(level > 0)) return 0;
  const pos = scale === 'linear' ? clamp(level, 0, 1) : clamp((20 * Math.log10(level) + rangeDb) / rangeDb, 0, 1);
  return Math.min(segments, Math.ceil(pos * segments - 1e-9));
}

/**
 * LED ladder meter: green to -6 dBFS, amber to -1, red above; peak hold 1.5 s. Shows only what
 * `set()` is given (real analyser data); call `set(0)` for silence.
 * @param {{segments?:number,horizontal?:boolean,rangeDb?:number,scale?:'db'|'linear',label?:string,hold?:number}} [opts]
 * @returns {{el:HTMLElement,set:(level:number,peak?:number)=>void,get:()=>number,kind:'ladder',destroy:()=>void}}
 */
export function ladder(opts = {}) {
  const n = clamp(Math.round(opts.segments ?? 12), 2, 32);
  const cfg = { segments: n, rangeDb: opts.rangeDb ?? 42, scale: opts.scale ?? 'db' };
  const hold = opts.hold ?? 1500;
  const horizontal = opts.horizontal === true;
  const segs = [];
  const svg = s('svg', { viewBox: horizontal ? `0 0 ${n * 2.6} 4` : `0 0 4 ${n * 2.6}`, preserveAspectRatio: 'none', 'aria-hidden': 'true', focusable: 'false' });
  for (let i = 0; i < n; i++) {
    const db = -cfg.rangeDb + (i + 1) * cfg.rangeDb / n;
    const cls = db > -1 ? 'r' : db > -6 ? 'a' : 'g';
    const pos = horizontal ? i * 2.6 : (n - 1 - i) * 2.6;
    const r = s('rect', horizontal ? { x: pos, y: 0, width: 2.1, height: 4, class: cls } : { x: 0, y: pos, width: 4, height: 2.1, class: cls });
    segs.push(r); svg.append(r);
  }
  const el = h('div', { class: 'dwb-ladder', role: 'meter', 'aria-label': opts.label ?? 'Level', 'aria-valuemin': '0', 'aria-valuemax': '1', 'aria-valuenow': '0', 'data-orient': horizontal ? 'h' : 'v' }, svg);
  let lit = 0, peakIdx = -1, peakAt = 0, level = 0;
  const paint = (count, peak) => {
    for (let i = 0; i < n; i++) {
      const state = i < count ? 'on' : i === peak ? 'peak' : '';
      if ((segs[i].dataset.s ?? '') !== state) { segs[i].dataset.s = state; segs[i].classList.toggle('on', state !== ''); }
    }
  };
  return {
    el, kind: 'ladder', get: () => level,
    set(next, peakLevel) {
      level = clamp(Number.isFinite(next) ? next : 0, 0, 4);
      const count = ladderLit(level, cfg);
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const incoming = Number.isFinite(peakLevel) ? ladderLit(peakLevel, cfg) : count;
      if (incoming > peakIdx + 1 || now - peakAt > hold) { peakIdx = incoming - 1; peakAt = now; }
      if (count !== lit || (peakIdx >= count && segs[peakIdx]?.dataset.s !== 'peak') || (peakIdx < count && peakIdx >= 0)) { lit = count; paint(count, peakIdx >= count ? peakIdx : -1); }
      setAttr(el, 'aria-valuenow', +Math.min(1, level).toFixed(3));
    },
    destroy() {}
  };
}

// ------------------------------------------------------------------ screen

/**
 * Inset screen: bezel, glass and a slot where a live canvas/element mounts. Glass reflection and
 * scanlines are pointer-transparent overlays and never cover content text; `setPlain(true)` (or the
 * `data-plain` attribute on any ancestor, set by the rack's plain-screen mode) removes them.
 * @param {{w?:number,h?:number,kind?:'lcd'|'crt'|'vfd'|'plain',tint?:string,label?:string}} [opts] w/h in mm
 * @returns {{el:HTMLElement,slot:HTMLElement,setPlain:(on:boolean)=>void,mount:(node:Node)=>void,kind:'screen',destroy:()=>void}}
 */
export function screen(opts = {}) {
  const slot = h('div', { class: 'dwb-screen__slot' });
  const el = h('div', { class: 'dwb-screen', role: 'region', 'aria-label': opts.label ?? 'Screen', 'data-kind': opts.kind ?? 'lcd', 'data-tint': opts.tint ?? 'dark', style: { '--w': opts.w ?? 80, '--h': opts.h ?? 40 } },
    h('div', { class: 'dwb-screen__bezel' }, h('div', { class: 'dwb-screen__glass' }, slot, h('span', { class: 'dwb-screen__scan', 'aria-hidden': 'true' }), h('span', { class: 'dwb-screen__shine', 'aria-hidden': 'true' }))));
  return {
    el, slot, kind: 'screen',
    setPlain(on) { if (on) el.dataset.plain = '1'; else delete el.dataset.plain; },
    mount(node) { slot.replaceChildren(node); },
    destroy() { slot.replaceChildren(); }
  };
}

// ------------------------------------------------------------------ jack

/**
 * Typed jack. Carries `data-device`/`data-port` so the cable layer can find it; the plug appears when
 * `setConnected(true)`. Text label + shape + colour per signal type. Focusable (roving tabindex is
 * managed by the rear panel).
 * @param {{device?:string,port?:string,label?:string,name?:string,type?:'audio'|'midi'|'link'|'cv',shape?:string,dir?:'in'|'out',
 *   channel?:'L'|'R'|null,sidechain?:boolean,connected?:boolean,caption?:boolean}} [opts]
 * @returns {{el:HTMLElement,jack:HTMLElement,setConnected:(on:boolean,color?:string)=>void,kind:'jack',destroy:()=>void}}
 */
export function jack(opts = {}) {
  ensureDefs();
  const type = opts.type ?? 'audio';
  const shape = opts.shape ?? jackShape({ type, id: opts.port ?? '', main: false });
  const dir = opts.dir ?? 'in';
  const mm = shape === 'xlr' ? 13 : shape === 'din5' ? 13 : shape === 'mini' ? 7 : shape === 'bnc' ? 9 : shape === 'rj' ? 11 : shape === 'iec' ? 20 : 10;
  const plug = h('span', { class: 'dwb-jack__plug', 'aria-hidden': 'true' });
  const body = s('svg', { class: 'dwb-jack__body', viewBox: shape === 'iec' ? '0 0 100 70' : '0 0 100 100', 'aria-hidden': 'true', focusable: 'false' }, use(`dwb-jk-${shape}`));
  const control = h('button', {
    type: 'button', class: 'dwb-jack', tabindex: '-1', 'data-type': type, 'data-shape': shape, 'data-dir': dir, 'data-device': opts.device, 'data-port': opts.port, 'data-channel': opts.channel ?? undefined,
    'data-sc': opts.sidechain ? '1' : undefined, 'aria-label': opts.name ?? opts.label ?? 'Jack', style: { '--sz': mm }
  }, h('span', { class: 'dwb-hit' }), body, plug);
  if (opts.connected) control.dataset.connected = '1';
  const text = opts.label !== undefined && opts.caption !== false ? h('span', { class: 'dwb-jack__label', 'aria-hidden': 'true' }, h('i', { class: 'dwb-jack__dir', 'data-dir': dir }), h('span', { text: opts.channel ? `${opts.label ? `${opts.label} ` : ''}${opts.channel}` : opts.label })) : null;
  const el = h('div', { class: 'dwb-jackcell', 'data-type': type, 'data-shape': shape }, control, text);
  return {
    el, jack: control, kind: 'jack',
    setConnected(on, color) { setAttr(control, 'data-connected', on ? '1' : null); if (!on || color) setStyle(control, '--cable', on ? color : null); },
    destroy() {}
  };
}

export { PORT_STYLE };
