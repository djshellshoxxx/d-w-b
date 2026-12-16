// EQ-3 "Contour": 1U three-band equaliser front. Matte black unit, three silver-capped band knobs under a
// printed bracket, a curve screen plotted from the real biquad response of the current parameters (the same
// RBJ cookbook coefficients as the Web Audio filters the audio adapter builds from EQ_BANDS: low shelf 200 Hz,
// peaking 1 kHz at Q 1, high shelf 3 kHz) and IN / OUT LED ladders fed by real meter data. The screen
// represents the effects tool: click / Enter emits the `open` action. Pure maths first (unit-tested in node),
// DOM second. A missing meter reading prints an em dash and leaves the ladder dark. MIT licence.
import { getKind } from '../core/device-kinds.js';
import { EQ_BANDS } from '../../core/effects-nodes.js';
import { polylinePath, segmentsPath, rectsPath } from './draw/scene.js';
import {
  scene, clamp, fin, EM_DASH, buildFront, groupFrame, makeKnob, registerControls, mountScreen, addHotspot, meterRow,
  logSpace, signed, readLive, decorateKnob
} from './c2-common.js';
import { h } from '../ui/kit.js';

export const KIND = 'contour-eq';
/** Actions this front can emit. */
export const ACTIONS = Object.freeze(['open']);

const SAMPLE_RATE = 48000;
const F_LO = 20;
const F_HI = 20000;
/** Plotted range, dB (a little beyond the knobs' +-12 so overlapping bands stay on screen). */
export const RANGE_DB = 15;

// ------------------------------------------------------------------ pure maths

/**
 * Biquad coefficients exactly as the Web Audio specification derives them from the RBJ cookbook (shelves use
 * S = 1, the peaking filter uses Q), normalised so a0 = 1.
 * @param {'lowshelf'|'peaking'|'highshelf'} type
 * @param {number} f0 centre / corner frequency (Hz)
 * @param {number} gainDb band gain
 * @param {number} [fs] sample rate (Hz)
 * @param {number} [q] peaking Q (ignored by the shelves)
 * @returns {{b0:number,b1:number,b2:number,a1:number,a2:number}}
 */
