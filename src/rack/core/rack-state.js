// Rack state v1: schema, validation, migration, default studio template, commands, undo history.
// Pure and immutable: states are deep-frozen; every command returns a fresh validated state. MIT licence.
import {
  DEVICE_KINDS, RACK_LIMITS, getKind, mainPort, findKindPort, deepFreeze
} from './device-kinds.js';
import {
  RackError, cloneData, strictKeys, checkId, isPlainObject, normalizeCables, canConnect, portOf,
  cablesInto, cablesFrom
} from './patch-graph.js';
import { deviceUnits } from './geometry.js';
import { History } from './history.js';
import { validateLayout } from '../../core/effects-layout.js';

export { RackError, RACK_LIMITS, DEVICE_KINDS };

const NAME_BAD = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;
const PLUGIN_ID = /^[A-Za-z0-9._:/@+-]{1,128}$/;
const PLUGIN_VERSION = /^[A-Za-z0-9._+-]{1,32}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const VIEWS = ['front', 'rear'];

const fail = (code, message) => { throw new RackError(code, message); };

const byteLength = text => new TextEncoder().encode(text).length;

const VALIDATED = new WeakSet();

function normalizeName(value, where) {
  if (typeof value !== 'string') fail('invalid-name', `${where} name must be a string.`);
  const name = value.trim();
  if (name.length < 1 || name.length > RACK_LIMITS.maxNameLength || NAME_BAD.test(name)) fail('invalid-name', `${where} name must be 1-64 printable characters.`);
  return name;
}

function normalizeBool(value, where) {
  if (typeof value !== 'boolean') fail('invalid-value', `${where} must be true or false.`);
  return value;
}

function normalizeParams(descriptor, raw, where) {
  if (raw !== undefined) strictKeys(raw, [], Object.keys(descriptor.params), `${where} params`);
  const out = {};
  for (const [key, def] of Object.entries(descriptor.params)) {
    const value = raw !== undefined && Object.hasOwn(raw, key) ? raw[key] : def.initial;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < def.min || value > def.max) fail('invalid-param', `${where} param "${key}" must be a number in ${def.min}..${def.max}.`);
    out[key] = value === 0 ? 0 : value;
  }
  return out;
}

function normalizePlugin(descriptor, raw, where) {
  if (descriptor.role !== 'host') fail('invalid-plugin', `${where} is not a plugin host.`);
  strictKeys(raw, ['adapter', 'pluginId', 'version', 'assetSha256'], ['state'], `${where} plugin`);
  if (raw.adapter !== descriptor.adapter) fail('invalid-plugin', `${where} plugin adapter must be "${descriptor.adapter}".`);
  if (typeof raw.pluginId !== 'string' || !PLUGIN_ID.test(raw.pluginId)) fail('invalid-plugin', `${where} pluginId is invalid.`);
  if (typeof raw.version !== 'string' || !PLUGIN_VERSION.test(raw.version)) fail('invalid-plugin', `${where} plugin version is invalid.`);
  if (typeof raw.assetSha256 !== 'string' || !SHA256.test(raw.assetSha256)) fail('invalid-plugin', `${where} assetSha256 must be 64 lowercase hex characters.`);
  const plugin = { adapter: raw.adapter, pluginId: raw.pluginId, version: raw.version, assetSha256: raw.assetSha256 };
  if (raw.state !== undefined) {
    if (typeof raw.state !== 'string' || raw.state.length > RACK_LIMITS.maxPluginState || !BASE64.test(raw.state)) fail('invalid-plugin', `${where} plugin state must be base64 of at most ${RACK_LIMITS.maxPluginState} characters.`);
    plugin.state = raw.state;
  }
  return plugin;
}

function normalizeDevice(raw) {
  strictKeys(raw, ['id', 'kind'], ['name', 'bypassed', 'collapsed', 'side', 'group', 'params', 'plugin'], 'device');
  checkId(raw.id, 'device');
  const descriptor = getKind(raw.kind);
  if (!descriptor) fail('unknown-kind', `Device "${raw.id}" has an unknown kind.`);
  const where = `Device "${raw.id}"`;
  const device = {
    id: raw.id,
    kind: raw.kind,
    name: raw.name === undefined ? descriptor.name : normalizeName(raw.name, where),
    bypassed: raw.bypassed === undefined ? false : normalizeBool(raw.bypassed, `${where} bypassed`),
    collapsed: raw.collapsed === undefined ? false : normalizeBool(raw.collapsed, `${where} collapsed`)
  };
  if (raw.side !== undefined) {
    if (!VIEWS.includes(raw.side)) fail('invalid-value', `${where} side must be front or rear.`);
    device.side = raw.side;
  }
  if (raw.group !== undefined) device.group = checkId(raw.group, 'group');
  device.params = normalizeParams(descriptor, raw.params, where);
  if (raw.plugin !== undefined) device.plugin = normalizePlugin(descriptor, raw.plugin, where);
  return device;
}

function normalizeCabinets(raw, devices) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > RACK_LIMITS.maxCabinets) fail('invalid-shape', `cabinets must hold 1-${RACK_LIMITS.maxCabinets} entries.`);
  const ids = new Set(), placed = new Set(), cabinets = [];
  for (const item of raw) {
    strictKeys(item, ['id', 'slots'], [], 'cabinet');
    checkId(item.id, 'cabinet');
    if (ids.has(item.id)) fail('duplicate-id', `Duplicate cabinet id "${item.id}".`);
    ids.add(item.id);
    if (!Array.isArray(item.slots) || item.slots.length > RACK_LIMITS.maxSlots) fail('invalid-shape', `Cabinet "${item.id}" slots must be an array of at most ${RACK_LIMITS.maxSlots}.`);
    let units = 0;
    for (const slot of item.slots) {
      if (slot === null) { units += 1; continue; }
      checkId(slot, 'slot');
      const device = devices.get(slot);
      if (!device) fail('invalid-slot', `Cabinet "${item.id}" references unknown device "${slot}".`);
      if (placed.has(slot)) fail('invalid-slot', `Device "${slot}" is placed twice.`);
      placed.add(slot);
      units += deviceUnits(device);
    }
    if (units > RACK_LIMITS.maxCabinetU) fail('limit', `Cabinet "${item.id}" exceeds ${RACK_LIMITS.maxCabinetU}U.`);
    cabinets.push({ id: item.id, slots: [...item.slots] });
  }
  for (const id of devices.keys()) if (!placed.has(id)) fail('invalid-slot', `Device "${id}" is not placed in any cabinet.`);
  return cabinets;
}

