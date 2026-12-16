// Patch graph: cables, connection rules, cycle detection, topological order, chains.
// Pure functions over a rack state ({devices:[{id,kind}], cables:[...]}); no DOM. MIT licence.
import { RACK_LIMITS, ID_PATTERN, getKind, findKindPort, mainPort } from './device-kinds.js';

/** Error thrown for every rejected input or command; `code` is a stable machine-readable slug. */
export class RackError extends Error {
  /**
   * @param {string} code stable slug such as 'invalid-cable', 'limit', 'bad-command'
   * @param {string} message human readable detail
   */
  constructor(code, message) {
    super(message);
    this.name = 'RackError';
    this.code = code;
  }
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 8;
const MAX_NODES = 40000;
const MAX_ARRAY = 4096;

/**
 * True for `{}` literals and null-prototype objects only.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Bounded deep copy of untrusted JSON-like data. Rejects accessors, symbols, non-finite numbers,
 * undefined, functions, class instances, prototype-pollution keys, deep or huge structures.
 * The copy is what validators read, so the input is never mutated nor re-read (no TOCTOU).
 * @param {unknown} value
 * @param {{dropUndefined?:boolean}} [options] dropUndefined skips object properties whose value is
 *   undefined (command option bags); stored state never uses it
 * @returns {unknown}
 */
export function cloneData(value, options = {}) {
  const budget = { nodes: 0, drop: options.dropUndefined === true };
  return cloneNode(value, budget, 0);
}

function cloneNode(value, budget, depth) {
  if (++budget.nodes > MAX_NODES) throw new RackError('too-large', 'Data has too many values.');
  if (depth > MAX_DEPTH) throw new RackError('too-deep', 'Data is nested too deeply.');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.length > RACK_LIMITS.maxBytes) throw new RackError('too-large', 'A string is too long.');
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RackError('invalid-value', 'Numbers must be finite.');
    return value === 0 ? 0 : value;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY) throw new RackError('too-large', 'An array is too long.');
    const out = [];
    for (let i = 0; i < value.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (!desc || !('value' in desc)) throw new RackError('invalid-value', 'Arrays must be dense data arrays.');
      out.push(cloneNode(desc.value, budget, depth + 1));
    }
    return out;
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') throw new RackError('invalid-value', 'Symbol keys are not allowed.');
      if (FORBIDDEN_KEYS.has(key)) throw new RackError('forbidden-key', `Key "${key}" is not allowed.`);
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!('value' in desc) || !desc.enumerable) throw new RackError('invalid-value', 'Accessor or hidden properties are not allowed.');
      if (desc.value === undefined && budget.drop) continue;
      out[key] = cloneNode(desc.value, budget, depth + 1);
    }
    return out;
  }
  throw new RackError('invalid-value', 'Only plain JSON data is allowed.');
}

/**
 * Assert an object has exactly the required keys plus any subset of optional keys.
 * @param {unknown} obj
 * @param {string[]} required
 * @param {string[]} optional
 * @param {string} where label used in messages
 */
export function strictKeys(obj, required, optional, where) {
  if (!isPlainObject(obj)) throw new RackError('invalid-shape', `${where} must be an object.`);
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) throw new RackError('forbidden-key', `Key "${key}" is not allowed in ${where}.`);
    if (!allowed.has(key)) throw new RackError('unknown-key', `${where} has unknown field "${key}".`);
  }
  for (const key of required) if (!Object.hasOwn(obj, key)) throw new RackError('missing-key', `${where} is missing "${key}".`);
}

/**
 * Validate an id string: `[A-Za-z0-9_-]{1,64}` and never a name inherited from Object.prototype
 * (`__proto__`, `constructor`, `toString`, ...) or `prototype`, so ids are safe as plain-object keys.
 * @param {unknown} id
 * @param {string} where label used in messages
 * @returns {string}
 */
