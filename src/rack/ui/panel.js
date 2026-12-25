// Panel builders: one declarative spec -> a hardware-looking faceplate element (front), and an
// auto-generated rear panel from a device kind (recessed jack pads grouped by caption, IEC inlet,
// name tape). The same DOM serves rack mode (fixed mm layout) and compact mode (controls wrap,
// the unit grows taller): the cabinet's `data-layout` attribute and `--mm` decide. MIT licence.
import { normalizeSpec, groupRearPorts, jackName, jackShape, cableKind, CABLE_COLORS, cableColor, hashSeed } from './model.js';
import { getKind } from '../core/device-kinds.js';
import {
  h, ensureDefs, setControlDisabled, knob, fader, button, led, lcd, segment, ladder, screen, jack, legend, caption, nameplate, ear, vents, handle, screw, s
} from './kit.js';
import { setAttr, setProp, setStyle } from './dom.js';

/** Rear finish per device role (olive/teal like Reason's NN-19 and Subtractor backs). */
const REAR_FINISH = Object.freeze({ instrument: 'olive', source: 'teal', sequencer: 'teal', clock: 'teal', mixer: 'olive', effect: 'black', host: 'teal', sink: 'black', utility: 'white', power: 'black' });

function buildItem(item, ctx) {
  const common = { param: item.param, label: item.label };
  let c;
  switch (item.type) {
    case 'knob': c = knob({ ...common, size: item.size, style: item.style, cap: item.cap, ring: item.ring, def: item.def, value: item.value }); break;
    case 'fader': c = fader({ ...common, throw: item.throw, horizontal: item.horizontal, cap: item.cap, def: item.def, value: item.value }); break;
    case 'button': c = button({ ...common, action: item.action, mode: item.mode, shape: item.shape, key: item.key, led: item.led, legend: item.legend, w: item.w, h: item.h, on: item.on }); break;
    case 'power': c = button({ param: item.param ?? 'power', label: item.label || 'Power', mode: 'toggle', shape: 'rocker', led: item.led, w: 9, h: 14, on: item.on, legend: 'below' }); break;
    case 'led': c = led({ color: item.color, on: item.on, size: item.size, label: item.label || undefined }); c.el = h('div', { class: 'dwb-cell', 'data-type': 'led' }, c.el, item.label ? legend(item.label) : null); break;
    case 'lcd': c = lcd({ cols: item.cols, rows: item.rows, tint: item.tint, text: item.text, label: item.label || 'Display' }); break;
    case 'segment': c = segment({ digits: item.digits, color: item.color, text: item.text, label: item.label || 'Readout' }); break;
    case 'ladder': c = ladder({ segments: item.segments, horizontal: item.horizontal, rangeDb: item.rangeDb, scale: item.scale, label: item.label || 'Level' }); if (item.label) c.el = h('div', { class: 'dwb-cell', 'data-type': 'ladder' }, c.el, legend(item.label)); break;
    case 'screen': c = screen({ w: item.w, h: item.h, kind: item.kind, tint: item.tint, label: item.label || 'Screen' }); break;
    case 'jack': c = jack({ device: ctx.deviceId, port: item.param ?? item.id, label: item.label, name: item.label ? `${ctx.name}: ${item.label}` : undefined, type: item.portType, shape: item.shape, dir: item.dir }); break;
    case 'legend': c = { el: legend(item.text, { size: 'm' }), kind: 'legend', destroy() {} }; break;
    case 'nameplate': c = { el: nameplate(item.text, item.label || undefined), kind: 'nameplate', destroy() {} }; break;
    case 'vents': c = { el: vents({ w: item.w, h: item.h }), kind: 'vents', destroy() {} }; break;
    default: c = { el: h('span', { class: 'dwb-spacer', style: { '--w': item.w ?? 4, '--h': item.h ?? 4 }, 'aria-hidden': 'true' }), kind: 'spacer', destroy() {} };
  }
  if (item.title) (c.jack ?? c.el).title = item.title;
  if (item.disabled && c.control) setControlDisabled(c, true, item.disabled);
  return c;
}

const readPath = (live, id, path) => {
  const [root, key] = path.split('.');
  if (root === 'meter' || root === 'meters') return live?.meters?.[id]?.[key ?? 'peak'];
  if (root === 'telemetry' || root === 'status') return live?.[root]?.[id]?.[key];
  return undefined;
};

