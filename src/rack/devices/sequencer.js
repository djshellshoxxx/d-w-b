// PC-4 Phrase Canvas (4U, after Yamaha QY700 / Alesis MMT-8): deep-navy unit with a big CRT screen showing a
// live piano-roll thumbnail of the project notes and drum hits with the playhead, tool keys (Select, Draw,
// Erase), snap and velocity knobs (keys and knobs disabled: the editor takes no settings from the rack), transport mirror (Play, Stop), Undo / Redo, an Open key, a status LCD and
// the front MIDI IN DIN. The screen opens the Piano Roll close-up (action `open`). The kind has no rack
// parameters: edit settings are actions. Telemetry: see live-contract `sequencer`. MIT licence.
import {
  panel, wireLifecycle, makeAction, ensureDeviceStyles, h, button, knob, lcd, jack, chip, linkStatus, tintPanel, sectionItems, stateKey,
  openableScreen, onInput, setKeyDisabled
} from './draw/parts.js';
import { mountScene } from './draw/scene.js';
import { rollScene } from './draw/roll.js';
import { lcdRow } from './draw/format.js';

/** Kind id. */
export const KIND = 'sequencer';
/** Actions emitted. `tool-*` / `play` / `stop` / `undo` / `redo` act on press (value 1); `snap` and `velocity` carry `{value}`. */
export const ACTIONS = Object.freeze(['tool-select', 'tool-draw', 'tool-erase', 'snap', 'velocity', 'play', 'stop', 'undo', 'redo', 'open']);
/** No hold actions. */
export const HOLD_ACTIONS = Object.freeze([]);
/** This kind has no descriptor parameters. */
export const PARAMS = Object.freeze([]);
const OPEN = 'open';
/** Snap labels for the snap knob. */
export const SNAPS = Object.freeze(['1/1', '1/2', '1/4', '1/8', '1/16', '1/32']);

/**
 * Status LCD text (two 16 column rows) from real telemetry; hyphens when missing.
 * @param {object|null} t
 * @returns {string}
 */
export function statusText(t) {
  const n = t?.notes ? String(t.notes.length) : '---';
  const d = t?.drums ? String(t.drums.length) : '---';
  const bpm = typeof t?.bpm === 'number' ? String(Math.round(t.bpm)).padStart(3) : '---';
  const m = typeof t?.midiPerSec === 'number' ? String(Math.round(t.midiPerSec)) : '---';
  return `${lcdRow(`BPM ${bpm}  N${n}`, 16)}\n${lcdRow(`D${d} MIDI ${m}/S`, 16)}`;
}

/**
 * Piano-roll screen scene from telemetry (honest empty state without notes / drums arrays).
 * @param {object|null} t
 * @param {number} w
 * @param {number} h
 * @returns {object}
 */
export function screenScene(t, w, h) {
  return rollScene({ notes: t?.notes, drums: t?.drums, beats: t?.beats ?? 8, playheadBeat: t?.playheadBeat ?? null, beatsPerBar: t?.beatsPerBar ?? 4, w, h, noData: !t || (!t.notes && !t.drums) });
}

/**
 * Panel spec (pure).
 * @param {object} device
 * @param {object} descriptor
 * @returns {object}
 */
export function spec(device, descriptor) {
  return {
    units: descriptor.units, name: device.name ?? descriptor.name, model: descriptor.model, deviceId: device.id,
    theme: { finish: 'black', accent: '#6fe3ff', legend: '#6fe3ff' },
    sections: [
      { caption: 'Edit', items: [{ type: 'spacer', w: 42, h: 74 }] },
      { caption: 'Phrase canvas', grow: 4, items: [{ type: 'screen', id: 'roll', w: 206, h: 108, kind: 'crt', tint: 'cyan', label: 'Piano roll screen' }] },
      { caption: 'Control', items: [{ type: 'spacer', w: 66, h: 112 }] }
    ]
  };
}