export function biquadCoefficients(type, f0, gainDb, fs = SAMPLE_RATE, q = 1) {
  const A = 10 ** (fin(gainDb) / 40);
  const w0 = 2 * Math.PI * clamp(f0, 1, fs / 2 - 1) / fs;
  const cos = Math.cos(w0), sin = Math.sin(w0);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'peaking') {
    const alpha = sin / (2 * Math.max(q, 1e-3));
    b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A;
    a0 = 1 + alpha / A; a1 = -2 * cos; a2 = 1 - alpha / A;
  } else {
    const alpha = sin / 2 * Math.SQRT2;
    const k2 = 2 * Math.sqrt(A) * alpha;
    if (type === 'lowshelf') {
      b0 = A * ((A + 1) - (A - 1) * cos + k2); b1 = 2 * A * ((A - 1) - (A + 1) * cos); b2 = A * ((A + 1) - (A - 1) * cos - k2);
      a0 = (A + 1) + (A - 1) * cos + k2; a1 = -2 * ((A - 1) + (A + 1) * cos); a2 = (A + 1) + (A - 1) * cos - k2;
    } else {
      b0 = A * ((A + 1) + (A - 1) * cos + k2); b1 = -2 * A * ((A - 1) + (A + 1) * cos); b2 = A * ((A + 1) + (A - 1) * cos - k2);
      a0 = (A + 1) - (A - 1) * cos + k2; a1 = 2 * ((A - 1) - (A + 1) * cos); a2 = (A + 1) - (A - 1) * cos - k2;
    }
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

/**
 * Magnitude (dB) of a biquad at one frequency.
 * @param {{b0:number,b1:number,b2:number,a1:number,a2:number}} c normalised coefficients
 * @param {number} f frequency (Hz)
 * @param {number} [fs]
 * @returns {number}
 */
export function biquadMagnitudeDb(c, f, fs = SAMPLE_RATE) {
  const w = 2 * Math.PI * clamp(f, 0, fs / 2) / fs;
  const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = c.b0 + c.b1 * c1 + c.b2 * c2, ni = -(c.b1 * s1 + c.b2 * s2);
  const dr = 1 + c.a1 * c1 + c.a2 * c2, di = -(c.a1 * s1 + c.a2 * s2);
  const num = nr * nr + ni * ni, den = dr * dr + di * di;
  return 10 * Math.log10(Math.max(num, 1e-30) / Math.max(den, 1e-30));
}

/**
 * Gain of one EQ band at one frequency.
 * @param {number} bandIndex index into EQ_BANDS (0 low, 1 mid, 2 high)
 * @param {number} gainDb
 * @param {number} f
 * @param {number} [fs]
 * @returns {number}
 */
export function bandResponseDb(bandIndex, gainDb, f, fs = SAMPLE_RATE) {
  const band = EQ_BANDS[bandIndex];
  if (!band) return 0;
  return biquadMagnitudeDb(biquadCoefficients(band[0], band[1], gainDb, fs, 1), f, fs);
}

/**
 * The EQ's total response (dB) at each frequency: the three biquads in series, so the dB responses add.
 * @param {{low?:number,mid?:number,high?:number}} params band gains in dB
 * @param {number[]} freqs
 * @param {number} [fs]
 * @returns {number[]}
 */
export function eqResponseDb(params, freqs, fs = SAMPLE_RATE) {
  const coefs = EQ_BANDS.map(([type, f0, id]) => biquadCoefficients(type, f0, fin(params?.[id]), fs, 1));
  return freqs.map(f => coefs.reduce((sum, c) => sum + biquadMagnitudeDb(c, f, fs), 0));
}

const xOf = (f, w) => w * Math.log(clamp(f, F_LO, F_HI) / F_LO) / Math.log(F_HI / F_LO);
const yOf = (db, h2) => h2 / 2 - clamp(db, -RANGE_DB, RANGE_DB) / RANGE_DB * (h2 / 2 - 1);

/**
 * Scene for the curve screen (viewBox 200 x 66): log frequency grid, dB grid, the response curve, a filled
 * area to the 0 dB line and one marker per band at its centre frequency.
 * @param {{low?:number,mid?:number,high?:number}} params
 * @param {{w?:number,h?:number,points?:number,fs?:number}} [o]
 * @returns {ReturnType<typeof scene>}
 */
export function eqScene(params, o = {}) {
  const w = o.w ?? 200, hh = o.h ?? 66;
  const freqs = logSpace(F_LO, F_HI, o.points ?? 120);
  const db = eqResponseDb(params, freqs, o.fs ?? SAMPLE_RATE);
  const pts = freqs.map((f, i) => [xOf(f, w), yOf(db[i], hh)]);
  const zero = yOf(0, hh);
  const decades = [];
  for (const base of [10, 100, 1000, 10000]) for (const m of [1, 2, 3, 4, 5, 6, 7, 8, 9]) { const f = base * m; if (f > F_LO && f < F_HI) decades.push(f); }
  const major = [100, 1000, 10000];
  const grid = [];
  for (const f of decades) grid.push([xOf(f, w), 0, xOf(f, w), hh]);
  const rows = [];
  for (const d of [-12, -6, 6, 12]) rows.push([0, yOf(d, hh), w, yOf(d, hh)]);
  const area = pts.length ? polylinePath([[pts[0][0], zero], ...pts, [pts[pts.length - 1][0], zero]], true) : '';
  const marks = [], stems = [];
  EQ_BANDS.forEach(([, f0, id]) => {
    const x = xOf(f0, w);
    const y = yOf(bandResponseDb(EQ_BANDS.findIndex(b => b[2] === id), fin(params?.[id]), f0, o.fs ?? SAMPLE_RATE), hh);
    stems.push([x, zero, x, y]);
    marks.push([x - 1.6, y - 1.6, 3.2, 3.2]);
  });
  return scene(w, hh, [
    { key: 'grid', cls: 'grid', d: segmentsPath([...grid, ...rows]) },
    { key: 'axis', cls: 'axis', d: segmentsPath([[0, zero, w, zero], ...major.map(f => [xOf(f, w), 0, xOf(f, w), hh])]) },
    { key: 'area', cls: 'area', d: area },
    { key: 'stems', cls: 'faint', d: segmentsPath(stems) },
    { key: 'curve', cls: 'curve', d: polylinePath(pts) },
    { key: 'dots', cls: 'dot', d: rectsPath(marks) }
  ], [], { label: `EQ response: low ${signed(params?.low, 1, ' dB')}, mid ${signed(params?.mid, 1, ' dB')}, high ${signed(params?.high, 1, ' dB')}` });
}

/** Axis labels as fractions of the screen (rendered as HTML so type keeps a readable minimum size). */
export const EQ_AXIS_LABELS = Object.freeze([
  { x: 0.005, y: 0.5 - 12 / RANGE_DB / 2, text: '+12', anchor: 'start', vAnchor: 'middle' },
  { x: 0.005, y: 0.5, text: '0', anchor: 'start', vAnchor: 'middle' },
  { x: 0.005, y: 0.5 + 12 / RANGE_DB / 2, text: '-12', anchor: 'start', vAnchor: 'middle' },
  { x: xOf(100, 1), y: 0.985, text: '100', anchor: 'middle', vAnchor: 'bottom' },
  { x: xOf(1000, 1), y: 0.985, text: '1K', anchor: 'middle', vAnchor: 'bottom' },
  { x: xOf(10000, 1), y: 0.985, text: '10K', anchor: 'middle', vAnchor: 'bottom' },
  { x: 0.995, y: 0.04, text: 'dB / Hz', anchor: 'end', vAnchor: 'top' }
]);

/**
 * Plain-language description of the current curve for the screen button's accessible name.
 * @param {{low?:number,mid?:number,high?:number}} params
 * @returns {string}
 */
export function describeEq(params) {
  return `EQ curve: low shelf ${signed(params?.low, 1, ' dB')} at 200 hertz, mid peak ${signed(params?.mid, 1, ' dB')} at 1 kilohertz, high shelf ${signed(params?.high, 1, ' dB')} at 3 kilohertz. Open the effects editor`;
}

// ------------------------------------------------------------------ panel

const BAND_SUB = Object.freeze({ low: '200 Hz', mid: '1 kHz', high: '3 kHz' });

/**
 * Static panel spec (everything except the hand-built knob group, which is added by `front`).
 * @param {{name?:string}} device
 * @returns {object}
 */
export function eqSpec(device) {
  return {
    units: 1, name: device?.name ?? 'Contour', model: 'EQ-3', theme: { finish: 'black', accent: '#36d1c4', legend: '#cfe9e6' },
    sections: [
      { items: [{ type: 'button', param: 'power', label: 'In', mode: 'toggle', shape: 'square', key: 'grey', led: 'green', legend: 'below', w: 9, h: 6, on: !device?.bypassed }] },
      { items: [{ type: 'spacer', id: 'bands', w: 62, h: 34 }] },
      { grow: 1, items: [{ type: 'screen', id: 'curve', w: 112, h: 33, kind: 'crt', tint: 'dark', label: 'EQ response curve' }] },
      { items: [{ type: 'spacer', id: 'meters', w: 44, h: 18 }] }
    ]
  };
}

/**
 * Build the EQ-3 front.
 * @param {{device:object, descriptor?:object, state?:object, live?:object, compact?:boolean, action?:Function, setParam?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  const device = ctx.device;
  const spec = eqSpec(device);
  let params = { ...device.params };
  let screenApi = null;
  let hotspot = null;
  const built = buildFront(ctx, spec, {
    kind: KIND,
    finish: 'matteBlack',
    lampColor: 'cyan',
    onUpdate: (next, live) => { params = { ...next.params }; paint(live); },
    onLive: live => paintMeters(live)
  });
  const { el } = built;
  const kdef = getKind(KIND);
  if (!kdef) throw new Error('contour-eq descriptor missing');

  // band knobs under a printed bracket
  const group = groupFrame('EQ · 3 BAND', { gap: 12, gapMin: 18, titleGap: 3.2 });
  const knobs = EQ_BANDS.map(([, , id]) => {
    const k = makeKnob(KIND, id, device, { label: id === 'low' ? 'Low' : id === 'mid' ? 'Mid' : 'High', size: 10, cap: 'silver', style: 'skirt' });
    decorateKnob(k, { marks: [{ at: 0, text: '-12' }, { at: 0.5, text: '0', radius: 1.12 }, { at: 1, text: '+12' }], sub: BAND_SUB[id] });
    group.row.append(k.el);
    return k;
  });
  registerControls(el, knobs);
  el.dwb.byId.get('bands').el.replaceChildren(group.el);
  el.dwb.byId.get('bands').el.style.setProperty('width', 'auto');
  el.dwb.byId.get('bands').el.style.setProperty('height', 'auto');

  // screen
  const scr = el.dwb.byId.get('curve');
  screenApi = mountScreen(scr, { tint: 'cyan', scene: eqScene(params), preserve: 'none' });
  screenApi.labels(EQ_AXIS_LABELS);
  hotspot = addHotspot(scr, describeEq(params), () => built.fire('open', { tool: 'effects' }));

  // meters
  const inRow = meterRow('In', { width: 22 });
  const outRow = meterRow('Out', { width: 22 });
  const stack = h('div', { class: 'c2-stack' }, inRow.el, outRow.el);
  const meters = el.dwb.byId.get('meters').el;
  meters.replaceChildren(stack);
  meters.style.setProperty('width', 'auto');
  meters.style.setProperty('height', 'auto');

  function paintMeters(live) {
    const { t, m } = readLive(live, device.id, KIND);
    inRow.set(t?.peakIn);
    outRow.set(t?.peak ?? m?.peak);
  }
  function paint(live) {
    screenApi.draw(eqScene(params));
    const text = describeEq(params);
    hotspot.setAttribute('aria-label', text);
    hotspot.title = text;
    paintMeters(live);
  }
  paint(ctx.live);
  return el;
}

export { EM_DASH };
