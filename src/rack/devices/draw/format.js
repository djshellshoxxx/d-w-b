// Text formatting for rack readouts. Every function is pure and total: a missing or invalid reading
// returns an em dash (or a hyphen bar on the dot-matrix / seven-segment kit displays, which have no
// em dash glyph), never a made-up number. MIT licence.
import { EM_DASH, fin } from './scene.js';

const isNum = v => typeof v === 'number' && Number.isFinite(v);

/**
 * Bar.beat.tick text, "BBB.B.TT" (100 ticks per beat, bar and beat start at 1), the project's own format.
 * @param {number|undefined|null} beat position in beats since the start (>= 0)
 * @param {number} [beatsPerBar] 1..32
 * @param {string} [missing] text when `beat` is not a finite number
 * @returns {string}
 */
export function formatBbt(beat, beatsPerBar = 4, missing = '---.-.--') {
  if (!isNum(beat) || beat < 0 || beat > 9e6) return missing;
  const per = Math.min(32, Math.max(1, Math.round(fin(beatsPerBar, 4))));
  const ticks = Math.floor(beat * 100 + 1e-7);
  const whole = Math.floor(ticks / 100);
  const bar = Math.floor(whole / per) + 1;
  return `${String(bar).padStart(3, '0')}.${whole % per + 1}.${String(ticks % 100).padStart(2, '0')}`;
}

/**
 * Tape counter text "HH:MM:SS.t" (tenths) from seconds.
 * @param {number|undefined|null} sec
 * @param {string} [missing]
 * @returns {string}
 */
export function formatClock(sec, missing = '--:--:--.-') {
  if (!isNum(sec) || sec < 0 || sec > 359999) return missing;
  const tenths = Math.floor(sec * 10 + 1e-7);
  const t = tenths % 10, s = Math.floor(tenths / 10) % 60, m = Math.floor(tenths / 600) % 60, hh = Math.floor(tenths / 36000);
  return `${String(hh).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${t}`;
}

/**
 * Linear peak (0..1+) to dBFS text; silence is "-inf".
 * @param {number|undefined|null} peak
 * @param {string} [missing]
 * @returns {string}
 */
export function formatPeakDb(peak, missing = EM_DASH) {
  if (!isNum(peak) || peak < 0) return missing;
  if (peak === 0) return '-inf';
  const db = 20 * Math.log10(Math.min(peak, 16));
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)}`;
}

/**
 * Frequency text (Hz below 1 kHz, kHz above).
 * @param {number|undefined|null} hz
 * @returns {string}
 */
export function formatHz(hz) {
  if (!isNum(hz) || hz <= 0) return EM_DASH;
  return hz >= 1000 ? `${Math.round(hz / 10) / 100} kHz` : `${Math.round(hz)} Hz`;
}

/**
 * Seconds as a short time (ms below one second).
 * @param {number|undefined|null} s
 * @returns {string}
 */
export function formatSeconds(s) {
  if (!isNum(s) || s < 0) return EM_DASH;
  return s < 1 ? `${Math.round(s * 1000)} ms` : `${Math.round(s * 100) / 100} s`;
}

/**
 * Pad / clip text to exactly `n` characters for a character LCD row.
 * @param {string} text
 * @param {number} n
 * @param {'left'|'right'} [align]
 * @returns {string}
 */
export function lcdRow(text, n, align = 'left') {
  const t = String(text ?? '').replace(/—/g, '-').replace(/[^\x20-\x7e]/g, '?').slice(0, n);
  return align === 'right' ? t.padStart(n) : t.padEnd(n);
}

/**
 * Plain bpm text for a readout.
 * @param {number|undefined|null} bpm
 * @returns {string}
 */
export function formatBpm(bpm) { return isNum(bpm) && bpm > 0 ? (Number.isInteger(bpm) ? `${bpm}.0` : bpm.toFixed(1)) : EM_DASH; }