/**
 * Build the PC-4 front.
 * @param {{device:object,descriptor:object,live?:object,action?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  ensureDeviceStyles();
  const { device, descriptor } = ctx;
  const el = panel(spec(device, descriptor));
  const act = makeAction(ctx, () => el);
  tintPanel(el, { top: '#1f3358', bottom: '#0b1427', ear: '#2e3b57', ear2: '#141d30' });

  // --- screen
  const scr = el.dwb.byId.get('roll');
  const mounted = mountScene(scr.slot, screenScene(null, 206, 108), { preserve: 'none' });
  openableScreen(scr, act, descriptor.tool ?? 'piano-roll', 'Piano roll screen');

  // --- left strip: tool keys + grid knobs
  const tools = ['select', 'draw', 'erase'].map(name => ({ name, key: button({ action: `tool-${name}`, label: name[0].toUpperCase() + name.slice(1), mode: 'toggle', led: 'red', key: 'black', w: 10, h: 7 }) }));
  for (const { name, key } of tools) key.control.addEventListener('input', () => { for (const o of tools) if (o.name !== name) o.key.set(false); });
  const snap = knob({ label: 'Snap', size: 13, cap: 'silver', min: 0, max: 5, step: 1, initial: 2, options: [...SNAPS] });
  const vel = knob({ label: 'Velocity', size: 13, cap: 'silver', min: 1, max: 127, step: 1, initial: 100 });
  onInput(snap, v => act('snap', { value: v })); onInput(vel, v => act('velocity', { value: v }));
  // The close-up editor takes no settings from the rack, so these controls say so instead of pretending.
  for (const { key } of tools) setKeyDisabled(key, true, 'The piano roll has no Select, Draw or Erase modes');
  setKeyDisabled(snap, true, 'The piano roll has no snap setting');
  setKeyDisabled(vel, true, 'Set the new note velocity inside the piano roll');
  sectionItems(el, 0).replaceChildren(h('div', { class: 'dwb-dev-stack' },
    h('div', { class: 'dwb-dev-keygrid', style: { '--cols': 3 } }, ...tools.map(t => t.key.el)),
    h('div', { class: 'dwb-dev-row' }, snap.el, vel.el)));

  // --- right strip: status, transport, jack
  const display = lcd({ cols: 16, rows: 2, tint: 'vfd', text: statusText(null), label: 'Sequencer status' });
  const link = chip('No link data');
  const play = stateKey({ label: 'Play', action: 'play', glyph: 'play', lamp: 'green', key: 'black', w: 11, h: 7 });
  const stop = stateKey({ label: 'Stop', action: 'stop', glyph: 'stop', key: 'black', w: 11, h: 7 });
  const undo = stateKey({ label: 'Undo', action: 'undo', glyph: 'undo', key: 'black', w: 11, h: 7 });
  const redo = stateKey({ label: 'Redo', action: 'redo', glyph: 'redo', key: 'black', w: 11, h: 7 });
  const openKey = button({ label: 'Open piano roll', mode: 'momentary', key: 'black', w: 26, h: 9, legend: 'cap', title: 'Open the Piano Roll close-up' });
  openKey.control.querySelector('.dwb-btn__text').textContent = 'OPEN';
  onInput(openKey, v => { if (v >= 0.5) act(OPEN, { tool: descriptor.tool ?? 'piano-roll' }); });
  const midi = jack({ device: device.id, port: 'midi-in', type: 'midi', dir: 'in', shape: 'din5', label: 'MIDI in', name: `${device.name ?? descriptor.name}: MIDI in` });
  sectionItems(el, 2).replaceChildren(h('div', { class: 'dwb-dev-stack' }, h('div', { class: 'dwb-dev-inset' }, display.el), link.el,
    h('div', { class: 'dwb-dev-keygrid', style: { '--cols': 2 } }, play.el, stop.el, undo.el, redo.el), openKey.el, midi.el));

  const paint = (_dev, t) => {
    mounted.update(screenScene(t, 206, 108));
    display.set(statusText(t));
    const st = linkStatus(t);
    link.set(st.text, st.state);
    play.setLamp(t?.playing === true || t?.status === 'playing');
    if (t?.tool) for (const o of tools) o.key.set(o.name === t.tool);
    if (typeof t?.snap === 'number') snap.set(t.snap);
    if (typeof t?.velocity === 'number') vel.set(t.velocity);
  };
  wireLifecycle(el, device, KIND, paint, () => { mounted.destroy(); snap.destroy(); vel.destroy(); });
  el.dwbUpdate(device, ctx.live);
  return el;
}