/**
 * Validate and normalise an untrusted rack state. Never mutates `input`; returns a new deep-frozen,
 * canonical state with defaults filled (params, names, view, selection). Throws RackError on any
 * violation: unknown/missing fields, prototype-pollution keys, bad ids, limits (64 devices, 256
 * cables, 8 cabinets, 48U per cabinet, 256 KiB), invalid cables or feedback loops.
 * @param {unknown} input
 * @returns {object} validated state
 */
export function validateRack(input) {
  const data = cloneData(input);
  strictKeys(data, ['version', 'cabinets', 'devices', 'cables'], ['view', 'selection'], 'rack');
  if (data.version !== 1) fail('unsupported-version', 'Only rack version 1 is supported.');
  if (!Array.isArray(data.devices) || data.devices.length > RACK_LIMITS.maxDevices) fail('limit', `devices must be an array of at most ${RACK_LIMITS.maxDevices}.`);
  const devices = data.devices.map(normalizeDevice);
  const index = new Map();
  for (const device of devices) {
    if (index.has(device.id)) fail('duplicate-id', `Duplicate device id "${device.id}".`);
    index.set(device.id, device);
  }
  const cabinets = normalizeCabinets(data.cabinets, index);
  const cables = normalizeCables(index, data.cables);
  const view = data.view === undefined ? 'front' : data.view;
  if (!VIEWS.includes(view)) fail('invalid-value', 'view must be front or rear.');
  const selection = [];
  if (data.selection !== undefined) {
    if (!Array.isArray(data.selection) || data.selection.length > RACK_LIMITS.maxDevices) fail('invalid-shape', 'selection must be an array of device ids.');
    for (const id of data.selection) {
      checkId(id, 'selection');
      if (!index.has(id)) fail('invalid-slot', `Selection references unknown device "${id}".`);
      if (selection.includes(id)) fail('duplicate-id', `Selection repeats "${id}".`);
      selection.push(id);
    }
  }
  const state = { version: 1, cabinets, devices, cables, view, selection };
  if (byteLength(JSON.stringify(state)) > RACK_LIMITS.maxBytes) fail('too-large', 'Rack state exceeds 256 KiB.');
  deepFreeze(state);
  VALIDATED.add(state);
  return state;
}

/**
 * Serialise a state to canonical JSON (re-validated first).
 * @param {object} state
 * @returns {string} at most 256 KiB
 */
export function serializeRack(state) {
  return JSON.stringify(validateRack(state));
}

/**
 * Parse saved rack text (size-capped before JSON.parse) and migrate/validate it.
 * @param {string} text
 * @returns {object} validated state
 */
export function parseRack(text) {
  if (typeof text !== 'string') fail('invalid-shape', 'Saved rack must be text.');
  if (text.length > RACK_LIMITS.maxBytes || byteLength(text) > RACK_LIMITS.maxBytes) fail('too-large', 'Saved rack exceeds 256 KiB.');
  let value;
  try { value = JSON.parse(text); } catch { fail('parse', 'Saved rack is not valid JSON.'); }
  return migrateRack(value);
}

const LEGACY_KINDS = Object.freeze({ eq: 'contour-eq', compressor: 'press-compressor', delay: 'drift-delay', webclap: 'plugin-wclap', wam: 'plugin-wam' });

/**
 * Bring any supported saved shape to a validated rack: a v1 rack state, a legacy Effects page
 * layout ({version:1, devices, chain}) or an Effects preset wrapper ({format:'daewaeb.effects'}).
 * Legacy effects replace the template's effect devices, keeping chain order, params, bypass and
 * collapse. Unknown or future versions throw.
 * @param {unknown} input
 * @returns {object} validated state
 */
export function migrateRack(input) {
  const data = cloneData(input);
  if (!isPlainObject(data)) fail('invalid-shape', 'Saved rack must be an object.');
  if (data.format === 'daewaeb.effects' && isPlainObject(data.layout)) return migrateEffects(data.layout);
  if (typeof data.version === 'number' && data.version > 1) fail('unsupported-version', `Rack version ${data.version} is newer than this build.`);
  if (data.version === 1 && Array.isArray(data.cabinets)) return validateRack(data);
  if (data.version === 1 && Array.isArray(data.chain)) return migrateEffects(data);
  return fail('unsupported-version', 'Unrecognised saved rack.');
}

function migrateEffects(legacy) {
  let layout;
  try { layout = validateLayout(legacy); } catch (error) { return fail('invalid-shape', `Legacy effects layout invalid: ${error.message}`); }
  let state = createDefaultRack();
  for (const id of ['eq', 'comp', 'delay', 'wclap', 'wam']) state = removeDevice(state, { id, closeGap: true }).state;
  const byId = new Map(layout.devices.map(d => [d.id, d]));
  for (const id of layout.chain) {
    const old = byId.get(id);
    const kind = LEGACY_KINDS[old.kind];
    const host = getKind(kind).role === 'host';
    const defs = getKind(kind).params;
    const params = host ? {} : Object.fromEntries(Object.keys(defs).filter(k => Object.hasOwn(old.params, k)).map(k => [k, old.params[k]]));
    const mix = state.cabinets.find(c => c.id === 'mix');
    const monitorAt = mix.slots.indexOf('monitor');
    const args = { kind, cabinet: 'mix', params, bypassed: old.bypassed, collapsed: old.collapsed, autoConnect: !host };
    if (!state.devices.some(d => d.id === id)) args.id = id;
    if (monitorAt >= 0) args.index = monitorAt;
    state = addDevice(state, args).state;
  }
  return layout.view === 'connections' ? setView(state, { view: 'rear' }).state : state;
}

/**
 * The default studio template (validated data): three cabinets by role, patched end to end.
 * @returns {object} validated state
 */
