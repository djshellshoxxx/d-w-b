// DR-2 Pattern Box (2U, after the Roland TR-series rack drum machines): warm-grey unit with a step-grid screen
// (kick / snare / hat over the 8 beat loop, lit from the real project drum hits, playhead from the real
// transport), a row of sixteen step lamps that follow the playhead inside the bar, three trigger pads
// (BD, SD, HH), a LEVEL knob and a peak ladder. The screen opens the Instruments close-up (action `open`).
// Telemetry: see live-contract `drums` (drums, beats, playheadBeat, peak, link, engine). MIT licence.
import {
  panel, wireLifecycle, makeAction, ensureDeviceStyles, h, ladder, chip, linkStatus, tintPanel, sectionItems, stateKey, control, register,
  decorateKnob, scaleMarks, openableScreen, onInput, ledRow
} from './draw/parts.js';
import { mountScene } from './draw/scene.js';
import { stepScene } from './draw/roll.js';

/** Kind id. */
export const KIND = 'drums';
/** Actions emitted. `trigger` carries `{voice, value}` (1 down, 0 up) for the audition pads. */
export const ACTIONS = Object.freeze(['trigger', 'open']);
/** Actions whose release (value 0) is forwarded to the app. */
export const HOLD_ACTIONS = Object.freeze(['trigger']);
/** Descriptor parameters reachable on the front (all of them). */
export const PARAMS = Object.freeze(['level']);
/** Pads: voice id, printed legend, key colour. */
export const PADS = Object.freeze([
  Object.freeze({ voice: 'kick', text: 'BD', key: 'red' }),
  Object.freeze({ voice: 'snare', text: 'SD', key: 'amber' }),
  Object.freeze({ voice: 'hat', text: 'HH', key: 'white' })
]);

const SCREEN = Object.freeze({ w: 150, h: 40 });

/**
 * Which of the sixteen bar-step lamps is lit for a playhead (beat position in the loop), or -1 when
 * the transport position is unknown.
 * @param {number|null|undefined} beat
 * @param {number} [beatsPerBar]
 * @returns {number} 0..15 or -1
 */
export function barStep(beat, beatsPerBar = 4) {
  if (typeof beat !== 'number' || !Number.isFinite(beat) || beat < 0) return -1;
  const bpb = Math.max(1, Math.round(beatsPerBar));
  return Math.min(15, Math.floor(((beat % bpb) / bpb) * 16));
}

/**
 * Screen scene (honest "NO DATA" without a drums array).
 * @param {object|null} t sanitised drums telemetry
 * @returns {object}
 */
export function screenScene(t) {
  return stepScene({ drums: t?.drums, beats: t?.beats ?? 8, playheadBeat: t?.playheadBeat ?? null, w: SCREEN.w, h: SCREEN.h });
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
    theme: { finish: 'steel', accent: '#e4572e', legend: '#1d1f22' },
    sections: [
      { caption: 'Pattern', grow: 3, items: [{ type: 'screen', id: 'steps', w: SCREEN.w, h: SCREEN.h, kind: 'lcd', tint: 'stn', label: 'Drum pattern screen' }] },
      { caption: 'Bar position', items: [{ type: 'spacer', w: 78, h: 8 }] },
      { caption: 'Trigger', items: [{ type: 'spacer', w: 52, h: 16 }] },
      { caption: 'Output', items: [{ type: 'spacer', w: 34, h: 28 }] }
    ]
  };
}

/**
 * Build the DR-2 front.
 * @param {{device:object,descriptor:object,live?:object,action?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  ensureDeviceStyles();
  const { device, descriptor } = ctx;
  const el = panel(spec(device, descriptor));
  const act = makeAction(ctx, () => el);
  tintPanel(el, { top: '#c9c6bd', bottom: '#9d9a90', ear: '#b4b1a7', ear2: '#7d7a71', ink: '#1d1f22', inkRgb: '29,31,34' });

  const scr = el.dwb.byId.get('steps');
  const mounted = mountScene(scr.slot, screenScene(null), { preserve: 'none' });
  openableScreen(scr, act, descriptor.tool ?? 'instruments', 'Drum pattern screen');

  // --- sixteen bar-position lamps (real playhead only)
  const colours = ['red', 'red', 'red', 'red', 'amber', 'amber', 'amber', 'amber', 'amber', 'amber', 'amber', 'amber', 'white', 'white', 'white', 'white'];
  const steps = ledRow(16, { color: 'red', size: 2.6, names: Array.from({ length: 16 }, (_, i) => `Bar step ${i + 1}`) });
  steps.leds.forEach((l, i) => l.el.setAttribute('data-color-group', colours[i]));
  const link = chip('No link data');
  sectionItems(el, 1).replaceChildren(h('div', { class: 'dwb-dev-stack' }, h('div', { class: 'dwb-dev-inset' }, steps.el), link.el));

  // --- trigger pads
  const pads = PADS.map(p => {
    const k = stateKey({ label: p.text, glyph: null, lamp: 'red', key: p.key, w: 13, h: 9 });
    onInput(k.btn, v => act('trigger', { voice: p.voice, value: v }));
    return { ...p, k };
  });
  sectionItems(el, 2).replaceChildren(h('div', { class: 'dwb-dev-row', style: { 'flex-wrap': 'nowrap' } }, ...pads.map(p => p.k.el)));

  // --- output: level knob + peak ladder
  const level = control('knob', descriptor, 'level', { label: 'Level', size: 15, style: 'skirt', cap: 'silver' }, device);
  register(el, 'level', level);
  decorateKnob(level, scaleMarks(10, 5), { size: 's' });
  const peak = ladder({ segments: 12, horizontal: false, label: 'Drums peak level', rangeDb: 42 });
  sectionItems(el, 3).replaceChildren(h('div', { class: 'dwb-dev-row', style: { 'align-items': 'center', 'flex-wrap': 'nowrap' } }, level.el, h('div', { class: 'dwb-dev-stack', style: { height: 'calc(22 * var(--mm))' } }, peak.el)));

  const paint = (_dev, t, m) => {
    mounted.update(screenScene(t));
    const lit = barStep(t?.playheadBeat, t?.beatsPerBar ?? 4);
    for (let i = 0; i < 16; i++) steps.set(i, i === lit);
    const pk = typeof t?.peak === 'number' ? t.peak : typeof m?.peak === 'number' ? m.peak : 0;
    peak.set(pk);
    for (const p of pads) p.k.setLamp(false);
    const st = linkStatus(t);
    link.set(st.text, st.state);
  };
  wireLifecycle(el, device, KIND, paint, () => { mounted.destroy(); level.destroy?.(); peak.destroy(); });
  el.dwbUpdate(device, ctx.live);
  return el;
}
