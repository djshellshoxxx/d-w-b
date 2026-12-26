// Rack UI pure logic: value math, panel-spec validation, layout wiring, rear-port grouping,
// cable curve geometry and move/insert targets. No DOM, so it is unit-tested in node. MIT licence.
import { RACK_WIDTH_MM, U_MM, EAR_MM, PANEL_GAP_MM, computeLayout, nearestSlot } from '../core/geometry.js';
import { getKind } from '../core/device-kinds.js';
import { canConnect, portOf } from '../core/patch-graph.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v, n = 2) => { const k = 10 ** n; return Math.round(v * k) / k; };

// ------------------------------------------------------------------ value math

/**
 * @typedef {object} ParamDef
 * @property {number} min
 * @property {number} max
 * @property {number} [step]
 * @property {number} [initial]
 * @property {string} [unit] text appended to the value, e.g. ' Hz'
 * @property {'log'|'lin'} [curve]
 * @property {string[]} [options] named positions (value is the index)
 * @property {string} [label]
 */

/**
 * Normalise a loose parameter definition: finite min < max, positive step, initial inside range.
 * @param {Partial<ParamDef>} [raw]
 * @returns {ParamDef}
 */
export function paramDef(raw = {}) {
  let min = Number.isFinite(raw.min) ? raw.min : 0;
  let max = Number.isFinite(raw.max) ? raw.max : 1;
  if (Array.isArray(raw.options) && raw.options.length) { min = 0; max = raw.options.length - 1; }
  if (max <= min) max = min + 1;
  const step = Number.isFinite(raw.step) && raw.step > 0 ? raw.step : 0;
  const curve = raw.curve === 'log' && min > 0 ? 'log' : 'lin';
  const unit = typeof raw.unit === 'string' ? raw.unit.slice(0, 12) : '';
  const def = { min, max, step: Array.isArray(raw.options) ? 1 : step, curve, unit, label: typeof raw.label === 'string' ? raw.label.slice(0, 48) : '' };
  if (Array.isArray(raw.options) && raw.options.length) def.options = raw.options.slice(0, 64).map(o => String(o).slice(0, 24));
  def.initial = clamp(Number.isFinite(raw.initial) ? raw.initial : min, min, max);
  return def;
}

/**
 * Value -> 0..1 position on the control (log aware).
 * @param {number} value
 * @param {ParamDef} def
 * @returns {number}
 */
export function valueToNorm(value, def) {
  const v = clamp(Number.isFinite(value) ? value : def.min, def.min, def.max);
  if (def.curve === 'log') return Math.log(v / def.min) / Math.log(def.max / def.min);
  return (v - def.min) / (def.max - def.min);
}

const decimalsOf = step => {
  if (!(step > 0)) return 3;
  const text = String(step);
  const at = text.indexOf('.');
  return at < 0 ? 0 : Math.min(6, text.length - at - 1);
};

/**
 * Snap to the step grid and clamp (float-safe).
 * @param {number} value
 * @param {ParamDef} def
 * @returns {number}
 */
export function snapValue(value, def) {
  let v = clamp(value, def.min, def.max);
  if (def.step > 0) v = def.min + Math.round((v - def.min) / def.step) * def.step;
  return clamp(round(v, Math.max(decimalsOf(def.step), def.step > 0 ? 0 : 3)), def.min, def.max);
}

/**
 * 0..1 position -> snapped value (log aware).
 * @param {number} norm
 * @param {ParamDef} def
 * @returns {number}
 */
export function normToValue(norm, def) {
  const n = clamp(Number.isFinite(norm) ? norm : 0, 0, 1);
  const raw = def.curve === 'log' ? def.min * (def.max / def.min) ** n : def.min + n * (def.max - def.min);
  return snapValue(raw, def);
}

/**
 * Display text for a value with its unit (kHz folding, percent for 0..1 unit-less params, option names).
 * @param {number} value
 * @param {ParamDef} def
 * @returns {string}
 */
export function formatValue(value, def) {
  if (def.options) return def.options[clamp(Math.round(value), 0, def.options.length - 1)];
  if (def.unit.trim() === 'Hz' && Math.abs(value) >= 1000) return `${round(value / 1000, 2)} kHz`;
  if (def.unit === '' && def.min === 0 && def.max === 1 && def.step < 1) return `${Math.round(value * 100)} %`;
  if (def.unit === '' && def.min === -1 && def.max === 1) return value === 0 ? 'center' : `${value < 0 ? 'left' : 'right'} ${Math.round(Math.abs(value) * 100)} %`;
  if (def.min === 0 && def.max === 1 && def.step === 1 && def.unit === '') return value >= 0.5 ? 'on' : 'off';
  return `${round(value, Math.min(3, decimalsOf(def.step)))}${def.unit}`;
}

/**
 * Parse text typed into a value box. Returns null when unusable.
 * @param {string} text
 * @param {ParamDef} def
 * @returns {number|null}
 */
