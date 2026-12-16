// Generic front: a believable faceplate built from a kind descriptor alone (name plate, model LCD, one
// control per parameter, front jacks, a level ladder). Used when a kind has no module, a module fails to
// load or throws, so the rack never breaks. It shows only descriptor facts and real live meters. MIT licence.
import { panel, wireLifecycle, makeAction, ensureDeviceStyles, h } from './draw/parts.js';
import { lcdRow } from './draw/format.js';

/** Kind id of this module. */
export const KIND = 'generic';
/** Actions this front can emit. */
export const ACTIONS = Object.freeze([]);

const LOOK = Object.freeze({
  clock: { finish: 'black', accent: '#ffb000' }, sequencer: { finish: 'black', accent: '#6fe3ff' }, instrument: { finish: 'champagne', accent: '#e8590c' },
  mixer: { finish: 'black', accent: '#f1f1ee' }, effect: { finish: 'steel', accent: '#1a8f86' }, source: { finish: 'black', accent: '#86f7a0' },
  sink: { finish: 'steel', accent: '#c0291f' }, host: { finish: 'black', accent: '#ff8a3d' }, utility: { finish: 'white', accent: '#16171a' }, power: { finish: 'black', accent: '#e8e4da' }
});

const isToggle = p => p.min === 0 && p.max === 1 && p.step === 1;

/**
 * Pure panel spec for a descriptor (no DOM): one section of controls, front jacks, a ladder.
 * @param {object} device device state (`id`, `name`, `params`)
 * @param {object} descriptor kind descriptor from device-kinds.js
 * @returns {object} spec for `panel()`
 */
export function genericSpec(device, descriptor) {
  const look = LOOK[descriptor.role] ?? LOOK.utility;
  const room = descriptor.units === 1 ? 4 : descriptor.units === 2 ? 7 : 12;
  const entries = Object.entries(descriptor.params).slice(0, room);
  const knobs = entries.filter(([, p]) => !isToggle(p)).map(([id, p]) => ({
    type: 'knob', param: id, label: String(p.label).slice(0, 12), min: p.min, max: p.max, step: p.step, initial: p.initial, unit: p.unit, curve: p.curve, options: p.options,
    size: descriptor.units === 1 ? 11 : 14, cap: look.finish === 'steel' || look.finish === 'white' ? 'black' : 'silver', value: device.params?.[id]
  }));
  const toggles = entries.filter(([, p]) => isToggle(p)).map(([id, p]) => ({ type: 'button', param: id, label: String(p.label).slice(0, 12), mode: 'toggle', led: 'green', key: 'black', w: 11, h: 6, on: (device.params?.[id] ?? p.initial) >= 0.5 }));
  const jacks = descriptor.ports.filter(p => p.side === 'front').map(p => ({ type: 'jack', param: p.id, portType: p.type, dir: p.dir, label: String(p.label).slice(0, 10) }));
  const sections = [{ caption: 'Display', items: [{ type: 'lcd', cols: 16, rows: 2, tint: look.finish === 'champagne' ? 'stn' : 'blue', text: `${lcdRow(descriptor.model, 16)}\n${lcdRow(String(device.name ?? descriptor.name).toUpperCase(), 16)}`, label: `${descriptor.name} display` }] }];
  if (knobs.length) sections.push({ caption: 'Controls', grow: 1, items: knobs });
  if (toggles.length) sections.push({ caption: 'Switches', items: toggles });
  if (jacks.length) sections.push({ caption: 'Front', items: jacks });
  sections.push({ caption: 'Level', items: [{ type: 'ladder', id: 'meter', segments: descriptor.units === 1 ? 8 : 12, horizontal: descriptor.units === 1, label: 'Out' }] });
  return { units: descriptor.units, name: device.name ?? descriptor.name, model: descriptor.model, deviceId: device.id, theme: { finish: look.finish, accent: look.accent }, sections };
}

/**
 * Build the generic front.
 * @param {{device:object,descriptor:object,live?:object,action?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  ensureDeviceStyles();
  const { device, descriptor } = ctx;
  const el = panel(genericSpec(device, descriptor));
  makeAction(ctx, () => el);
  const meter = el.dwb.byId.get('meter');
  const note = h('span', { class: 'dwb-sr', text: `${descriptor.name} generic front panel` });
  el.append(note);
  wireLifecycle(el, device, 'generic', (_dev, _t, m) => { meter?.set(m?.peak ?? 0); });
  el.dwbUpdate(device, ctx.live);
  return el;
}
