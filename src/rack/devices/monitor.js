// MN-2 Monitor Controller (2U, after the Mackie Big Knob / PreSonus Monitor Station): dark unit with one big
// MONITOR knob (`level`) and printed 0..10 scale, a horizontal LED ladder per channel and a readout of the real
// peak, the phones jack with its own level (`hp-level`) and a link / engine chip. The ladders and the readout
// show only real telemetry (live-contract `monitor`: peak, peakL, peakR): when the engine reports one mixed
// peak, a single MIX ladder is lit; with nothing reported the unit stays dark and the readout shows hyphens.
// MIT licence.
import {
  panel, wireLifecycle, ensureDeviceStyles, h, ladder, lcd, chip, linkStatus, tintPanel, sectionItems, control, register, decorateKnob, scaleMarks, jack
} from './draw/parts.js';
import { lcdRow } from './draw/format.js';
import { setProp, setText } from '../ui/dom.js';

/** Kind id. */
export const KIND = 'monitor';
/** This front emits no actions (all controls are parameters). */
export const ACTIONS = Object.freeze([]);
/** No hold actions. */
export const HOLD_ACTIONS = Object.freeze([]);
/** Descriptor parameters reachable on the front (all of them). */
export const PARAMS = Object.freeze(['level', 'hp-level']);

/**
 * Peak text for the dot-matrix readout (no em dash glyph there): dB with one decimal, `-INF` for silence,
 * hyphens when there is no reading.
 * @param {number|null|undefined} peak linear
 * @returns {string}
 */
export function peakLcd(peak) {
  if (typeof peak !== 'number' || !Number.isFinite(peak) || peak < 0) return '---.-';
  if (peak === 0) return '-INF';
  return (20 * Math.log10(peak)).toFixed(1);
}

/**
 * Two readout rows (16 columns) from the device level parameter and the real peak.
 * @param {number} level 0..1 parameter value
 * @param {object|null} t sanitised monitor telemetry
 * @param {{peak?:number}|null} m meter
 * @returns {string}
 */
export function readoutText(level, t, m) {
  const pct = Number.isFinite(level) ? `${Math.round(Math.min(1, Math.max(0, level)) * 100)}%` : '---';
  const peak = typeof t?.peak === 'number' ? t.peak : typeof m?.peak === 'number' ? m.peak : Math.max(t?.peakL ?? NaN, t?.peakR ?? NaN);
  return `${lcdRow(`LEVEL ${pct}`, 16)}\n${lcdRow(`PEAK ${peakLcd(Number.isFinite(peak) ? peak : undefined)} DB`, 16)}`;
}

/**
 * Panel spec (pure).
 * @param {object} device
 * @param {object} descriptor
 * @returns {object}
 */
export function spec(device, descriptor) {
  return {
    units: descriptor.units, name: device.name ?? descriptor.name, model: descriptor.model, deviceId: device.id,
    theme: { finish: 'black', accent: '#4fc3f7', legend: '#d8e6ee' },
    sections: [
      { caption: 'Control room', items: [{ type: 'spacer', w: 36, h: 44 }] },
      { caption: 'Level', grow: 1, items: [{ type: 'spacer', w: 80, h: 30 }] },
      { caption: 'Phones', items: [{ type: 'spacer', w: 30, h: 36 }] }
    ]
  };
}

/**
 * Build the MN-2 front.
 * @param {{device:object,descriptor:object,live?:object}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  ensureDeviceStyles();
  const { device, descriptor } = ctx;
  const el = panel(spec(device, descriptor));
  tintPanel(el, { top: '#2e3238', bottom: '#15171a', ear: '#3a3f46', ear2: '#1a1c1f' });

  const level = control('knob', descriptor, 'level', { label: 'Monitor', size: 28, style: 'skirt', cap: 'silver' }, device);
  register(el, 'level', level);
  decorateKnob(level, scaleMarks(10, 1), { radius: 64 });
  sectionItems(el, 0).replaceChildren(level.el);

  const display = lcd({ cols: 16, rows: 2, tint: 'vfd', text: readoutText(NaN, null, null), label: 'Monitor readout' });
  const rowL = ladder({ segments: 24, horizontal: true, label: 'Left level', rangeDb: 48 });
  const rowR = ladder({ segments: 24, horizontal: true, label: 'Right level', rangeDb: 48 });
  for (const l of [rowL, rowR]) Object.assign(l.el.style, { width: 'calc(62 * var(--mm))', height: 'calc(3.4 * var(--mm))' });
  const tagL = h('i', { 'aria-hidden': 'true', class: 'dwb-dev-engrave', text: 'L' });
  const tagR = h('i', { 'aria-hidden': 'true', class: 'dwb-dev-engrave', text: 'R' });
  const lineL = h('div', { class: 'dwb-dev-row', style: { 'align-items': 'center', 'flex-wrap': 'nowrap' } }, tagL, rowL.el);
  const lineR = h('div', { class: 'dwb-dev-row', style: { 'align-items': 'center', 'flex-wrap': 'nowrap' } }, tagR, rowR.el);
  const link = chip('No link data');
  sectionItems(el, 1).replaceChildren(h('div', { class: 'dwb-dev-stack' }, h('div', { class: 'dwb-dev-inset' }, display.el), lineL, lineR, link.el));

  const hp = control('knob', descriptor, 'hp-level', { label: 'Phones', size: 12, cap: 'silver' }, device);
  register(el, 'hp-level', hp);
  decorateKnob(hp, scaleMarks(10, 5), { size: 's' });
  const phones = jack({ device: device.id, port: 'headphone', type: 'audio', dir: 'out', shape: 'trs', label: 'Phones', name: `${device.name ?? descriptor.name}: phones out` });
  sectionItems(el, 2).replaceChildren(h('div', { class: 'dwb-dev-stack' }, phones.el, hp.el));

  const paint = (dev, t, m) => {
    const split = typeof t?.peakL === 'number' || typeof t?.peakR === 'number';
    const mono = typeof t?.peak === 'number' ? t.peak : typeof m?.peak === 'number' ? m.peak : 0;
    setText(tagL, split ? 'L' : 'MIX');
    setProp(lineR, 'hidden', !split);
    rowL.set(split ? (t.peakL ?? 0) : mono);
    rowR.set(split ? (t.peakR ?? 0) : 0);
    display.set(readoutText(dev.params?.level ?? descriptor.params.level.initial, t, m));
    const st = linkStatus(t);
    link.set(t?.engine ? `Engine ${t.engine}` : st.text, t?.engine === 'running' ? 'on' : t?.engine === 'suspended' ? 'warn' : 'off');
  };
  wireLifecycle(el, device, KIND, paint, () => { rowL.destroy(); rowR.destroy(); });
  el.dwbUpdate(device, ctx.live);
  return el;
}
