// MX-5 Console (3U, after the Alesis MultiMix / PreSonus StudioLive RM rack mixers): charcoal unit with eight channel
// strips (name, pan knob, LED meter, gain fader, MUTE and SOLO keys with lamps), a master fader and meter, two aux
// returns, the phones jack and level, and an OPEN key that opens the Mixer close-up (action `open`).
// Every descriptor parameter is on the front. Strip names and meters come from real telemetry
// (live-contract `mixer`); without it the strips read CH 1..8 and the meters stay dark. In compact layouts
// the strip rail scrolls sideways inside the unit. MIT licence.
import {
  panel, wireLifecycle, makeAction, ensureDeviceStyles, h, ladder, chip, linkStatus, tintPanel, sectionItems, control, register, rail,
  decorateKnob, scaleMarks, jack, button, onInput, subpanel
} from './draw/parts.js';
import { setProp, setText } from '../ui/dom.js';

/** Kind id. */
export const KIND = 'mixer';
/** Actions emitted. */
export const ACTIONS = Object.freeze(['open']);
/** No hold actions. */
export const HOLD_ACTIONS = Object.freeze([]);
/** Number of channel strips. */
export const STRIPS = 8;
/** Descriptor parameters reachable on the front (all of them). */
export const PARAMS = Object.freeze([
  'master', 'aux1-return', 'aux2-return', 'hp-level',
  ...Array.from({ length: STRIPS }, (_, i) => `gain${i + 1}`), ...Array.from({ length: STRIPS }, (_, i) => `pan${i + 1}`),
  ...Array.from({ length: STRIPS }, (_, i) => `mute${i + 1}`), ...Array.from({ length: STRIPS }, (_, i) => `solo${i + 1}`)
]);

const THROW = 44;
const METER_STYLE = { height: `calc(${THROW} * var(--mm))`, width: 'calc(2.8 * var(--mm))' };

/**
 * Strip caption: the real channel name (upper case, 6 characters) or "CH n".
 * @param {number} index 0-based strip
 * @param {object|null} t sanitised mixer telemetry
 * @returns {string}
 */
export function stripName(index, t) {
  const name = t?.channels?.[index]?.name;
  return typeof name === 'string' && name.trim() ? name.trim().slice(0, 6).toUpperCase() : `CH ${index + 1}`;
}

/** Remove the printed legend under a kit control (the accessible name stays on the control). */
const unlabel = ctl => { ctl.el.querySelector(':scope > .dwb-legend')?.remove(); return ctl; };

const keyText = (btn, text) => { const t = btn.control.querySelector('.dwb-btn__text'); if (t) t.textContent = text; };

/**
 * Build one channel strip with its param-bound controls.
 * @param {number} n 1-based strip number
 * @param {object} descriptor
 * @param {object} device
 * @param {HTMLElement} panelEl for control registration
 * @returns {{el:HTMLElement,name:HTMLElement,meter:object}}
 */
function buildStrip(n, descriptor, device, panelEl) {
  const pan = unlabel(control('knob', descriptor, `pan${n}`, { label: `Ch ${n} pan`, size: 9, cap: 'black' }, device));
  decorateKnob(pan, [{ at: 0, text: 'L' }, { at: 1, text: 'R' }], { size: 's', radius: 70 });
  const gain = unlabel(control('fader', descriptor, `gain${n}`, { label: `Ch ${n} gain`, throw: THROW, cap: 'white' }, device));
  const mute = control('button', descriptor, `mute${n}`, { label: `Ch ${n} mute`, led: 'red', key: 'black', w: 8.5, h: 5.5, legend: 'cap' }, device);
  const solo = control('button', descriptor, `solo${n}`, { label: `Ch ${n} solo`, led: 'amber', key: 'black', w: 8.5, h: 5.5, legend: 'cap' }, device);
  keyText(mute, 'M'); keyText(solo, 'S');
  const meter = ladder({ segments: 12, label: `Ch ${n} level`, rangeDb: 42 });
  Object.assign(meter.el.style, METER_STYLE);
  for (const [k, c] of [[`pan${n}`, pan], [`gain${n}`, gain], [`mute${n}`, mute], [`solo${n}`, solo]]) register(panelEl, k, c);
  const name = h('span', { class: 'dwb-dev-strip__name', text: `CH ${n}` });
  const el = h('div', { class: 'dwb-dev-strip', 'data-strip': String(n), style: { flex: '1 0 calc(22 * var(--mm))' } },
    name, pan.el, h('div', { class: 'dwb-dev-strip__row' }, meter.el, gain.el), h('div', { class: 'dwb-dev-strip__btns' }, mute.el, solo.el));
  return { el, name, meter };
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
    theme: { finish: 'black', accent: '#f2f2f2', legend: '#e9e9e6' },
    sections: [
      { caption: 'Channels 1-8', grow: 1, items: [{ type: 'spacer', w: 292, h: 88 }] },
      { caption: 'Master', items: [{ type: 'spacer', w: 30, h: 88 }] },
      { caption: 'Returns', items: [{ type: 'spacer', w: 22, h: 88 }] }
    ]
  };
}