export function createDefaultRack() {
  const dev = (id, kind, params = {}) => ({ id, kind, params });
  const devices = [
    dev('power', 'power'), dev('bridge', 'bridge'), dev('sequencer', 'sequencer'), dev('synth', 'synth'), dev('drums', 'drums'),
    // Channel 5 is the Arranger, which plays the attached mix: full gain, the level it has in the WAV export.
    dev('mixer', 'mixer', { gain5: 1 }), dev('eq', 'contour-eq'), dev('comp', 'press-compressor'), dev('delay', 'drift-delay'), dev('monitor', 'monitor'),
    dev('recorder', 'recorder'), dev('editor', 'audio-editor'), dev('arranger', 'arranger'), dev('export', 'export'),
    dev('wclap', 'plugin-wclap'), dev('wam', 'plugin-wam')
  ];
  const cabinets = [
    { id: 'sources', slots: ['power', 'bridge', 'sequencer', 'synth', 'drums', 'recorder'] },
    { id: 'mix', slots: ['mixer', 'eq', 'comp', 'delay', 'monitor', 'export', 'arranger'] },
    { id: 'tools', slots: ['editor', 'wclap', 'wam'] }
  ];
  const cables = [];
  const patch = (from, fromPort, to, toPort) => cables.push({ id: `c${cables.length + 1}`, from: { device: from, port: fromPort }, to: { device: to, port: toPort } });
  ['sequencer', 'synth', 'drums', 'mixer', 'eq', 'comp', 'delay', 'recorder', 'editor', 'arranger', 'export']
    .forEach((id, i) => patch('bridge', `link${i + 1}`, id, 'link'));
  patch('bridge', 'clock', 'drums', 'clock-in');
  patch('bridge', 'clock', 'sequencer', 'sync-in');
  patch('sequencer', 'midi-out', 'synth', 'midi-in');
  patch('sequencer', 'midi-out-drums', 'drums', 'midi-in');
  ['synth', 'drums', 'recorder', 'editor', 'arranger'].forEach((id, i) => patch(id, 'out', 'mixer', `ch${i + 1}`));
  patch('mixer', 'master-out', 'eq', 'in');
  patch('eq', 'out', 'comp', 'in');
  patch('comp', 'out', 'delay', 'in');
  patch('delay', 'out', 'monitor', 'in');
  patch('delay', 'out', 'export', 'in');
  return validateRack({ version: 1, cabinets, devices, cables, view: 'front', selection: [] });
}

// ---------------------------------------------------------------- change tracking

const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

function reuseById(prevList, nextList) {
  const prevById = new Map(prevList.map(item => [item.id, item]));
  const merged = nextList.map(item => { const old = prevById.get(item.id); return old !== undefined && same(old, item) ? old : item; });
  return prevList.length === merged.length && merged.every((item, i) => item === prevList[i]) ? prevList : merged;
}

/** Reuse unchanged sub-objects of `prev` in `next` (reference equality = no change). */
function shareStructure(prev, next) {
  const devices = reuseById(prev.devices, next.devices);
  const cables = reuseById(prev.cables, next.cables);
  const cabinets = reuseById(prev.cabinets, next.cabinets);
  const selection = same(prev.selection, next.selection) ? prev.selection : next.selection;
  if (devices === prev.devices && cables === prev.cables && cabinets === prev.cabinets && selection === prev.selection && prev.view === next.view) return prev;
  const out = Object.freeze({ version: 1, cabinets, devices, cables, view: next.view, selection });
  VALIDATED.add(out);
  return out;
}

/**
 * Summarise what changed between two states.
 * @param {object} prev
 * @param {object} next
 * @returns {Array<{op:string,id?:string,fields?:string[]}>} ops: device-added|removed|changed,
 *   cable-added|removed|changed, layout-changed, view-changed, selection-changed
 */
export function diffRack(prev, next) {
  if (prev === next) return [];
  const changes = [];
  const compare = (name, a, b) => {
    const am = new Map(a.map(x => [x.id, x])), bm = new Map(b.map(x => [x.id, x]));
    for (const id of am.keys()) if (!bm.has(id)) changes.push({ op: `${name}-removed`, id });
    for (const [id, item] of bm) {
      const old = am.get(id);
      if (!old) changes.push({ op: `${name}-added`, id });
      else if (old !== item && !same(old, item)) changes.push({ op: `${name}-changed`, id, fields: [...new Set([...Object.keys(old), ...Object.keys(item)])].filter(k => !same(old[k], item[k])) });
    }
  };
  compare('device', prev.devices, next.devices);
  compare('cable', prev.cables, next.cables);
  if (!same(prev.cabinets, next.cabinets)) changes.push({ op: 'layout-changed' });
  if (prev.view !== next.view) changes.push({ op: 'view-changed' });
  if (!same(prev.selection, next.selection)) changes.push({ op: 'selection-changed' });
  return changes;
}

// ---------------------------------------------------------------- command plumbing

function ready(state) {
  return VALIDATED.has(state) ? state : validateRack(state);
}

const thaw = state => structuredClone(state);

function opts(args, required, optional, name) {
  const data = cloneData(args, { dropUndefined: true });
  strictKeys(data, required, [...optional, 'type'], name);
  if (data.type !== undefined && data.type !== name) fail('bad-command', `${name} received a "${data.type}" command.`);
  return data;
}

const bare = (args, key) => (typeof args === 'string' ? { [key]: args } : args);

function finish(prev, draft, transient = false) {
  const next = shareStructure(prev, validateRack(draft));
  const result = { state: next, undo: { type: 'restore', state: prev }, changes: diffRack(prev, next) };
  if (transient) result.transient = true;
  return result;
}

function chain(prev, first, fn) {
  const second = fn(first.state);
  return { state: second.state, undo: { type: 'restore', state: prev }, changes: diffRack(prev, second.state) };
}

function need(list, id, what) {
  const item = list.find(x => x.id === id);
  return item ?? fail(`unknown-${what}`, `Unknown ${what} "${id}".`);
}

function freeId(base, used) {
  const stem = base.slice(0, 56);
  if (!used.has(stem)) return stem;
  for (let n = 2; ; n++) if (!used.has(`${stem}-${n}`)) return `${stem}-${n}`;
}

function freeSeq(prefix, used) {
  for (let n = 1; ; n++) if (!used.has(`${prefix}${n}`)) return `${prefix}${n}`;
}

const newCableId = draft => freeSeq('c', new Set(draft.cables.map(c => c.id)));

function pushCable(draft, from, to, dualMono, id) {
  const cable = { id: id ?? newCableId(draft), from: { device: from.device, port: from.port }, to: { device: to.device, port: to.port } };
  if (dualMono) cable.dualMono = true;
  draft.cables.push(cable);
  return cable;
}

function checkIndex(index, max) {
  if (!Number.isInteger(index) || index < 0 || index > max) fail('invalid-index', `index must be an integer in 0..${max}.`);
  return index;
}