export function parseValue(text, def) {
  if (typeof text !== 'string' || text.length > 40) return null;
  const t = text.trim().toLowerCase();
  if (!t) return null;
  if (def.options) {
    const named = def.options.findIndex(o => o.toLowerCase() === t);
    if (named >= 0) return named;
  }
  const m = /^(-?\d+(?:[.,]\d+)?)\s*(k|khz|hz|%|db|s|ms|bpm)?/.exec(t);
  if (!m) return null;
  let n = Number(m[1].replace(',', '.'));
  if (!Number.isFinite(n)) return null;
  if (m[2] === 'k' || m[2] === 'khz') n *= 1000;
  else if (m[2] === '%') n /= 100;
  else if (m[2] === 'ms' && def.unit.trim() === 's') n /= 1000;
  else if (def.unit === '' && def.min === 0 && def.max === 1 && def.step < 1 && n > 1) n /= 100;
  return snapValue(n, def);
}

/**
 * Accessible text for a slider: "<label> <value>".
 * @param {string} label
 * @param {number} value
 * @param {ParamDef} def
 * @returns {string}
 */
export function valueText(label, value, def) { return label ? `${formatValue(value, def)}` : formatValue(value, def); }

/**
 * Pointer drag -> normalised position. 200 px = full range (160 on touch), Shift = x0.1.
 * @param {{startNorm:number, startY:number, y:number, shift?:boolean, coarse?:boolean}} d
 * @returns {number}
 */
export function dragNorm({ startNorm, startY, y, shift = false, coarse = false }) {
  const span = coarse ? 160 : 200;
  return clamp(startNorm + (startY - y) / span * (shift ? 0.1 : 1), 0, 1);
}

/**
 * Keyboard step for a slider key: returns the new normalised value or null when the key is unhandled.
 * Arrows +-1 step (or 1%), Shift = 0.1%, PageUp/Down +-10%, Home/End = ends.
 * @param {string} key
 * @param {{norm:number, def:ParamDef, shift?:boolean}} s
 * @returns {number|null}
 */
export function keyNorm(key, { norm, def, shift = false }) {
  const span = def.max - def.min;
  const stepNorm = def.step > 0 && (def.options || span / def.step <= 50) ? def.step / span : 0.01;
  const fine = shift ? stepNorm * 0.1 : stepNorm;
  switch (key) {
    case 'ArrowUp': case 'ArrowRight': return clamp(norm + fine, 0, 1);
    case 'ArrowDown': case 'ArrowLeft': return clamp(norm - fine, 0, 1);
    case 'PageUp': return clamp(norm + 0.1, 0, 1);
    case 'PageDown': return clamp(norm - 0.1, 0, 1);
    case 'Home': return 0;
    case 'End': return 1;
    default: return null;
  }
}

/**
 * Wheel notch -> new normalised value (1% per notch, 0.1% with Shift/Ctrl, one step for coarse stepped params).
 * @param {{norm:number, deltaY:number, def:ParamDef, fine?:boolean}} w
 * @returns {number}
 */
export function wheelNorm({ norm, deltaY, def, fine = false }) {
  const dir = deltaY < 0 ? 1 : -1;
  const span = def.max - def.min;
  const stepped = def.step > 0 && span / def.step <= 50;
  return clamp(norm + dir * (stepped ? def.step / span : fine ? 0.001 : 0.01), 0, 1);
}

/**
 * The value a key press or wheel notch asks for. `norm` is what keyNorm / wheelNorm returned; when that move is
 * too small to change the snapped value (fine adjust, the flat end of a log curve) the value moves one step instead.
 * @param {number} value current value
 * @param {number} norm requested normalised position
 * @param {ParamDef} def
 * @returns {number}
 */
export function nudgeValue(value, norm, def) {
  const next = normToValue(norm, def);
  const dir = Math.sign(norm - valueToNorm(value, def));
  if (dir === 0 || def.step <= 0 || Math.sign(next - value) === dir) return next;
  return snapValue(value + dir * def.step, def);
}

// ------------------------------------------------------------------ panel spec -> model

/** Finish names accepted by `theme.finish`. */
export const FINISHES = Object.freeze(['black', 'steel', 'champagne', 'olive', 'teal', 'white']);

/** Item types a panel section may hold. */
export const ITEM_TYPES = Object.freeze(['knob', 'fader', 'button', 'led', 'lcd', 'segment', 'ladder', 'screen', 'jack', 'legend', 'nameplate', 'vents', 'spacer', 'power']);

/** Bounds that keep a hostile or buggy spec from building a huge DOM. */
export const SPEC_LIMITS = Object.freeze({ sections: 24, itemsPerSection: 64, items: 600, text: 64, cols: 64, rows: 12, digits: 12, segments: 32 });

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const str = (v, max = SPEC_LIMITS.text, keepNewline = false) => (typeof v === 'string' ? v.replace(keepNewline ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, '').slice(0, max) : '');
const num = (v, lo, hi, d) => (Number.isFinite(v) ? clamp(v, lo, hi) : d);
const COLOR = /^#[0-9a-fA-F]{3,8}$|^[a-z]{3,20}$/;
const color = v => (typeof v === 'string' && COLOR.test(v) ? v : undefined);
const pick = (v, list, d) => (list.includes(v) ? v : d);

/**
 * Natural footprint in millimetres of one item (used for flow weights and aspect ratios).
 * @param {object} item normalised item
 * @returns {{w:number,h:number}}
 */
