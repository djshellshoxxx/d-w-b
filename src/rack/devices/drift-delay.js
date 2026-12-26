// DL-2 "Drift": 1U delay front, an aubergine unit with red silkscreen and a red four-digit time display, modelled
// on the 1U tap-tempo delays in docs/HARDWARE_REFERENCE.md. Knobs: time, feedback, width, mix. The TAP key
// measures the interval between presses (up to four, a gap over two seconds starts over) and sets `time`
// through the same param path the knob uses. The screen sketches the echo train the current settings produce
// (dry at t = 0 with level 1 - mix, echo n at n x time with level mix x feedback^(n-1), exactly the gains the
// audio adapter builds) on a fixed 4.8 s axis, so the picture moves when you turn the knobs. It is a drawing of
// the parameters, not a measurement. The screen opens the effects tool. MIT licence.
import { getKind } from '../core/device-kinds.js';
import { segmentsPath, rectsPath } from './draw/scene.js';
import { scene, clamp, fin, EM_DASH, buildFront, knobGroup, fillSpacer, registerControls, mountScreen, addHotspot, meterRow, readLive } from './c2-common.js';
import { h, button, segment } from '../ui/kit.js';
import { setAttr } from '../ui/dom.js';

export const KIND = 'drift-delay';
/** Actions this front can emit. */
export const ACTIONS = Object.freeze(['open']);

/** Width of the tap-sketch time axis, ms. */
export const WINDOW_MS = 4800;
const MAX_TAPS = 64;
const FLOOR = 0.01;

// ------------------------------------------------------------------ pure maths

/**
 * Echo train for the current parameters: the dry signal at t = 0 and each repeat after it.
 * @param {{time?:number,feedback?:number,mix?:number}} params
 * @param {{windowMs?:number,max?:number}} [o] `max` = most echoes after the dry tap
 * @returns {Array<{t:number,level:number,dry:boolean,n:number}>}
 */
export function delayTaps(params, o = {}) {
  const time = clamp(params?.time ?? 420, 1, 20000);
  const fb = clamp(params?.feedback ?? 0, 0, 0.99);
  const mix = clamp(params?.mix ?? 0.5, 0, 1);
  const windowMs = o.windowMs ?? WINDOW_MS;
  const max = o.max ?? MAX_TAPS;
  const out = [{ t: 0, level: 1 - mix, dry: true, n: 0 }];
  let level = mix;
  for (let n = 1; n <= max && n * time <= windowMs; n++) {
    if (level < FLOOR) break;
    out.push({ t: n * time, level, dry: false, n });
    level *= fb;
  }
  return out;
}

/**
 * Tap-tempo state machine: keep the last `keep` taps (a gap longer than `maxGap` ms starts over) and report
 * the mean interval once there are at least two taps.
 * @param {number[]} taps previous tap times (ms)
 * @param {number} now this tap's time (ms)
 * @param {{maxGap?:number,keep?:number}} [o]
 * @returns {{taps:number[], intervalMs:number|null}}
 */
export function registerTap(taps, now, o = {}) {
  const maxGap = o.maxGap ?? 2000, keep = o.keep ?? 4;
  const last = taps.length ? taps[taps.length - 1] : null;
  const base = last !== null && now - last <= maxGap && now >= last ? taps : [];
  const next = [...base, now].slice(-keep);
  if (next.length < 2) return { taps: next, intervalMs: null };
  return { taps: next, intervalMs: (next[next.length - 1] - next[0]) / (next.length - 1) };
}

/**
 * Convert a tap interval to a legal `time` parameter value (range and step from the descriptor).
 * @param {number|null} intervalMs
 * @param {{min:number,max:number,step?:number}} def
 * @returns {number|null}
 */
export function tapToTime(intervalMs, def) {
  if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs)) return null;
  const step = def.step > 0 ? def.step : 1;
  return clamp(Math.round(intervalMs / step) * step, def.min, def.max);
}

/**
 * Text for the four-digit time display (no leading zeros, hyphens never needed: a time is always known).
 * @param {number|null|undefined} ms
 * @returns {string}
 */
export function formatTime(ms) { return typeof ms === 'number' && Number.isFinite(ms) ? String(Math.round(clamp(ms, 0, 9999))) : '----'; }

/**
 * Echo-train scene (viewBox 200 x 66): second grid, baseline, the dry bar and one bar per repeat.
 * @param {{time?:number,feedback?:number,mix?:number}} params
 * @returns {ReturnType<typeof scene>}
 */
export function delayScene(params) {
  const w = 200, hh = 66, base = hh - 3, top = 4;
  const taps = delayTaps(params);
  const xOf = t => 3 + t / WINDOW_MS * (w - 6);
  const grid = [];
  for (let s = 1; s * 1000 <= WINDOW_MS; s++) grid.push([xOf(s * 1000), 0, xOf(s * 1000), hh]);
  const dry = [], wet = [];
  for (const tap of taps) {
    const height = clamp(tap.level, 0, 1) * (base - top);
    const bar = [xOf(tap.t) - 1.3, base - height, 2.6, Math.max(height, tap.level > 0 ? 0.8 : 0)];
    (tap.dry ? dry : wet).push(bar);
  }
  const fb = Math.round(clamp(params?.feedback ?? 0, 0, 1) * 100);
  return scene(w, hh, [
    { key: 'grid', cls: 'grid', d: segmentsPath(grid) },
    { key: 'base', cls: 'axis', d: segmentsPath([[0, base, w, base]]) },
    { key: 'dry', cls: 'bar2', d: rectsPath(dry) },
    { key: 'wet', cls: 'bar', d: rectsPath(wet) }
  ], [], { label: `Echo sketch: ${Math.round(fin(params?.time, 0))} ms, feedback ${fb} percent, ${taps.length - 1} repeats on screen` });
}