function cabinetUnits(draft, cabinet) {
  const devices = new Map(draft.devices.map(d => [d.id, d]));
  return cabinet.slots.reduce((sum, slot) => sum + (slot === null ? 1 : deviceUnits(devices.get(slot))), 0);
}

function pickCabinet(draft, id) {
  if (id !== undefined) return need(draft.cabinets, checkId(id, 'cabinet'), 'cabinet');
  let best = draft.cabinets[0], bestUnits = cabinetUnits(draft, best);
  for (const cabinet of draft.cabinets.slice(1)) {
    const units = cabinetUnits(draft, cabinet);
    if (units < bestUnits) { best = cabinet; bestUnits = units; }
  }
  return best;
}

function locate(draft, id) {
  for (const cabinet of draft.cabinets) { const at = cabinet.slots.indexOf(id); if (at >= 0) return { cabinet, at }; }
  return fail('unknown-device', `Device "${id}" is not placed.`);
}

// ---------------------------------------------------------------- preview helpers

/**
 * Exactly what removing a device would do to the routing.
 * @param {object} state
 * @param {string} id device id
 * @returns {{id:string,name:string,removed:Array,simple:boolean,replacements:Array<{id:string,from:object,to:object,dualMono?:true}>,
 *   affected:Array,reason:string}} `removed` = every cable that disappears; `affected` = those that
 *   carry signal (not session links); when `simple` (one main audio in, outputs only from the main
 *   out) closeGap reconnects `replacements`; otherwise nothing is inferred and `reason` says why.
 */
export function previewRemove(state, id) {
  state = ready(state);
  const device = need(state.devices, id, 'device');
  const touching = state.cables.filter(c => c.from.device === id || c.to.device === id);
  const typeOf = (c, side) => portOf(state, c[side]).type;
  const affected = touching.filter(c => typeOf(c, 'from') !== 'link');
  const result = { id, name: device.name, removed: touching, simple: false, replacements: [], affected, reason: '' };
  const inPort = mainPort(device.kind, 'in'), outPort = mainPort(device.kind, 'out');
  if (!inPort || !outPort) { result.reason = 'no-through-path'; return result; }
  const ins = affected.filter(c => c.to.device === id), outs = affected.filter(c => c.from.device === id);
  if (ins.length !== 1 || ins[0].to.port !== inPort.id || !outs.length || outs.some(c => c.from.port !== outPort.id)) { result.reason = 'not-a-simple-chain'; return result; }
  let work = { devices: state.devices.filter(d => d.id !== id), cables: state.cables.filter(c => c.from.device !== id && c.to.device !== id) };
  const source = ins[0].from;
  const replacements = [];
  for (const out of outs) {
    const check = canConnect(work, source, out.to, { dualMono: 'auto' });
    if (!check.ok) { result.reason = check.reason; return result; }
    const replacement = { id: out.id, from: { ...source }, to: { ...out.to } };
    if (check.dualMono) replacement.dualMono = true;
    replacements.push(replacement);
    work = { devices: work.devices, cables: [...work.cables, { id: `tmp${replacements.length}`, ...replacement }] };
  }
  result.simple = true;
  result.replacements = replacements;
  return result;
}

/**
 * Exactly what inserting a device into an existing cable would do.
 * @param {object} state
 * @param {string} id device id (already in the rack, with its main ports free)
 * @param {string|{cable:string}} between the cable being split
 * @returns {{ok:boolean,reason:string|null,message:string,replaced:object,
 *   add:Array<{id?:string,from:object,to:object,dualMono?:true}>}} `replaced` is removed, `add` = upstream->device and device->downstream (the downstream cable keeps the replaced id)
 */
export function previewInsert(state, id, between) {
  state = ready(state);
  const device = need(state.devices, id, 'device');
  const cableId = typeof between === 'string' ? between : between?.cable;
  const cable = need(state.cables, cableId, 'cable');
  const bad = (reason, message) => ({ ok: false, reason, message, replaced: cable, add: [] });
  if (cable.from.device === id || cable.to.device === id) return bad('same-device', 'The device is already on that cable.');
  const type = portOf(state, cable.from).type;
  const inPort = mainPort(device.kind, 'in', type), outPort = mainPort(device.kind, 'out', type);
  if (!inPort || !outPort) return bad('no-through-path', 'The device has no matching input and output.');
  let work = { devices: state.devices, cables: state.cables.filter(c => c.id !== cable.id) };
  const add = [];
  for (const [from, to] of [[cable.from, { device: id, port: inPort.id }], [{ device: id, port: outPort.id }, cable.to]]) {
    const check = canConnect(work, from, to, { dualMono: 'auto' });
    if (!check.ok) return bad(check.reason, check.message);
    const entry = { from: { ...from }, to: { ...to } };
    if (add.length) entry.id = cable.id;
    if (check.dualMono) entry.dualMono = true;
    add.push(entry);
    work = { devices: work.devices, cables: [...work.cables, { id: `tmp${add.length}`, ...entry }] };
  }
  return { ok: true, reason: null, message: '', replaced: cable, add };
}

// ---------------------------------------------------------------- commands