export function itemFootprint(item) {
  switch (item.type) {
    case 'knob': return { w: item.size + (item.ring ? 9 : 2) + 3, h: item.size + (item.ring ? 9 : 2) + (item.label ? 5 : 1) };
    case 'fader': return item.horizontal ? { w: item.throw + 14, h: 14 } : { w: 12, h: item.throw + 14 + (item.label ? 4 : 0) };
    case 'button': return { w: Math.max(item.w, item.label && item.legend !== 'cap' ? item.label.length * 2.2 : 0) + 3, h: item.h + (item.led ? 4 : 0) + (item.label && item.legend !== 'cap' ? 5 : 0) + 2 };
    case 'power': return { w: 14, h: 18 };
    case 'led': return { w: item.size + 3, h: item.size + (item.label ? 5 : 1) };
    case 'lcd': return { w: item.cols * 3.7 + 5, h: item.rows * 5.4 + 5 };
    case 'segment': return { w: item.digits * 8 + 6, h: 15 };
    case 'ladder': return item.horizontal ? { w: item.segments * 2.6 + 3, h: 6 + (item.label ? 4 : 0) } : { w: 7, h: item.segments * 2.6 + 3 };
    case 'screen': return { w: item.w, h: item.h };
    case 'jack': return { w: 14, h: 16 };
    case 'nameplate': return { w: Math.max(18, item.text.length * 3), h: 8 };
    case 'legend': return { w: Math.max(6, item.text.length * 2.3), h: 5 };
    case 'vents': return { w: item.w, h: item.h };
    default: return { w: item.w ?? 4, h: item.h ?? 4 };
  }
}

function normalizeItem(raw, where) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError(`${where}: item must be an object.`);
  for (const key of Object.keys(raw)) if (FORBIDDEN.has(key)) throw new TypeError(`${where}: key "${key}" is not allowed.`);
  if (!ITEM_TYPES.includes(raw.type)) throw new TypeError(`${where}: unknown item type "${String(raw.type).slice(0, 20)}".`);
  const item = { type: raw.type, label: str(raw.label), param: str(raw.param, 40) || undefined, action: str(raw.action, 40) || undefined, id: str(raw.id, 40) || undefined };
  if (raw.bind !== undefined) item.bind = str(raw.bind, 60);
  if (raw.title) item.title = str(raw.title, 80);
  if (raw.disabled) item.disabled = str(raw.disabled, 80);
  switch (raw.type) {
    case 'knob':
      item.size = num(raw.size, 6, 40, 12);
      item.style = pick(raw.style, ['skirt', 'pointer', 'chicken', 'encoder', 'rubber'], 'skirt');
      item.cap = pick(raw.cap, ['black', 'silver', 'gold', 'white', 'red', 'blue'], 'black');
      item.ring = raw.ring !== false && item.style !== 'encoder';
      item.def = paramDef({ ...(raw.def ?? {}), min: raw.min ?? raw.def?.min, max: raw.max ?? raw.def?.max, step: raw.step ?? raw.def?.step, initial: raw.initial ?? raw.def?.initial, unit: raw.unit ?? raw.def?.unit, curve: raw.curve ?? raw.def?.curve, options: raw.options ?? raw.def?.options, label: item.label });
      item.value = Number.isFinite(raw.value) ? clamp(raw.value, item.def.min, item.def.max) : item.def.initial;
      break;
    case 'fader':
      item.horizontal = raw.horizontal === true;
      item.throw = num(raw.throw, 10, 120, 40);
      item.cap = pick(raw.cap, ['white', 'black', 'red', 'blue', 'amber', 'green'], 'white');
      item.def = paramDef({ min: raw.min, max: raw.max, step: raw.step, initial: raw.initial, unit: raw.unit, curve: raw.curve, options: raw.options, label: item.label });
      item.value = Number.isFinite(raw.value) ? clamp(raw.value, item.def.min, item.def.max) : item.def.initial;
      break;
    case 'button':
      item.mode = pick(raw.mode, ['momentary', 'toggle'], 'momentary');
      item.shape = pick(raw.shape, ['rubber', 'round', 'rocker', 'square'], 'rubber');
      item.w = num(raw.w, 4, 40, 12);
      item.h = num(raw.h, 3, 30, 7);
      item.led = raw.led === true ? 'green' : pick(raw.led, ['red', 'green', 'amber', 'blue', 'white'], undefined);
      item.legend = pick(raw.legend, ['cap', 'above', 'below'], 'below');
      item.on = raw.on === true || raw.value === 1 || raw.value === true;
      item.key = pick(raw.key, ['grey', 'black', 'red', 'white', 'blue', 'amber'], 'grey');
      break;
    case 'power':
      item.on = raw.on !== false;
      item.led = pick(raw.led, ['green', 'red', 'amber'], 'green');
      break;
    case 'led':
      item.size = num(raw.size, 2, 8, 3.2);
      item.color = pick(raw.color, ['red', 'green', 'amber', 'blue', 'white', 'cyan'], 'red');
      item.on = raw.on === true;
      break;
    case 'lcd':
      item.cols = Math.round(num(raw.cols, 1, SPEC_LIMITS.cols, 16));
      item.rows = Math.round(num(raw.rows, 1, SPEC_LIMITS.rows, 2));
      item.tint = pick(raw.tint, ['stn', 'blue', 'amber', 'vfd', 'red', 'green'], 'stn');
      item.text = str(raw.text, item.cols * item.rows + item.rows, true);
      break;
    case 'segment':
      item.digits = Math.round(num(raw.digits, 1, SPEC_LIMITS.digits, 3));
      item.color = pick(raw.color, ['red', 'amber', 'green', 'blue', 'white', 'cyan'], 'red');
      item.text = str(raw.text, item.digits * 2);
      break;
    case 'ladder':
      item.segments = Math.round(num(raw.segments, 2, SPEC_LIMITS.segments, 12));
      item.horizontal = raw.horizontal === true;
      item.rangeDb = num(raw.rangeDb, 6, 96, 42);
      item.scale = pick(raw.scale, ['db', 'linear'], 'db');
      break;
    case 'screen':
      item.w = num(raw.w, 10, 400, 80);
      item.h = num(raw.h, 8, 300, 40);
      item.kind = pick(raw.kind, ['lcd', 'crt', 'vfd', 'plain'], 'lcd');
      item.tint = pick(raw.tint, ['stn', 'blue', 'amber', 'green', 'dark', 'cyan'], 'dark');
      break;
    case 'jack':
      item.portType = pick(raw.portType, ['audio', 'midi', 'link', 'cv'], 'audio');
      item.dir = pick(raw.dir, ['in', 'out'], 'in');
      item.shape = pick(raw.shape, ['trs', 'xlr', 'rca', 'din5', 'mini', 'rj', 'bnc', 'iec'], undefined);
      break;
    case 'legend': case 'nameplate': item.text = str(raw.text ?? raw.label); break;
    case 'vents': item.w = num(raw.w, 6, 300, 40); item.h = num(raw.h, 3, 80, 8); break;
    default: item.w = num(raw.w, 0, 200, 4); item.h = num(raw.h, 0, 100, 4);
  }
  item.footprint = itemFootprint(item);
  return item;
}