/**
 * Build a faceplate from a panel spec (rack and compact layouts from the one spec).
 *
 * Spec: `{ units, name?, model?, deviceId?, theme:{finish,accent,legend}, sections:[{caption, grow?, wrap?,
 * items:[{type, ...}]}] }`. Item types: knob, fader, button, power, led, lcd, segment, ladder, screen,
 * jack, legend, nameplate, vents, spacer (fields documented in README.md). Controls with a `param`
 * emit bubbling `input` events `{param,value}` which the chassis turns into `setParam`.
 *
 * The returned element carries `el.dwb = { model, controls, byId, set(param,value), setMany(params),
 * update(device, live), destroy() }` and the update hooks the chassis calls (`dwbUpdate`, `dwbLive`).
 * @param {object} spec panel spec (validated and bounded by normalizeSpec; throws TypeError when invalid)
 * @returns {HTMLElement} `div.dwb-panel`
 */
export function panel(spec) {
  ensureDefs();
  const model = normalizeSpec(spec);
  const ctx = { deviceId: typeof spec.deviceId === 'string' ? spec.deviceId.slice(0, 64) : undefined, name: model.name || 'Panel' };
  const controls = new Map(), byId = new Map(), live = [], parts = [];
  const body = h('div', { class: 'dwb-panel__body' });
  if (model.name) body.append(h('section', { class: 'dwb-section dwb-section--brand', style: { '--basis': Math.max(20, model.name.length * 3.2), '--grow': 0 } }, nameplate(model.name, model.model)));
  for (const sec of model.sections) {
    const items = h('div', { class: 'dwb-section__items' });
    for (const item of sec.items) {
      const c = buildItem(item, ctx);
      items.append(c.el);
      parts.push(c);
      if (item.param && c.set) controls.set(item.param, c);
      if (item.id) byId.set(item.id, c);
      if (item.bind && c.set) live.push({ c, path: item.bind, type: item.type });
    }
    body.append(h('section', { class: 'dwb-section', 'data-align': sec.align, 'data-wrap': sec.wrap ? '1' : undefined, style: { '--basis': sec.basisMm, '--grow': sec.grow } }, items, sec.caption ? caption(sec.caption) : null));
  }
  if (model.power) {
    const c = buildItem({ type: 'power', on: true, led: 'green', param: 'power' }, ctx);
    parts.push(c); controls.set('power', c);
    body.append(h('section', { class: 'dwb-section', style: { '--basis': 16, '--grow': 0 } }, h('div', { class: 'dwb-section__items' }, c.el)));
  }
  const face = h('div', { class: 'dwb-panel__face' }, body);
  const el = h('div', {
    class: 'dwb-panel', 'data-finish': model.finish, 'data-units': model.units, role: 'group', 'aria-label': model.name ? `${model.name}${model.model ? ` ${model.model}` : ''} front panel` : 'Front panel',
    style: { '--accent': model.accent, '--legend': model.legend, '--u': model.units, '--heightMm': model.heightMm }
  }, ear('left', { u: model.units }), face, ear('right', { u: model.units }));
  if (model.units >= 2) face.append(h('div', { class: 'dwb-panel__handles', 'aria-hidden': 'true' }));
  const api = {
    model, controls, byId,
    set(param, value) { controls.get(param)?.set(value); },
    setMany(params) { if (params && typeof params === 'object') for (const [k, v] of Object.entries(params)) if (controls.has(k) && typeof v === 'number') controls.get(k).set(v); },
    update(device, liveData) {
      if (device?.params) api.setMany(device.params);
      if (device) { setProp(el.dataset, 'bypassed', device.bypassed ? '1' : '0'); controls.get('power')?.set(!device.bypassed); }
      if (liveData) api.live(liveData, device?.id);
    },
    live(data, id = ctx.deviceId) {
      for (const { c, path, type } of live) {
        const v = readPath(data, id, path);
        if (v === undefined) continue;
        if (type === 'ladder') c.set(Number(v));
        else if (type === 'led') c.set(Boolean(v));
        else c.set(String(v));
      }
    },
    destroy() { for (const c of parts) c.destroy?.(); }
  };
  el.dwb = api;
  el.dwbUpdate = api.update;
  el.dwbLive = api.live;
  return el;
}

