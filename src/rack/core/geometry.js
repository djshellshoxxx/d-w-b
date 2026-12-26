// Rack geometry: EIA-310 constants, mm/U/px conversion, and the fill-the-viewport layout solver.
// Pure arithmetic, no DOM; the UI reads the numbers this returns. MIT licence.
import { getKind, RACK_LIMITS } from './device-kinds.js';

/** EIA-310 19-inch rack: overall panel width, one rack unit, usable opening between the rails. */
export const RACK_WIDTH_MM = 482.6;
/** One rack unit pitch (1.75 in). */
export const U_MM = 44.45;
/** Opening between the rails (17.75 in). */
export const USABLE_MM = 450.85;
/** Width of each ear (mounting flange) = (panel width - opening) / 2 = 15.875 mm (5/8 in). */
export const EAR_MM = (RACK_WIDTH_MM - USABLE_MM) / 2;
/** Horizontal distance between mounting-hole centres (18.312 in). */
export const HOLE_SPACING_MM = 465.1;
/** Real panels are 1/32 in shorter than the U pitch so neighbours do not touch. */
export const PANEL_GAP_MM = 0.79;

/** Unit height clamp (CSS px per rack unit); content that cannot fit at the minimum scrolls. */
export const UNIT_PX_MIN = 52;
export const UNIT_PX_MAX = 96;
/** A cabinet narrower than this uses compact faceplates. */
export const COMPACT_BELOW_PX = 640;
/** Viewport widths at which the layout moves to 3 and 2 cabinets. */
export const BREAKPOINT_THREE_CABINETS = 1500;
export const BREAKPOINT_TWO_CABINETS = 900;

const MAX_VIEWPORT = 100000;

const finitePositive = (value, name) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_VIEWPORT) throw new TypeError(`${name} must be a finite number in (0, ${MAX_VIEWPORT}].`);
  return value;
};

/**
 * Millimetres to CSS pixels when one rack unit (44.45 mm) is `unitPx` pixels tall.
 * @param {number} mm
 * @param {number} unitPx
 * @returns {number}
 */
export function mmToPx(mm, unitPx) { return mm * finitePositive(unitPx, 'unitPx') / U_MM; }

/**
 * CSS pixels to millimetres for a given unit pixel height.
 * @param {number} px
 * @param {number} unitPx
 * @returns {number}
 */
export function pxToMm(px, unitPx) { return px * U_MM / finitePositive(unitPx, 'unitPx'); }

/**
 * Rack units to pixels.
 * @param {number} units
 * @param {number} unitPx
 * @returns {number}
 */
export function uToPx(units, unitPx) { return units * finitePositive(unitPx, 'unitPx'); }

/**
 * Number of side-by-side cabinets for a viewport width (>=1500: 3, >=900: 2, else 1).
 * @param {number} width CSS px
 * @returns {1|2|3}
 */
export function cabinetCountForWidth(width) {
  if (typeof width !== 'number' || Number.isNaN(width)) throw new TypeError('width must be a number.');
  return width >= BREAKPOINT_THREE_CABINETS ? 3 : width >= BREAKPOINT_TWO_CABINETS ? 2 : 1;
}

/**
 * Height in rack units a device occupies (collapsed = header only = 1U; unknown kind = 1U).
 * @param {{kind:string, collapsed?:boolean}} device
 * @returns {number}
 */
export function deviceUnits(device) {
  const kind = getKind(device?.kind);
  return !kind || device.collapsed === true ? 1 : kind.units;
}

const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

const totalU = items => items.reduce((sum, item) => sum + item.u, 0);

/** Cut an ordered item list into `count` contiguous groups of near-equal height (>= 1 item each). */
function partition(items, count) {
  const groups = Math.min(count, items.length);
  if (groups <= 1) return [items];
  const total = totalU(items);
  const out = [];
  let from = 0, acc = 0;
  for (let g = 1; g < groups; g++) {
    const goal = total * g / groups;
    let cut = from + 1, running = acc + items[from].u;
    // advance while the next boundary is at least as close to the goal, keeping one item for each later group
    while (cut < items.length - (groups - g) && Math.abs(running + items[cut].u - goal) <= Math.abs(running - goal)) running += items[cut++].u;
    out.push(items.slice(from, cut));
    acc = running;
    from = cut;
  }
  out.push(items.slice(from));
  return out;
}

/** Keep the user's cabinets when the column count matches; otherwise reflow evenly in order. */
function rebalance(columns, count) {
  return columns.length === count ? columns : partition(columns.flat(), count);
}

/**
 * Solve the layout so cabinets fill the viewport exactly. Cabinet count follows the width
 * (>=1500: 3, >=900: 2, else 1); when the user's cabinet count differs, the devices are reflowed in
 * order into equal-height columns (deterministic); when it matches, the cabinets are kept as they are. Unit height = viewportH / cabinet units clamped to 52..96 px, so content that
 * fits fills the height exactly; shorter content gets a trailing blank filler panel; taller
 * content scrolls (scroll:true) at 52 px/U. Column widths are integers summing to viewportW.
 * @param {{viewportW:number, viewportH:number, devices:Array<{id:string,kind:string,collapsed?:boolean}>,
 *   cabinets:Array<{id:string,slots:Array<string|null>}>, mode?:'front'|'rear'}} input
 * @returns {{mode:string, compact:boolean, cabinets:Array<{id:string,sources:string[],x:number,w:number,
 *   unitPx:number,contentH:number,scroll:boolean,compact:boolean,units:number,
 *   slots:Array<{deviceId:string|null,y:number,h:number,u:number,cabinet:string|null,index:number|null,filler?:true}>}>}}
 */
