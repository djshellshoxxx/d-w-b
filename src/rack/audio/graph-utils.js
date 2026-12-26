// Rack-state boundary for the audio runtime: a defensive normaliser plus
// minimal fallbacks for the patch-graph queries (cablesInto/cablesFrom/topoOrder)
// so the runtime works standalone and is testable without the UI core. When the
// real core modules exist, runtime.js prefers them (see core-deps.js). MIT.
import { MAX_CABLES, MAX_DEVICES, dict, isForbiddenKey, isSafeId } from './util.js';

const MAX_PARAMS_PER_DEVICE = 256;
const MAX_STRING = 64;

function fail(message) {
  throw new TypeError(message);
}

function plain(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object.`);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) fail(`${label} must be a plain object.`);
  return value;
}

function text(value, label) {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_STRING) fail(`${label} must be a short string.`);
  return value;
}

function paramValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && value.length <= MAX_STRING) return value;
  return undefined;
}

function normaliseDevice(raw, index) {
  plain(raw, `devices[${index}]`);
  if (!isSafeId(raw.id)) fail(`devices[${index}].id is not a valid id.`);
  const kind = text(raw.kind, `devices[${index}].kind`);
  if (isForbiddenKey(kind)) fail(`devices[${index}].kind is not allowed.`);
  const params = dict();
  if (raw.params !== undefined) {
    plain(raw.params, `devices[${index}].params`);
    const keys = Object.keys(raw.params);
    if (keys.length > MAX_PARAMS_PER_DEVICE) fail(`devices[${index}].params has too many entries.`);
    for (const key of keys) {
      if (isForbiddenKey(key) || key.length > MAX_STRING) continue;
      const value = paramValue(raw.params[key]);
      if (value !== undefined) params[key] = value;
    }
  }
  let plugin = null;
  if (raw.plugin !== undefined && raw.plugin !== null) {
    plain(raw.plugin, `devices[${index}].plugin`);
    plugin = {
      adapter: typeof raw.plugin.adapter === 'string' ? raw.plugin.adapter.slice(0, MAX_STRING) : '',
      pluginId: typeof raw.plugin.pluginId === 'string' ? raw.plugin.pluginId.slice(0, 128) : '',
      version: typeof raw.plugin.version === 'string' ? raw.plugin.version.slice(0, MAX_STRING) : '',
      assetSha256: typeof raw.plugin.assetSha256 === 'string' ? raw.plugin.assetSha256.slice(0, 64) : '',
      state: typeof raw.plugin.state === 'string' ? raw.plugin.state : '',
    };
  }
  return { id: raw.id, kind, bypassed: raw.bypassed === true, params, plugin };
}

function normaliseEndpoint(raw, label) {
  plain(raw, label);
  if (!isSafeId(raw.device)) fail(`${label}.device is not a valid id.`);
  text(raw.port, `${label}.port`);
  if (isForbiddenKey(raw.port)) fail(`${label}.port is not allowed.`);
  return { device: raw.device, port: raw.port };
}

/**
 * Validate and copy the parts of a rack state the audio runtime consumes.
 * Never mutates the input and never reads inherited properties.
 * @param {unknown} state rack state v1 (devices + cables are used)
 * @returns {{devices: Array<{id:string,kind:string,bypassed:boolean,params:object,plugin:object|null}>,
 *   cables: Array<{id:string,from:{device:string,port:string},to:{device:string,port:string}}>}}
 * @throws {TypeError} on any violation (bounds, ids, dangling endpoints, duplicates)
 */
export function normaliseRackState(state) {
  plain(state, 'rack state');
  if (!Array.isArray(state.devices) || state.devices.length > MAX_DEVICES) fail(`devices must be an array of at most ${MAX_DEVICES}.`);
  const cablesIn = state.cables === undefined ? [] : state.cables;
  if (!Array.isArray(cablesIn) || cablesIn.length > MAX_CABLES) fail(`cables must be an array of at most ${MAX_CABLES}.`);
  const devices = state.devices.map(normaliseDevice);
  const ids = new Set();
  for (const device of devices) {
    if (ids.has(device.id)) fail(`duplicate device id "${device.id}".`);
    ids.add(device.id);
  }
  const cableIds = new Set();
  const cables = cablesIn.map((raw, index) => {
    plain(raw, `cables[${index}]`);
    if (!isSafeId(raw.id)) fail(`cables[${index}].id is not a valid id.`);
    if (cableIds.has(raw.id)) fail(`duplicate cable id "${raw.id}".`);
    cableIds.add(raw.id);
    const from = normaliseEndpoint(raw.from, `cables[${index}].from`);
    const to = normaliseEndpoint(raw.to, `cables[${index}].to`);
    if (!ids.has(from.device) || !ids.has(to.device)) fail(`cables[${index}] references a missing device.`);
    return { id: raw.id, from, to };
  });
  return { devices, cables };
}

/** Cables arriving at (deviceId, portId). Fallback for patch-graph.cablesInto. */
export function cablesInto(state, deviceId, portId) {
  return state.cables.filter(c => c.to.device === deviceId && (portId === undefined || c.to.port === portId));
}

/** Cables leaving (deviceId, portId). Fallback for patch-graph.cablesFrom. */
export function cablesFrom(state, deviceId, portId) {
  return state.cables.filter(c => c.from.device === deviceId && (portId === undefined || c.from.port === portId));
}

/**
 * Topological device order (sources first). Cables leaving a device listed in
 * `delayDevices` are ignored for ordering, mirroring "no loops except through a
 * delay". Throws on a remaining cycle.
 * @param {{devices:Array<{id:string}>,cables:Array}} state
 * @param {Set<string>} [delayDevices]
 * @returns {string[]}
 */
export function topoOrder(state, delayDevices = new Set()) {
  const indegree = new Map(state.devices.map(d => [d.id, 0]));
  const edges = new Map(state.devices.map(d => [d.id, []]));
  for (const cable of state.cables) {
    if (delayDevices.has(cable.from.device) || cable.from.device === cable.to.device && delayDevices.has(cable.to.device)) continue;
    edges.get(cable.from.device).push(cable.to.device);
    indegree.set(cable.to.device, indegree.get(cable.to.device) + 1);
  }
  const ready = state.devices.filter(d => indegree.get(d.id) === 0).map(d => d.id);
  const order = [];
  while (ready.length) {
    const id = ready.shift();
    order.push(id);
    for (const next of edges.get(id)) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) ready.push(next);
    }
  }
  if (order.length !== state.devices.length) fail('The patch contains a feedback loop that does not pass through a delay.');
  return order;
}
