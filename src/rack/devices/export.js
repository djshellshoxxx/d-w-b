// EX-2 "Export": 2U render front, a slate unit with a cyan vacuum-fluorescent style display, a red RENDER key
// and a CANCEL key, modelled on the 2U mastering recorders in docs/HARDWARE_REFERENCE.md. The display shows the
// real render state from `live.telemetry[id]` (state, progress 0..1, format, filename, bytes); with no
// telemetry every field prints hyphens and nothing moves. RENDER emits `render`, CANCEL emits `cancel` (only
// while a render is running), the display opens the export tool (`open`). The FILE slot is a printed recess:
// there is no disc and nothing is burned, the result is a downloaded file. MIT licence.
import { getKind } from '../core/device-kinds.js';
import {
  EM_DASH, clamp, buildFront, fillSpacer, addHotspot, actionKey, statusList, readLive, ensureStyles
} from './c2-common.js';
import { h, lcd, segment } from '../ui/kit.js';

export const KIND = 'export';
/** Actions this front can emit. */
export const ACTIONS = Object.freeze(['open', 'render', 'cancel']);

const BAR_CELLS = 17;
const STATES = Object.freeze(['idle', 'rendering', 'done', 'error', 'cancelled']);

// ------------------------------------------------------------------ pure helpers

/**
 * Byte count as a short size ("18.4 MB"), or an em dash when unknown.
 * @param {number|null|undefined} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return EM_DASH;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/**
 * Progress bar for the character display: filled cells as the full-block glyph, the rest as dots, then the
 * percentage. Missing progress gives an all-hyphen bar.
 * @param {number|null|undefined} progress 0..1
 * @param {number} [cells]
 * @returns {string}
 */
export function progressBar(progress, cells = BAR_CELLS) {
  if (typeof progress !== 'number' || !Number.isFinite(progress)) return `${'-'.repeat(cells)} ---%`;
  const p = clamp(progress, 0, 1);
  const full = Math.round(p * cells);
  return `${'█'.repeat(full)}${'.'.repeat(cells - full)} ${String(Math.round(p * 100)).padStart(3)}%`;
}

/**
 * Everything the front prints and enables, derived from sanitised telemetry.
 * @param {{state?:string,progress?:number,format?:string,filename?:string,bytes?:number}|null|undefined} t
 * @returns {{lines:string[], percent:number|null, state:string|null, canRender:boolean, canCancel:boolean}}
 */
export function exportReadout(t) {
  const state = STATES.includes(t?.state) ? t.state : null;
  const pad = (s, n = 24) => String(s).replace(/[^\x20-\x7e\u2588]/g, '?').toUpperCase().slice(0, n).padEnd(n);
  const word = { idle: 'READY', rendering: 'RENDERING', done: `DONE  ${formatBytes(t?.bytes) === EM_DASH ? '' : formatBytes(t?.bytes)}`.trimEnd(), error: 'RENDER FAILED', cancelled: 'CANCELLED' }[state] ?? '----';
  const progress = state === 'done' ? 1 : state === 'idle' || state === null ? (typeof t?.progress === 'number' ? t.progress : null) : t?.progress;
  return {
    lines: [
      pad(t?.filename ? t.filename : state === null ? 'NO EXPORT DATA' : 'NO FILE YET'),
      pad(`FORMAT ${t?.format ? t.format : '----'}`),
      pad(state === null ? progressBar(null) : progressBar(progress)),
      pad(word)
    ],
    percent: typeof progress === 'number' && state !== null ? Math.round(clamp(progress, 0, 1) * 100) : null,
    state,
    canRender: state !== 'rendering',
    canCancel: state === 'rendering'
  };
}

/**
 * Accessible description of the display (the hotspot's name).
 * @param {ReturnType<typeof exportReadout>} r
 * @returns {string}
 */
export function describeExport(r) {
  const state = r.state ? `${r.state}${r.state === 'rendering' && r.percent !== null ? `, ${r.percent} percent` : ''}` : 'no data';
  return `Export display: ${state}. Open the export tool`;
}

// ------------------------------------------------------------------ panel

