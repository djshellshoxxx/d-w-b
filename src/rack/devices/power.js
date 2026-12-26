// PWR-8 Lightning (1U mains sequencer, after Furman PL-PLUS C / M-8x2): big rocker + pilot lamp, an engine
// readout showing the real AudioContext state / sample rate / base latency, eight outlet LEDs (real powered
// state from telemetry) and SEQUENCE / LAMP keys. Mains is the `on` parameter; lamp green = on, dark = off.
// Telemetry: power.audioState, sampleRate, baseLatency, outlets[8], nightMode. MIT licence.
import { panel, wireLifecycle, makeAction, ensureDeviceStyles, chip, h, tintPanel, sectionItems } from './draw/parts.js';
import { lcdRow } from './draw/format.js';
import { setAttr, setProp } from '../ui/dom.js';

/** Kind id. */
export const KIND = 'power';
/** Actions this front emits (`sequence` momentary 1/0 = staggered power-up, `night-mode` toggle 1/0). */
export const ACTIONS = Object.freeze(['sequence', 'night-mode']);
/** Actions whose release (value 0) is forwarded to the app (`sequence` is a hold key). */
export const HOLD_ACTIONS = Object.freeze(['sequence']);
/** Descriptor parameters reachable on the front. */
export const PARAMS = Object.freeze(['on']);

const STATE_TEXT = { running: 'RUNNING', suspended: 'SUSPENDED', closed: 'CLOSED', interrupted: 'INTERRUPTED' };

/**
 * Two LCD rows from real engine telemetry; hyphens when a reading is missing.
 * @param {object|null} t sanitised power telemetry
 * @returns {string} "row1\nrow2" (16 columns each)
 */
export function engineText(t) {
  const state = t?.audioState ? STATE_TEXT[t.audioState] : '----';
  const rate = typeof t?.sampleRate === 'number' ? `${Math.round(t.sampleRate)}HZ` : '-----HZ';
  const lat = typeof t?.baseLatency === 'number' ? `${(t.baseLatency * 1000).toFixed(1)}MS` : '---MS';
  return `${lcdRow(`AUDIO ${state}`, 16)}\n${lcdRow(`${rate} ${lat}`, 16)}`;
}

/**
 * Row of outlet sockets that glow when the outlet is really powered.
 * @param {number} n
 * @returns {{el:HTMLElement,set:(i:number,on:boolean,title?:string)=>void}}
 */
function outletRow(n) {
  const cells = [];
  for (let i = 0; i < n; i++) {
    const sock = h('span', { class: 'dwb-dev-outlet', role: 'img', 'aria-label': `Outlet ${i + 1}: off`, 'data-on': '0' });
    cells.push({ sock, cell: h('span', { class: 'dwb-dev-ledcell' }, sock, h('i', { 'aria-hidden': 'true', text: String(i + 1) })) });
  }
  return {
    el: h('div', { class: 'dwb-dev-ledrow', style: { '--cols': n } }, ...cells.map(c => c.cell)),
    set(i, on, title) { const c = cells[i]; if (!c) return; setProp(c.sock.dataset, 'on', on ? '1' : '0'); setAttr(c.sock, 'aria-label', `Outlet ${i + 1}: ${on ? 'powered' : 'off'}`); if (title !== undefined) setProp(c.cell, 'title', title); }
  };
}

/**
 * Panel spec (pure).
 * @param {object} device
 * @param {object} descriptor
 * @returns {object}
 */
export function spec(device, descriptor) {
  const on = (device.params?.on ?? descriptor.params.on.initial) >= 0.5;
  return {
    units: descriptor.units, name: device.name ?? descriptor.name, model: descriptor.model, deviceId: device.id,
    theme: { finish: 'black', accent: '#e8e4da', legend: '#e8e4da' },
    sections: [
      { caption: 'Engine', grow: 1, items: [{ type: 'lcd', id: 'engine', cols: 16, rows: 2, tint: 'vfd', text: engineText(null), label: 'Audio engine readout' }] },
      { caption: 'Sequenced mains', grow: 1, items: [{ type: 'vents', w: 48, h: 13 }, { type: 'legend', text: '15 A' }] },
      { caption: 'Outlets 1-8', items: [{ type: 'spacer', w: 96, h: 14 }] },
      { caption: 'Sequence', items: [
        { type: 'button', action: 'sequence', label: 'Seq', mode: 'momentary', led: 'amber', key: 'black', w: 11, h: 7, title: 'Hold to power the rack up in sequence' },
        { type: 'button', action: 'night-mode', label: 'Lamp', mode: 'toggle', led: 'white', key: 'black', w: 11, h: 7, title: 'Rack lighting' }] },
      { caption: 'Mains', items: [
        { type: 'led', id: 'lamp', color: 'green', size: 4.2, on, label: 'Pilot' },
        { type: 'button', param: 'on', label: 'Mains', mode: 'toggle', shape: 'rocker', w: 12, h: 19, on, legend: 'below' }] }
    ]
  };
}

/**
 * Build the PWR-8 front.
 * @param {{device:object,descriptor:object,live?:object,action?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  ensureDeviceStyles();
  const { device, descriptor } = ctx;
  const el = panel(spec(device, descriptor));
  const act = makeAction(ctx, () => el);
  tintPanel(el, { top: '#2b2c30', bottom: '#0e0f10', ear: '#34363a', ear2: '#141517' });
  const engine = el.dwb.byId.get('engine');
  const lamp = el.dwb.byId.get('lamp');
  const outlets = outletRow(8);
  const status = chip('Mains off');
  const outletBox = h('div', { class: 'dwb-dev-inset dwb-dev-stack' }, outlets.el, status.el);
  sectionItems(el, 2).replaceChildren(outletBox);
  const mains = el.dwb.controls.get('on');
  const nightBtn = [...el.querySelectorAll('.dwb-btn')].find(b => b.dataset.action === 'night-mode');
  void act;
  const paint = (dev, t) => {
    const on = (dev.params?.on ?? 1) >= 0.5;
    lamp.set(on);
    mains.set(on);
    status.set(on ? 'Mains on' : 'Mains off', on ? 'on' : 'off');
    engine.set(engineText(t));
    for (let i = 0; i < 8; i++) {
      const v = t?.outlets?.[i];
      outlets.set(i, v === true && on, v === undefined ? 'No outlet reading' : v ? `Outlet ${i + 1}: powered` : `Outlet ${i + 1}: off`);
    }
    if (typeof t?.nightMode === 'boolean' && nightBtn) { setProp(nightBtn.dataset, 'on', t.nightMode ? '1' : '0'); setAttr(nightBtn, 'aria-pressed', t.nightMode); }
  };
  wireLifecycle(el, device, KIND, paint);
  el.dwbUpdate(device, ctx.live);
  return el;
}