/**
 * Validate and normalise a panel spec. The model is what DOM builders read; the input is never
 * trusted: strings are capped, numbers clamped, prototype keys rejected, sizes bounded.
 * @param {object} spec `{units, theme:{finish, accent, legend}, sections:[{caption, grow, items:[...]}], power?, name?, model?}`
 * @returns {{units:number,finish:string,accent:string|undefined,legend:string|undefined,name:string,model:string,power:boolean,
 *   heightMm:number,widthMm:number,sections:Array<{caption:string,grow:number,basisMm:number,items:object[]}>}}
 * @throws {TypeError} on structural violations
 */
export function normalizeSpec(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) throw new TypeError('Panel spec must be an object.');
  for (const key of Object.keys(spec)) if (FORBIDDEN.has(key)) throw new TypeError(`Panel spec key "${key}" is not allowed.`);
  const units = Math.round(num(spec.units ?? spec.unitSpec?.units, 1, 6, 1));
  const theme = spec.theme && typeof spec.theme === 'object' ? spec.theme : {};
  const rawSections = Array.isArray(spec.sections) ? spec.sections : [];
  if (rawSections.length > SPEC_LIMITS.sections) throw new TypeError(`At most ${SPEC_LIMITS.sections} sections.`);
  let total = 0;
  const sections = rawSections.map((s, i) => {
    if (s === null || typeof s !== 'object') throw new TypeError(`Section ${i} must be an object.`);
    const rawItems = Array.isArray(s.items) ? s.items : [];
    if (rawItems.length > SPEC_LIMITS.itemsPerSection) throw new TypeError(`Section ${i} has too many items.`);
    total += rawItems.length;
    if (total > SPEC_LIMITS.items) throw new TypeError(`At most ${SPEC_LIMITS.items} items per panel.`);
    const items = rawItems.map((it, j) => normalizeItem(it, `sections[${i}].items[${j}]`));
    const hasScreen = items.some(it => it.type === 'screen');
    const gap = 2;
    const basisMm = round(items.reduce((sum, it) => sum + it.footprint.w + gap, 0) + 4, 1);
    return { caption: str(s.caption, 40), grow: num(s.grow, 0, 12, hasScreen ? 1 : 0), basisMm, items, wrap: s.wrap === true, align: pick(s.align, ['start', 'center', 'end'], 'end') };
  });
  return {
    units, finish: pick(theme.finish ?? spec.finish, FINISHES, 'black'), accent: color(theme.accent), legend: color(theme.legend),
    name: str(spec.name ?? spec.unitSpec?.name), model: str(spec.model ?? spec.unitSpec?.model, 16), power: spec.power === true,
    heightMm: round(U_MM * units - PANEL_GAP_MM, 3), widthMm: RACK_WIDTH_MM, sections
  };
}

// ------------------------------------------------------------------ layout wiring

/** Compact faceplates are designed around a 168 mm wide design box (HARDWARE_REFERENCE section 8). */
export const COMPACT_DESIGN_MM = 168;