/**
 * Add a device. Args: kind, id?, name?, cabinet?, index?, params?, plugin?, side?, group?, bypassed?,
 * collapsed?, autoConnect? (also patch it Reason-style). Defaults: emptiest cabinet, appended.
 * @param {object} state
 * @param {object} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function addDevice(state, args) {
  state = ready(state);
  const a = opts(args, ['kind'], ['id', 'name', 'cabinet', 'index', 'params', 'plugin', 'side', 'group', 'bypassed', 'collapsed', 'autoConnect'], 'addDevice');
  const descriptor = getKind(a.kind) ?? fail('unknown-kind', 'Unknown device kind.');
  if (state.devices.length >= RACK_LIMITS.maxDevices) fail('limit', `At most ${RACK_LIMITS.maxDevices} devices.`);
  const draft = thaw(state);
  const used = new Set(draft.devices.map(d => d.id));
  const id = a.id === undefined ? freeId(a.kind, used) : checkId(a.id, 'device');
  if (used.has(id)) fail('duplicate-id', `Device "${id}" already exists.`);
  const device = { id, kind: a.kind, name: a.name ?? descriptor.name, bypassed: a.bypassed ?? false, collapsed: a.collapsed ?? false, params: a.params ?? {} };
  for (const key of ['side', 'group', 'plugin']) if (a[key] !== undefined) device[key] = a[key];
  const cabinet = pickCabinet(draft, a.cabinet);
  const index = a.index === undefined ? cabinet.slots.length : checkIndex(a.index, cabinet.slots.length);
  draft.devices.push(device);
  cabinet.slots.splice(index, 0, id);
  const result = finish(state, draft);
  return a.autoConnect === true ? chain(state, result, s => autoConnect(s, { id })) : result;
}

/**
 * Remove a device and its cables. Args: id, closeGap? (reconnect the simple chain through it, see
 * previewRemove), leaveBlank? (keep a blank 1U panel in its slot).
 * @param {object} state
 * @param {object|string} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function removeDevice(state, args) {
  state = ready(state);
  const a = opts(bare(args, 'id'), ['id'], ['closeGap', 'leaveBlank'], 'removeDevice');
  need(state.devices, a.id, 'device');
  const plan = previewRemove(state, a.id);
  const draft = thaw(state);
  draft.cables = draft.cables.filter(c => c.from.device !== a.id && c.to.device !== a.id);
  if (a.closeGap === true && plan.simple) for (const r of plan.replacements) pushCable(draft, r.from, r.to, r.dualMono, r.id);
  for (const cabinet of draft.cabinets) {
    const at = cabinet.slots.indexOf(a.id);
    if (at >= 0) { if (a.leaveBlank === true) cabinet.slots[at] = null; else cabinet.slots.splice(at, 1); }
  }
  draft.devices = draft.devices.filter(d => d.id !== a.id);
  draft.selection = draft.selection.filter(id => id !== a.id);
  return finish(state, draft);
}

/**
 * Move a device in the rack (placement only; cables and signal order never change). Args: id,
 * cabinet? (default current), index? = insertion boundary in the target cabinet's current slots
 * (0..length, as nearestSlot returns; default end).
 * @param {object} state
 * @param {object} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function moveDevice(state, args) {
  state = ready(state);
  const a = opts(args, ['id'], ['cabinet', 'index'], 'moveDevice');
  need(state.devices, a.id, 'device');
  const draft = thaw(state);
  const from = locate(draft, a.id);
  const target = a.cabinet === undefined ? from.cabinet : need(draft.cabinets, checkId(a.cabinet, 'cabinet'), 'cabinet');
  let index = a.index === undefined ? target.slots.length : checkIndex(a.index, target.slots.length);
  if (target === from.cabinet) {
    if (index === from.at || index === from.at + 1) return finish(state, draft);
    if (index > from.at) index -= 1;
  }
  from.cabinet.slots.splice(from.at, 1);
  target.slots.splice(index, 0, a.id);
  return finish(state, draft);
}

/**
 * Insert a device into an existing cable (upstream -> device -> downstream). Args: id, cable.
 * Use previewInsert first to show the user the exact replacement.
 * @param {object} state
 * @param {object} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function insertIntoChain(state, args) {
  state = ready(state);
  const a = opts(args, ['id', 'cable'], [], 'insertIntoChain');
  const plan = previewInsert(state, a.id, a.cable);
  if (!plan.ok) fail(plan.reason, plan.message);
  const draft = thaw(state);
  draft.cables = draft.cables.filter(c => c.id !== plan.replaced.id);
  // The downstream cable (explicit id) goes first so the new upstream cable cannot take that id.
  for (const entry of [...plan.add].reverse()) pushCable(draft, entry.from, entry.to, entry.dualMono, entry.id);
  return finish(state, draft);
}

/**
 * Add a cable. Args: from, to, dualMono? (explicit, mono into stereo only), replace? (swap an
 * occupied single input), id?. Throws RackError whose code is the canConnect reason.
 * @param {object} state
 * @param {object} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function connect(state, args) {
  state = ready(state);
  const a = opts(args, ['from', 'to'], ['dualMono', 'replace', 'id'], 'connect');
  const check = canConnect(state, a.from, a.to, { dualMono: a.dualMono === true, replace: a.replace === true });
  if (!check.ok) fail(check.reason, check.message);
  if (a.id !== undefined) checkId(a.id, 'cable');
  const draft = thaw(state);
  draft.cables = draft.cables.filter(c => !check.replaces.includes(c.id));
  pushCable(draft, a.from, a.to, a.dualMono === true, a.id);
  return finish(state, draft);
}

/**
 * Remove one cable (`id`) or every cable on a port (`device` + `port`).
 * @param {object} state
 * @param {object|string} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function disconnect(state, args) {
  state = ready(state);
  const a = opts(bare(args, 'id'), [], ['id', 'device', 'port'], 'disconnect');
  const draft = thaw(state);
  if (a.id !== undefined) {
    need(draft.cables, a.id, 'cable');
    draft.cables = draft.cables.filter(c => c.id !== a.id);
  } else {
    need(state.devices, a.device, 'device');
    if (!findKindPort(need(state.devices, a.device, 'device').kind, a.port)) fail('unknown-port', 'Unknown port.');
    draft.cables = draft.cables.filter(c => !((c.from.device === a.device && c.from.port === a.port) || (c.to.device === a.device && c.to.port === a.port)));
  }
  return finish(state, draft);
}

const optionalBool = (value, name) => {
  if (value !== undefined && typeof value !== 'boolean') fail('invalid-value', `${name} must be true or false.`);
  return value;
};

/**
 * Bypass a device (placement, settings and cables stay). Args: id, value? (default toggle).
 * @param {object} state
 * @param {object|string} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function bypass(state, args) {
  state = ready(state);
  const a = opts(bare(args, 'id'), ['id'], ['value'], 'bypass');
  const draft = thaw(state);
  const device = need(draft.devices, a.id, 'device');
  device.bypassed = optionalBool(a.value, 'value') ?? !device.bypassed;
  return finish(state, draft);
}

/**
 * Collapse a device to its 1U header. Args: id, value? (default toggle), group? (false = only
 * this device even if grouped).
 * @param {object} state
 * @param {object|string} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function collapse(state, args) {
  state = ready(state);
  const a = opts(bare(args, 'id'), ['id'], ['value', 'group'], 'collapse');
  const draft = thaw(state);
  const device = need(draft.devices, a.id, 'device');
  const value = optionalBool(a.value, 'value') ?? !device.collapsed;
  for (const d of draft.devices) if (d.id === device.id || (a.group !== false && device.group !== undefined && d.group === device.group)) d.collapsed = value;
  return finish(state, draft);
}

/**
 * Duplicate a device with a new identity. Args: id, routing? 'none' (default) | 'inputs' |
 * 'outputs' | 'both', cabinet?, index?, newId?, name?. Cables that cannot be copied (occupied
 * inputs, loops) are skipped and listed in `skipped`.
 * @param {object} state
 * @param {object|string} args
 * @returns {{state:object,undo:object,changes:Array,skipped:Array}}
 */
