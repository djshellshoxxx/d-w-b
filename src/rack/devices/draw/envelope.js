// Synth screen scene (SY-2): waveform cycles, attack / hold / release envelope and a low-pass response
// curve with its cutoff marker, all drawn from the instrument's real parameters, plus an optional
// segmented level strip from a real peak reading. The curves are a sketch of the parameter settings, not
// a measurement of the audio. Pure; unit-tested in node. MIT licence.
import { scene, polylinePath, rectsPath, segmentsPath, clamp, fin, EM_DASH } from './scene.js';
import { formatHz, formatSeconds } from './format.js';

/** Waveform names in the SY-2 selector order. */
export const WAVEFORMS = Object.freeze(['sine', 'triangle', 'sawtooth', 'square']);
const SHORT = { sine: 'SINE', triangle: 'TRI', sawtooth: 'SAW', square: 'SQR' };

/**
 * One period of a waveform as polyline points in 0..1 x and -1..1 y.
 * @param {string} kind one of WAVEFORMS
 * @param {number} cycles number of periods
 * @returns {Array<[number,number]>}
 */
export function wavePoints(kind, cycles = 2) {
  const pts = [];
  const n = clamp(Math.round(cycles), 1, 8);
  for (let c = 0; c < n; c++) {
    const x0 = c / n, w = 1 / n;
    switch (kind) {
      case 'triangle': pts.push([x0, 0], [x0 + w * 0.25, 1], [x0 + w * 0.75, -1]); break;
      case 'sawtooth': pts.push([x0, -1], [x0 + w, 1]); pts.push([x0 + w, -1]); break;
      case 'square': pts.push([x0, 1], [x0 + w * 0.5, 1], [x0 + w * 0.5, -1], [x0 + w, -1], [x0 + w, 1]); break;
      default: for (let i = 0; i < 24; i++) pts.push([x0 + w * i / 24, Math.sin(2 * Math.PI * i / 24)]);
    }
  }
  pts.push([1, kind === 'sawtooth' ? 1 : kind === 'square' ? 1 : 0]);
  return pts;
}

/**
 * Two-pole low-pass magnitude (dB) at a frequency.
 * @param {number} f
 * @param {number} fc cutoff
 * @returns {number}
 */
export function lowpassDb(f, fc) { return -10 * Math.log10(1 + (f / Math.max(1, fc)) ** 4); }

/**
 * Envelope polyline points in 0..1 (x right, y up) with a log-compressed time axis so both a 5 ms and a
 * 2 s stage stay readable.
 * @param {number} attack seconds
 * @param {number} release seconds
 * @returns {Array<[number,number]>}
 */
export function envelopePoints(attack, release) {
  const a = clamp(attack, 0.001, 4), r = clamp(release, 0.001, 8);
  const wa = 0.06 + 0.3 * (Math.log(a / 0.001) / Math.log(4 / 0.001));
  const wr = 0.06 + 0.3 * (Math.log(r / 0.001) / Math.log(8 / 0.001));
  const hold = 0.22;
  const total = wa + hold + wr;
  return [[0, 0], [wa / total, 1], [(wa + hold) / total, 1], [1, 0]];
}

/** Number of segments in the level strip. */
export const STRIP_SEGMENTS = 24;

/**
 * Lit segment count for a linear peak on a -48..0 dB strip.
 * @param {number|undefined} peak
 * @param {number} [n]
 * @returns {number} 0..n
 */
export function stripLit(peak, n = STRIP_SEGMENTS) {
  if (typeof peak !== 'number' || !(peak > 0)) return 0;
  return Math.min(n, Math.ceil(clamp((20 * Math.log10(peak) + 48) / 48, 0, 1) * n - 1e-9));
}

/**
 * Build the synth screen scene.
 * @param {{waveform?:number|string, attack?:number, release?:number, cutoff?:number, level?:number, peak?:number|null, w?:number, h?:number}} o
 * @returns {ReturnType<typeof scene>}
 */
