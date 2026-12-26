// RC-3 Take Recorder (3U, after the Alesis ADAT HD24 / Tascam DA-30): slate unit with a tape-counter screen (real
// elapsed time in a 7-segment readout plus the real recorder state), REC / STOP / PLAY keys whose lamps follow the
// reported state, INPUT knob, a MONITOR knob that is disabled (there is no input monitoring), a horizontal stereo ladder from the real input peaks, a 48 V key that is
// honestly disabled unless the host reports it can switch phantom power (browsers cannot), and the front MIC (XLR),
// LINE IN and PHONES jacks (PHONES has no feed). The screen opens the Recorder close-up (action `open`).
// Telemetry: see live-contract `recorder` (state, elapsedSec, peak, peakL, peakR, inputs, channels, phantomSupported). MIT licence.
import {
  panel, wireLifecycle, makeAction, ensureDeviceStyles, h, segment, ladder, chip, linkStatus, tintPanel, sectionItems, stateKey, decorateKnob,
  scaleMarks, openableScreen, setKeyDisabled
} from './draw/parts.js';
import { formatClock } from './draw/format.js';
import { setProp, setText } from '../ui/dom.js';

/** Kind id. */
export const KIND = 'recorder';
/** Actions emitted. */
export const ACTIONS = Object.freeze(['rec', 'stop', 'play', 'open']);
/** No hold actions (keys act on press). */
export const HOLD_ACTIONS = Object.freeze([]);
/** Descriptor parameters reachable on the front (all of them). */
export const PARAMS = Object.freeze(['input-gain', 'monitor', 'phantom']);

const STATE_TEXT = Object.freeze({
  idle: 'IDLE', armed: 'ARMED', recording: 'RECORDING', paused: 'PAUSED', playing: 'PLAYING', stopped: 'STOPPED', unavailable: 'NO INPUT', denied: 'ACCESS DENIED'
});

/**
 * Recorder state caption; an em dash when the state is not reported.
 * @param {object|null} t sanitised recorder telemetry
 * @returns {string}
 */
export function stateText(t) {
  return t?.state ? STATE_TEXT[t.state] ?? '—' : '—';
}

/**
 * Input summary line: channel count and detected inputs, em dash when unknown.
 * @param {object|null} t
 * @returns {string}
 */
export function inputText(t) {
  const ch = typeof t?.channels === 'number' ? (t.channels === 1 ? 'MONO' : 'STEREO') : '—';
  const n = typeof t?.inputs === 'number' ? `${t.inputs} IN` : '— IN';
  return `${ch}  ${n}`;
}

/**
 * Tape-counter text: hours, minutes, seconds and tenths as groups ("01 02 03.4"); the seven-segment kit has
 * no colon, so groups are separated by a blank cell. Hyphens when the elapsed time is unknown.
 * @param {number|null|undefined} sec elapsed seconds
 * @returns {string}
 */
export function counterText(sec) {
  return formatClock(sec).replace(/:/g, ' ');
}

/**
 * Whether the 48 V key may be used: only when the host reports it can really switch phantom power.
 * @param {object|null} t
 * @returns {boolean}
 */
export function phantomUsable(t) { return t?.phantomSupported === true; }

/**
 * Panel spec (pure).
 * @param {object} device
 * @param {object} descriptor
 * @returns {object}
 */
export function spec(device, descriptor) {
  const v = k => (Number.isFinite(device.params?.[k]) ? device.params[k] : descriptor.params[k].initial);
  return {
    units: descriptor.units, name: device.name ?? descriptor.name, model: descriptor.model, deviceId: device.id,
    theme: { finish: 'black', accent: '#ff3b30', legend: '#c9d6e6' },
    sections: [
      { caption: 'Counter', grow: 1, items: [{ type: 'screen', id: 'counter', w: 96, h: 72, kind: 'vfd', tint: 'amber', label: 'Recorder counter' }] },
      { caption: 'Transport', items: [{ type: 'spacer', w: 52, h: 34 }] },
      { caption: 'Input', items: [
        { type: 'knob', param: 'input-gain', label: 'Input', size: 16, cap: 'silver', min: 0, max: 1, step: 0.01, initial: descriptor.params['input-gain'].initial, value: v('input-gain') },
        { type: 'knob', param: 'monitor', label: 'Monitor', disabled: 'Input monitoring is not available', size: 16, cap: 'silver', min: 0, max: 1, step: 0.01, initial: descriptor.params.monitor.initial, value: v('monitor') },
        { type: 'button', param: 'phantom', label: '48 V', mode: 'toggle', led: 'red', key: 'black', w: 11, h: 7, on: v('phantom') >= 0.5, legend: 'below' }] },
      { caption: 'Level', items: [{ type: 'spacer', w: 60, h: 22 }] },
      { caption: 'Front inputs', items: [
        { type: 'jack', param: 'mic', portType: 'audio', dir: 'in', shape: 'xlr', label: 'Mic' },
        { type: 'jack', param: 'in', portType: 'audio', dir: 'in', shape: 'trs', label: 'Line' },
        { type: 'jack', param: 'headphone', portType: 'audio', dir: 'out', shape: 'trs', label: 'Phones', title: 'No feed: nothing is sent to this output' }] }
    ]
  };
}

