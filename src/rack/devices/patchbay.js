// PB-48 "Patchbay": 2U patchbay front, a pale grey unit with black print modelled on the normalled 1U / 2U
// patchbays in docs/HARDWARE_REFERENCE.md. All 48 jacks live on the rear panel (the real work is patching
// cables there), so the front is calm: 24 numbered point lamps in two rows of twelve that reflect the real
// cables in the rack state (green = a cable on both the input and the output of the point, amber = a cable on
// one side only, dark = nothing patched, the point is normalled: input wired straight to output), and a
// three-digit count of patched jacks. The lamps need the rack state: pass it with `el.dwbState(state)` whenever
// cables change (the chassis does not call `dwbUpdate` for cable edits); until the front has seen a state it
// prints dashes and lights nothing. MIT licence.
import { getKind } from '../core/device-kinds.js';
import { EM_DASH, buildFront, fillSpacer, readLive, ensureStyles } from './c2-common.js';
import { h, led, segment } from '../ui/kit.js';
import { setAttr, setProp } from '../ui/dom.js';

export const KIND = 'patchbay';
/** Actions this front can emit (none: the cables are patched on the rear panel). */
export const ACTIONS = Object.freeze([]);
export const POINTS = 24;

// ------------------------------------------------------------------ pure helpers

/** Two-digit point suffix: 1 -> "01". */
const suffix = n => String(n).padStart(2, '0');

/**
 * Patch state of every point from the rack's cables.
 * @param {{cables?:Array<{from:{device:string,port:string},to:{device:string,port:string}}>}|null|undefined} state
 * @param {string} deviceId patchbay device id
 * @returns {{known:boolean, patched:number, points:Array<{n:number,inCable:boolean,outCable:boolean,state:'through'|'in'|'out'|'normalled'}>}}
 */
export function patchPoints(state, deviceId) {
  const known = Array.isArray(state?.cables);
  const ins = new Set(), outs = new Set();
  if (known) {
    for (const c of state.cables) {
      if (c?.to?.device === deviceId && typeof c.to.port === 'string') ins.add(c.to.port);
      if (c?.from?.device === deviceId && typeof c.from.port === 'string') outs.add(c.from.port);
    }
  }
  const points = Array.from({ length: POINTS }, (_, i) => {
    const n = i + 1, id = suffix(n);
    const inCable = ins.has(`in-${id}`), outCable = outs.has(`out-${id}`);
    return { n, inCable, outCable, state: inCable && outCable ? 'through' : inCable ? 'in' : outCable ? 'out' : 'normalled' };
  });
  return { known, patched: points.reduce((sum, p) => sum + (p.inCable ? 1 : 0) + (p.outCable ? 1 : 0), 0), points };
}

/**
 * Accessible text for one point.
 * @param {{n:number,state:string}} point
 * @param {boolean} known false before any state arrived
 * @param {boolean} bypassed
 * @returns {string}
 */
export function describePoint(point, known, bypassed) {
  if (!known) return `Point ${point.n}: unknown`;
  if (bypassed) return `Point ${point.n}: wires lifted, bypassed`;
  return `Point ${point.n}: ${{ through: 'cables on input and output', in: 'cable on input only', out: 'cable on output only', normalled: 'normalled, nothing patched' }[point.state]}`;
}

// ------------------------------------------------------------------ panel

/**
 * Static panel spec.
 * @param {{name?:string}} device
 * @returns {object}
 */
export function patchbaySpec(device) {
  return {
    units: 2, name: device?.name ?? 'Patchbay', model: 'PB-48', theme: { finish: 'white', accent: '#1d3f6e', legend: '#16171a' },
    sections: [
      { grow: 3, items: [{ type: 'spacer', id: 'points', w: 230, h: 56 }] },
      { items: [{ type: 'spacer', id: 'count', w: 54, h: 40 }] }
    ]
  };
}

/**
 * Build the PB-48 front.
 * @param {{device:object, state?:object, live?:object}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  const device = ctx.device;
  if (!getKind(KIND)) throw new Error('patchbay descriptor missing');
  ensureStyles();
  let known = false;
  let result = patchPoints(null, device.id);
  let bypassed = device.bypassed === true;
  const built = buildFront(ctx, patchbaySpec(device), {
    kind: KIND, finish: 'paper', noLamp: true,
    onUpdate: (next, live) => { bypassed = next.bypassed === true; paint(live); },
    onLive: live => paintCount(live),
    onState: next => { result = patchPoints(next, device.id); known = result.known; paint(built.live()); }
  });
  const { el } = built;

  // two rows of twelve point lamps
  const cells = [];
  const rows = [0, 1].map(r => {
    const row = h('div', { class: 'c2-pts', role: 'group', 'aria-label': `Points ${r * 12 + 1} to ${r * 12 + 12}` });
    for (let i = 0; i < 12; i++) {
      const n = r * 12 + i + 1;
      const l = led({ color: 'green', size: 3, on: false });
      const cell = h('span', { class: 'c2-pt', role: 'img', 'data-state': 'normalled' }, l.el, h('i', { 'aria-hidden': 'true', text: String(n) }));
      cells.push({ cell, l, n });
      row.append(cell);
    }
    return row;
  });
  const key = h('div', { class: 'c2-pkey', 'aria-hidden': 'true' },
    h('span', {}, led({ color: 'green', size: 2.4, on: true }).el, h('i', { text: 'THRU' })),
    h('span', {}, led({ color: 'amber', size: 2.4, on: true }).el, h('i', { text: 'ONE SIDE' })),
    h('span', {}, led({ color: 'green', size: 2.4, on: false }).el, h('i', { text: 'NORMALLED' })));
  fillSpacer(el, 'points', h('div', { class: 'c2-stack', style: { alignItems: 'center' } },
    h('span', { class: 'c2-title', 'aria-hidden': 'true', text: 'POINTS 1-24 / JACKS AT REAR' }), ...rows, key));

  const count = segment({ digits: 3, color: 'amber', text: '---', label: 'Patched jacks' });
  fillSpacer(el, 'count', h('div', { class: 'c2-aside' }, h('span', { class: 'c2-note', 'aria-hidden': 'true', text: 'PATCHED' }), count.el, h('span', { class: 'c2-note', 'aria-hidden': 'true', text: 'OF 48 JACKS' })));

  function paintCount(live) {
    const telemetry = readLive(live, device.id, KIND).t;
    const n = known ? result.patched : typeof telemetry?.patched === 'number' ? telemetry.patched : null;
    count.set(n === null ? '---' : String(n));
  }
  function paint(live) {
    for (const { cell, l, n } of cells) {
      const p = result.points[n - 1];
      const state = !known || bypassed ? 'normalled' : p.state;
      setProp(l.el.dataset, 'color', state === 'through' ? 'green' : 'amber');
      l.set(state === 'through' || state === 'in' || state === 'out');
      setProp(cell.dataset, 'state', !known ? 'unknown' : state);
      setAttr(cell, 'aria-label', describePoint(p, known, bypassed));
    }
    paintCount(live);
  }
  const baseDestroy = el.dwb.destroy;
  el.dwb.destroy = () => { baseDestroy(); count.destroy?.(); };
  if (ctx.state) { result = patchPoints(ctx.state, device.id); known = result.known; }
  paint(ctx.live);
  return el;
}

export { EM_DASH };
