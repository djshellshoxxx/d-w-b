// CP-1 "Press": 1U compressor front, a silver unit with black knobs modelled on the classic 1U compressors in
// docs/HARDWARE_REFERENCE.md. Four knobs (threshold, ratio, attack, release) with printed scales, a static
// transfer-curve screen drawn from the real parameters (hard knee, as the audio adapter builds it, including the
// automatic make-up gain every Web Audio DynamicsCompressorNode applies), a
// gain-reduction ladder and an output ladder. The gain-reduction ladder lights only from a real reading
// (`live.telemetry[id].gainReduction`); with none it stays dark and prints an em dash. The sidechain jack is a
// rear-panel jack that the adapter only meters: the front says so in print and there is no key / enable
// switch, because the compressor is not keyed by it. The screen opens the effects tool. MIT licence.
import { getKind } from '../core/device-kinds.js';
import { polylinePath, segmentsPath, rectsPath } from './draw/scene.js';
import {
  scene, clamp, fin, EM_DASH, buildFront, knobGroup, registerControls, fillSpacer, mountScreen, addHotspot, meterRow, readLive, signed, reductionSegments
} from './c2-common.js';
import { h, ladder } from '../ui/kit.js';

export const KIND = 'press-compressor';
/** Actions this front can emit. */
export const ACTIONS = Object.freeze(['open']);

/** Plotted input / output range (dB) of the transfer curve. */
export const CURVE_LO = -60;
export const CURVE_HI = 0;
/** Full-scale gain reduction of the GR ladder, dB. */
export const GR_RANGE_DB = 20;
export const GR_SEGMENTS = 10;

// ------------------------------------------------------------------ pure maths

/**
 * Static output level for an input level: unity below the threshold, `1/ratio` slope above it (hard knee,
 * no make-up gain: this is the curve the DynamicsCompressorNode is configured with, knee 0).
 * @param {{threshold?:number,ratio?:number}} params
 * @param {number} inDb input level (dB)
 * @returns {number} output level (dB)
 */
export function transferDb(params, inDb) {
  const t = clamp(params?.threshold ?? -18, -96, 0);
  const r = Math.max(1, fin(params?.ratio, 4));
  return inDb <= t ? inDb : t + (inDb - t) / r;
}

/**
 * Automatic make-up gain (dB) of a Web Audio DynamicsCompressorNode: the node boosts its output by 0.6 times the
 * reduction it applies to a full-scale (0 dB) input. Measured against Chromium in scripts/rack-devices-c2-qa.py.
 * @param {{threshold?:number,ratio?:number}} params
 * @returns {number}
 */
export function makeupDb(params) { return 0.6 * Math.max(0, 0 - transferDb(params, 0)); }

/**
 * Steady-state output level the node really produces for an input level: the static law plus make-up gain.
 * @param {{threshold?:number,ratio?:number}} params
 * @param {number} inDb
 * @returns {number}
 */
export function outputDb(params, inDb) { return transferDb(params, inDb) + makeupDb(params); }

/**
 * Gain reduction (dB, >= 0) the static curve applies at an input level.
 * @param {{threshold?:number,ratio?:number}} params
 * @param {number} inDb
 * @returns {number}
 */
export function staticReductionDb(params, inDb) { return Math.max(0, inDb - transferDb(params, inDb)); }

/**
 * Linear peak to dB, floored at the plot's lower edge; `null` for a missing reading.
 * @param {number|null|undefined} peak
 * @returns {number|null}
 */
export function peakToDb(peak) {
  if (typeof peak !== 'number' || !Number.isFinite(peak) || peak < 0) return null;
  return peak === 0 ? CURVE_LO : Math.max(CURVE_LO, 20 * Math.log10(peak));
}

const px = (db, size) => (clamp(db, CURVE_LO, CURVE_HI) - CURVE_LO) / (CURVE_HI - CURVE_LO) * size;