/**
 * Build the RC-3 front.
 * @param {{device:object,descriptor:object,live?:object,action?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  ensureDeviceStyles();
  const { device, descriptor } = ctx;
  const el = panel(spec(device, descriptor));
  const act = makeAction(ctx, () => el);
  tintPanel(el, { top: '#3a4658', bottom: '#1c2430', ear: '#46536a', ear2: '#222b38' });

  // --- counter screen
  const counter = segment({ digits: 9, color: 'amber', text: counterText(undefined), label: 'Elapsed time' });
  Object.assign(counter.el.style, { width: 'calc(86 * var(--mm))', 'justify-self': 'center' });
  const stateRef = h('span', { 'data-k': 'state', text: '—' });
  const inputRef = h('span', { 'data-k': 'inputs', text: '—' });
  const grid = h('div', { class: 'dwb-dev-vfdgrid', style: { 'grid-template-columns': '1fr' } },
    h('div', { class: 'dwb-dev-vfdrow', 'data-big': '1' }, counter.el),
    h('div', { class: 'dwb-dev-vfdrow', 'data-split': '1', 'data-rule': '1' }, stateRef, inputRef));
  const scr = el.dwb.byId.get('counter');
  scr.mount(grid);
  openableScreen(scr, act, descriptor.tool ?? 'recorder', 'Recorder screen');

  // --- transport keys
  const rec = stateKey({ label: 'Rec', action: 'rec', glyph: 'rec', lamp: 'red', key: 'red', w: 14, h: 10 });
  const stop = stateKey({ label: 'Stop', action: 'stop', glyph: 'stop', lamp: 'amber', key: 'black', w: 14, h: 10 });
  const play = stateKey({ label: 'Play', action: 'play', glyph: 'play', lamp: 'green', key: 'black', w: 14, h: 10 });
  sectionItems(el, 1).replaceChildren(h('div', { class: 'dwb-dev-keygrid', style: { '--cols': 3 } }, rec.el, stop.el, play.el));

  // --- input decorations and phantom honesty
  decorateKnob(el.dwb.controls.get('input-gain'), scaleMarks(10, 5), { size: 's' });
  decorateKnob(el.dwb.controls.get('monitor'), scaleMarks(10, 5), { size: 's' });
  const phantom = el.dwb.controls.get('phantom');
  const phantomNote = chip('48 V: N/A');
  const inputBox = sectionItems(el, 2);
  const [inCell, monCell, phCell] = [...inputBox.children];
  inputBox.replaceChildren(h('div', { class: 'dwb-dev-stack' }, h('div', { class: 'dwb-dev-row', style: { 'flex-wrap': 'nowrap' } }, inCell, monCell), h('div', { class: 'dwb-dev-row', style: { 'align-items': 'center', 'flex-wrap': 'nowrap' } }, phCell, phantomNote.el)));

  // --- stereo ladder
  const left = ladder({ segments: 32, horizontal: true, label: 'Input left level', rangeDb: 48 });
  const right = ladder({ segments: 32, horizontal: true, label: 'Input right level', rangeDb: 48 });
  for (const l of [left, right]) Object.assign(l.el.style, { width: 'calc(56 * var(--mm))', height: 'calc(4.6 * var(--mm))' });
  const tagL = h('i', { 'aria-hidden': 'true', class: 'dwb-dev-engrave', text: 'L' });
  const lineR = h('div', { class: 'dwb-dev-row', style: { 'align-items': 'center', 'flex-wrap': 'nowrap' } }, h('i', { 'aria-hidden': 'true', class: 'dwb-dev-engrave', text: 'R' }), right.el);
  const link = chip('No link data');
  const jackBox = sectionItems(el, 4);
  jackBox.replaceChildren(h('div', { class: 'dwb-dev-stack', style: { gap: 'calc(2.2 * var(--mm))', 'align-items': 'flex-start' } }, ...jackBox.children));
  sectionItems(el, 3).replaceChildren(h('div', { class: 'dwb-dev-stack' },
    h('div', { class: 'dwb-dev-row', style: { 'align-items': 'center', 'flex-wrap': 'nowrap' } }, tagL, left.el), lineR, link.el));

  const paint = (_dev, t, m) => {
    counter.set(counterText(t?.elapsedSec));
    setText(stateRef, stateText(t));
    setText(inputRef, inputText(t));
    const split = typeof t?.peakL === 'number' || typeof t?.peakR === 'number';
    const mono = typeof t?.peak === 'number' ? t.peak : typeof m?.peak === 'number' ? m.peak : 0;
    setText(tagL, split ? 'L' : 'IN');
    setProp(lineR, 'hidden', !split);
    left.set(split ? (t.peakL ?? 0) : mono);
    right.set(split ? (t.peakR ?? 0) : 0);
    rec.setLamp(t?.state === 'recording');
    play.setLamp(t?.state === 'playing');
    stop.setLamp(t?.state === 'idle' || t?.state === 'stopped' || t?.state === 'paused');
    const usable = phantomUsable(t);
    setKeyDisabled(phantom, !usable, usable ? undefined : 'The browser cannot switch phantom power');
    setProp(phantomNote.el, 'hidden', usable);
    const st = linkStatus(t);
    link.set(st.text, st.state);
  };
  wireLifecycle(el, device, KIND, paint, () => { left.destroy(); right.destroy(); });
  el.dwbUpdate(device, ctx.live);
  return el;
}