export function computeLayout(input) {
  if (!input || typeof input !== 'object') throw new TypeError('computeLayout needs an input object.');
  const viewportW = finitePositive(input.viewportW, 'viewportW');
  const viewportH = finitePositive(input.viewportH, 'viewportH');
  const mode = input.mode ?? 'front';
  if (mode !== 'front' && mode !== 'rear') throw new TypeError("mode must be 'front' or 'rear'.");
  if (!Array.isArray(input.cabinets) || input.cabinets.length > RACK_LIMITS.maxCabinets) throw new TypeError('cabinets must be an array of at most 8.');
  const list = input.devices instanceof Map ? [...input.devices.values()] : input.devices;
  if (!Array.isArray(list) || list.length > RACK_LIMITS.maxDevices) throw new TypeError('devices must be an array.');
  const byId = new Map(list.map(d => [d.id, d]));
  const source = input.cabinets.map(cabinet => {
    if (!cabinet || typeof cabinet.id !== 'string' || !Array.isArray(cabinet.slots) || cabinet.slots.length > RACK_LIMITS.maxSlots) throw new TypeError('Invalid cabinet.');
    return cabinet.slots.map((entry, index) => {
      const device = typeof entry === 'string' ? byId.get(entry) : undefined;
      return { deviceId: device ? device.id : null, cabinet: cabinet.id, index, u: device ? deviceUnits(device) : 1 };
    });
  });
  const filled = source.filter(items => items.length > 0);
  const columns = rebalance(filled.length ? filled : [[]], cabinetCountForWidth(viewportW));
  const count = columns.length;
  const heightPx = Math.round(viewportH);
  const cabinets = columns.map((items, i) => {
    const x = Math.round(i * viewportW / count);
    const w = Math.round((i + 1) * viewportW / count) - x;
    const units = totalU(items);
    const unitPx = units === 0 ? UNIT_PX_MAX : clamp(viewportH / units, UNIT_PX_MIN, UNIT_PX_MAX);
    const fits = units * unitPx <= viewportH + 1e-6;
    let acc = 0;
    const slots = items.map(item => {
      const y = Math.round(acc * unitPx);
      acc += item.u;
      return { deviceId: item.deviceId, y, h: Math.round(acc * unitPx) - y, u: item.u, cabinet: item.cabinet, index: item.index };
    });
    const bottom = slots.length ? slots[slots.length - 1].y + slots[slots.length - 1].h : 0;
    if (fits && bottom < heightPx) slots.push({ deviceId: null, y: bottom, h: heightPx - bottom, u: 0, cabinet: null, index: null, filler: true });
    const sources = [...new Set(items.map(item => item.cabinet))];
    return {
      id: sources[0] ?? input.cabinets[0]?.id ?? 'cabinet', sources, x, w, unitPx, units,
      contentH: fits ? heightPx : bottom, scroll: !fits, compact: w < COMPACT_BELOW_PX, slots
    };
  });
  return { mode, compact: cabinets.some(c => c.compact), cabinets };
}

/**
 * Nearest insertion boundary for a vertical position inside one laid-out cabinet.
 * @param {{id:string, slots:Array}} cabinet entry from computeLayout().cabinets (arguments may be given as (y, cabinet))
 * @param {number} y pixels from the cabinet top
 * @returns {{boundary:number, y:number, cabinet:string, index:number}} `boundary` counts real slots
 *   above the drop line; `cabinet`/`index` are the source cabinet id and slot index to pass to
 *   moveDevice (insert before that index).
 */
export function nearestSlot(cabinet, y) {
  if (typeof cabinet === 'number' && typeof y === 'object') [cabinet, y] = [y, cabinet];
  if (!cabinet || !Array.isArray(cabinet.slots)) throw new TypeError('nearestSlot needs a laid-out cabinet.');
  if (typeof y !== 'number' || Number.isNaN(y)) throw new TypeError('y must be a number.');
  const real = cabinet.slots.filter(slot => !slot.filler);
  if (!real.length) return { boundary: 0, y: 0, cabinet: cabinet.id, index: 0 };
  let boundary = 0, bestY = real[0].y, best = Math.abs(y - bestY);
  for (let k = 1; k <= real.length; k++) {
    const edge = k < real.length ? real[k].y : real[k - 1].y + real[k - 1].h;
    const distance = Math.abs(y - edge);
    if (distance < best) { best = distance; boundary = k; bestY = edge; }
  }
  const target = boundary < real.length ? real[boundary] : real[real.length - 1];
  return { boundary, y: bestY, cabinet: target.cabinet, index: boundary < real.length ? target.index : target.index + 1 };
}