/**
 * Accessible description of the sketch and the screen button's name.
 * @param {{time?:number,feedback?:number,mix?:number,width?:number}} params
 * @returns {string}
 */
export function describeDelay(params) {
  return `Delay sketch: ${Math.round(fin(params?.time, 0))} milliseconds, feedback ${Math.round(fin(params?.feedback, 0) * 100)} percent, mix ${Math.round(fin(params?.mix, 0) * 100)} percent. Open the effects editor`;
}

// ------------------------------------------------------------------ panel

/**
 * Static panel spec.
 * @param {{name?:string,bypassed?:boolean}} device
 * @returns {object}
 */
export function delaySpec(device) {
  return {
    units: 1, name: device?.name ?? 'Drift', model: 'DL-2', theme: { finish: 'black', accent: '#ff5a5f', legend: '#ff8a8e' },
    sections: [
      { items: [{ type: 'button', param: 'power', label: 'In', mode: 'toggle', shape: 'square', key: 'grey', led: 'red', legend: 'below', w: 9, h: 6, on: !device?.bypassed }] },
      { items: [{ type: 'spacer', id: 'time', w: 34, h: 34 }] },
      { items: [{ type: 'spacer', id: 'knobs', w: 90, h: 34 }] },
      { grow: 1, items: [{ type: 'screen', id: 'echo', w: 100, h: 33, kind: 'crt', tint: 'dark', label: 'Echo sketch' }] },
      { items: [{ type: 'spacer', id: 'meters', w: 44, h: 18 }] }
    ]
  };
}

/**
 * Build the DL-2 front.
 * @param {{device:object, live?:object, action?:Function, setParam?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  const device = ctx.device;
  const kdef = getKind(KIND);
  if (!kdef) throw new Error('drift-delay descriptor missing');
  const timeDef = kdef.params.time;
  let params = { ...device.params };
  let screenApi = null;
  let hotspot = null;
  const built = buildFront(ctx, delaySpec(device), {
    kind: KIND, finish: 'aubergine', lampColor: 'green',
    onUpdate: (next, live) => { params = { ...next.params }; paint(live); },
    onLive: live => paintMeters(live)
  });
  const { el } = built;

  // four-digit red time display and TAP key
  const display = segment({ digits: 4, color: 'red', text: formatTime(params.time), label: 'Delay time in milliseconds' });
  const tap = button({ label: 'Tap', mode: 'momentary', shape: 'round', key: 'white', led: 'red', legend: 'below', w: 8, h: 8 });
  const caption = h('span', { class: 'c2-note', 'aria-hidden': 'true', text: 'DELAY MS' });
  let taps = [];
  tap.control.addEventListener('input', e => {
    e.stopPropagation();
    if (e.detail?.value !== 1) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const res = registerTap(taps, now);
    taps = res.taps;
    const value = tapToTime(res.intervalMs, timeDef);
    if (value !== null) ctx.setParam?.('time', value);
  });
  fillSpacer(el, 'time', h('div', { class: 'c2-stack', style: { alignItems: 'center' } }, caption, display.el, tap.el));

  const group = knobGroup(KIND, device, 'DELAY', [
    { id: 'time', label: 'Time', size: 10, cap: 'silver', marks: [[50, '50'], [1200, '1.2K']], sub: 'MS' },
    { id: 'feedback', label: 'Repeat', size: 10, cap: 'silver', marks: [[0, '0'], [0.9, '90']], sub: '%' },
    { id: 'width', label: 'Width', size: 10, cap: 'silver', marks: [[0, '0'], [1, '100']], sub: '%' },
    { id: 'mix', label: 'Mix', size: 10, cap: 'silver', marks: [[0, 'DRY'], [1, 'WET']], sub: '%' }
  ], { gap: 8, gapMin: 14, titleGap: 3.8 });
  registerControls(el, group.knobs);
  fillSpacer(el, 'knobs', group.el);

  const scr = el.dwb.byId.get('echo');
  screenApi = mountScreen(scr, { tint: 'rose', scene: delayScene(params), preserve: 'none' });
  screenApi.labels([
    { x: 0.025, y: 0.05, text: 'DRY', anchor: 'start', vAnchor: 'top', tone: 'dim' },
    { x: 0.975, y: 0.05, text: 'ECHOES / 4.8 S', anchor: 'end', vAnchor: 'top', tone: 'dim' }
  ]);
  hotspot = addHotspot(scr, describeDelay(params), () => built.fire('open', { tool: 'effects' }));

  const inRow = meterRow('In', { width: 22 });
  const outRow = meterRow('Out', { width: 22 });
  fillSpacer(el, 'meters', h('div', { class: 'c2-stack' }, inRow.el, outRow.el));

  function paintMeters(live) {
    const { t, m } = readLive(live, device.id, KIND);
    inRow.set(t?.peakIn);
    outRow.set(t?.peakOut ?? m?.peak);
  }
  function paint(live) {
    display.set(formatTime(params.time));
    screenApi.draw(delayScene(params));
    const label = describeDelay(params);
    setAttr(hotspot, 'aria-label', label);
    setAttr(hotspot, 'title', label);
    paintMeters(live);
  }
  const baseDestroy = el.dwb.destroy;
  el.dwb.destroy = () => { baseDestroy(); tap.destroy(); display.destroy?.(); };
  paint(ctx.live);
  return el;
}

export { EM_DASH };