/**
 * Pixel width of the aluminium road-case cheek for a cabinet width.
 * @param {number} width cabinet width in CSS px
 * @returns {number}
 */
export function cheekPx(width) { return clamp(Math.round(width * 0.012), 5, 14); }

/**
 * Wire geometry.computeLayout to the DOM: per cabinet the px-per-mm scale (`mm`), cheek, inner width
 * and layout mode. Rack mode keeps real proportions with `mm = min(unitPx/44.45, innerW/482.6)`
 * (extra room goes to flexible sections horizontally or centred margins vertically); compact mode
 * uses `mm = innerW / 168` so controls stay touchable and units grow taller.
 * @param {{viewportW:number,viewportH:number,devices:Array,cabinets:Array,mode?:'front'|'rear'}} input
 * @returns {{mode:string,compact:boolean,cabinets:Array<object>}} computeLayout cabinets plus cheek, innerW, mm, layout
 */
export function planRack(input) {
  const layout = computeLayout(input);
  const cabinets = layout.cabinets.map(c => {
    const cheek = cheekPx(c.w);
    const innerW = Math.max(1, c.w - 2 * cheek);
    const compact = c.compact;
    const mm = compact ? clamp(innerW / COMPACT_DESIGN_MM, 1.4, 3.4) : Math.min(c.unitPx / U_MM, innerW / RACK_WIDTH_MM);
    return { ...c, cheek, innerW, mm: round(mm, 4), layout: compact ? 'compact' : 'rack' };
  });
  return { mode: layout.mode, compact: layout.compact, cabinets };
}

/**
 * Ear width in px: real 15.875 mm, but never narrower than the control it carries (26 px; 44 px compact).
 * @param {number} mm px per mm
 * @param {boolean} compact
 * @returns {number}
 */
export function earPx(mm, compact) { return Math.round(Math.max(EAR_MM * mm, compact ? 44 : 26)); }

/**
 * Which side of a unit is showing.
 * @param {{side?:string}} device
 * @param {'front'|'rear'} view global view
 * @returns {'front'|'rear'}
 */
export function effectiveSide(device, view) { return device?.side === 'front' || device?.side === 'rear' ? device.side : view === 'rear' ? 'rear' : 'front'; }

/**
 * Cabinet index (column) under a viewport x.
 * @param {Array<{x:number,w:number}>} cabinets
 * @param {number} x
 * @returns {number}
 */
export function cabinetAtX(cabinets, x) {
  for (let i = 0; i < cabinets.length; i++) if (x < cabinets[i].x + cabinets[i].w) return i;
  return Math.max(0, cabinets.length - 1);
}

/**
 * Insertion target for a drag, from measured unit rectangles of one column (works for fixed and
 * flowing layouts). Delegates to geometry.nearestSlot on a synthetic laid-out cabinet.
 * @param {{id:string,top:number,units:Array<{deviceId:string,top:number,height:number,cabinet:string,index:number}>}} column
 * @param {number} y viewport y
 * @returns {{boundary:number,y:number,cabinet:string,index:number}} `y` is relative to the column top
 */
export function insertionFor(column, y) {
  const cabinet = { id: column.id, slots: column.units.map(u => ({ deviceId: u.deviceId, y: u.top - column.top, h: u.height, u: 1, cabinet: u.cabinet, index: u.index })) };
  return nearestSlot(cabinet, y - column.top);
}

/**
 * Keyboard move: the `moveDevice` arguments one slot up/down (or to the neighbouring cabinet), or null at an edge.
 * @param {{cabinets:Array<{id:string,slots:Array}>}} state
 * @param {string} id device id
 * @param {'up'|'down'|'left'|'right'} dir
 * @returns {{id:string,cabinet:string,index:number}|null}
 */
export function keyboardMove(state, id, dir) {
  const ci = state.cabinets.findIndex(c => c.slots.includes(id));
  if (ci < 0) return null;
  const cab = state.cabinets[ci], at = cab.slots.indexOf(id);
  if (dir === 'up') return at > 0 ? { id, cabinet: cab.id, index: at - 1 } : null;
  if (dir === 'down') return at < cab.slots.length - 1 ? { id, cabinet: cab.id, index: at + 2 } : null;
  const next = state.cabinets[ci + (dir === 'left' ? -1 : 1)];
  if (!next) return null;
  return { id, cabinet: next.id, index: Math.min(at, next.slots.length) };
}

/**
 * Valid insertion boundaries (0..length) of one cabinet for moving `id`; the two boundaries around
 * the unit itself are the same no-op position, so only the first is offered.
 * @param {{cabinets:Array<{id:string,slots:Array}>}} state
 * @param {string} id
 * @param {string} cabinetId
 * @returns {number[]}
 */
export function moveStops(state, id, cabinetId) {
  const cab = state.cabinets.find(c => c.id === cabinetId);
  if (!cab) return [];
  const at = cab.slots.indexOf(id);
  const stops = [];
  for (let b = 0; b <= cab.slots.length; b++) if (!(at >= 0 && b === at + 1)) stops.push(b);
  return stops;
}

