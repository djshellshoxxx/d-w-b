// AR-4 "Arranger": 4U timeline workstation front, an oxblood panel with amber print and a wide screen (about
// 70% of the unit) modelled on the multitrack workstations in docs/HARDWARE_REFERENCE.md. The screen draws the
// arrangement lanes and clips from real telemetry (`live.telemetry[id].clips`, `tracks`, `durationSec`,
// `playheadSec`); with no arrangement it says so and draws nothing. The row of eight track lamps lights only for
// tracks that really hold clips. The alloy wheel is decoration: no label, no focus, no function. The real
// controls are the output `level` knob, the OPEN key and the screen (all `open` the arranger tool). MIT licence.
import { getKind } from '../core/device-kinds.js';
import { segmentsPath, rectsPath } from './draw/scene.js';
import {
  scene, clamp, fin, EM_DASH, buildFront, makeKnob, registerControls, fillSpacer, mountScreen, addHotspot, actionKey, jogWheel, readLive, decorateKnob, marksFor,
  statusList, ledStrip
} from './c2-common.js';
import { mmss } from './audio-editor.js';
import { h, lcd } from '../ui/kit.js';

export const KIND = 'arranger';
/** Actions this front can emit. */
export const ACTIONS = Object.freeze(['open']);

const MIN_LANES = 4;
const MAX_LANES = 12;
const GUTTER = 12;
/** Header strip above the lanes (scene units out of 100). */
const TOP = 12;

// ------------------------------------------------------------------ pure helpers

/**
 * Lane count, timeline length and clip totals from sanitised telemetry.
 * @param {{clips?:Array<{track:number,start:number,length:number}>,tracks?:number,durationSec?:number}|null|undefined} t
 * @returns {{lanes:number, span:number, clips:number, usedTracks:boolean[], empty:boolean}}
 */
export function arrangementStats(t) {
  const clips = Array.isArray(t?.clips) ? t.clips : [];
  let highest = -1, end = 0;
  const used = Array.from({ length: 8 }, () => false);
  for (const c of clips) {
    if (c.track > highest) highest = c.track;
    end = Math.max(end, c.start + c.length);
    if (c.track >= 0 && c.track < 8) used[c.track] = true;
  }
  const lanes = clamp(Math.max(fin(t?.tracks, 0), highest + 1, MIN_LANES), MIN_LANES, MAX_LANES);
  const span = Math.max(fin(t?.durationSec, 0), end);
  return { lanes, span, clips: clips.length, usedTracks: used, empty: !clips.length || span <= 0 };
}

/**
 * Timeline scene (viewBox 300 x 100): lane lines, a time grid, one rectangle per clip (alternate lanes use a
 * second shade) and the playhead. No clips gives an empty scene with lanes only.
 * @param {object|null|undefined} t sanitised arranger telemetry
 * @param {{w?:number,h?:number}} [o]
 * @returns {ReturnType<typeof scene>}
 */
export function arrangerScene(t, o = {}) {
  const w = o.w ?? 300, hh = o.h ?? 100;
  const st = arrangementStats(t);
  const laneH = (hh - TOP - 3) / st.lanes;
  const plotW = w - GUTTER;
  const x = sec => GUTTER + clamp(sec / (st.span || 1), 0, 1) * plotW;
  const grid = [];
  for (let i = 1; i < 8; i++) grid.push([GUTTER + plotW * i / 8, TOP, GUTTER + plotW * i / 8, hh]);
  const lanesPath = [];
  for (let i = 0; i <= st.lanes; i++) lanesPath.push([0, TOP + i * laneH, w, TOP + i * laneH]);
  const a = [], b = [];
  if (!st.empty) {
    for (const c of t.clips) {
      if (c.track < 0 || c.track >= st.lanes) continue;
      const x1 = x(c.start), x2 = x(c.start + c.length);
      (c.track % 2 === 0 ? a : b).push([x1, TOP + c.track * laneH + 1.2, Math.max(x2 - x1, 0.8), laneH - 2.4]);
    }
  }
  const play = typeof t?.playheadSec === 'number' && !st.empty ? x(t.playheadSec) : null;
  return scene(w, hh, [
    { key: 'grid', cls: 'grid', d: segmentsPath(grid) },
    { key: 'lanes', cls: 'axis', d: segmentsPath(lanesPath) },
    { key: 'clipa', cls: 'clip', d: rectsPath(a) },
    { key: 'clipb', cls: 'clip2', d: rectsPath(b) },
    { key: 'play', cls: 'play', d: play === null ? '' : segmentsPath([[play, TOP - 3, play, hh]]) }
  ], [], { empty: st.empty, label: st.empty ? 'Arrangement: empty' : `Arrangement: ${st.clips} clips on ${st.lanes} tracks, ${mmss(st.span)} long` });
}

/**
 * LCD rows and header texts for the arranger. Hyphens in the LCD, em dashes in the HTML texts.
 * @param {object|null|undefined} t sanitised telemetry
 * @returns {{lcd:string,title:string,detail:string,empty:boolean,laneLabels:Array<{y:number,text:string}>}}
 */
