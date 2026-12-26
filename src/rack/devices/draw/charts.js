// Shared chart scenes for rack screens (also used by the effect and tool fronts): waveform peaks,
// spectrum bars, a function plotted as a curve, and a segmented level strip. Pure functions that take
// real data and return a scene; an absent or empty data set returns an honest empty scene. MIT licence.
import { scene, polylinePath, rectsPath, segmentsPath, clamp, fin, EM_DASH } from './scene.js';

/**
 * Evenly spaced grid segments inside a box.
 * @param {number} w
 * @param {number} h
 * @param {number} cols
 * @param {number} rows
 * @returns {Array<[number,number,number,number]>}
 */
export function gridSegments(w, h, cols, rows) {
  const out = [];
  for (let i = 0; i <= cols; i++) out.push([w * i / cols, 0, w * i / cols, h]);
  for (let j = 0; j <= rows; j++) out.push([0, h * j / rows, w, h * j / rows]);
  return out;
}

/**
 * Waveform scene from min/max peak pairs in -1..1.
 * @param {Array<[number,number]>|undefined|null} peaks one pair per column
 * @param {{w?:number,h?:number,playhead?:number|null}} [o] `playhead` 0..1 of the width
 * @returns {ReturnType<typeof scene>}
 */
export function waveformScene(peaks, o = {}) {
  const w = clamp(o.w ?? 160, 20, 2000), h = clamp(o.h ?? 40, 10, 600);
  const ok = Array.isArray(peaks) && peaks.length > 0;
  const mid = h / 2, rects = [];
  if (ok) {
    const n = Math.min(peaks.length, 4000), cw = w / n;
    for (let i = 0; i < n; i++) {
      const [lo, hi] = peaks[i];
      const y1 = mid - clamp(hi, -1, 1) * (mid - 1), y2 = mid - clamp(lo, -1, 1) * (mid - 1);
      rects.push([i * cw, y1, Math.max(cw, 0.4), Math.max(0.4, y2 - y1)]);
    }
  }
  const layers = [
    { key: 'grid', cls: 'grid', d: segmentsPath([[0, mid, w, mid]]) },
    { key: 'wave', cls: 'trace fillmark', d: rectsPath(rects) },
    { key: 'play', cls: 'play', d: o.playhead === null || o.playhead === undefined ? '' : segmentsPath([[w * clamp(o.playhead, 0, 1), 0, w * clamp(o.playhead, 0, 1), h]]) }
  ];
  const texts = ok ? [] : [{ key: 'nodata', x: w / 2, y: h / 2 + 2, text: `${EM_DASH} NO AUDIO`, cls: 'text dim', anchor: 'middle', size: Math.max(4, Math.min(8, h * 0.18)) }];
  return scene(w, h, layers, texts, { empty: !ok, label: ok ? `Waveform, ${peaks.length} columns` : 'Waveform: no audio' });
}

/**
 * Spectrum bar scene from magnitudes 0..1.
 * @param {number[]|undefined|null} bins
 * @param {{w?:number,h?:number}} [o]
 * @returns {ReturnType<typeof scene>}
 */
export function spectrumScene(bins, o = {}) {
  const w = clamp(o.w ?? 160, 20, 2000), h = clamp(o.h ?? 40, 10, 600);
  const ok = Array.isArray(bins) && bins.length > 0;
  const rects = [];
  if (ok) {
    const n = Math.min(bins.length, 256), bw = w / n;
    for (let i = 0; i < n; i++) { const v = clamp(bins[i], 0, 1) * (h - 1); rects.push([i * bw + bw * 0.1, h - v, bw * 0.8, v]); }
  }
  const layers = [{ key: 'grid', cls: 'grid', d: segmentsPath(gridSegments(w, h, 8, 4)) }, { key: 'bars', cls: 'trace fillmark', d: rectsPath(rects) }];
  const texts = ok ? [] : [{ key: 'nodata', x: w / 2, y: h / 2 + 2, text: `${EM_DASH} NO SIGNAL`, cls: 'text dim', anchor: 'middle', size: Math.max(4, Math.min(8, h * 0.18)) }];
  return scene(w, h, layers, texts, { empty: !ok, label: ok ? 'Spectrum' : 'Spectrum: no signal' });
}

/**
 * Plot `f(x)` for x in 0..1 as a curve in a framed grid (EQ response, transfer curve, filter curve).
 * @param {(x:number)=>number} f returns 0..1 (0 = bottom)
 * @param {{w?:number,h?:number,steps?:number,cols?:number,rows?:number}} [o]
 * @returns {ReturnType<typeof scene>}
 */
export function curveScene(f, o = {}) {
  const w = clamp(o.w ?? 160, 20, 2000), h = clamp(o.h ?? 40, 10, 600), steps = clamp(Math.round(o.steps ?? 64), 4, 512);
  const pts = [];
  for (let i = 0; i <= steps; i++) { const x = i / steps; pts.push([x * w, h - clamp(fin(f(x), 0), 0, 1) * h]); }
  return scene(w, h, [{ key: 'grid', cls: 'grid', d: segmentsPath(gridSegments(w, h, o.cols ?? 8, o.rows ?? 4)) }, { key: 'curve', cls: 'trace', d: polylinePath(pts) }], [], { label: 'Curve' });
}

/**
 * Lit segment rects for a horizontal level strip (for tiny inline meters inside screens).
 * @param {number|undefined|null} level linear 0..1+
 * @param {number} n segments
 * @param {number} w
 * @param {number} h
 * @param {number} [rangeDb]
 * @returns {{on:Array<number[]>,off:Array<number[]>}}
 */
export function levelStrip(level, n, w, h, rangeDb = 48) {
  const lit = typeof level === 'number' && level > 0 ? Math.min(n, Math.ceil(clamp((20 * Math.log10(level) + rangeDb) / rangeDb, 0, 1) * n - 1e-9)) : 0;
  const on = [], off = [], sw = w / n;
  for (let i = 0; i < n; i++) (i < lit ? on : off).push([i * sw, 0, sw * 0.78, h]);
  return { on, off };
}