/**
 * One keyboard step of the Move action: up/down walk the boundaries of a cabinet, left/right hop to the
 * neighbouring cabinet (nearest boundary). Returns the new pending target `{cabinet, boundary}` or the
 * same target at an edge.
 * @param {object} state
 * @param {string} id
 * @param {{cabinet:string,boundary:number}} pending
 * @param {'up'|'down'|'left'|'right'} dir
 * @returns {{cabinet:string,boundary:number}}
 */
export function stepMove(state, id, pending, dir) {
  const ci = state.cabinets.findIndex(c => c.id === pending.cabinet);
  if (ci < 0) return pending;
  if (dir === 'up' || dir === 'down') {
    const stops = moveStops(state, id, pending.cabinet);
    const at = stops.indexOf(pending.boundary);
    const next = stops[clamp((at < 0 ? 0 : at) + (dir === 'up' ? -1 : 1), 0, stops.length - 1)];
    return { cabinet: pending.cabinet, boundary: next };
  }
  const other = state.cabinets[ci + (dir === 'left' ? -1 : 1)];
  if (!other) return pending;
  const stops = moveStops(state, id, other.id);
  const nearest = stops.reduce((best, b) => (Math.abs(b - pending.boundary) < Math.abs(best - pending.boundary) ? b : best), stops[0] ?? 0);
  return { cabinet: other.id, boundary: nearest };
}

// ------------------------------------------------------------------ ports, jacks, rear grouping

/** Connector style per signal type (HARDWARE_REFERENCE section 2). */
export const PORT_STYLE = Object.freeze({
  audio: { label: 'Audio', shape: 'trs', mm: 10 },
  midi: { label: 'MIDI', shape: 'din5', mm: 15 },
  link: { label: 'Session link', shape: 'rj', mm: 12 },
  cv: { label: 'CV / gate', shape: 'mini', mm: 7 }
});

/**
 * Connector shape for a port descriptor.
 * @param {object} port
 * @returns {'trs'|'xlr'|'rca'|'din5'|'mini'|'rj'|'bnc'}
 */
export function jackShape(port) {
  if (port.type === 'midi') return 'din5';
  if (port.type === 'link') return 'rj';
  if (port.type === 'cv') return /clock|sync/.test(port.id) ? 'bnc' : 'mini';
  if (port.main || port.id === 'mic' || port.id === 'speakers') return 'xlr';
  return 'trs';
}

/** Cable palette (HARDWARE_REFERENCE section 2): base hex per cable kind. */
export const CABLE_COLORS = Object.freeze({ audio: '#d4382c', effect: '#33a852', cv: '#e6b422', midi: '#8f5bd9', sidechain: '#f2801c', clock: '#7fdcff', link: '#7b8fa8' });

/**
 * Stable 0..1 hash of a string (cable variation, sag variance).
 * @param {string} text
 * @returns {number}
 */
export function hashSeed(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 10000) / 10000;
}

function hexToHsl(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min, s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}

/**
 * Hue-shifted copy of a cable colour (each cable a little different, +-8 degrees).
 * @param {string} hex `#rrggbb`
 * @param {number} seed 0..1
 * @param {number} [dl] lightness shift in percentage points (edge/highlight layers)
 * @returns {string} `hsl(...)`
 */
export function cableColor(hex, seed, dl = 0) {
  const [h, s, l] = hexToHsl(hex);
  return `hsl(${round((h + (seed - 0.5) * 16 + 360) % 360, 1)} ${round(s * 100, 1)}% ${round(clamp(l * 100 + dl, 4, 96), 1)}%)`;
}

/**
 * Cable kind for colouring: link, midi, clock, cv, sidechain, effect (an effect device on either end) or audio.
 * @param {object} state rack state
 * @param {{from:object,to:object}} cable
 * @returns {keyof typeof CABLE_COLORS}
 */
export function cableKind(state, cable) {
  const from = portOf(state, cable.from), to = portOf(state, cable.to);
  if (!from || !to) return 'audio';
  if (from.type === 'link') return 'link';
  if (from.type === 'midi') return 'midi';
  if (from.type === 'cv') return /clock|sync/.test(from.id) || /clock|sync/.test(to.id) ? 'clock' : 'cv';
  if (to.sidechain) return 'sidechain';
  const role = id => getKind(state.devices.find(d => d.id === id)?.kind)?.role;
  return role(cable.from.device) === 'effect' || role(cable.to.device) === 'effect' ? 'effect' : 'audio';
}

const GROUPS = [
  ['link', 'Session', p => p.type === 'link'],
  ['clock', 'Sync / clock', p => p.type === 'cv' && /clock|sync/.test(p.id)],
  ['cvin', 'Sequencer control', p => p.type === 'cv' && p.dir === 'in' && /gate|pitch/.test(p.id)],
  ['modin', 'Modulation input', p => p.type === 'cv' && p.dir === 'in'],
  ['cvout', 'Gate / CV output', p => p.type === 'cv' && p.dir === 'out'],
  ['midiin', 'MIDI input', p => p.type === 'midi' && p.dir === 'in'],
  ['midiout', 'MIDI output', p => p.type === 'midi' && p.dir === 'out'],
  ['sc', 'Sidechain', p => p.sidechain === true],
  ['audin', 'Audio input', p => p.type === 'audio' && p.dir === 'in'],
  ['audout', 'Audio output', p => p.type === 'audio' && p.dir === 'out']
];