/**
 * Transfer-curve scene (viewBox 100 x 100): dB grid, the in = out line, the output curve (static law plus the
 * node's automatic make-up gain), the threshold guide and, when a real input peak is supplied, a dot on the
 * curve at that level.
 * @param {{threshold?:number,ratio?:number}} params
 * @param {{inputDb?:number|null,size?:number}} [o]
 * @returns {ReturnType<typeof scene>}
 */
export function compressorScene(params, o = {}) {
  const S = o.size ?? 100;
  const X = db => px(db, S), Y = db => S - px(db, S);
  const t = clamp(params?.threshold ?? -18, CURVE_LO, CURVE_HI);
  const out = db => outputDb(params, db);
  const pts = [[X(CURVE_LO), Y(out(CURVE_LO))], [X(t), Y(out(t))], [X(CURVE_HI), Y(out(CURVE_HI))]];
  const grid = [];
  for (let db = CURVE_LO; db <= CURVE_HI; db += 12) { grid.push([X(db), 0, X(db), S]); grid.push([0, Y(db), S, Y(db)]); }
  const dots = [];
  const inDb = o.inputDb;
  if (typeof inDb === 'number' && Number.isFinite(inDb)) { const x = X(inDb), y = Y(out(inDb)); dots.push([x - 2.2, y - 2.2, 4.4, 4.4]); }
  return scene(S, S, [
    { key: 'grid', cls: 'grid', d: segmentsPath(grid) },
    { key: 'unity', cls: 'faint', d: segmentsPath([[X(CURVE_LO), Y(CURVE_LO), X(CURVE_HI), Y(CURVE_HI)]]) },
    { key: 'guide', cls: 'faint', d: segmentsPath([[X(t), Y(out(t)), X(t), S], [0, Y(out(t)), X(t), Y(out(t))]]) },
    { key: 'curve', cls: 'curve', d: polylinePath(pts) },
    { key: 'dot', cls: 'dot', d: rectsPath(dots) }
  ], [], { label: `Compressor transfer curve, threshold ${signed(t, 0, ' dB')}, ratio ${fin(params?.ratio, 4)} to 1, make-up gain ${signed(makeupDb(params), 1, ' dB')}` });
}

/**
 * Accessible description of the transfer curve (also the screen button's name).
 * @param {{threshold?:number,ratio?:number,attack?:number,release?:number}} params
 * @returns {string}
 */
export function describeCompressor(params) {
  return `Compressor curve: threshold ${signed(params?.threshold, 0, ' dB')}, ratio ${fin(params?.ratio, 4)} to 1, attack ${fin(params?.attack, 0)} milliseconds, release ${fin(params?.release, 0)} milliseconds, hard knee, automatic make-up gain ${signed(makeupDb(params), 1, ' dB')}. Open the effects editor`;
}

/**
 * Gain-reduction readout text: "-6.5 dB" or an em dash when there is no reading.
 * @param {number|null|undefined} reductionDb positive amount of reduction
 * @returns {string}
 */
export function formatReduction(reductionDb) {
  if (typeof reductionDb !== 'number' || !Number.isFinite(reductionDb)) return EM_DASH;
  const a = Math.abs(reductionDb);
  return a < 0.05 ? '0.0' : `-${a.toFixed(1)}`;
}

// ------------------------------------------------------------------ panel

/**
 * Static panel spec.
 * @param {{name?:string,bypassed?:boolean}} device
 * @returns {object}
 */
export function compressorSpec(device) {
  return {
    units: 1, name: device?.name ?? 'Press', model: 'CP-1', theme: { finish: 'steel', accent: '#b3261e', legend: '#16171a' },
    sections: [
      { items: [{ type: 'button', param: 'power', label: 'In', mode: 'toggle', shape: 'square', key: 'black', led: 'red', legend: 'below', w: 9, h: 6, on: !device?.bypassed }] },
      { items: [{ type: 'spacer', id: 'dyn', w: 100, h: 34 }] },
      { grow: 1, items: [{ type: 'screen', id: 'curve', w: 40, h: 33, kind: 'crt', tint: 'dark', label: 'Compressor transfer curve' }] },
      { items: [{ type: 'spacer', id: 'meters', w: 52, h: 24 }] }
    ]
  };
}

