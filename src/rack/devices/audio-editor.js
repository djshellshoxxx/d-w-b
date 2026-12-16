// WE-4 "Wave Editor": 4U audio-editor front, a dark green workstation panel with a large phosphor screen on the
// left, modelled on the sampler / editor workstations in docs/HARDWARE_REFERENCE.md. The screen draws the clip
// waveform from real telemetry (`live.telemetry[id].waveform`, min / max pairs per column) with the playhead,
// clip name, rate, channels and length; with no clip loaded it says so and stays dark (no invented trace).
// The big alloy wheel beside it is decoration only: it has no label, no focus and no pointer response, and
// claims no function. The real controls are the output `level` knob, the OPEN key and the screen itself, which
// open the audio-editor tool (`open` action). MIT licence.
import { getKind } from '../core/device-kinds.js';
import { segmentsPath, rectsPath } from './draw/scene.js';
import {
  scene, clamp, fin, EM_DASH, buildFront, makeKnob, registerControls, fillSpacer, mountScreen, addHotspot, actionKey, jogWheel, readLive, decorateKnob, marksFor, statusList
} from './c2-common.js';
import { h, lcd } from '../ui/kit.js';

export const KIND = 'audio-editor';
/** Actions this front can emit. */
export const ACTIONS = Object.freeze(['open']);

// ------------------------------------------------------------------ pure helpers

/**
 * Seconds as `m:ss.t`, or an em dash for a missing reading.
 * @param {number|null|undefined} sec
 * @returns {string}
 */
export function mmss(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return EM_DASH;
  const total = Math.round(sec * 10) / 10;
  const m = Math.floor(total / 60);
  const s = total - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}

/**
 * Waveform scene (viewBox 240 x 100): time grid, centre line, one bar per min / max column and the playhead.
 * `peaks` empty or missing gives an honest empty scene.
 * @param {Array<[number,number]>|null|undefined} peaks
 * @param {{playhead?:number|null,w?:number,h?:number}} [o] playhead as a 0..1 fraction
 * @returns {ReturnType<typeof scene>}
 */
export function editorScene(peaks, o = {}) {
  const w = o.w ?? 240, hh = o.h ?? 100;
  const ok = Array.isArray(peaks) && peaks.length > 0;
  const mid = hh / 2;
  const grid = [];
  for (let i = 1; i < 8; i++) grid.push([w * i / 8, 0, w * i / 8, hh]);
  for (const f of [0.25, 0.75]) grid.push([0, hh * f, w, hh * f]);
  const rects = [];
  if (ok) {
    const n = Math.min(peaks.length, 1024), cw = w / n;
    for (let i = 0; i < n; i++) {
      const pair = peaks[i];
      const lo = clamp(pair?.[0], -1, 1), hi = clamp(pair?.[1], -1, 1);
      const y1 = mid - Math.max(hi, lo) * (mid - 3), y2 = mid - Math.min(hi, lo) * (mid - 3);
      rects.push([i * cw, y1, Math.max(cw * 0.86, 0.5), Math.max(y2 - y1, 0.7)]);
    }
  }
  const play = typeof o.playhead === 'number' && Number.isFinite(o.playhead) ? clamp(o.playhead, 0, 1) * w : null;
  return scene(w, hh, [
    { key: 'grid', cls: 'grid', d: segmentsPath(grid) },
    { key: 'mid', cls: 'axis', d: segmentsPath([[0, mid, w, mid]]) },
    { key: 'wave', cls: 'wave', d: rectsPath(rects) },
    { key: 'play', cls: 'play', d: play === null || !ok ? '' : segmentsPath([[play, 0, play, hh]]) }
  ], [], { empty: !ok, label: ok ? `Waveform, ${peaks.length} columns` : 'Waveform: no audio loaded' });
}

/**
 * The two LCD rows and the header texts derived from sanitised telemetry. Everything missing is a hyphen run
 * (the dot-matrix font has no em dash) or an em dash in the HTML texts.
 * @param {{name?:string,sampleRate?:number,channels?:number,durationSec?:number,status?:string,waveform?:Array}|null|undefined} t
 * @returns {{lcd:string, title:string, detail:string, empty:boolean}}
 */
export function editorReadout(t) {
  const has = t && Array.isArray(t.waveform) && t.waveform.length > 0;
  const name = typeof t?.name === 'string' && t.name ? t.name : '';
  const rate = typeof t?.sampleRate === 'number' ? `${(t.sampleRate / 1000).toFixed(1)}K` : '----';
  const ch = typeof t?.channels === 'number' ? `${t.channels}CH` : '--CH';
  const len = typeof t?.durationSec === 'number' ? mmss(t.durationSec) : EM_DASH;
  const empty = !has || t?.status === 'empty';
  return {
    lcd: `${(empty ? 'NO CLIP' : (name || 'CLIP')).toUpperCase().slice(0, 16).padEnd(16)}\n${(empty ? '' : `${rate} ${ch}`).padEnd(16)}`,
    title: empty ? `${EM_DASH} NO CLIP` : (name || 'CLIP'),
    detail: empty ? '' : `${rate.replace('K', ' KHZ')} · ${ch} · ${len}`,
    empty
  };
}