export function synthScene(o = {}) {
  const w = clamp(o.w ?? 150, 60, 800), h = clamp(o.h ?? 52, 30, 400);
  const kind = typeof o.waveform === 'string' && WAVEFORMS.includes(o.waveform) ? o.waveform : WAVEFORMS[clamp(Math.round(fin(o.waveform, 1)), 0, 3)];
  const attack = fin(o.attack, 0.01), release = fin(o.release, 0.2), cutoff = clamp(o.cutoff ?? 8000, 20, 22000), level = clamp(o.level ?? 0.7, 0, 1);
  const gap = 3, pw = (w - gap * 2) / 3, top = 8, stripH = 3.2, ph = h - top - stripH - 5;
  const px = i => i * (pw + gap);
  const map = (pane, pts, yMode) => pts.map(([x, y]) => [px(pane) + 1 + x * (pw - 2), yMode === 'bi' ? top + ph / 2 - y * (ph / 2 - 2) * level : top + ph - 1 - y * (ph - 3) * level]);
  const wave = polylinePath(map(0, wavePoints(kind, 2), 'bi'));
  const envPts = map(1, envelopePoints(attack, release), 'up');
  const env = polylinePath(envPts);
  const envFill = polylinePath([...envPts, [px(1) + pw - 1, top + ph - 1], [px(1) + 1, top + ph - 1]], true);
  const flt = [];
  for (let i = 0; i <= 40; i++) {
    const f = 20 * (20000 / 20) ** (i / 40);
    const db = clamp(lowpassDb(f, cutoff), -48, 0);
    flt.push([px(2) + 1 + (i / 40) * (pw - 2), top + 2 + (-db / 48) * (ph - 4)]);
  }
  const fx = px(2) + 1 + (Math.log(cutoff / 20) / Math.log(20000 / 20)) * (pw - 2);
  const fltFill = polylinePath([...flt, [px(2) + pw - 1, top + ph - 1], [px(2) + 1, top + ph - 1]], true);
  const lit = stripLit(o.peak);
  const sw = (w - 2) / STRIP_SEGMENTS, strip = [], stripOn = [];
  for (let i = 0; i < STRIP_SEGMENTS; i++) (i < lit ? stripOn : strip).push([1 + i * sw, h - stripH - 1, sw * 0.78, stripH]);
  const grid = [];
  for (let p = 0; p < 3; p++) { grid.push([px(p), top + ph / 2, px(p) + pw, top + ph / 2]); grid.push([px(p), top, px(p), top + ph], [px(p) + pw, top, px(p) + pw, top + ph]); }
  const layers = [
    { key: 'grid', cls: 'grid', d: segmentsPath(grid) },
    { key: 'envfill', cls: 'fill', d: envFill },
    { key: 'fltfill', cls: 'fill', d: fltFill },
    { key: 'wave', cls: 'trace', d: wave },
    { key: 'env', cls: 'trace', d: env },
    { key: 'flt', cls: 'trace', d: polylinePath(flt) },
    { key: 'cut', cls: 'marker', d: segmentsPath([[fx, top, fx, top + ph]]) },
    { key: 'stripoff', cls: 'strip', d: rectsPath(strip) },
    { key: 'stripon', cls: 'strip on', d: rectsPath(stripOn) }
  ];
  const ts = Math.max(3.2, Math.min(5, h * 0.09));
  const texts = [
    { key: 't-wave', x: px(0) + 1, y: top - 2.2, text: `WAVE ${SHORT[kind]}`, cls: 'text', size: ts },
    { key: 't-env', x: px(1) + 1, y: top - 2.2, text: 'ENV', cls: 'text', size: ts },
    { key: 't-ar', x: 1, y: h - stripH - 2.2, text: `A ${formatSeconds(attack)}  R ${formatSeconds(release)}`, cls: 'text dim', size: ts },
    { key: 't-flt', x: px(2) + 1, y: top - 2.2, text: `LPF ${formatHz(cutoff)}`, cls: 'text', size: ts },
    { key: 't-peak', x: w - 1, y: h - stripH - 2.2, text: o.peak === undefined || o.peak === null ? `PEAK ${EM_DASH}` : `PEAK ${o.peak > 0 ? (20 * Math.log10(o.peak)).toFixed(1) : '-inf'} dB`, cls: 'text dim', anchor: 'end', size: ts }
  ];
  return scene(w, h, layers, texts, { label: `Synth sketch: ${kind}, attack ${formatSeconds(attack)}, release ${formatSeconds(release)}, cutoff ${formatHz(cutoff)}` });
}