export function checkId(id, where) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id) || id in Object.prototype || id === 'prototype') throw new RackError('invalid-id', `${where} id must match [A-Za-z0-9_-]{1,64} and not be a reserved name.`);
  return id;
}

/** Human-readable text for each canConnect/cable rejection reason code. */
export const CABLE_REASONS = Object.freeze({
  'bad-reference': 'Connection endpoint is malformed.',
  'unknown-device': 'Device does not exist.',
  'unknown-port': 'Port does not exist.',
  'same-device': 'A device cannot be patched to itself.',
  'not-output': 'Cables start at an output.',
  'not-input': 'Cables end at an input.',
  'type-mismatch': 'Signal types differ.',
  'stereo-to-mono': 'A stereo output cannot feed a mono input.',
  'dual-mono-required': 'Mono into stereo needs the dual-mono flag.',
  'dual-mono-invalid': 'Dual-mono only applies to mono into stereo.',
  duplicate: 'These ports are already connected.',
  'input-occupied': 'The input already has a cable.',
  'cable-limit': 'Cable limit reached.',
  'feedback-loop': 'That would create an audio feedback loop.'
});

const refKey = (device, port) => `${device}\u0000${port}`;

const isRef = ref => ref !== null && typeof ref === 'object' && typeof ref.device === 'string' && typeof ref.port === 'string';

const deviceIndex = state => new Map(state.devices.map(device => [device.id, device]));

/**
 * Port descriptor for a reference.
 * @param {{devices:Array}} state
 * @param {{device:string, port:string}} ref
 * @returns {object|null} descriptor copy with `device` id added, or null
 */
export function portOf(state, ref) {
  if (!isRef(ref)) return null;
  const device = state.devices.find(d => d.id === ref.device);
  const port = device && findKindPort(device.kind, ref.port);
  return port ? { ...port, device: device.id } : null;
}

/**
 * Cables ending at a device (optionally one port).
 * @param {{cables:Array}} state
 * @param {string} deviceId
 * @param {string} [portId]
 * @returns {Array}
 */
export function cablesInto(state, deviceId, portId) {
  return state.cables.filter(c => c.to.device === deviceId && (portId === undefined || c.to.port === portId));
}

/**
 * Cables starting at a device (optionally one port).
 * @param {{cables:Array}} state
 * @param {string} deviceId
 * @param {string} [portId]
 * @returns {Array}
 */
export function cablesFrom(state, deviceId, portId) {
  return state.cables.filter(c => c.from.device === deviceId && (portId === undefined || c.from.port === portId));
}

/**
 * Port-level reason a cable between two port descriptors is illegal, or null.
 * @param {object} from output port descriptor
 * @param {object} to input port descriptor
 * @param {boolean} dualMono explicit mono-into-stereo flag
 * @returns {string|null}
 */
export function checkPorts(from, to, dualMono) {
  if (from.dir !== 'out') return 'not-output';
  if (to.dir !== 'in') return 'not-input';
  if (from.type !== to.type) return 'type-mismatch';
  if (from.channels === 2 && to.channels === 1) return 'stereo-to-mono';
  const mono2stereo = from.channels === 1 && to.channels === 2;
  if (mono2stereo && !dualMono) return 'dual-mono-required';
  if (!mono2stereo && dualMono) return 'dual-mono-invalid';
  return null;
}

/**
 * Port-level signal graph: nodes are "device\0port"; edges are cables plus each device's internal
 * input->output paths. A delay-flagged device's internal paths are omitted (its delay line makes
 * a loop through it legal).
 * @param {Array<{id:string,kind:string}>} devices
 * @param {Array} cables
 * @returns {Map<string,string[]>}
 */