/**
 * Accessible description of the screen (the hotspot's name).
 * @param {object|null|undefined} t sanitised telemetry
 * @returns {string}
 */
export function describeEditor(t) {
  const r = editorReadout(t);
  return r.empty ? 'Audio editor screen: no clip loaded. Open the audio editor' : `Audio editor screen: ${r.title}, ${r.detail.replace(/ · /g, ', ')}. Open the audio editor`;
}

// ------------------------------------------------------------------ panel

/**
 * Static panel spec.
 * @param {{name?:string}} device
 * @returns {object}
 */
export function editorSpec(device) {
  return {
    units: 4, name: device?.name ?? 'Wave Editor', model: 'WE-4', theme: { finish: 'black', accent: '#86f7a0', legend: '#bff5cd' },
    sections: [
      { items: [{ type: 'spacer', id: 'state', w: 22, h: 40 }, { type: 'vents', w: 22, h: 24 }] },
      { grow: 4, items: [{ type: 'screen', id: 'wave', w: 250, h: 118, kind: 'crt', tint: 'dark', label: 'Waveform screen' }] },
      { grow: 1, items: [{ type: 'spacer', id: 'aside', w: 74, h: 140 }] }
    ]
  };
}

/**
 * Build the WE-4 front.
 * @param {{device:object, live?:object, action?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  const device = ctx.device;
  if (!getKind(KIND)) throw new Error('audio-editor descriptor missing');
  let tele = null;
  let screenApi = null;
  let hotspot = null;
  const built = buildFront(ctx, editorSpec(device), {
    kind: KIND, finish: 'forest', lampColor: 'green',
    onUpdate: (_next, live) => paint(live),
    onLive: live => paint(live)
  });
  const { el } = built;

  const scr = el.dwb.byId.get('wave');
  screenApi = mountScreen(scr, { tint: 'green', scene: editorScene(null), preserve: 'none' });
  hotspot = addHotspot(scr, describeEditor(null), () => built.fire('open', { tool: 'audio-editor' }));

  // transport state lamps (read-only, from telemetry status)
  const state = statusList(['Ready', 'Playing', 'Stopped', 'Empty', 'Error'], { title: 'Status' });
  fillSpacer(el, 'state', state.el);

  // right column: status LCD, decorative wheel, real level knob, OPEN key
  const display = lcd({ cols: 16, rows: 2, tint: 'green', label: 'Clip status', text: editorReadout(null).lcd });
  const level = makeKnob(KIND, 'level', device, { label: 'Level', size: 14, cap: 'silver' });
  decorateKnob(level, { marks: marksFor(KIND, 'level', [[0, '0'], [1, '10']]).map(m => ({ ...m, radius: 1.1 })) });
  registerControls(el, [level]);
  const open = actionKey(built.fire, 'open', { label: 'Open', key: 'grey', shape: 'rubber', legend: 'below', w: 13, h: 8, payload: () => ({ tool: 'audio-editor' }), title: 'Open the audio editor' });
  const aside = h('div', { class: 'c2-aside' },
    display.el,
    jogWheel(36),
    h('div', { class: 'c2-aside__row' }, level.el, open.el));
  fillSpacer(el, 'aside', aside);

  let lastLcd = '';
  let lastDescription = '';
  function paint(live) {
    tele = readLive(live, device.id, KIND).t;
    const readout = editorReadout(tele);
    state.set(typeof tele?.status === 'string' ? tele.status[0].toUpperCase() + tele.status.slice(1) : null);
    screenApi.draw(editorScene(tele?.waveform, { playhead: tele?.playhead }));
    const labels = [{ x: 0.02, y: 0.03, text: readout.title, anchor: 'start', vAnchor: 'top', tone: readout.empty ? 'dim' : 'ink' }];
    if (readout.detail) labels.push({ x: 0.98, y: 0.03, text: readout.detail, anchor: 'end', vAnchor: 'top', tone: 'dim' });
    if (typeof tele?.durationSec === 'number') {
      labels.push({ x: 0.02, y: 0.97, text: '0:00', anchor: 'start', vAnchor: 'bottom' });
      labels.push({ x: 0.5, y: 0.97, text: mmss(tele.durationSec / 2), anchor: 'middle', vAnchor: 'bottom' });
      labels.push({ x: 0.98, y: 0.97, text: mmss(tele.durationSec), anchor: 'end', vAnchor: 'bottom' });
    }
    if (readout.empty) labels.push({ x: 0.5, y: 0.5, text: 'NO AUDIO LOADED', anchor: 'middle', vAnchor: 'middle', tone: 'dim' });
    screenApi.labels(labels);
    if (readout.lcd !== lastLcd) { lastLcd = readout.lcd; display.set(readout.lcd); }
    const description = describeEditor(tele);
    if (description !== lastDescription) { lastDescription = description; hotspot.setAttribute('aria-label', description); hotspot.title = description; }
  }
  const baseDestroy = el.dwb.destroy;
  el.dwb.destroy = () => { baseDestroy(); open.destroy(); };
  paint(ctx.live);
  return el;
}

export { fin };