/**
 * Build the MX-5 front.
 * @param {{device:object,descriptor:object,live?:object,action?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  ensureDeviceStyles();
  const { device, descriptor } = ctx;
  const el = panel(spec(device, descriptor));
  const act = makeAction(ctx, () => el);
  tintPanel(el, { top: '#34363b', bottom: '#202226', ear: '#3d4046', ear2: '#17181b' });

  const strips = Array.from({ length: STRIPS }, (_, i) => buildStrip(i + 1, descriptor, device, el));
  const channels = sectionItems(el, 0);
  const strip = rail(strips.map(s => s.el), 'Channel strips 1 to 8');
  strip.style.width = '100%';
  channels.style.width = '100%';
  channels.style.minWidth = '0';
  const chSection = channels.closest('.dwb-section');
  if (chSection) Object.assign(chSection.style, { minWidth: '0', maxWidth: '100%' });
  channels.replaceChildren(strip);
  subpanel(channels);

  // --- master
  const master = unlabel(control('fader', descriptor, 'master', { label: 'Master', throw: THROW + 6, cap: 'red' }, device));
  register(el, 'master', master);
  const masterMeter = ladder({ segments: 16, label: 'Master level', rangeDb: 48 });
  Object.assign(masterMeter.el.style, { height: `calc(${THROW + 6} * var(--mm))`, width: 'calc(3.2 * var(--mm))' });
  const link = chip('No link data');
  const open = button({ label: 'Open mixer', mode: 'momentary', key: 'black', w: 17, h: 5.5, legend: 'cap', title: 'Open the Mixer close-up' });
  keyText(open, 'OPEN');
  onInput(open, v => { if (v >= 0.5) act('open', { tool: descriptor.tool ?? 'mixer' }); });
  sectionItems(el, 1).replaceChildren(h('div', { class: 'dwb-dev-stack' },
    h('span', { class: 'dwb-dev-strip__name', style: { 'max-width': 'none' }, text: 'MASTER' }),
    h('div', { class: 'dwb-dev-strip__row' }, masterMeter.el, master.el), open.el, link.el));

  // --- aux returns and phones
  const aux1 = control('knob', descriptor, 'aux1-return', { label: 'Aux 1', size: 10, cap: 'silver' }, device);
  const aux2 = control('knob', descriptor, 'aux2-return', { label: 'Aux 2', size: 10, cap: 'silver' }, device);
  const hp = control('knob', descriptor, 'hp-level', { label: 'Phones', size: 10, cap: 'silver' }, device);
  for (const [k, c] of [['aux1-return', aux1], ['aux2-return', aux2], ['hp-level', hp]]) { register(el, k, c); decorateKnob(c, scaleMarks(10, 5), { size: 's' }); }
  const phones = jack({ device: device.id, port: 'headphone', type: 'audio', dir: 'out', shape: 'trs', label: 'Phones', name: `${device.name ?? descriptor.name}: phones out` });
  sectionItems(el, 2).replaceChildren(h('div', { class: 'dwb-dev-stack', style: { gap: 'calc(2.4 * var(--mm))' } }, aux1.el, aux2.el, hp.el, phones.el));

  const paint = (_dev, t, m) => {
    strips.forEach((s, i) => {
      setText(s.name, stripName(i, t));
      setProp(s.name, 'title', t?.channels?.[i]?.id ? `Channel ${i + 1}: ${t.channels[i].id}` : `Channel ${i + 1}`);
      s.meter.set(t?.channels?.[i]?.peak ?? 0);
    });
    masterMeter.set(typeof t?.master === 'number' ? t.master : typeof m?.peak === 'number' ? m.peak : 0);
    const st = linkStatus(t);
    link.set(st.text, st.state);
  };
  wireLifecycle(el, device, KIND, paint, () => { for (const s of strips) s.meter.destroy(); masterMeter.destroy(); });
  el.dwbUpdate(device, ctx.live);
  return el;
}