export function buildPortGraph(devices, cables) {
  const graph = new Map();
  const edge = (a, b) => {
    if (!graph.has(a)) graph.set(a, []);
    if (!graph.has(b)) graph.set(b, []);
    graph.get(a).push(b);
  };
  for (const device of devices) {
    const kind = getKind(device.kind);
    if (!kind || kind.delay) continue;
    for (const [i, o] of kind.paths) edge(refKey(device.id, i), refKey(device.id, o));
  }
  for (const cable of cables) edge(refKey(cable.from.device, cable.from.port), refKey(cable.to.device, cable.to.port));
  return graph;
}

function reachable(graph, start, target) {
  const seen = new Set([start]);
  const stack = [start];
  while (stack.length) {
    const node = stack.pop();
    if (node === target) return true;
    for (const next of graph.get(node) ?? []) if (!seen.has(next)) { seen.add(next); stack.push(next); }
  }
  return false;
}

/**
 * Would adding from->to close a signal loop (not passing through a delay device)?
 * @param {{devices:Array,cables:Array}} state
 * @param {{device:string,port:string}} from
 * @param {{device:string,port:string}} to
 * @param {string[]} [ignoreCableIds] cables treated as already removed
 * @returns {boolean}
 */
export function wouldCreateCycle(state, from, to, ignoreCableIds = []) {
  const ignored = new Set(ignoreCableIds);
  const graph = buildPortGraph(state.devices, state.cables.filter(c => !ignored.has(c.id)));
  return reachable(graph, refKey(to.device, to.port), refKey(from.device, from.port));
}

/**
 * Strongly connected loops in the signal graph (excluding legal loops through delay devices).
 * Each entry lists the device ids of one loop, in rack device order. Empty when valid.
 * @param {{devices:Array,cables:Array}} state
 * @returns {string[][]}
 */
export function findCycles(state) {
  const graph = buildPortGraph(state.devices, state.cables);
  const index = new Map(), low = new Map(), onStack = new Set(), stack = [], loops = [];
  let counter = 0;
  const visit = root => {
    const work = [[root, 0]];
    index.set(root, counter); low.set(root, counter); counter++;
    stack.push(root); onStack.add(root);
    while (work.length) {
      const frame = work[work.length - 1];
      const [node, i] = frame;
      const next = graph.get(node);
      if (i < next.length) {
        frame[1]++;
        const w = next[i];
        if (!index.has(w)) {
          index.set(w, counter); low.set(w, counter); counter++;
          stack.push(w); onStack.add(w);
          work.push([w, 0]);
        } else if (onStack.has(w)) low.set(node, Math.min(low.get(node), index.get(w)));
      } else {
        work.pop();
        if (work.length) { const parent = work[work.length - 1][0]; low.set(parent, Math.min(low.get(parent), low.get(node))); }
        if (low.get(node) === index.get(node)) {
          const component = [];
          let w;
          do { w = stack.pop(); onStack.delete(w); component.push(w); } while (w !== node);
          if (component.length > 1 || graph.get(node).includes(node)) loops.push(component);
        }
      }
    }
  };
  for (const node of graph.keys()) if (!index.has(node)) visit(node);
  const order = new Map(state.devices.map((d, i) => [d.id, i]));
  return loops
    .map(component => [...new Set(component.map(n => n.split('\u0000')[0]))].sort((a, b) => order.get(a) - order.get(b)))
    .sort((a, b) => order.get(a[0]) - order.get(b[0]));
}

/**
 * Check whether a cable may be added.
 * @param {{devices:Array,cables:Array}} state
 * @param {{device:string,port:string}} from output endpoint
 * @param {{device:string,port:string}} to input endpoint
 * @param {{dualMono?:boolean|'auto', replace?:boolean}} [opts] dualMono = explicit mono->stereo flag ('auto' derives it);
 *   replace = an occupied single-cable input is allowed (its cable is swapped out)
 * @returns {{ok:boolean, reason:string|null, message:string, dualMono:boolean, replaces:string[]}}
 */