export function duplicate(state, args) {
  state = ready(state);
  const a = opts(bare(args, 'id'), ['id'], ['routing', 'cabinet', 'index', 'newId', 'name'], 'duplicate');
  const routing = a.routing ?? 'none';
  if (!['none', 'inputs', 'outputs', 'both'].includes(routing)) fail('invalid-value', 'routing must be none, inputs, outputs or both.');
  const original = need(state.devices, a.id, 'device');
  if (state.devices.length >= RACK_LIMITS.maxDevices) fail('limit', `At most ${RACK_LIMITS.maxDevices} devices.`);
  const draft = thaw(state);
  const used = new Set(draft.devices.map(d => d.id));
  const id = a.newId === undefined ? freeId(original.id, used) : checkId(a.newId, 'device');
  if (used.has(id)) fail('duplicate-id', `Device "${id}" already exists.`);
  const copy = structuredClone(original);
  copy.id = id;
  copy.name = a.name === undefined ? `${original.name} copy`.slice(0, RACK_LIMITS.maxNameLength) : a.name;
  delete copy.group;
  const home = locate(draft, original.id);
  const cabinet = a.cabinet === undefined ? home.cabinet : need(draft.cabinets, checkId(a.cabinet, 'cabinet'), 'cabinet');
  const index = a.index === undefined ? (cabinet === home.cabinet ? home.at + 1 : cabinet.slots.length) : checkIndex(a.index, cabinet.slots.length);
  draft.devices.push(copy);
  cabinet.slots.splice(index, 0, id);
  const skipped = [];
  const copyCable = (from, to, flag) => {
    const check = canConnect(draft, from, to, { dualMono: flag === true });
    if (check.ok) pushCable(draft, from, to, flag === true);
    else skipped.push({ from, to, reason: check.reason });
  };
  if (routing === 'inputs' || routing === 'both') for (const c of cablesInto(state, original.id)) copyCable(c.from, { device: id, port: c.to.port }, c.dualMono);
  if (routing === 'outputs' || routing === 'both') for (const c of cablesFrom(state, original.id)) copyCable({ device: id, port: c.from.port }, c.to, c.dualMono);
  const result = finish(state, draft);
  result.skipped = skipped;
  return result;
}

/**
 * Rename a device. Args: id, name.
 * @param {object} state
 * @param {object} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function rename(state, args) {
  state = ready(state);
  const a = opts(args, ['id', 'name'], [], 'rename');
  const draft = thaw(state);
  need(draft.devices, a.id, 'device').name = a.name;
  return finish(state, draft);
}

/**
 * Set one parameter. Args: id, param, value (finite, within the descriptor range).
 * @param {object} state
 * @param {object} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function setParam(state, args) {
  state = ready(state);
  const a = opts(args, ['id', 'param', 'value'], [], 'setParam');
  const draft = thaw(state);
  const device = need(draft.devices, a.id, 'device');
  const def = typeof a.param === 'string' && Object.hasOwn(getKind(device.kind).params, a.param) ? getKind(device.kind).params[a.param] : fail('unknown-param', `Device "${a.id}" has no parameter "${a.param}".`);
  if (typeof a.value !== 'number' || !Number.isFinite(a.value) || a.value < def.min || a.value > def.max) fail('invalid-param', `${a.param} must be a number in ${def.min}..${def.max}.`);
  device.params[a.param] = a.value;
  return finish(state, draft);
}

/**
 * Group devices so they collapse and move together. Args: ids (>= 2 unique), group? (existing or
 * new id; default next free "gN").
 * @param {object} state
 * @param {object} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function group(state, args) {
  state = ready(state);
  const a = opts(args, ['ids'], ['group'], 'group');
  if (!Array.isArray(a.ids) || a.ids.length < 2 || new Set(a.ids).size !== a.ids.length) fail('invalid-value', 'ids must be at least two distinct device ids.');
  const draft = thaw(state);
  const name = a.group === undefined ? freeSeq('g', new Set(draft.devices.map(d => d.group).filter(Boolean))) : checkId(a.group, 'group');
  for (const id of a.ids) need(draft.devices, id, 'device').group = name;
  return finish(state, draft);
}

/**
 * Dissolve a group (`group`) or remove the listed devices (`ids`) from theirs.
 * @param {object} state
 * @param {object} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function ungroup(state, args) {
  state = ready(state);
  const a = opts(args, [], ['group', 'ids'], 'ungroup');
  if ((a.group === undefined) === (a.ids === undefined)) fail('invalid-value', 'Give either group or ids.');
  const draft = thaw(state);
  if (a.ids !== undefined) {
    if (!Array.isArray(a.ids)) fail('invalid-value', 'ids must be an array.');
    for (const id of a.ids) delete need(draft.devices, id, 'device').group;
  } else {
    checkId(a.group, 'group');
    for (const d of draft.devices) if (d.group === a.group) delete d.group;
  }
  return finish(state, draft);
}

/**
 * Select devices (session state, not recorded in undo history). Args: ids.
 * @param {object} state
 * @param {object} args
 * @returns {{state:object,undo:object,changes:Array,transient:true}}
 */
export function select(state, args) {
  state = ready(state);
  const a = opts(args, ['ids'], [], 'select');
  const draft = thaw(state);
  draft.selection = a.ids;
  return finish(state, draft, true);
}

/**
 * Switch the global FRONT/REAR view (session state, not recorded in undo history). Args: view.
 * @param {object} state
 * @param {object} args
 * @returns {{state:object,undo:object,changes:Array,transient:true}}
 */
export function setView(state, args) {
  state = ready(state);
  const a = opts(args, ['view'], [], 'setView');
  const draft = thaw(state);
  draft.view = a.view;
  return finish(state, draft, true);
}

/**
 * Flip one unit to its front/rear independent of the global view (session state, not in undo).
 * Args: id, side ('front'|'rear'|null to follow the global view).
 * @param {object} state
 * @param {object} args
 * @returns {{state:object,undo:object,changes:Array,transient:true}}
 */