/**
 * Vented blank panel (filler row, spacer between units).
 * @param {number} [units]
 * @param {{finish?:string}} [o]
 * @returns {HTMLElement}
 */
export function blankPanel(units = 1, o = {}) {
  const el = panel({ units, theme: { finish: o.finish ?? 'black' }, sections: [{ grow: 1, items: [{ type: 'vents', w: 360, h: Math.max(6, units * 44.45 - 16) }] }] });
  el.classList.add('dwb-blank');
  el.setAttribute('aria-label', 'Blank panel');
  return el;
}

/**
 * Placeholder faceplate for a device without a front implementation: nameplate, model and the real
 * hardware it references. Keeps the unit usable (ears, flip, menu) and honest about what is missing.
 * @param {{id:string,name:string}} device
 * @param {{model:string,units:number,hardwareRef?:string,role?:string}} descriptor
 * @returns {HTMLElement}
 */
export function placeholderPanel(device, descriptor) {
  return panel({
    units: descriptor.units, name: device.name, model: descriptor.model, deviceId: device.id, theme: { finish: 'black' },
    sections: [{ grow: 1, items: [{ type: 'legend', text: 'No faceplate yet' }, { type: 'vents', w: 120, h: Math.max(4, descriptor.units * 44.45 - 24) }] }]
  });
}

const portCableState = (index, device, port) => index?.get(`${device}\u0000${port.id}`) ?? [];

/**
 * Auto-generated rear panel for a device kind: recessed jack pads grouped by caption (Reason layout),
 * stereo L/R jacks adjacent, IEC inlet, name tape and ground screw. Every jack carries
 * `data-device`/`data-port`(/`data-channel`) for the cable layer, a text label, a shape and a colour;
 * connected jacks show a plug. Jacks form one roving-tabindex group (arrows move, Enter patches).
 * @param {{kind:string,name:string,units:number,model:string,ports:Array,role?:string}} kindDescriptor device-kinds descriptor
 * @param {{id:string,name:string,kind:string}} deviceState device from the rack state
 * @param {Map<string,Array>} [cableIndex] from model.indexCables(state)
 * @param {{number?:number,finish?:string,state?:object,mirrorFront?:boolean}} [o] `number` shows the blue device number; `state` colours plugs by cable kind; `mirrorFront` (default true) repeats front-panel ports in pads captioned "(front)"
 * @returns {HTMLElement} `div.dwb-panel.dwb-rear`
 */