export function canConnect(state, from, to, opts = {}) {
  const fail = reason => ({ ok: false, reason, message: CABLE_REASONS[reason], dualMono: false, replaces: [] });
  if (!isRef(from) || !isRef(to)) return fail('bad-reference');
  const devices = deviceIndex(state);
  const fd = devices.get(from.device), td = devices.get(to.device);
  if (!fd || !td) return fail('unknown-device');
  const fp = findKindPort(fd.kind, from.port), tp = findKindPort(td.kind, to.port);
  if (!fp || !tp) return fail('unknown-port');
  if (fd.id === td.id) return fail('same-device');
  const dualMono = opts.dualMono === 'auto' ? fp.channels === 1 && tp.channels === 2 : opts.dualMono === true;
  const reason = checkPorts(fp, tp, dualMono);
  if (reason) return fail(reason);
  if (state.cables.some(c => c.from.device === from.device && c.from.port === from.port && c.to.device === to.device && c.to.port === to.port)) return fail('duplicate');
  const into = cablesInto(state, to.device, to.port).map(c => c.id);
  if (into.length && !tp.multi && opts.replace !== true) return fail('input-occupied');
  const replaces = tp.multi ? [] : into;
  if (state.cables.length - replaces.length >= RACK_LIMITS.maxCables) return fail('cable-limit');
  if (wouldCreateCycle(state, from, to, replaces)) return fail('feedback-loop');
  return { ok: true, reason: null, message: '', dualMono: fp.channels === 1 && tp.channels === 2, replaces };
}

/** Kinds whose output jacks were mono in racks saved before the patchbay became stereo. */
const LEGACY_MONO_SOURCES = new Set(['patchbay']);

/**
 * Validate and normalise a raw cable list against the devices. Throws RackError.
 * @param {Map<string,{id:string,kind:string}>} devices
 * @param {unknown} raw
 * @returns {Array} normalised cables {id, from, to, dualMono?}
 */
export function normalizeCables(devices, raw) {
  if (!Array.isArray(raw)) throw new RackError('invalid-shape', 'cables must be an array.');
  if (raw.length > RACK_LIMITS.maxCables) throw new RackError('limit', `At most ${RACK_LIMITS.maxCables} cables.`);
  const ids = new Set(), pairs = new Set(), used = new Set(), cables = [];
  for (const item of raw) {
    strictKeys(item, ['id', 'from', 'to'], ['dualMono'], 'cable');
    checkId(item.id, 'cable');
    if (ids.has(item.id)) throw new RackError('duplicate-id', `Duplicate cable id "${item.id}".`);
    ids.add(item.id);
    const ends = [item.from, item.to].map(ref => {
      strictKeys(ref, ['device', 'port'], [], 'cable endpoint');
      checkId(ref.device, 'device'); checkId(ref.port, 'port');
      const device = devices.get(ref.device);
      if (!device) throw new RackError('invalid-cable', `Cable ${item.id} references unknown device "${ref.device}".`);
      const port = findKindPort(device.kind, ref.port);
      if (!port) throw new RackError('invalid-cable', `Cable ${item.id} references unknown port "${ref.device}.${ref.port}".`);
      return { ref: { device: ref.device, port: ref.port }, port };
    });
    if (item.dualMono !== undefined && item.dualMono !== true) throw new RackError('invalid-cable', 'dualMono must be true when present.');
    if (ends[0].ref.device === ends[1].ref.device) throw new RackError('invalid-cable', `Cable ${item.id} connects a device to itself.`);
    let dualMono = item.dualMono === true;
    let reason = checkPorts(ends[0].port, ends[1].port, dualMono);
    // Racks saved while the patchbay jacks were mono: such a cable ran from a mono jack (with the dual-mono flag
    // when it fed a stereo input). The jacks are stereo now, so the flag is dropped and the cable is kept.
    if (reason && LEGACY_MONO_SOURCES.has(devices.get(item.from.device).kind) && (reason === 'dual-mono-invalid' || reason === 'stereo-to-mono')) {
      reason = null;
      dualMono = false;
    }
    if (reason) throw new RackError('invalid-cable', `Cable ${item.id}: ${CABLE_REASONS[reason]}`);
    const pair = `${refKey(ends[0].ref.device, ends[0].ref.port)}>${refKey(ends[1].ref.device, ends[1].ref.port)}`;
    if (pairs.has(pair)) throw new RackError('invalid-cable', `Cable ${item.id} duplicates another cable.`);
    pairs.add(pair);
    const target = refKey(ends[1].ref.device, ends[1].ref.port);
    if (used.has(target) && !ends[1].port.multi) throw new RackError('invalid-cable', `Input ${ends[1].ref.device}.${ends[1].ref.port} has more than one cable.`);
    used.add(target);
    const cable = { id: item.id, from: ends[0].ref, to: ends[1].ref };
    if (dualMono) cable.dualMono = true;
    cables.push(cable);
  }
  const loops = findCycles({ devices: [...devices.values()], cables });
  if (loops.length) throw new RackError('feedback-loop', `Cables form a feedback loop through ${loops[0].join(', ')}.`);
  return cables;
}