/**
 * Static panel spec.
 * @param {{name?:string}} device
 * @returns {object}
 */
export function exportSpec(device) {
  return {
    units: 2, name: device?.name ?? 'Export', model: 'EX-2', theme: { finish: 'black', accent: '#ff3b30', legend: '#f1f1ee' },
    sections: [
      { items: [{ type: 'spacer', id: 'state', w: 26, h: 44 }] },
      { grow: 2, items: [{ type: 'spacer', id: 'display', w: 108, h: 62 }] },
      { items: [{ type: 'spacer', id: 'keys', w: 56, h: 62 }] }
    ]
  };
}

/**
 * Build the EX-2 front.
 * @param {{device:object, live?:object, action?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  const device = ctx.device;
  if (!getKind(KIND)) throw new Error('export descriptor missing');
  ensureStyles();
  let hotspot = null;
  const built = buildFront(ctx, exportSpec(device), {
    kind: KIND, finish: { '--p1': '#464a50', '--p2': '#2b2e33', '--ear1': '#53575e', '--ear2': '#2f3237' }, lampColor: 'green',
    onUpdate: (_next, live) => paint(live),
    onLive: live => paint(live)
  });
  const { el } = built;

  const state = statusList(['Idle', 'Rendering', 'Done', 'Error', 'Cancelled'], { title: 'Render', color: 'green' });
  fillSpacer(el, 'state', state.el);

  // display: character VFD with a transparent hot-spot over it
  const vfd = lcd({ cols: 24, rows: 4, tint: 'vfd', label: 'Export status', text: exportReadout(null).lines.join('\n') });
  const lcdBox = h('div', { class: 'c2-lcdbox' }, vfd.el);
  hotspot = addHotspot({ slot: lcdBox }, describeExport(exportReadout(null)), () => built.fire('open', { tool: 'export' }));
  const bay = h('div', { class: 'c2-bay', 'aria-hidden': 'true', style: { '--w': 108, '--h': 7 } });
  const bayLabel = h('span', { class: 'c2-note', 'aria-hidden': 'true', text: 'FILE OUT' });
  fillSpacer(el, 'display', h('div', { class: 'c2-aside' }, lcdBox, h('div', { class: 'c2-aside__row', style: { gap: '0' } }, bay), bayLabel));

  // percent readout and the two keys
  const pct = segment({ digits: 3, color: 'red', text: '---', label: 'Render progress in percent' });
  const render = actionKey(built.fire, 'render', { label: 'Render', key: 'red', shape: 'rubber', led: 'red', legend: 'below', w: 16, h: 9, payload: () => ({ tool: 'export' }), title: 'Render the mixdown' });
  const cancel = actionKey(built.fire, 'cancel', { label: 'Cancel', key: 'grey', shape: 'rubber', legend: 'below', w: 16, h: 9, payload: () => ({ tool: 'export' }), title: 'Cancel the running render' });
  fillSpacer(el, 'keys', h('div', { class: 'c2-aside' },
    h('span', { class: 'c2-note', 'aria-hidden': 'true', text: 'PROGRESS %' }), pct.el,
    h('div', { class: 'c2-aside__row' }, render.el, cancel.el)));

  let lastText = '';
  let lastDescription = '';
  function paint(live) {
    const t = readLive(live, device.id, KIND).t;
    const r = exportReadout(t);
    const text = r.lines.join('\n');
    if (text !== lastText) { lastText = text; vfd.set(text); }
    pct.set(r.percent === null ? '---' : String(r.percent));
    state.set(r.state ? r.state[0].toUpperCase() + r.state.slice(1) : null);
    render.setDisabled(!r.canRender, 'A render is already running');
    cancel.setDisabled(!r.canCancel, 'Nothing is rendering');
    render.setLed(r.state === 'rendering');
    const description = describeExport(r);
    if (description !== lastDescription) { lastDescription = description; hotspot.setAttribute('aria-label', description); hotspot.title = description; }
  }
  const baseDestroy = el.dwb.destroy;
  el.dwb.destroy = () => { baseDestroy(); render.destroy(); cancel.destroy(); };
  paint(ctx.live);
  return el;
}
