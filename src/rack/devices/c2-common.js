// Shared plumbing for the WS-C2 faceplates (effects trio, audio editor, arranger, export, patchbay,
// plugin hosts): one injected stylesheet for what the UI kit does not draw (printed knob scales, screen
// overlays, hot-spots, lamps, a decorative jog wheel), a panel wrapper that wires the update hooks and the
// action protocol, and small pure helpers. Nothing here touches the document at import time, so the pure
// parts are unit-tested in node. Every number that reaches the screen comes from real params or real live
// data; a missing reading prints an em dash. MIT licence.
import { panel, h, led, knob, ladder, button, paramDef, valueToNorm } from '../ui/kit.js';
import { getKind } from '../core/device-kinds.js';
import { scene, mountScene, clamp, fin, EM_DASH } from './draw/scene.js';
import { makeAction, readLive } from './draw/parts.js';
import { formatPeakDb } from './draw/format.js';
import { setAttr } from '../ui/dom.js';

export { EM_DASH, clamp, fin, scene, readLive };

const STYLE_ID = 'dwb-c2-style';

/** Finish presets from docs/HARDWARE_REFERENCE.md section 4 (CSS custom properties on the panel element). */
export const FINISHES = Object.freeze({
  matteBlack: { '--p1': '#222326', '--p2': '#121315', '--ear1': '#34363a', '--ear2': '#17181a' },
  pewter: { '--p1': '#4a4d53', '--p2': '#2c2e33', '--ear1': '#5a5d63', '--ear2': '#2e3035' },
  silver: { '--p1': '#d4d6da', '--p2': '#a9acb2', '--ear1': '#c9cbd0', '--ear2': '#979aa1' },
  aubergine: { '--p1': '#3d2c4d', '--p2': '#1f1530', '--ear1': '#4b385d', '--ear2': '#241a33' },
  forest: { '--p1': '#2b3a31', '--p2': '#141d18', '--ear1': '#34463b', '--ear2': '#18241d' },
  oxblood: { '--p1': '#5a2a2e', '--p2': '#2b1215', '--ear1': '#6a3438', '--ear2': '#31161a' },
  paper: { '--p1': '#e6e6e1', '--p2': '#c4c4be', '--ear1': '#d5d5cf', '--ear2': '#adada6' },
  clapBlue: { '--p1': '#2b3a4c', '--p2': '#141c27', '--ear1': '#35465b', '--ear2': '#18212d' },
  wamGreen: { '--p1': '#2b3d34', '--p2': '#131e19', '--ear1': '#344a3f', '--ear2': '#18261f' }
});

/** Screen phosphor / glass palettes for `mountScreen` (solid colours so contrast can be checked). */
export const TINTS = Object.freeze({
  cyan: { '--scr-bg': '#031416', '--scr-ink': '#5ef2e4', '--scr-dim': '#2b8f88', '--scr-text': '#8fd6cf', '--scr-grid': '#0e3a3a', '--scr-warn': '#ffb21a' },
  green: { '--scr-bg': '#04100a', '--scr-ink': '#86f7a0', '--scr-dim': '#2f9a52', '--scr-text': '#8ed9a3', '--scr-grid': '#0d3320', '--scr-warn': '#ffb21a' },
  amber: { '--scr-bg': '#140b02', '--scr-ink': '#ffb02e', '--scr-dim': '#9a6410', '--scr-text': '#e0a24a', '--scr-grid': '#3a2406', '--scr-warn': '#ff6a3a' },
  rose: { '--scr-bg': '#13070a', '--scr-ink': '#ff7a80', '--scr-dim': '#a63d44', '--scr-text': '#f0a0a4', '--scr-grid': '#3a1217', '--scr-warn': '#ffb21a' },
  violet: { '--scr-bg': '#0d0715', '--scr-ink': '#c9a4ff', '--scr-dim': '#6d4fa8', '--scr-text': '#c3aef0', '--scr-grid': '#241636', '--scr-warn': '#ffb21a' },
  paper: { '--scr-bg': '#e8e6df', '--scr-ink': '#1a1c20', '--scr-dim': '#5a5e66', '--scr-text': '#2a2d33', '--scr-grid': '#c4c2ba', '--scr-warn': '#b0241a' }
});

// ------------------------------------------------------------------ stylesheet