export function rearPanel(kindDescriptor, deviceState, cableIndex, o = {}) {
  ensureDefs();
  const descriptor = kindDescriptor ?? getKind(deviceState?.kind);
  const name = deviceState?.name ?? descriptor.name;
  const units = descriptor.units;
  // Front-panel ports are mirrored on the rear (pad captions say so) so every cable end is reachable in the rear view.
  const groups = [...groupRearPorts(descriptor, 'rear'), ...(o.mirrorFront === false ? [] : groupRearPorts(descriptor, 'front').map(g => ({ ...g, key: `f-${g.key}`, caption: `${g.caption} (front)` })))];
  const jacks = [];
  const body = h('div', { class: 'dwb-panel__body dwb-rear__body' });
  const tape = h('div', { class: 'dwb-tape', 'aria-hidden': 'true' }, h('span', { text: `${name} ${descriptor.model}` }));
  const left = h('div', { class: 'dwb-rear__left' }, tape);
  if (o.number) left.append(segment({ digits: 2, color: 'blue', text: String(o.number), label: 'Unit number' }).el);
  body.append(left);
  const rows = units >= 3 ? 8 : units === 2 ? 5 : 2;
  for (const group of groups) {
    const pad = h('div', { class: 'dwb-pad', role: 'group', 'aria-label': `${group.caption}, ${name}`, style: { '--rows': Math.min(rows, group.ports.length), '--n': group.ports.length } });
    for (const port of group.ports) {
      const cables = portCableState(cableIndex, deviceState.id, port);
      const shape = jackShape(port);
      const cell = h('div', { class: 'dwb-port', 'data-type': port.type, 'data-dir': port.dir, 'data-pair': port.channels === 2 ? '1' : undefined });
      const lanes = port.channels === 2 ? ['L', 'R'] : [null];
      const row = h('div', { class: 'dwb-port__jacks' });
      for (const channel of lanes) {
        const j = jack({
          device: deviceState.id, port: port.id, type: port.type, shape, dir: port.dir, channel, sidechain: port.sidechain,
          name: jackName(name, port, channel), connected: cables.length > 0, caption: false
        });
        if (cables.length && o.state) j.jack.style.setProperty('--cable', cableColor(CABLE_COLORS[cableKind(o.state, cables[0])], hashSeed(cables[0].id)));
        jacks.push(j.jack);
        row.append(j.el);
      }
      cell.append(row, h('span', { class: 'dwb-port__label', 'aria-hidden': 'true' }, h('i', { class: 'dwb-jack__dir', 'data-dir': port.dir }), h('span', { text: port.label })));
      pad.append(cell);
    }
    body.append(h('section', { class: 'dwb-padgroup' }, pad, caption(group.caption)));
  }
  body.append(h('div', { class: 'dwb-rear__spacer' }));
  if (units >= 3) body.append(vents({ w: 70, h: Math.max(8, units * 44.45 - 26) }));
  const stick = h('div', { class: 'dwb-rear__labels', 'aria-hidden': 'true' },
    h('div', { class: 'dwb-warning', text: 'Warning: no user serviceable parts inside.' }),
    h('div', { class: 'dwb-serial', text: `SN ${deviceState.id.toUpperCase().slice(0, 8)}-${String(descriptor.model).replace(/\W/g, '')}` }));
  if (units >= 3) body.append(stick);
  const iec = h('div', { class: 'dwb-iec', 'aria-hidden': 'true' }, s('svg', { viewBox: '0 0 100 70', focusable: 'false' }, s('use', { href: '#dwb-jk-iec' })), h('small', { text: 'AC 100-240V' }), screw({ size: 5, washer: false }));
  const cord = s('svg', { class: 'dwb-cord', viewBox: '0 0 60 60', 'aria-hidden': 'true', focusable: 'false' }, s('path', { d: 'M14 4C16 30 30 40 58 44', class: 'shadow' }), s('path', { d: 'M12 2C14 28 28 38 56 42', class: 'body' }), s('path', { d: 'M10 2C12 26 26 36 54 40', class: 'hi' }));
  body.append(h('div', { class: 'dwb-rear__power' }, iec, cord));
  const finish = o.finish ?? REAR_FINISH[descriptor.role] ?? 'black';
  const el = h('div', { class: 'dwb-panel dwb-rear', 'data-finish': finish, 'data-units': units, 'data-device': deviceState.id, role: 'group', 'aria-label': `${name} rear panel`, style: { '--u': units } },
    ear('left', { u: units }), h('div', { class: 'dwb-panel__face' }, body), ear('right', { u: units }));
  // roving tabindex: one tab stop per rear panel, arrows / Home / End move between jacks.
  if (jacks.length) jacks[0].tabIndex = 0;
  el.addEventListener('keydown', e => {
    const at = jacks.indexOf(document.activeElement);
    if (at < 0 || e.altKey || e.ctrlKey || e.metaKey) return;
    const next = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: jacks.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const target = jacks[Math.max(0, Math.min(jacks.length - 1, next))];
    for (const j of jacks) j.tabIndex = j === target ? 0 : -1;
    target.focus();
  });
  el.addEventListener('focusin', e => { if (jacks.includes(e.target)) for (const j of jacks) j.tabIndex = j === e.target ? 0 : -1; });
  el.dwbJacks = jacks;
  el.dwbUpdate = (device, _live, index, state) => {
    for (const j of jacks) {
      const cables = index?.get(`${j.dataset.device}\u0000${j.dataset.port}`) ?? [];
      setAttr(j, 'data-connected', cables.length ? '1' : null);
      if (!cables.length || state) setStyle(j, '--cable', cables.length ? cableColor(CABLE_COLORS[cableKind(state, cables[0])], hashSeed(cables[0].id)) : null);
    }
    setProp(el.dataset, 'bypassed', device?.bypassed ? '1' : '0');
  };
  return el;
}

export { handle };
