// SY-2 Voice Module (2U, after Korg Triton Rack / Roland XV-5080): champagne sound module with a black control
// field, a small screen sketching the real waveform / envelope / low-pass settings with a level strip, five
// real-time knobs (WAVE, ATTACK, RELEASE, CUTOFF, LEVEL), an AUDITION key and the front MIDI IN DIN.
// The screen is a picture of the parameter values, not a measurement of the audio; the strip lights only from a
// real peak reading. Telemetry: see live-contract `synth` (peak, voices, link, engine). MIT licence.
import {
  panel, wireLifecycle, makeAction, ensureDeviceStyles, h, lcd, jack, chip, linkStatus, tintPanel, sectionItems, stateKey, control, register,
  decorateKnob, stepMarks, openableScreen, subpanel
} from './draw/parts.js';
import { mountScene } from './draw/scene.js';
import { synthScene, WAVEFORMS } from './draw/envelope.js';

/** Kind id. */
export const KIND = 'synth';
/** Actions emitted (`audition` is a hold key: 1 on press, 0 on release). */
export const ACTIONS = Object.freeze(['audition', 'open']);
/** Actions whose release (value 0) is forwarded to the app. */
export const HOLD_ACTIONS = Object.freeze(['audition']);
/** Descriptor parameters reachable on the front (all of them). */
export const PARAMS = Object.freeze(['waveform', 'attack', 'release', 'cutoff', 'level']);

/** Screen size in mm. */
const SCREEN = Object.freeze({ w: 118, h: 54 });
const PRINTED = ['SIN', 'TRI', 'SAW', 'SQR'];

/**
 * Voice counter text (8 columns) from real telemetry; hyphens when missing.
 * @param {object|null} t sanitised synth telemetry
 * @returns {string}
 */
export function voiceText(t) {
  return `VOICES ${typeof t?.voices === 'number' ? String(Math.min(99, Math.max(0, Math.round(t.voices)))).padStart(2) : '--'}`;
}

/**
 * Screen scene for the current parameter values and the real peak (null when unknown).
 * @param {{params?:object}} device
 * @param {object} descriptor
 * @param {{peak?:number}|null} t
 * @param {{peak?:number}|null} m meter
 * @returns {object}
 */
export function screenScene(device, descriptor, t, m) {
  const p = descriptor.params, v = k => (Number.isFinite(device.params?.[k]) ? device.params[k] : p[k].initial);
  const peak = typeof t?.peak === 'number' ? t.peak : typeof m?.peak === 'number' ? m.peak : null;
  return synthScene({ waveform: WAVEFORMS[Math.min(3, Math.max(0, Math.round(v('waveform'))))], attack: v('attack'), release: v('release'), cutoff: v('cutoff'), level: v('level'), peak, w: SCREEN.w, h: SCREEN.h });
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
    theme: { finish: 'champagne', accent: '#e8590c', legend: '#2b2418' },
    sections: [
      { caption: 'Sound', grow: 2, items: [{ type: 'screen', id: 'sketch', w: SCREEN.w, h: SCREEN.h, kind: 'lcd', tint: 'amber', label: 'Sound sketch screen' }] },
      { caption: 'Real-time control', grow: 3, items: [{ type: 'spacer', w: 112, h: 38 }] },
      { caption: 'Voice', items: [{ type: 'spacer', w: 34, h: 38 }] },
      { caption: 'Input', items: [{ type: 'spacer', w: 26, h: 38 }] }
    ]
  };
}

/**
 * Build the SY-2 front.
 * @param {{device:object,descriptor:object,live?:object,action?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  ensureDeviceStyles();
  const { device, descriptor } = ctx;
  const el = panel(spec(device, descriptor));
  const act = makeAction(ctx, () => el);
  tintPanel(el, { top: '#e3dcc9', bottom: '#c3b99e', ear: '#d2c9b0', ear2: '#a89e84', ink: '#2b2418', inkRgb: '43,36,24' });

  const scr = el.dwb.byId.get('sketch');
  const mounted = mountScene(scr.slot, screenScene(device, descriptor, null, null), { preserve: 'none' });
  openableScreen(scr, act, descriptor.tool ?? 'instruments', 'Instruments screen');

  // --- control field: black sub-panel with the five knobs
  const wave = control('knob', descriptor, 'waveform', { label: 'Wave', size: 14, cap: 'silver' }, device);
  const attack = control('knob', descriptor, 'attack', { label: 'Attack', size: 14, cap: 'silver' }, device);
  const release = control('knob', descriptor, 'release', { label: 'Release', size: 14, cap: 'silver' }, device);
  const cutoff = control('knob', descriptor, 'cutoff', { label: 'Cutoff', size: 14, cap: 'silver' }, device);
  const level = control('knob', descriptor, 'level', { label: 'Level', size: 14, cap: 'silver' }, device);
  const knobs = { waveform: wave, attack, release, cutoff, level };
  for (const [param, k] of Object.entries(knobs)) register(el, param, k);
  decorateKnob(wave, stepMarks(PRINTED), { size: 's' });
  decorateKnob(level, [{ at: 0, text: '0' }, { at: 0.5, text: '5' }, { at: 1, text: '10' }], { size: 's' });
  decorateKnob(cutoff, [{ at: 0, text: 'LO' }, { at: 1, text: 'HI' }], { size: 's' });
  decorateKnob(attack, [{ at: 0, text: 'FAST' }, { at: 1, text: 'SLOW' }], { size: 's' });
  decorateKnob(release, [{ at: 0, text: 'SHORT' }, { at: 1, text: 'LONG' }], { size: 's' });
  const field = sectionItems(el, 1);
  field.replaceChildren(h('div', { class: 'dwb-dev-row', style: { gap: 'calc(4.6 * var(--mm))', 'justify-content': 'center' } }, wave.el, attack.el, release.el, cutoff.el, level.el));
  subpanel(field);

  // --- voice status + audition
  const voices = lcd({ cols: 9, rows: 1, tint: 'amber', text: voiceText(null), label: 'Active voices' });
  const link = chip('No link data');
  const audition = stateKey({ label: 'Audition', action: 'audition', glyph: 'play', lamp: 'amber', key: 'black', w: 12, h: 7 });
  sectionItems(el, 2).replaceChildren(h('div', { class: 'dwb-dev-stack' }, h('div', { class: 'dwb-dev-inset' }, voices.el), link.el, audition.el));

  // --- front MIDI IN
  const midi = jack({ device: device.id, port: 'midi-in', type: 'midi', dir: 'in', shape: 'din5', label: 'MIDI in', name: `${device.name ?? descriptor.name}: MIDI in` });
  sectionItems(el, 3).replaceChildren(h('div', { class: 'dwb-dev-stack' }, midi.el, h('span', { class: 'dwb-dev-engrave', 'aria-hidden': 'true', text: 'GM  SY-2' })));

  const paint = (dev, t, m) => {
    mounted.update(screenScene(dev, descriptor, t, m));
    voices.set(voiceText(t));
    const st = linkStatus(t);
    link.set(st.text, st.state);
    audition.setLamp(typeof t?.voices === 'number' && t.voices > 0);
  };
  wireLifecycle(el, device, KIND, paint, () => { mounted.destroy(); voices.destroy?.(); });
  el.dwbUpdate(device, ctx.live);
  return el;
}