export function flip(state, args) {
  state = ready(state);
  const a = opts(args, ['id', 'side'], [], 'flip');
  const draft = thaw(state);
  const device = need(draft.devices, a.id, 'device');
  if (a.side === null) delete device.side; else device.side = a.side;
  return finish(state, draft, true);
}

/**
 * Load, replace or clear (plugin: null) the plugin descriptor/state of a host device.
 * @param {object} state
 * @param {object} args id, plugin
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function setPlugin(state, args) {
  state = ready(state);
  const a = opts(args, ['id', 'plugin'], [], 'setPlugin');
  const draft = thaw(state);
  const device = need(draft.devices, a.id, 'device');
  if (a.plugin === null) delete device.plugin; else device.plugin = a.plugin;
  return finish(state, draft);
}

/**
 * Add an empty cabinet. Args: id?.
 * @param {object} state
 * @param {object} [args]
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function addCabinet(state, args = {}) {
  state = ready(state);
  const a = opts(args, [], ['id'], 'addCabinet');
  if (state.cabinets.length >= RACK_LIMITS.maxCabinets) fail('limit', `At most ${RACK_LIMITS.maxCabinets} cabinets.`);
  const draft = thaw(state);
  const used = new Set(draft.cabinets.map(c => c.id));
  const id = a.id === undefined ? freeSeq('cab', used) : checkId(a.id, 'cabinet');
  if (used.has(id)) fail('duplicate-id', `Cabinet "${id}" already exists.`);
  draft.cabinets.push({ id, slots: [] });
  return finish(state, draft);
}

/**
 * Remove an empty cabinet (at least one must remain). Args: id.
 * @param {object} state
 * @param {object|string} args
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function removeCabinet(state, args) {
  state = ready(state);
  const a = opts(bare(args, 'id'), ['id'], [], 'removeCabinet');
  const draft = thaw(state);
  const cabinet = need(draft.cabinets, a.id, 'cabinet');
  if (cabinet.slots.length) fail('cabinet-not-empty', 'Only an empty cabinet can be removed.');
  if (draft.cabinets.length === 1) fail('limit', 'The last cabinet cannot be removed.');
  draft.cabinets = draft.cabinets.filter(c => c !== cabinet);
  return finish(state, draft);
}

// ---------------------------------------------------------------- auto connect

const INLINE = new Set(['effect', 'host', 'utility']);
const roleOf = device => getKind(device.kind).role;

function tryConnect(draft, from, to, id) {
  const check = canConnect(draft, from, to, { dualMono: 'auto' });
  if (!check.ok) return false;
  pushCable(draft, from, to, check.dualMono, id);
  return true;
}

const isFree = (draft, device, portId, dir) => (dir === 'in' ? cablesInto(draft, device.id, portId) : cablesFrom(draft, device.id, portId)).length === 0;

function toMixerChannel(draft, device) {
  const mixer = draft.devices.find(d => roleOf(d) === 'mixer');
  const out = mainPort(device.kind, 'out');
  if (!mixer || !out || !isFree(draft, device, out.id, 'out')) return;
  const channel = getKind('mixer').ports.find(p => /^ch\d$/.test(p.id) && isFree(draft, mixer, p.id, 'in'));
  if (channel) tryConnect(draft, { device: device.id, port: out.id }, { device: mixer.id, port: channel.id });
}

function masterTail(draft) {
  const mixer = draft.devices.find(d => roleOf(d) === 'mixer');
  if (!mixer) return null;
  let tail = { device: mixer.id, port: mainPort('mixer', 'out').id };
  const seen = new Set();
  for (;;) {
    const outs = cablesFrom(draft, tail.device, tail.port);
    if (outs.length !== 1) return tail;
    const next = draft.devices.find(d => d.id === outs[0].to.device);
    const nextIn = mainPort(next.kind, 'in'), nextOut = mainPort(next.kind, 'out');
    if (!INLINE.has(roleOf(next)) || !nextIn || !nextOut || outs[0].to.port !== nextIn.id || seen.has(next.id)) return tail;
    seen.add(next.id);
    tail = { device: next.id, port: nextOut.id };
  }
}

function insertBeforeSinks(draft, device) {
  const inPort = mainPort(device.kind, 'in'), outPort = mainPort(device.kind, 'out');
  const tail = masterTail(draft);
  if (!tail || !inPort || !outPort || !isFree(draft, device, inPort.id, 'in') || !isFree(draft, device, outPort.id, 'out')) return;
  const saved = draft.cables.slice();
  const consumers = cablesFrom(draft, tail.device, tail.port);
  draft.cables = draft.cables.filter(c => !consumers.includes(c));
  const fresh = freeSeq('c', new Set([...draft.cables, ...consumers].map(c => c.id)));
  let ok = tryConnect(draft, tail, { device: device.id, port: inPort.id }, fresh);
  const out = { device: device.id, port: outPort.id };
  if (consumers.length) for (const c of consumers) ok = ok && tryConnect(draft, out, c.to, c.id);
  else for (const sink of draft.devices.filter(d => roleOf(d) === 'sink')) {
    const sinkIn = mainPort(sink.kind, 'in');
    if (sinkIn && isFree(draft, sink, sinkIn.id, 'in')) ok = ok && tryConnect(draft, out, { device: sink.id, port: sinkIn.id });
  }
  if (!ok) draft.cables = saved;
}

function applyAutoRules(draft, device) {
  const descriptor = getKind(device.kind);
  const bridge = draft.devices.find(d => roleOf(d) === 'clock');
  if (bridge && descriptor.role !== 'clock') {
    const linkIn = descriptor.ports.find(p => p.type === 'link' && p.dir === 'in');
    if (linkIn && isFree(draft, device, linkIn.id, 'in')) {
      const free = getKind(bridge.kind).ports.find(p => p.type === 'link' && p.dir === 'out' && isFree(draft, bridge, p.id, 'out'));
      if (free) tryConnect(draft, { device: bridge.id, port: free.id }, { device: device.id, port: linkIn.id });
    }
    const clockIn = descriptor.ports.find(p => (p.id === 'clock-in' || p.id === 'sync-in') && isFree(draft, device, p.id, 'in'));
    if (clockIn) tryConnect(draft, { device: bridge.id, port: 'clock' }, { device: device.id, port: clockIn.id });
  }
  switch (descriptor.role) {
    case 'sequencer':
      for (const target of draft.devices.filter(d => roleOf(d) === 'instrument' && isFree(draft, d, 'midi-in', 'in'))) tryConnect(draft, { device: device.id, port: getKind(target.kind).feed }, { device: target.id, port: 'midi-in' });
      break;
    case 'instrument': {
      const sequencer = draft.devices.find(d => roleOf(d) === 'sequencer');
      if (sequencer && isFree(draft, device, 'midi-in', 'in')) tryConnect(draft, { device: sequencer.id, port: descriptor.feed }, { device: device.id, port: 'midi-in' });
      toMixerChannel(draft, device);
      break;
    }
    case 'source': toMixerChannel(draft, device); break;
    case 'mixer': {
      for (const source of draft.devices.filter(d => ['instrument', 'source'].includes(roleOf(d)))) toMixerChannel(draft, source);
      const master = { device: device.id, port: mainPort('mixer', 'out').id };
      if (isFree(draft, device, master.port, 'out')) for (const sink of draft.devices.filter(d => roleOf(d) === 'sink')) {
        const sinkIn = mainPort(sink.kind, 'in');
        if (sinkIn && isFree(draft, sink, sinkIn.id, 'in')) tryConnect(draft, master, { device: sink.id, port: sinkIn.id });
      }
      break;
    }
    case 'sink': {
      const tail = masterTail(draft);
      const sinkIn = mainPort(device.kind, 'in');
      if (tail && sinkIn && isFree(draft, device, sinkIn.id, 'in')) tryConnect(draft, tail, { device: device.id, port: sinkIn.id });
      break;
    }
    case 'effect': insertBeforeSinks(draft, device); break;
    case 'host': if (device.plugin !== undefined) insertBeforeSinks(draft, device); break;
    default: break;
  }
}

/**
 * Reason-style default routing for one device: its session link to the next free Bridge port;
 * instruments from the sequencer and into the first free mixer channel; sources into the mixer;
 * effects (and hosts with a loaded plugin) spliced into the master chain before the sinks; sinks
 * fed from the end of the master chain. Anything that cannot be patched is left alone (never throws
 * for "nothing to do").
 * @param {object} state
 * @param {object|string} args id
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function autoConnect(state, args) {
  state = ready(state);
  const a = opts(bare(args, 'id'), ['id'], [], 'autoConnect');
  const draft = thaw(state);
  applyAutoRules(draft, need(draft.devices, a.id, 'device'));
  return finish(state, draft);
}

// ---------------------------------------------------------------- batch / restore / dispatch

/**
 * Apply several commands as one atomic, single-undo step. Args: commands (<= 64, no nesting).
 * @param {object} state
 * @param {object} args
 * @returns {{state:object,undo:object,changes:Array,transient?:true}}
 */