const C2_CSS = `
.c2-mark { position: absolute; transform: translate(-50%, -50%); font: 700 max(8px, calc(2 * var(--mm)))/1 var(--font); letter-spacing: .02em; color: var(--legend, var(--ink)); opacity: .9; pointer-events: none; white-space: nowrap; }
.c2-mark[data-end="1"] { opacity: .8; }
.c2-sub { display: block; max-width: 100%; font: 700 max(8px, calc(2.1 * var(--mm)))/1 var(--font); letter-spacing: .09em; text-transform: uppercase; color: var(--legend, var(--ink)); opacity: .78; white-space: nowrap; pointer-events: none; text-align: center; }
.c2-note { display: block; font: 600 max(8px, calc(2.1 * var(--mm)))/1.25 var(--font); letter-spacing: .05em; text-transform: uppercase; color: var(--legend, var(--ink)); opacity: .85; pointer-events: none; text-align: center; }
.c2-rule { display: block; width: 100%; height: calc(1.6 * var(--mm)); min-height: 5px; border: 1px solid currentColor; border-bottom: 0; opacity: .55; box-sizing: border-box; margin-bottom: calc(.6 * var(--mm)); pointer-events: none; color: var(--legend, var(--ink)); }
.c2-group { display: flex; flex-direction: column; align-items: stretch; gap: calc(.6 * var(--mm)); min-width: 0; }
.c2-group__title { display: flex; align-items: center; gap: calc(1 * var(--mm)); font: 800 max(8px, calc(2.3 * var(--mm)))/1 var(--font); letter-spacing: .16em; text-transform: uppercase; color: var(--legend, var(--ink)); pointer-events: none; }
.c2-group__title::before, .c2-group__title::after { content: ""; flex: 1; height: calc(1.2 * var(--mm)); min-height: 4px; border-top: 1px solid currentColor; opacity: .6; }
.c2-group__title::before { border-left: 1px solid currentColor; flex: 0 0 calc(2 * var(--mm)); }
.c2-group__title::after { border-right: 1px solid currentColor; }
.c2-group__title > span { white-space: nowrap; }
.c2-group__title { margin-bottom: calc(var(--tg, 1.6) * var(--mm)); }
.c2-group__row { display: flex; align-items: flex-end; justify-content: center; gap: max(var(--gmin, 14px), calc(var(--gap, 9) * var(--mm))); }
.c2-lamp { display: flex; align-items: center; gap: calc(1 * var(--mm)); margin-top: calc(.8 * var(--mm)); pointer-events: none; }
.c2-lamp .dwb-led { --sz: 2.6; }
.c2-lamp > span { font: 800 max(8px, calc(2.2 * var(--mm)))/1 var(--font); letter-spacing: .12em; text-transform: uppercase; color: var(--legend, var(--ink)); opacity: .9; white-space: nowrap; }
.c2-lamp[data-state="off"] > span, .c2-lamp[data-state="unknown"] > span { opacity: .7; }
.c2-badge { display: inline-block; padding: calc(.6 * var(--mm)) calc(1.4 * var(--mm)); border-radius: calc(.8 * var(--mm)); border: 1px solid currentColor; font: 800 max(8px, calc(2.4 * var(--mm)))/1 var(--font); letter-spacing: .14em; text-transform: uppercase; color: var(--accent); pointer-events: none; white-space: nowrap; }
.c2-scr { --scr-bg: #031416; --scr-ink: #5ef2e4; --scr-dim: #2b8f88; --scr-text: #8fd6cf; --scr-grid: #0e3a3a; --scr-warn: #ffb21a; position: absolute; inset: 0; background: var(--scr-bg); color: var(--scr-ink); overflow: hidden; }
.c2-scr > svg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
.c2-scr .l-grid { fill: none; stroke: var(--scr-grid); stroke-width: 1; vector-effect: non-scaling-stroke; }
.c2-scr .l-axis { fill: none; stroke: var(--scr-dim); stroke-width: 1; vector-effect: non-scaling-stroke; }
.c2-scr .l-curve { fill: none; stroke: var(--scr-ink); stroke-width: 1.9; vector-effect: non-scaling-stroke; stroke-linejoin: round; stroke-linecap: round; }
.c2-scr .l-faint { fill: none; stroke: var(--scr-dim); stroke-width: 1.2; vector-effect: non-scaling-stroke; stroke-dasharray: 4 3; }
.c2-scr .l-area { fill: var(--scr-ink); fill-opacity: .16; stroke: none; }
.c2-scr .l-wave { fill: var(--scr-ink); stroke: none; }
.c2-scr .l-clip { fill: var(--scr-ink); fill-opacity: .72; stroke: var(--scr-bg); stroke-width: 1; vector-effect: non-scaling-stroke; }
.c2-scr .l-clip2 { fill: var(--scr-dim); fill-opacity: .9; stroke: var(--scr-bg); stroke-width: 1; vector-effect: non-scaling-stroke; }
.c2-scr .l-mark { fill: none; stroke: var(--scr-warn); stroke-width: 1.4; vector-effect: non-scaling-stroke; }
.c2-scr .l-dot { fill: var(--scr-warn); stroke: none; }
.c2-scr .l-bar { fill: var(--scr-ink); stroke: none; }
.c2-scr .l-bar2 { fill: var(--scr-dim); stroke: none; }
.c2-scr .l-play { fill: none; stroke: #fff; stroke-width: 1.4; vector-effect: non-scaling-stroke; }
.c2-scr .l-fill { fill: var(--scr-ink); stroke: none; }
.c2-ov { position: absolute; inset: 0; pointer-events: none; }
.c2-ov > span { position: absolute; font: 700 max(8px, calc(2.2 * var(--mm)))/1 var(--font); letter-spacing: .05em; text-transform: uppercase; color: var(--scr-text); white-space: nowrap; transform: translate(var(--tx, 0), var(--ty, 0)); }
.c2-ov > span[data-tone="ink"] { color: var(--scr-ink); }
.c2-ov > span[data-tone="warn"] { color: var(--scr-warn); }
.c2-ov > span[data-tone="big"] { font-size: max(11px, calc(4 * var(--mm))); letter-spacing: .1em; }
.c2-hot { position: absolute; inset: 0; z-index: 4; display: block; width: 100%; height: 100%; margin: 0; padding: 0; border: 0; background: transparent; cursor: pointer; border-radius: inherit; -webkit-appearance: none; appearance: none; touch-action: manipulation; }
.c2-hot:hover { background: rgba(255,255,255,.035); }
.c2-hot:focus-visible { outline: 2px solid var(--select); outline-offset: -3px; }
.c2-jog { --d: 40; position: relative; width: calc(var(--d) * var(--mm)); height: calc(var(--d) * var(--mm)); flex: none; border-radius: 50%; pointer-events: none;
  background: radial-gradient(circle at 50% 50%, #0a0a0b 0 41%, transparent 41.5%), repeating-conic-gradient(from 0deg, #8d9097 0 .8deg, #c9ccd2 .8deg 1.7deg, #6d7077 1.7deg 2.4deg);
  box-shadow: 0 0 0 calc(1.2 * var(--mm)) #0b0b0d, 0 0 0 calc(1.6 * var(--mm)) rgba(255,255,255,.2), 0 calc(1.6 * var(--mm)) calc(3 * var(--mm)) rgba(0,0,0,.65), inset 0 0 calc(2 * var(--mm)) rgba(0,0,0,.5); }
.c2-jog::before { content: ""; position: absolute; inset: 14%; border-radius: 50%; background: radial-gradient(circle at 34% 28%, #d9dce1 0, #8a8d94 40%, #3d4046 100%); box-shadow: inset 0 calc(.5 * var(--mm)) calc(1 * var(--mm)) rgba(255,255,255,.45), inset 0 calc(-.8 * var(--mm)) calc(1.4 * var(--mm)) rgba(0,0,0,.5), 0 0 0 calc(.8 * var(--mm)) #101113; }
.c2-jog::after { content: ""; position: absolute; left: 50%; top: 50%; width: 26%; height: 26%; transform: translate(-50%, -50%); border-radius: 50%; background: radial-gradient(circle at 40% 34%, #2c2e33, #0c0c0e); box-shadow: inset 0 calc(.6 * var(--mm)) calc(1 * var(--mm)) rgba(0,0,0,.9), 0 1px 0 rgba(255,255,255,.35); }
.c2-text { font-family: var(--font); }
.c2-bay { position: relative; display: block; flex: none; width: calc(var(--w) * var(--mm)); max-width: 100%; height: calc(var(--h) * var(--mm)); border-radius: calc(.8 * var(--mm)); background: linear-gradient(180deg, #050506, #111214); box-shadow: inset 0 calc(.8 * var(--mm)) calc(1.6 * var(--mm)) #000, 0 1px 0 rgba(255,255,255,.28); overflow: hidden; }
.c2-meter { display: flex; align-items: center; gap: calc(1.2 * var(--mm)); min-width: 0; }
.c2-meter__name { flex: none; width: 3.4em; font: 800 max(8px, calc(2.3 * var(--mm)))/1 var(--font); letter-spacing: .12em; text-transform: uppercase; color: var(--legend, var(--ink)); opacity: .9; text-align: right; pointer-events: none; }
.c2-meter .dwb-ladder[data-orient="h"] { width: calc(var(--lw, 26) * var(--mm)); min-width: 40px; height: calc(3.8 * var(--mm)); min-height: 8px; }
.c2-meter__val { flex: none; min-width: 5.4ch; font: 700 max(8px, calc(2.3 * var(--mm)))/1 var(--mono); color: var(--legend, var(--ink)); opacity: .92; text-align: right; font-variant-numeric: tabular-nums; pointer-events: none; }
.c2-stack { display: flex; flex-direction: column; align-items: stretch; justify-content: center; gap: calc(1.4 * var(--mm)); min-width: 0; }
.c2-keys { display: flex; align-items: flex-end; justify-content: center; gap: max(6px, calc(2 * var(--mm))); }
.c2-leds { display: flex; align-items: flex-start; justify-content: center; gap: calc(1.8 * var(--mm)); }
.c2-leds > span { display: flex; flex-direction: column; align-items: center; gap: calc(.8 * var(--mm)); }
.c2-leds i { font: normal 700 max(8px, calc(2.2 * var(--mm)))/1 var(--font); color: var(--legend, var(--ink)); opacity: .9; }
.c2-leds .dwb-led { --sz: 2.6; }
.c2-aside { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: calc(2.6 * var(--mm)); min-width: 0; }
.c2-aside__row { display: flex; align-items: center; justify-content: center; gap: calc(5 * var(--mm)); }
.c2-status { display: flex; flex-direction: column; align-items: flex-start; gap: calc(1.5 * var(--mm)); }
.c2-status > span { display: flex; align-items: center; gap: calc(1.6 * var(--mm)); }
.c2-status .dwb-led { --sz: 2.6; }
.c2-status i { font: normal 800 max(8px, calc(2.3 * var(--mm)))/1 var(--font); letter-spacing: .12em; text-transform: uppercase; color: var(--legend, var(--ink)); opacity: .88; }
.c2-status > span[data-on="1"] i { opacity: 1; }
.c2-title { display: block; margin-bottom: calc(1.6 * var(--mm)); font: 800 max(8px, calc(2.3 * var(--mm)))/1 var(--font); letter-spacing: .16em; text-transform: uppercase; color: var(--legend, var(--ink)); opacity: .85; border-bottom: 1px solid currentColor; padding-bottom: calc(.8 * var(--mm)); }
.c2-lcdbox { position: relative; flex: none; display: block; border-radius: calc(1 * var(--mm)); }
.c2-pts { display: flex; align-items: flex-start; justify-content: center; gap: min(calc(4.2 * var(--mm)), 6px); }
.c2-pt { display: flex; flex-direction: column; align-items: center; gap: calc(.9 * var(--mm)); width: calc(6.4 * var(--mm)); min-width: 16px; }
.c2-pt i { font: normal 800 max(8px, calc(2.4 * var(--mm)))/1 var(--font); color: var(--legend, var(--ink)); opacity: .92; font-variant-numeric: tabular-nums; }
.c2-pt[data-state="unknown"] i { opacity: .6; }
.c2-pkey { display: flex; align-items: center; justify-content: center; gap: calc(5 * var(--mm)); }
.c2-pkey > span { display: flex; align-items: center; gap: calc(1.4 * var(--mm)); }
.c2-pkey i { font: normal 800 max(8px, calc(2.2 * var(--mm)))/1 var(--font); letter-spacing: .1em; color: var(--legend, var(--ink)); opacity: .85; }
.c2-sr { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.dwb-panel[data-device-kind] .dwb-btn[aria-disabled="true"] { opacity: .45; cursor: not-allowed; filter: saturate(.6); }
@media (prefers-reduced-motion: reduce) { .c2-hot { transition: none; } }
[data-plain] .c2-scr .l-curve, [data-plain] .c2-scr .l-wave { filter: none; }
`;