/**
 * Group a kind's rear ports into captioned pads (Reason layout: sequencer control, modulation in,
 * gate, audio out ...). Stereo ports stay one entry (`pair: true`) so L/R jacks sit adjacent.
 * Pads with more than 12 entries are cut into chunks of 8 captioned "n-m".
 * @param {{ports:Array}} descriptor
 * @param {'rear'|'front'} [side]
 * @returns {Array<{key:string,caption:string,ports:Array}>}
 */
export function groupRearPorts(descriptor, side = 'rear') {
  const ports = descriptor.ports.filter(p => p.side === side);
  const out = [];
  const used = new Set();
  for (const [key, caption, test] of GROUPS) {
    const list = ports.filter(p => !used.has(p.id) && test(p));
    list.forEach(p => used.add(p.id));
    if (!list.length) continue;
    if (list.length <= 12) { out.push({ key, caption, ports: list }); continue; }
    for (let i = 0; i < list.length; i += 8) {
      const slice = list.slice(i, i + 8);
      out.push({ key: `${key}${i / 8}`, caption: `${caption} ${i + 1}-${i + slice.length}`, ports: slice });
    }
  }
  const rest = ports.filter(p => !used.has(p.id));
  if (rest.length) out.push({ key: 'other', caption: 'Other', ports: rest });
  return out;
}

/**
 * Cable lookup for rear panels: Map "device\0port" -> cables touching it.
 * @param {{cables:Array}} state
 * @returns {Map<string,Array>}
 */
export function indexCables(state) {
  const map = new Map();
  const add = (ref, cable) => { const k = `${ref.device}\u0000${ref.port}`; const list = map.get(k); if (list) list.push(cable); else map.set(k, [cable]); };
  for (const cable of state.cables) { add(cable.from, cable); add(cable.to, cable); }
  return map;
}

const DIR_TEXT = { in: 'input', out: 'output' };

/**
 * Accessible name of a jack.
 * @param {string} deviceName
 * @param {object} port port descriptor
 * @param {'L'|'R'|null} [channel]
 * @returns {string} e.g. "Mixer: Ch 1 in, left, audio input"
 */
export function jackName(deviceName, port, channel = null) {
  const side = channel === 'L' ? ', left' : channel === 'R' ? ', right' : '';
  return `${deviceName}: ${port.label}${side}, ${PORT_STYLE[port.type]?.label.toLowerCase() ?? port.type} ${DIR_TEXT[port.dir] ?? port.dir}`;
}

/**
 * "Device - Port" phrase for tooltips and lists.
 * @param {object} state
 * @param {{device:string,port:string}} ref
 * @returns {string}
 */
export function portPhrase(state, ref) {
  const device = state.devices.find(d => d.id === ref.device);
  const port = device && getKind(device.kind)?.ports.find(p => p.id === ref.port);
  return device && port ? `${device.name} · ${port.label}` : `${ref.device} · ${ref.port}`;
}

/**
 * Rows for the Connections list (same graph as the cables).
 * @param {{cables:Array,devices:Array}} state
 * @returns {Array<{id:string,from:string,to:string,type:string,kind:string,text:string}>}
 */
export function connectionRows(state) {
  return state.cables.map(cable => {
    const from = portPhrase(state, cable.from), to = portPhrase(state, cable.to);
    const kind = cableKind(state, cable);
    return { id: cable.id, from, to, type: portOf(state, cable.from)?.type ?? 'audio', kind, text: `${from} to ${to}` };
  });
}

/**
 * Every port of a direction as select options, with live validity against an optional source.
 * @param {object} state
 * @param {'in'|'out'} dir
 * @param {{device:string,port:string}|null} [other] the already chosen opposite end
 * @returns {Array<{value:string,device:string,port:string,label:string,group:string,ok:boolean,reason:string}>}
 */
export function portOptions(state, dir, other = null) {
  const rows = [];
  for (const device of state.devices) {
    const kind = getKind(device.kind);
    for (const port of kind?.ports ?? []) {
      if (port.dir !== dir) continue;
      const ref = { device: device.id, port: port.id };
      let ok = true, reason = '';
      if (other) {
        const check = dir === 'in' ? canConnect(state, other, ref, { dualMono: 'auto', replace: true }) : canConnect(state, ref, other, { dualMono: 'auto', replace: true });
        ok = check.ok; reason = check.message;
      }
      rows.push({ value: `${device.id}\u0000${port.id}`, device: device.id, port: port.id, label: `${device.name} · ${port.label}`, group: device.name, ok, reason });
    }
  }
  return rows;
}

/**
 * Decode a select option value made by portOptions.
 * @param {string} value
 * @returns {{device:string,port:string}|null}
 */
export function decodePortValue(value) {
  if (typeof value !== 'string') return null;
  const [device, port, extra] = value.split('\u0000');
  return device && port && extra === undefined ? { device, port } : null;
}

// ------------------------------------------------------------------ cable geometry

