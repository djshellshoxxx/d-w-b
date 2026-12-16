// Piano-roll thumbnail scene for the PC-4 / DR-2 screens: key strip, beat and bar grid, note blocks
// (three velocity bands), drum lanes and a playhead, all from the real project notes passed in. With no
// data it returns an honest dark grid and `empty: true`. Pure; unit-tested in node. MIT licence.
import { scene, rectsPath, segmentsPath, polylinePath, clamp, fin, EM_DASH } from './scene.js';

const BLACK = new Set([1, 3, 6, 8, 10]);
/** Drum voices in lane order (top to bottom). */
export const DRUM_LANES = Object.freeze(['hat', 'snare', 'kick']);

/**
 * Pitch range to show: the data's span padded to whole octave rows, never fewer than 12 rows.
 * @param {Array<{pitch:number}>} notes
 * @param {{lo?:number,hi?:number}} [fallback]
 * @returns {{lo:number,hi:number}}
 */
export function pitchRange(notes, fallback = { lo: 48, hi: 84 }) {
  const valid = Array.isArray(notes) ? notes.filter(isNote) : [];
  if (!valid.length) return { lo: fallback.lo ?? 48, hi: fallback.hi ?? 84 };
  let lo = 127, hi = 0;
  for (const n of valid) { if (n.pitch < lo) lo = n.pitch; if (n.pitch > hi) hi = n.pitch; }
  lo = Math.max(0, lo - 1); hi = Math.min(127, hi + 1);
  if (hi - lo < 11) { const pad = 11 - (hi - lo); lo = Math.max(0, lo - Math.floor(pad / 2)); hi = Math.min(127, lo + 11); }
  return { lo, hi };
}

/** A note usable for drawing: an object with a finite MIDI pitch 0..127. */
const isNote = n => n !== null && typeof n === 'object' && Number.isFinite(n.pitch) && n.pitch >= 0 && n.pitch <= 127;
/** A drum hit usable for drawing: an object with a string voice. */
const isHit = d => d !== null && typeof d === 'object' && typeof d.voice === 'string';

/**
 * Geometry shared by `rollScene` and `rollPlayhead`.
 * @param {{w:number,h:number,beats:number,lo:number,hi:number,drumLanes:boolean}} o
 * @returns {{kw:number,gx:number,gw:number,gh:number,rows:number,rowH:number,drumY:number,drumH:number,laneH:number}}
 */
export function rollGeometry({ w, h, beats, lo, hi, drumLanes }) {
  const kw = clamp(w * 0.07, 6, 18);
  const drumH = drumLanes ? clamp(h * 0.24, 9, 40) : 0;
  const gh = h - drumH - (drumLanes ? 1 : 0);
  const rows = hi - lo + 1;
  return { kw, gx: kw, gw: w - kw, gh, rows, rowH: gh / rows, drumY: gh + 1, drumH, laneH: drumLanes ? drumH / 3 : 0, beats: Math.max(1, beats) };
}

/**
 * Playhead path (a vertical line) for a beat position.
 * @param {ReturnType<typeof rollGeometry>} g
 * @param {number} h scene height
 * @param {number} beat
 * @param {number} beats loop length in beats
 * @returns {string}
 */
export function rollPlayhead(g, h, beat, beats) {
  const x = g.gx + g.gw * clamp(fin(beat) / Math.max(1, beats), 0, 1);
  return segmentsPath([[x, 0, x, h]]);
}

/**
 * Build the roll scene.
 * @param {{notes?:Array<{beat:number,pitch:number,duration:number,velocity:number}>, drums?:Array<{beat:number,voice:string,velocity:number}>,
 *   beats?:number, playheadBeat?:number|null, w?:number, h?:number, beatsPerBar?:number, noData?:boolean}} o
 * @returns {ReturnType<typeof scene>}
 */