/**
 * Stable topological device order (sources first). Ties follow rack device order. Devices that
 * only form a loop at device level (aux send/return through a mixer) are broken at the
 * least-constrained device, deterministically.
 * @param {{devices:Array,cables:Array}} state
 * @returns {string[]}
 */
export function topoOrder(state) {
  const ids = state.devices.map(d => d.id);
  const pos = new Map(ids.map((id, i) => [id, i]));
  const incoming = new Map(ids.map(id => [id, new Set()]));
  const outgoing = new Map(ids.map(id => [id, new Set()]));
  for (const c of state.cables) {
    if (!pos.has(c.from.device) || !pos.has(c.to.device) || c.from.device === c.to.device) continue;
    incoming.get(c.to.device).add(c.from.device);
    outgoing.get(c.from.device).add(c.to.device);
  }
  const placed = new Set(), order = [];
  while (order.length < ids.length) {
    let pick = null, best = Infinity;
    for (const id of ids) {
      if (placed.has(id)) continue;
      let pending = 0;
      for (const up of incoming.get(id)) if (!placed.has(up)) pending++;
      if (pending < best) { best = pending; pick = id; if (pending === 0) break; }
    }
    placed.add(pick); order.push(pick);
  }
  return order;
}

const INLINE_ROLES = new Set(['effect', 'host', 'utility']);

/**
 * Linear audio chain around a device: walks the main audio path upstream and downstream while the
 * link is a single cable between in-line processors (effects, hosts, utilities). The nearest
 * non-in-line source (e.g. mixer) and sink (e.g. monitor) are included as end caps.
 * @param {{devices:Array,cables:Array}} state
 * @param {string} deviceId
 * @returns {string[]} device ids, upstream first; [] if the device is unknown
 */
export function chainOf(state, deviceId) {
  const devices = deviceIndex(state);
  const start = devices.get(deviceId);
  if (!start) return [];
  const seen = new Set([deviceId]);
  const chain = [deviceId];
  const inline = device => INLINE_ROLES.has(getKind(device.kind)?.role) && mainPort(device.kind, 'in') && mainPort(device.kind, 'out');
  const walk = (from, dir) => {
    let cur = from;
    while (inline(cur) || cur === start) {
      const port = mainPort(cur.kind, dir);
      if (!port) break;
      const cables = dir === 'in' ? cablesInto(state, cur.id, port.id) : cablesFrom(state, cur.id, port.id);
      if (cables.length !== 1) break;
      const nextId = dir === 'in' ? cables[0].from.device : cables[0].to.device;
      if (seen.has(nextId)) break;
      const next = devices.get(nextId);
      seen.add(nextId);
      if (dir === 'in') chain.unshift(nextId); else chain.push(nextId);
      cur = next;
    }
  };
  walk(start, 'in');
  walk(start, 'out');
  return chain;
}