/**
 * Sag drop in px for a cable (HARDWARE_REFERENCE section 3): `clamp(0.28 * dist + 28 * tension)`,
 * scaled with the rack scale, varied a little per cable so crossings do not overlap exactly.
 * @param {number} dist straight-line distance px
 * @param {{tension?:number,scale?:number,seed?:number}} [o]
 * @returns {number}
 */
export function sagDrop(dist, { tension = 1, scale = 1, seed = 0.5 } = {}) {
  return clamp((0.28 * dist + 28 * tension * scale) * (0.9 + 0.2 * seed), 0, 260 * scale);
}

/**
 * Cubic bezier for a hanging cable from `a` to `b` (control points straight below each end by the sag).
 * @param {{x:number,y:number}} a
 * @param {{x:number,y:number}} b
 * @param {{tension?:number,scale?:number,seed?:number}} [o]
 * @returns {{p0:object,c0:object,c1:object,p1:object,drop:number}}
 */
export function cableCurve(a, b, o = {}) {
  const drop = sagDrop(Math.hypot(b.x - a.x, b.y - a.y), o);
  return { p0: a, c0: { x: a.x, y: a.y + drop }, c1: { x: b.x, y: b.y + drop }, p1: b, drop };
}

/**
 * Point on the cubic.
 * @param {{p0:object,c0:object,c1:object,p1:object}} c
 * @param {number} t 0..1
 * @returns {{x:number,y:number}}
 */
export function cubicPoint(c, t) {
  const u = 1 - t, a = u * u * u, b = 3 * u * u * t, d = 3 * u * t * t, e = t * t * t;
  return { x: a * c.p0.x + b * c.c0.x + d * c.c1.x + e * c.p1.x, y: a * c.p0.y + b * c.c0.y + d * c.c1.y + e * c.p1.y };
}

/**
 * SVG path data for the cubic (1 decimal).
 * @param {{p0:object,c0:object,c1:object,p1:object}} c
 * @returns {string}
 */
export function curvePathD(c) {
  const f = p => `${round(p.x, 1)} ${round(p.y, 1)}`;
  return `M${f(c.p0)}C${f(c.c0)} ${f(c.c1)} ${f(c.p1)}`;
}

/**
 * Unit tangent angle (radians) of the curve at its start (`end='start'`) or end, pointing away from the jack.
 * @param {{p0:object,c0:object,c1:object,p1:object}} c
 * @param {'start'|'end'} end
 * @returns {number}
 */
export function plugAngle(c, end) {
  const [from, to] = end === 'start' ? [c.p0, c.c0] : [c.p1, c.c1];
  const dx = to.x - from.x, dy = to.y - from.y;
  return dx === 0 && dy === 0 ? Math.PI / 2 : Math.atan2(dy, dx);
}

/**
 * Clamp a point into a rectangle and report whether it moved (cable anchors of jacks scrolled out of a cabinet).
 * @param {{x:number,y:number}} p
 * @param {{left:number,top:number,right:number,bottom:number}} rect
 * @returns {{x:number,y:number,clamped:boolean}}
 */
export function clampToRect(p, rect) {
  const x = clamp(p.x, rect.left, rect.right), y = clamp(p.y, rect.top, rect.bottom);
  return { x, y, clamped: x !== p.x || y !== p.y };
}

/**
 * Collect a bounded, de-duplicated list of ids a view has to refresh (used by the keyed diff).
 * @param {Array<{id:string}>} prev
 * @param {Array<{id:string}>} next
 * @returns {{added:string[],removed:string[],changed:string[],order:boolean}}
 */
export function keyedDiff(prev, next) {
  const before = new Map(prev.map(x => [x.id, x]));
  const after = new Map(next.map(x => [x.id, x]));
  const added = next.filter(x => !before.has(x.id)).map(x => x.id);
  const removed = prev.filter(x => !after.has(x.id)).map(x => x.id);
  const changed = next.filter(x => before.has(x.id) && before.get(x.id) !== x).map(x => x.id);
  const shared = prev.filter(x => after.has(x.id)).map(x => x.id);
  const sharedNext = next.filter(x => before.has(x.id)).map(x => x.id);
  return { added, removed, changed, order: shared.join('\u0000') !== sharedNext.join('\u0000') };
}

/**
 * One-line description of a previewRemove result for the confirmation dialog.
 * @param {{name:string,removed:Array,affected:Array,simple:boolean,replacements:Array,reason:string}} plan
 * @param {(ref:object)=>string} phrase port phrase function
 * @returns {{summary:string,lines:string[],canReconnect:boolean}}
 */
export function describeRemoval(plan, phrase) {
  const n = plan.removed.length;
  const summary = n === 0 ? `Remove ${plan.name}. It has no cables.` : `Remove ${plan.name}. ${n} cable${n === 1 ? '' : 's'} will be disconnected.`;
  const lines = plan.removed.map(c => `${phrase(c.from)} to ${phrase(c.to)}`);
  if (plan.simple && plan.replacements.length) for (const r of plan.replacements) lines.push(`Reconnect: ${phrase(r.from)} to ${phrase(r.to)}`);
  return { summary, lines, canReconnect: plan.simple && plan.replacements.length > 0 };
}