export function rollScene(o = {}) {
  const w = clamp(o.w ?? 190, 40, 1000), h = clamp(o.h ?? 100, 24, 600);
  const notes = Array.isArray(o.notes) ? o.notes.filter(isNote) : [];
  const drums = Array.isArray(o.drums) ? o.drums.filter(isHit) : [];
  const beats = clamp(o.beats ?? 8, 1, 64);
  const noData = o.noData === true || (!Array.isArray(o.notes) && !Array.isArray(o.drums));
  const { lo, hi } = pitchRange(notes);
  const g = rollGeometry({ w, h, beats, lo, hi, drumLanes: true });
  const perBar = clamp(Math.round(o.beatsPerBar ?? 4), 1, 32);
  // key strip + rows
  const white = [], black = [], rowShade = [], rowLines = [];
  for (let p = lo; p <= hi; p++) {
    const y = g.gh - (p - lo + 1) * g.rowH;
    if (BLACK.has(p % 12)) { black.push([0, y, g.kw * 0.62, g.rowH]); rowShade.push([g.gx, y, g.gw, g.rowH]); } else white.push([0, y, g.kw, g.rowH]);
    if (p % 12 === 0 || p % 12 === 5) rowLines.push([0, y + g.rowH, g.gw + g.kw, y + g.rowH]);
  }
  // beat / bar grid
  const beatLines = [], barLines = [];
  for (let b = 0; b <= beats; b++) {
    const x = g.gx + g.gw * b / beats;
    (b % perBar === 0 ? barLines : beatLines).push([x, 0, x, g.gh + g.drumH + 1]);
  }
  // notes in three velocity bands
  const bands = [[], [], []];
  for (const n of notes) {
    const x = g.gx + g.gw * clamp(n.beat, 0, beats) / beats;
    const nw = Math.max(0.8, g.gw * clamp(n.duration, 0.05, beats) / beats - 0.5);
    const y = g.gh - (clamp(n.pitch, lo, hi) - lo + 1) * g.rowH;
    bands[fin(n.velocity, 0.8) < 0.4 ? 0 : fin(n.velocity, 0.8) < 0.75 ? 1 : 2].push([x, y + g.rowH * 0.1, Math.min(nw, g.gx + g.gw - x), Math.max(0.8, g.rowH * 0.8)]);
  }
  // drum lanes
  const lanes = [];
  const lanesBg = [];
  for (let i = 0; i < 3; i++) lanesBg.push([g.gx, g.drumY + i * g.laneH + 0.3, g.gw, g.laneH - 0.6]);
  for (const d of drums) {
    const lane = DRUM_LANES.indexOf(d.voice);
    if (lane < 0) continue;
    const cx = g.gx + g.gw * clamp(d.beat, 0, beats) / beats, s = Math.max(0.9, g.laneH * 0.55);
    lanes.push([cx - s / 2 + 0.2, g.drumY + lane * g.laneH + (g.laneH - s) / 2, s, s]);
  }
  const layers = [
    { key: 'rows', cls: 'rows', d: rectsPath(rowShade) },
    { key: 'grid', cls: 'grid', d: segmentsPath([...beatLines, ...rowLines]) },
    { key: 'bars', cls: 'bars', d: segmentsPath(barLines) },
    { key: 'lanes', cls: 'lanes', d: rectsPath(lanesBg) },
    { key: 'keyw', cls: 'keyw', d: rectsPath(white) },
    { key: 'keyb', cls: 'keyb', d: rectsPath(black) },
    { key: 'keysep', cls: 'keysep', d: segmentsPath(white.map(([x, y, kw]) => [x, y, x + kw, y])) },
    { key: 'n0', cls: 'note n0', d: rectsPath(bands[0]) },
    { key: 'n1', cls: 'note n1', d: rectsPath(bands[1]) },
    { key: 'n2', cls: 'note n2', d: rectsPath(bands[2]) },
    { key: 'hits', cls: 'hit', d: rectsPath(lanes) },
    { key: 'play', cls: 'play', d: o.playheadBeat === null || o.playheadBeat === undefined ? '' : rollPlayhead(g, h, o.playheadBeat, beats) }
  ];
  const texts = noData ? [{ key: 'nodata', x: g.gx + g.gw / 2, y: g.gh / 2 + 2, text: `${EM_DASH} NO DATA`, cls: 'text dim', anchor: 'middle', size: Math.max(4, Math.min(8, h * 0.09)) }] : [];
  return scene(w, h, layers, texts, { empty: noData, label: noData ? 'Piano roll: no data' : `Piano roll thumbnail: ${notes.length} notes, ${drums.length} drum hits` });
}

/**
 * Drum step grid scene (3 lanes x 32 sixteenth steps over 8 beats) for the DR-2 screen.
 * @param {{drums?:Array<{beat:number,voice:string,velocity:number}>, beats?:number, playheadBeat?:number|null, w?:number, h?:number}} o
 * @returns {ReturnType<typeof scene>}
 */
export function stepScene(o = {}) {
  const w = clamp(o.w ?? 190, 40, 1000), h = clamp(o.h ?? 40, 12, 400);
  const beats = clamp(o.beats ?? 8, 1, 64), steps = Math.round(beats * 4);
  const noData = !Array.isArray(o.drums);
  const drums = noData ? [] : o.drums.filter(isHit);
  const labelW = clamp(w * 0.06, 7, 16);
  const gw = w - labelW, cw = gw / steps, rh = h / 3;
  const off = [], on = [], accent = [], beatTicks = [];
  const hit = new Map();
  for (const d of drums) hit.set(`${d.voice}:${Math.round(clamp(d.beat, 0, beats) * 4)}`, fin(d.velocity, 0.8));
  DRUM_LANES.forEach((voice, lane) => {
    for (let s = 0; s < steps; s++) {
      const r = [labelW + s * cw + cw * 0.12, lane * rh + rh * 0.14, cw * 0.76, rh * 0.72];
      const v = hit.get(`${voice}:${s}`);
      if (v === undefined) off.push(r); else (v >= 0.75 ? accent : on).push(r);
    }
  });
  for (let b = 0; b <= beats; b += 1) beatTicks.push([labelW + b * 4 * cw, 0, labelW + b * 4 * cw, h]);
  const playX = o.playheadBeat === null || o.playheadBeat === undefined ? null : labelW + gw * clamp(o.playheadBeat / beats, 0, 1);
  const layers = [
    { key: 'off', cls: 'step off', d: rectsPath(off) },
    { key: 'on', cls: 'step on', d: rectsPath(on) },
    { key: 'acc', cls: 'step acc', d: rectsPath(accent) },
    { key: 'beat', cls: 'bars', d: segmentsPath(beatTicks) },
    { key: 'play', cls: 'play', d: playX === null ? '' : polylinePath([[playX, 0], [playX, h]]) }
  ];
  const texts = DRUM_LANES.map((v, i) => ({ key: `l-${v}`, x: 1, y: i * rh + rh * 0.68, text: v === 'hat' ? 'HH' : v === 'snare' ? 'SD' : 'BD', cls: 'text', anchor: 'start', size: Math.min(6, rh * 0.6) }));
  if (noData) texts.push({ key: 'nodata', x: labelW + gw / 2, y: h / 2 + 2, text: `${EM_DASH} NO DATA`, cls: 'text dim', anchor: 'middle', size: Math.max(4, Math.min(8, h * 0.18)) });
  return scene(w, h, layers, texts, { empty: noData, label: noData ? 'Drum pattern: no data' : `Drum pattern: ${drums.length} hits` });
}