export function arrangerReadout(t) {
  const st = arrangementStats(t);
  const pos = typeof t?.playheadSec === 'number' ? mmss(t.playheadSec) : '-:--.-';
  const len = st.span > 0 ? mmss(st.span) : '-:--.-';
  const hh = 100, laneH = (hh - TOP - 3) / st.lanes;
  return {
    lcd: `${(st.empty ? 'NO ARRANGEMENT' : `${st.lanes} TRK ${st.clips} CLIPS`).padEnd(16).slice(0, 16)}\n${(st.empty ? '' : `${pos}/${len}`).padEnd(16).slice(0, 16)}`,
    title: st.empty ? `${EM_DASH} EMPTY ARRANGEMENT` : `${st.lanes} TRACKS · ${st.clips} CLIPS`,
    detail: st.empty ? '' : `LENGTH ${len}`,
    empty: st.empty,
    laneLabels: Array.from({ length: st.lanes }, (_, i) => ({ y: (TOP + (i + 0.5) * laneH) / hh, text: String(i + 1) }))
  };
}

/**
 * Accessible description of the screen (the hotspot's name).
 * @param {object|null|undefined} t
 * @returns {string}
 */
export function describeArranger(t) {
  const r = arrangerReadout(t);
  return r.empty ? 'Arranger screen: empty arrangement. Open the arranger' : `Arranger screen: ${r.title.replace(' · ', ', ').toLowerCase()}, ${r.detail.toLowerCase()}. Open the arranger`;
}

// ------------------------------------------------------------------ panel

/**
 * Static panel spec.
 * @param {{name?:string}} device
 * @returns {object}
 */
export function arrangerSpec(device) {
  return {
    units: 4, name: device?.name ?? 'Arranger', model: 'AR-4', theme: { finish: 'black', accent: '#ffb000', legend: '#e8e4da' },
    sections: [
      { items: [{ type: 'spacer', id: 'state', w: 22, h: 40 }] },
      { grow: 6, items: [{ type: 'screen', id: 'timeline', w: 262, h: 118, kind: 'crt', tint: 'dark', label: 'Timeline screen' }] },
      { grow: 1, items: [{ type: 'spacer', id: 'aside', w: 70, h: 140 }] }
    ]
  };
}

/**
 * Build the AR-4 front.
 * @param {{device:object, live?:object, action?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  const device = ctx.device;
  if (!getKind(KIND)) throw new Error('arranger descriptor missing');
  let screenApi = null;
  let hotspot = null;
  const built = buildFront(ctx, arrangerSpec(device), {
    kind: KIND, finish: 'oxblood', lampColor: 'green',
    onUpdate: (_next, live) => paint(live),
    onLive: live => paint(live)
  });
  const { el } = built;

  const scr = el.dwb.byId.get('timeline');
  screenApi = mountScreen(scr, { tint: 'amber', scene: arrangerScene(null), preserve: 'none' });
  hotspot = addHotspot(scr, describeArranger(null), () => built.fire('open', { tool: 'arranger' }));

  const state = statusList(['Ready', 'Playing', 'Stopped', 'Empty', 'Error'], { title: 'Status', color: 'amber' });
  fillSpacer(el, 'state', state.el);

  const display = lcd({ cols: 16, rows: 2, tint: 'amber', label: 'Arrangement status', text: arrangerReadout(null).lcd });
  const lamps = ledStrip(8, { color: 'amber', label: 'Tracks that hold clips', names: Array.from({ length: 8 }, (_, i) => `Track ${i + 1} has clips`) });
  const level = makeKnob(KIND, 'level', device, { label: 'Level', size: 14, cap: 'silver' });
  decorateKnob(level, { marks: marksFor(KIND, 'level', [[0, '0'], [1, '10']]).map(m => ({ ...m, radius: 1.1 })) });
  registerControls(el, [level]);
  const open = actionKey(built.fire, 'open', { label: 'Open', key: 'grey', shape: 'rubber', legend: 'below', w: 13, h: 8, payload: () => ({ tool: 'arranger' }), title: 'Open the arranger' });
  fillSpacer(el, 'aside', h('div', { class: 'c2-aside' }, display.el, lamps.el, jogWheel(30), h('div', { class: 'c2-aside__row' }, level.el, open.el)));

  let lastLcd = '';
  let lastDescription = '';
  function paint(live) {
    const t = readLive(live, device.id, KIND).t;
    const readout = arrangerReadout(t);
    state.set(typeof t?.status === 'string' ? t.status[0].toUpperCase() + t.status.slice(1) : null);
    screenApi.draw(arrangerScene(t));
    const labels = readout.laneLabels.map(l => ({ x: 0.005, y: l.y, text: l.text, anchor: 'start', vAnchor: 'middle' }));
    labels.push({ x: 0.012, y: 0.015, text: readout.title, anchor: 'start', vAnchor: 'top', tone: readout.empty ? 'dim' : 'ink' });
    if (readout.detail) labels.push({ x: 0.988, y: 0.015, text: readout.detail, anchor: 'end', vAnchor: 'top', tone: 'dim' });
    if (readout.empty) labels.push({ x: 0.5, y: 0.5, text: 'NO CLIPS', anchor: 'middle', vAnchor: 'middle', tone: 'dim' });
    screenApi.labels(labels);
    lamps.setAll(arrangementStats(t).usedTracks);
    if (readout.lcd !== lastLcd) { lastLcd = readout.lcd; display.set(readout.lcd); }
    const description = describeArranger(t);
    if (description !== lastDescription) { lastDescription = description; hotspot.setAttribute('aria-label', description); hotspot.title = description; }
  }
  const baseDestroy = el.dwb.destroy;
  el.dwb.destroy = () => { baseDestroy(); open.destroy(); };
  paint(ctx.live);
  return el;
}