/**
 * Inject the C2 stylesheet once per document (idempotent).
 * @param {Document} [doc]
 */
export function ensureStyles(doc = globalThis.document) {
  if (!doc || doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = C2_CSS;
  (doc.head ?? doc.documentElement).append(style);
}

// ------------------------------------------------------------------ pure helpers

/**
 * Plain object bucket of the live feed for one device ("meters" | "status" | "telemetry"), never undefined.
 * @param {{meters?:object,status?:object,telemetry?:object}|undefined|null} live
 * @param {'meters'|'status'|'telemetry'} bucket
 * @param {string} id device id
 * @returns {object}
 */
export function liveOf(live, bucket, id) {
  const data = live && typeof live === 'object' ? live[bucket] : undefined;
  const entry = data && typeof data === 'object' && Object.hasOwn(data, id) ? data[id] : undefined;
  return entry && typeof entry === 'object' ? entry : {};
}

/**
 * Number with fixed decimals and an explicit sign, or an em dash when the reading is missing.
 * @param {number|null|undefined} v
 * @param {number} [digits]
 * @param {string} [unit]
 * @returns {string}
 */
export function signed(v, digits = 1, unit = '') {
  if (typeof v !== 'number' || !Number.isFinite(v)) return EM_DASH;
  const t = Math.abs(v) < 0.5 * 10 ** -digits ? 0 : v;
  return `${t > 0 ? '+' : t < 0 ? '-' : ''}${Math.abs(t).toFixed(digits)}${unit}`;
}

/**
 * Plain number text or an em dash.
 * @param {number|null|undefined} v
 * @param {number} [digits]
 * @param {string} [unit]
 * @returns {string}
 */
export function plain(v, digits = 0, unit = '') {
  return typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(digits)}${unit}` : EM_DASH;
}

/**
 * Is a session link cable patched into the device's `link` input?
 * @param {{cables?:Array<{to:{device:string,port:string}}>}|null|undefined} state rack state
 * @param {string} id device id
 * @returns {boolean}
 */
export function hasLinkCable(state, id) {
  return Array.isArray(state?.cables) && state.cables.some(c => c?.to?.device === id && c?.to?.port === 'link');
}

/**
 * Lamp state following the PLUGIN_CRT_SPEC table: connected and active glows green with a text label;
 * disconnected or off is dark; an unknown link is dark with a dash (no invented glow).
 * @param {{bypassed?:boolean}} device
 * @param {boolean|null|undefined} connected `null`/`undefined` = unknown
 * @returns {{state:'on'|'bypassed'|'off'|'unknown', lit:boolean, text:string}}
 */
export function lampState(device, connected) {
  if (device?.bypassed) return { state: 'bypassed', lit: false, text: 'Bypassed' };
  if (connected === true) return { state: 'on', lit: true, text: 'Linked' };
  if (connected === false) return { state: 'off', lit: false, text: 'No link' };
  return { state: 'unknown', lit: false, text: EM_DASH };
}

/**
 * Printed mark positions around a knob sweep (-135 .. +135 degrees from straight up) as percentages
 * of the knob box, for `decorateKnob`.
 * @param {number} at 0..1 along the sweep
 * @param {number} [radius] fraction of the box half-size (1 = on the box edge)
 * @returns {{left:number, top:number, angle:number}}
 */
export function markPosition(at, radius = 1.12) {
  const angle = -135 + 270 * clamp(at, 0, 1);
  const rad = angle * Math.PI / 180;
  return { left: +(50 + 50 * radius * Math.sin(rad)).toFixed(2), top: +(50 - 50 * radius * Math.cos(rad)).toFixed(2), angle };
}

/**
 * Pick the lit segment count for a gain-reduction ladder: segments are evenly spaced over `rangeDb`.
 * Returns 0 for a missing reading (honest dark ladder).
 * @param {number|null|undefined} reductionDb amount of gain reduction (sign ignored)
 * @param {number} segments
 * @param {number} rangeDb full-scale reduction
 * @returns {number}
 */
export function reductionSegments(reductionDb, segments, rangeDb) {
  if (typeof reductionDb !== 'number' || !Number.isFinite(reductionDb)) return 0;
  const amount = Math.abs(reductionDb);
  if (amount <= 0.05) return 0;
  return Math.min(segments, Math.max(1, Math.ceil(clamp(amount / rangeDb, 0, 1) * segments - 1e-9)));
}

// ------------------------------------------------------------------ DOM helpers

/**
 * Apply a finish preset (and optional extra custom properties) to a panel element.
 * @param {HTMLElement} el
 * @param {keyof typeof FINISHES|object} preset
 */
export function applyFinish(el, preset) {
  const props = typeof preset === 'string' ? FINISHES[preset] : preset;
  if (props) for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v);
}

/**
 * Print marks (numerals / ticks text) around a knob and an optional sub-legend under it.
 * @param {{el:HTMLElement,control:HTMLElement}|undefined} knobHandle kit knob handle (`el.dwb.controls.get(param)`)
 * @param {{marks?:Array<{at:number,text:string,radius?:number}>, sub?:string}} spec
 */
export function decorateKnob(knobHandle, spec) {
  if (!knobHandle?.control) return;
  for (const m of spec.marks ?? []) {
    const p = markPosition(m.at, m.radius ?? 1.14);
    const mark = h('span', { class: 'c2-mark', 'aria-hidden': 'true', 'data-end': m.at <= 0 || m.at >= 1 ? '1' : '0', style: { left: `${p.left}%`, top: `${p.top}%` }, text: m.text });
    knobHandle.control.append(mark);
  }
  if (spec.sub) knobHandle.el.append(h('span', { class: 'c2-sub', 'aria-hidden': 'true', text: spec.sub }));
}

/**
 * Lamp with a text label (never colour alone). `set(lampState(...))` repaints.
 * @param {{color?:string}} [o]
 * @returns {{el:HTMLElement,set:(s:{state:string,lit:boolean,text:string})=>void}}
 */
export function lamp(o = {}) {
  const l = led({ color: o.color ?? 'green', size: 2.6, on: false });
  const text = h('span', { text: EM_DASH });
  const el = h('div', { class: 'c2-lamp', 'data-state': 'unknown', role: 'status' }, l.el, text);
  let last = '';
  return {
    el,
    set(s) {
      const key = `${s.state}|${s.text}`;
      if (key === last) return;
      last = key;
      el.dataset.state = s.state;
      l.set(s.lit);
      text.textContent = s.text;
      el.setAttribute('aria-label', `Link status: ${s.text}`);
    }
  };
}

/**
 * A decorative jog wheel: brushed alloy graphic with no label, no focus and no pointer response.
 * It claims no function (the title only says where the real controls are).
 * @param {number} sizeMm
 * @param {string} [title]
 * @returns {HTMLElement}
 */
export function jogWheel(sizeMm = 40, title = 'Decorative wheel. The real controls are the knobs and the screen.') {
  return h('div', { class: 'c2-jog', 'aria-hidden': 'true', 'data-decorative': '1', title, style: { '--d': sizeMm } });
}

/**
 * Overlay labels (HTML text over an SVG scene so the type keeps a readable minimum size).
 * @typedef {{x:number,y:number,text:string,anchor?:'start'|'middle'|'end',vAnchor?:'top'|'middle'|'bottom',tone?:'dim'|'ink'|'warn'|'big'}} OverlayLabel
 */

/**
 * Mount a drawing surface in a kit screen: a themed div holding an SVG scene and an HTML label overlay.
 * @param {{slot:HTMLElement,mount:(n:Node)=>void}} screenHandle kit screen
 * @param {{tint?:keyof typeof TINTS, scene?:object, label?:string, preserve?:string}} [o]
 * @returns {{root:HTMLElement,draw:(sc:object)=>void,labels:(list:OverlayLabel[])=>void,tint:(name:string)=>void,overlay:HTMLElement}}
 */
export function mountScreen(screenHandle, o = {}) {
  const root = h('div', { class: 'c2-scr' });
  const host = h('div', { style: { position: 'absolute', inset: '0' } });
  const overlay = h('div', { class: 'c2-ov', 'aria-hidden': 'true' });
  root.append(host, overlay);
  screenHandle.mount(root);
  let painter = null;
  let key = '';
  const applyTint = name => { for (const [k, v] of Object.entries(TINTS[name] ?? TINTS.cyan)) root.style.setProperty(k, v); };
  applyTint(o.tint ?? 'cyan');
  const api = {
    root, overlay,
    draw(sc) {
      if (!painter) painter = mountScene(host, sc, { preserve: o.preserve ?? 'none' });
      else painter.update(sc);
    },
    labels(list) {
      const sig = JSON.stringify(list);
      if (sig === key) return;
      key = sig;
      overlay.replaceChildren(...list.map(item => {
        const ax = item.anchor === 'end' ? '-100%' : item.anchor === 'middle' ? '-50%' : '0';
        const ay = item.vAnchor === 'bottom' ? '-100%' : item.vAnchor === 'middle' ? '-50%' : '0';
        return h('span', { 'data-tone': item.tone ?? 'dim', style: { left: `${(clamp(item.x, 0, 1) * 100).toFixed(2)}%`, top: `${(clamp(item.y, 0, 1) * 100).toFixed(2)}%`, '--tx': ax, '--ty': ay }, text: item.text });
      }));
    },
    tint: applyTint
  };
  if (o.scene) api.draw(o.scene);
  return api;
}

/**
 * Add a transparent full-size hot-spot button over a screen (opens the tool). Keyboard reachable.
 * @param {{slot:HTMLElement}} screenHandle
 * @param {string} label accessible name
 * @param {()=>void} onActivate
 * @returns {HTMLButtonElement}
 */
export function addHotspot(screenHandle, label, onActivate) {
  const b = h('button', { type: 'button', class: 'c2-hot', 'aria-label': label, title: label });
  b.addEventListener('click', e => { e.preventDefault(); onActivate(); });
  screenHandle.slot.append(b);
  return b;
}

/**
 * Build the action emitter for a front: `ctx.action(name, payload)` when the app supplied it (index.js then also
 * routes panel button actions there), else DOM events from the panel (`input` with `{action}` for the chassis
 * `onAction`, plus `dwb-device-action` carrying the payload).
 * @param {{action?:Function}} ctx
 * @param {()=>HTMLElement|null} getEl
 * @returns {(name:string,payload?:object)=>void}
 */
export function makeFire(ctx, getEl) { return makeAction(ctx, getEl); }

/**
 * Wrap a kit panel into a front: finish, device-kind attribute, link lamp under the nameplate, action
 * routing and the `dwbUpdate` / `dwbLive` / `dwbState` hooks.
 * @param {object} ctx front context from RackView
 * @param {object} spec panel spec
 * @param {{kind:string, finish?:string|object, lampColor?:string, noLamp?:boolean, onUpdate?:(device:object,live:object)=>void, onLive?:(live:object,id:string)=>void,
 *   onState?:(state:object)=>void}} o
 * @returns {{el:HTMLElement, fire:(name:string,payload?:object)=>void, lamp:ReturnType<typeof lamp>|null, refreshLamp:()=>void}}
 */
export function buildFront(ctx, spec, o) {
  ensureStyles();
  const device = ctx.device;
  const el = panel({ ...spec, deviceId: device.id });
  el.dataset.deviceKind = o.kind;
  if (o.finish) applyFinish(el, o.finish);
  const fire = makeFire(ctx, () => el);
  let current = device;
  let lastLive = ctx.live ?? {};
  let state = ctx.state ?? null;
  const badge = o.noLamp ? null : lamp({ color: o.lampColor ?? 'green' });
  if (badge) (el.querySelector('.dwb-section--brand') ?? el.querySelector('.dwb-panel__body'))?.append(badge.el);
  const refreshLamp = () => {
    if (!badge) return;
    const reported = liveOf(lastLive, 'status', current.id).connected;
    badge.set(lampState(current, typeof reported === 'boolean' ? reported : hasLinkCable(state, current.id)));
  };
  const baseUpdate = el.dwbUpdate;
  const baseLive = el.dwbLive;
  el.dwbUpdate = (next, live) => {
    current = next ?? current;
    if (live) lastLive = live;
    baseUpdate(next, live);
    refreshLamp();
    o.onUpdate?.(current, lastLive);
  };
  el.dwbLive = (live, id) => {
    lastLive = live ?? lastLive;
    baseLive(live, id);
    refreshLamp();
    o.onLive?.(lastLive, id ?? current.id);
  };
  /** Optional hook for the app: call with the new rack state when cables change (link lamp, patchbay LEDs). */
  el.dwbState = next => {
    state = next;
    refreshLamp();
    o.onState?.(next);
  };
  el.dwb.state = el.dwbState;
  refreshLamp();
  return { el, fire, lamp: badge, refreshLamp, current: () => current, live: () => lastLive, state: () => state };
}

/**
 * A group frame with a printed bracket title above a row of controls (silkscreen style). Returns the
 * wrapper (put it in a spacer) and the row to append controls to.
 * @param {string} title
 * @param {{gap?:number,gapMin?:number,titleGap?:number}} [o] knob gap (mm / min px) and gap under the bracket title (mm)
 * @returns {{el:HTMLElement,row:HTMLElement}}
 */
export function groupFrame(title, o = {}) {
  const row = h('div', { class: 'c2-group__row', style: { '--gap': o.gap, '--gmin': o.gapMin === undefined ? undefined : `${o.gapMin}px` } });
  const el = h('div', { class: 'c2-group', style: o.titleGap === undefined ? undefined : { '--tg': o.titleGap } }, h('div', { class: 'c2-group__title', 'aria-hidden': 'true' }, h('span', { text: title })), row);
  return { el, row };
}

/**
 * Kit knob for a descriptor parameter (range, step, unit, curve and options come from device-kinds so
 * the front can never disagree with the rack state). Extra look options pass through.
 * @param {string} kind device kind
 * @param {string} id parameter id (must exist in the descriptor)
 * @param {{params?:object}} device
 * @param {{label?:string,size?:number,style?:string,cap?:string,ring?:boolean,format?:(v:number)=>string}} [o]
 * @returns {ReturnType<typeof knob>}
 */
export function makeKnob(kind, id, device, o = {}) {
  const def = getKind(kind)?.params?.[id];
  if (!def) throw new Error(`${kind} has no parameter "${id}"`);
  return knob({ param: id, label: o.label ?? def.label, size: o.size ?? 12, style: o.style, cap: o.cap, ring: o.ring, def, value: device?.params?.[id] ?? def.initial, format: o.format });
}

/**
 * Register hand-built kit controls with a panel so `dwb.set / setMany / update` drive them and
 * `dwb.destroy` releases them.
 * @param {HTMLElement} el panel element from `panel()`
 * @param {Array<{param:string,set:Function,destroy?:Function}>} handles
 */
export function registerControls(el, handles) {
  for (const handle of handles) if (handle.param) el.dwb.controls.set(handle.param, handle);
  const base = el.dwb.destroy;
  el.dwb.destroy = () => { base(); for (const handle of handles) handle.destroy?.(); };
}

/**
 * Printed scale marks for a descriptor parameter: values are placed along the knob sweep through the same
 * value-to-position law the knob uses, so a printed numeral always sits where the pointer will be.
 * @param {string} kind device kind
 * @param {string} id parameter id
 * @param {Array<[number,string]>} pairs `[value, printed text]`
 * @returns {Array<{at:number,text:string}>}
 */
export function marksFor(kind, id, pairs) {
  const def = getKind(kind)?.params?.[id];
  if (!def) return [];
  const d = paramDef(def);
  return pairs.map(([value, text]) => ({ at: valueToNorm(value, d), text }));
}

/**
 * Build a bracketed knob group from compact definitions: kit knobs (descriptor ranges), printed scale marks
 * and sub-legends. Returns the wrapper element and the knob handles (register them with `registerControls`).
 * @param {string} kind device kind
 * @param {{params?:object}} device
 * @param {string} title printed bracket title
 * @param {Array<{id:string,label?:string,size?:number,cap?:string,style?:string,ring?:boolean,format?:Function,marks?:Array<[number,string]>,sub?:string,radius?:number}>} defs
 * @param {{gap?:number,gapMin?:number,titleGap?:number}} [o]
 * @returns {{el:HTMLElement,knobs:ReturnType<typeof knob>[]}}
 */
export function knobGroup(kind, device, title, defs, o = {}) {
  const group = groupFrame(title, o);
  const knobs = defs.map(d => {
    const k = makeKnob(kind, d.id, device, { label: d.label, size: d.size ?? 10, cap: d.cap, style: d.style, ring: d.ring, format: d.format });
    decorateKnob(k, { marks: marksFor(kind, d.id, d.marks ?? []).map(m => ({ ...m, radius: d.radius })), sub: d.sub });
    group.row.append(k.el);
    return k;
  });
  return { el: group.el, knobs };
}

/**
 * Put custom DOM into a panel spacer item and let the content size it.
 * @param {HTMLElement} el panel element
 * @param {string} id spacer id from the spec
 * @param {Node} content
 */
export function fillSpacer(el, id, content) {
  const spacer = el.dwb.byId.get(id).el;
  spacer.replaceChildren(content);
  spacer.removeAttribute('aria-hidden'); // the kit hides empty spacers; one carrying controls must stay in the a11y tree
  spacer.style.setProperty('width', 'auto');
  spacer.style.setProperty('height', 'auto');
}

/**
 * Level meter row: printed name, horizontal LED ladder and a dB readout. `set(undefined)` = no reading
 * (dark ladder, em dash); the ladder never moves on its own.
 * @param {string} label printed name ("In", "Out")
 * @param {{segments?:number,rangeDb?:number,width?:number}} [o] `width` in mm
 * @returns {{el:HTMLElement,ladder:ReturnType<typeof ladder>,set:(peak:number|null|undefined)=>void}}
 */
export function meterRow(label, o = {}) {
  const l = ladder({ segments: o.segments ?? 12, horizontal: true, rangeDb: o.rangeDb ?? 42, label: `${label} level` });
  const val = h('span', { class: 'c2-meter__val', text: EM_DASH });
  const el = h('div', { class: 'c2-meter', style: o.width ? { '--lw': o.width } : undefined }, h('span', { class: 'c2-meter__name', 'aria-hidden': 'true', text: label }), l.el, val);
  let last = EM_DASH;
  return {
    el, ladder: l,
    set(peak) {
      const ok = typeof peak === 'number' && Number.isFinite(peak) && peak >= 0;
      l.set(ok ? peak : 0);
      const text = ok ? formatPeakDb(peak) : EM_DASH;
      if (text !== last) { last = text; val.textContent = text; }
    }
  };
}

/**
 * A momentary key that fires a named action once per press (never on release) through `fire`. The raw kit
 * event is stopped here so the app sees exactly one `action(name, payload)` call per press.
 * `setDisabled(true)` greys the key and ignores presses (`aria-disabled`, still focusable so it can explain itself).
 * @param {(name:string,payload?:object)=>void} fire
 * @param {string} name action name
 * @param {{label:string,key?:string,shape?:string,led?:string|boolean,legend?:'cap'|'above'|'below',w?:number,h?:number,payload?:()=>object,title?:string}} o
 * @returns {{el:HTMLElement,control:HTMLElement,setDisabled:(on:boolean,why?:string)=>void,setLed:(on:boolean)=>void,destroy:()=>void}}
 */
export function actionKey(fire, name, o) {
  const key = button({ action: name, label: o.label, mode: 'momentary', shape: o.shape ?? 'rubber', key: o.key ?? 'grey', led: o.led, legend: o.legend ?? 'below', w: o.w, h: o.h });
  let disabled = false;
  key.control.dataset.c2Action = name;
  if (o.title) key.control.title = o.title;
  key.control.addEventListener('input', e => {
    e.stopPropagation();
    if (e.detail?.value === 1 && !disabled) fire(name, o.payload?.() ?? {});
  });
  return {
    el: key.el, control: key.control,
    setDisabled(on, why) {
      disabled = on === true;
      setAttr(key.control, 'aria-disabled', disabled ? 'true' : null);
      if (!disabled || why) setAttr(key.control, 'title', disabled ? why : o.title ?? '');
    },
    setLed(on) { key.led?.set(on === true); },
    destroy() { key.destroy(); }
  };
}

/**
 * Row of small indicator LEDs with a printed number under each. Read-only: the lit state comes only from
 * `setAll` / `set` (real data); nothing blinks by itself.
 * @param {number} n count
 * @param {{color?:string,names?:string[],marks?:string[]}} [o] `names` accessible names, `marks` printed text
 * @returns {{el:HTMLElement,set:(i:number,on:boolean)=>void,setAll:(list:Array<boolean>|null)=>void}}
 */
export function ledStrip(n, o = {}) {
  const leds = [];
  const cells = [];
  for (let i = 0; i < n; i++) {
    const l = led({ color: o.color ?? 'green', size: 2.6, on: false, label: o.names?.[i] ?? String(i + 1) });
    leds.push(l);
    cells.push(h('span', {}, l.el, h('i', { 'aria-hidden': 'true', text: o.marks?.[i] ?? String(i + 1) })));
  }
  const el = h('div', { class: 'c2-leds', role: 'group', 'aria-label': o.label ?? 'Indicators' }, ...cells);
  return {
    el,
    set(i, on) { leds[i]?.set(on === true); },
    setAll(list) { leds.forEach((l, i) => l.set(Array.isArray(list) && list[i] === true)); }
  };
}

/**
 * Vertical state list: one LED and printed word per state; `set(name)` lights exactly the matching one
 * (`null` lights none, the honest state for a missing reading).
 * @param {string[]} names printed state names
 * @param {{color?:string,title?:string}} [o]
 * @returns {{el:HTMLElement,set:(name:string|null)=>void}}
 */
export function statusList(names, o = {}) {
  const rows = new Map();
  for (const name of names) {
    const l = led({ color: o.color ?? 'green', size: 2.6, on: false });
    const row = h('span', { 'data-on': '0' }, l.el, h('i', { text: name }));
    rows.set(name, { row, l });
  }
  const list = h('div', { class: 'c2-status', role: 'group', 'aria-label': o.title ?? 'Status' }, ...[...rows.values()].map(r => r.row));
  const el = o.title ? h('div', { class: 'c2-stack' }, h('span', { class: 'c2-title', 'aria-hidden': 'true', text: o.title }), list) : list;
  let current = null;
  return {
    el,
    set(name) {
      const next = typeof name === 'string' && rows.has(name) ? name : null;
      if (next === current) return;
      current = next;
      for (const [key, r] of rows) { const on = key === next; r.l.set(on); r.row.dataset.on = on ? '1' : '0'; }
      list.setAttribute('aria-label', `${o.title ?? 'Status'}: ${next ?? 'unknown'}`);
    }
  };
}

/**
 * Smallest and largest of a numeric list ignoring non-finite values.
 * @param {number[]} list
 * @returns {{lo:number,hi:number}|null}
 */
export function extent(list) {
  let lo = Infinity, hi = -Infinity;
  for (const v of list) if (typeof v === 'number' && Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
  return lo <= hi ? { lo, hi } : null;
}

/**
 * Log-spaced values from `lo` to `hi` inclusive.
 * @param {number} lo
 * @param {number} hi
 * @param {number} n points (>= 2)
 * @returns {number[]}
 */
export function logSpace(lo, hi, n) {
  const count = Math.max(2, Math.round(n));
  const a = Math.log(lo), b = Math.log(hi);
  return Array.from({ length: count }, (_, i) => Math.exp(a + (b - a) * i / (count - 1)));
}