/**
 * Build the CP-1 front.
 * @param {{device:object, live?:object, action?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  const device = ctx.device;
  if (!getKind(KIND)) throw new Error('press-compressor descriptor missing');
  let params = { ...device.params };
  let screenApi = null;
  let hotspot = null;
  const built = buildFront(ctx, compressorSpec(device), {
    kind: KIND, finish: 'silver', lampColor: 'green',
    onUpdate: (next, live) => { params = { ...next.params }; paint(live); },
    onLive: live => paint(live)
  });
  const { el } = built;

  const group = knobGroup(KIND, device, 'COMPRESSOR', [
    { id: 'threshold', label: 'Thresh', size: 10, cap: 'black', marks: [[-48, '-48'], [-24, '-24'], [0, '0']], sub: 'DB' },
    { id: 'ratio', label: 'Ratio', size: 10, cap: 'black', marks: [[1, '1'], [4, '4'], [8, '8'], [12, '12']], sub: 'TO 1' },
    { id: 'attack', label: 'Attack', size: 10, cap: 'black', marks: [[1, '1'], [100, '100']], sub: 'MS' },
    { id: 'release', label: 'Release', size: 10, cap: 'black', marks: [[20, '20'], [1000, '1K']], sub: 'MS' }
  ], { gap: 8, gapMin: 14, titleGap: 3.8 });
  registerControls(el, group.knobs);
  fillSpacer(el, 'dyn', group.el);

  const scr = el.dwb.byId.get('curve');
  screenApi = mountScreen(scr, { tint: 'green', scene: compressorScene(params), preserve: 'none' });
  screenApi.labels([{ x: 0.96, y: 0.97, text: 'IN DB', anchor: 'end', vAnchor: 'bottom' }]);
  hotspot = addHotspot(scr, describeCompressor(params), () => built.fire('open', { tool: 'effects' }));

  const gr = ladder({ segments: GR_SEGMENTS, horizontal: true, scale: 'linear', label: 'Gain reduction' });
  const grVal = h('span', { class: 'c2-meter__val', text: EM_DASH });
  const grRow = h('div', { class: 'c2-meter', style: { '--lw': 22 } }, h('span', { class: 'c2-meter__name', 'aria-hidden': 'true', text: 'GR' }), gr.el, grVal);
  const outRow = meterRow('Out', { width: 22 });
  const note = h('span', { class: 'c2-note', 'aria-hidden': 'true', text: 'SC REAR: NOT KEYED', title: 'The sidechain jack is on the rear panel. It is metered only and does not key this compressor.' });
  const makeup = h('span', { class: 'c2-note', 'aria-hidden': 'true', title: 'Automatic make-up gain of the Web Audio compressor: 0.6 times the reduction at full scale.' });
  const noteSr = h('span', { class: 'c2-sr', text: 'The sidechain input is on the rear panel. It is metered only and does not key this compressor.' });
  fillSpacer(el, 'meters', h('div', { class: 'c2-stack' }, grRow, outRow.el, makeup, note, noteSr));

  let lastGr = '';
  function paint(live) {
    const { t, m } = readLive(live, device.id, KIND);
    const reduction = t?.gainReduction;
    gr.set(reductionSegments(reduction, GR_SEGMENTS, GR_RANGE_DB) / GR_SEGMENTS);
    const text = formatReduction(reduction);
    if (text !== lastGr) { lastGr = text; grVal.textContent = text; }
    outRow.set(t?.peakOut ?? m?.peak);
    screenApi.draw(compressorScene(params, { inputDb: peakToDb(t?.peakIn) }));
    const mk = `MAKE-UP ${signed(makeupDb(params), 1)} DB`;
    if (makeup.textContent !== mk) makeup.textContent = mk;
    const label = describeCompressor(params);
    hotspot.setAttribute('aria-label', label);
    hotspot.title = label;
  }
  paint(ctx.live);
  return el;
}