export function batch(state, args) {
  state = ready(state);
  const a = opts(args, ['commands'], [], 'batch');
  if (!Array.isArray(a.commands) || a.commands.length > RACK_LIMITS.maxBatch) fail('limit', `A batch holds at most ${RACK_LIMITS.maxBatch} commands.`);
  let current = state, transient = a.commands.length > 0;
  for (const command of a.commands) {
    if (command?.type === 'batch') fail('bad-command', 'Batches cannot nest.');
    const result = applyCommand(current, command);
    transient = transient && result.transient === true;
    current = result.state;
  }
  const out = { state: current, undo: { type: 'restore', state }, changes: diffRack(state, current) };
  if (transient) out.transient = true;
  return out;
}

/**
 * Replace the whole state with a validated snapshot (what `undo` results carry).
 * @param {object} state
 * @param {object} args state
 * @returns {{state:object,undo:object,changes:Array}}
 */
export function restore(state, args) {
  state = ready(state);
  const a = opts(args, ['state'], [], 'restore');
  return finish(state, a.state);
}

/** Command table; keys equal the `type` strings accepted by applyCommand. */
export const COMMANDS = Object.freeze({
  addDevice, removeDevice, moveDevice, insertIntoChain, connect, disconnect, bypass, collapse, duplicate, rename,
  setParam, group, ungroup, autoConnect, select, setView, flip, setPlugin, addCabinet, removeCabinet, batch, restore
});

/**
 * Apply a `{type, ...args}` command. Pure: returns {state, undo, changes[, transient]}; `undo` is a
 * `restore` command that returns the previous state; `transient` marks session-only changes
 * (selection, view, flip) that history does not record. Throws RackError (state untouched).
 * @param {object} state
 * @param {{type:string}} command
 * @returns {{state:object,undo:object,changes:Array,transient?:true}}
 */
export function applyCommand(state, command) {
  if (!isPlainObject(command) || typeof command.type !== 'string' || !Object.hasOwn(COMMANDS, command.type)) fail('bad-command', 'Unknown command.');
  return COMMANDS[command.type](state, command);
}

// ---------------------------------------------------------------- history

function preserveSession(current, target) {
  const keep = new Set(target.devices.map(d => d.id));
  const selection = current.selection.filter(id => keep.has(id));
  const sides = new Map(current.devices.map(d => [d.id, d.side]));
  const devices = target.devices.map(d => {
    const side = sides.get(d.id);
    if (side === d.side || !sides.has(d.id)) return d;
    const copy = { ...d };
    if (side === undefined) delete copy.side; else copy.side = side;
    return Object.freeze(copy);
  });
  const sameDevices = devices.every((d, i) => d === target.devices[i]);
  if (sameDevices && current.view === target.view && same(selection, target.selection)) return target;
  const out = Object.freeze({ ...target, devices: sameDevices ? target.devices : Object.freeze(devices), view: current.view, selection: Object.freeze(selection) });
  VALIDATED.add(out);
  return out;
}

/**
 * Undo/redo history for a rack: bounded (default and maximum 100 steps), transactions group several
 * commands into one step, `coalesce` merges knob drags, selection/view/flip are not recorded and
 * survive undo. API: state, apply(cmd,{label,coalesce}), begin/end/cancel/transaction(fn),
 * undo()/redo() -> {state,changes,label}|null, canUndo/canRedo, clear().
 */
export class RackHistory extends History {
  /**
   * @param {object} state initial state (validated)
   * @param {{limit?:number}} [options]
   */
  constructor(state, options = {}) {
    const limit = Math.min(options.limit ?? RACK_LIMITS.maxUndo, RACK_LIMITS.maxUndo);
    super(validateRack(state), { apply: applyCommand, diff: diffRack, preserve: preserveSession, limit });
  }
}
