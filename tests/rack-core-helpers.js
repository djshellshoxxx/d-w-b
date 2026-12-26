// Shared deterministic helpers for the rack core tests: seeded PRNG and random command generator.
// MIT licence. Not a test file (does not match *.test.js).
import { DEVICE_KINDS } from '../src/rack/core/device-kinds.js';

/** Tiny xorshift32 PRNG: returns a function giving floats in [0, 1). */
export function xorshift(seed) {
  let s = (seed >>> 0) || 0x9e3779b9;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

export const pick = (r, list) => list[Math.floor(r() * list.length)];
export const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));

const KINDS = Object.keys(DEVICE_KINDS);
const GARBAGE = [null, undefined, 0, -1, 1e999, NaN, '', 'x'.repeat(100), '__proto__', 'constructor', [], {}, true, 'a b'];

function randomPort(r, state, dir) {
  const device = pick(r, state.devices);
  if (!device) return { device: 'none', port: 'none' };
  const ports = DEVICE_KINDS[device.kind].ports.filter(p => p.dir === dir);
  return ports.length ? { device: device.id, port: pick(r, ports).id } : { device: device.id, port: 'nope' };
}

function randomPlugin(r, kind) {
  const adapter = DEVICE_KINDS[kind].adapter;
  const plugin = { adapter, pluginId: `vendor.${int(r, 1, 9)}`, version: '1.0.0', assetSha256: 'ab'.repeat(32) };
  if (r() < 0.5) plugin.state = 'QUJD';
  return plugin;
}

/**
 * Build one random command from the current state. Mostly valid, sometimes deliberately invalid
 * (the fuzz tests assert invalid ones throw RackError and leave state untouched).
 * @param {() => number} r PRNG
 * @param {object} state current rack state
 * @param {{transient?:boolean, depth?:number}} [options] transient: allow select/setView/flip
 */
export function randomCommand(r, state, options = {}) {
  const ids = state.devices.map(d => d.id);
  const anyId = () => (ids.length && r() > 0.05 ? pick(r, ids) : pick(r, GARBAGE));
  const cableId = () => (state.cables.length && r() > 0.05 ? pick(r, state.cables).id : 'nocable');
  const types = ['addDevice', 'addDevice', 'removeDevice', 'moveDevice', 'moveDevice', 'insertIntoChain', 'connect', 'connect', 'disconnect', 'bypass',
    'collapse', 'duplicate', 'rename', 'setParam', 'setParam', 'group', 'ungroup', 'autoConnect', 'addCabinet', 'removeCabinet', 'setPlugin', 'garbage'];
  if (options.transient) types.push('select', 'setView', 'flip');
  if ((options.depth ?? 0) === 0) types.push('batch');
  const type = pick(r, types);
  switch (type) {
    case 'addDevice': {
      const cmd = { type, kind: r() > 0.03 ? pick(r, KINDS) : 'bogus' };
      if (r() < 0.5) cmd.autoConnect = true;
      if (r() < 0.3) cmd.cabinet = pick(r, state.cabinets).id;
      if (r() < 0.3) cmd.index = int(r, 0, 8);
      if (r() < 0.2) cmd.name = pick(r, ['Lead', 'Pad 2', ' padded ', 'x'.repeat(65), '']);
      return cmd;
    }
    case 'removeDevice': return { type, id: anyId(), closeGap: r() < 0.5, leaveBlank: r() < 0.2 };
    case 'moveDevice': {
      const cmd = { type, id: anyId() };
      if (r() < 0.8) cmd.cabinet = pick(r, state.cabinets).id;
      if (r() < 0.9) cmd.index = int(r, 0, 9);
      return cmd;
    }
    case 'insertIntoChain': return { type, id: anyId(), cable: cableId() };
    case 'connect': {
      const from = randomPort(r, state, 'out');
      let to = randomPort(r, state, 'in');
      // Bias towards same-type pairs so many connects are legal.
      const fromType = DEVICE_KINDS[state.devices.find(d => d.id === from.device)?.kind]?.ports.find(p => p.id === from.port)?.type;
      for (let tries = 0; r() < 0.9 && tries < 8; tries++) {
        const candidate = randomPort(r, state, 'in');
        const type = DEVICE_KINDS[state.devices.find(d => d.id === candidate.device)?.kind]?.ports.find(p => p.id === candidate.port)?.type;
        if (type === fromType) { to = candidate; break; }
      }
      const cmd = { type, from, to };
      if (r() < 0.4) cmd.dualMono = true;
      if (r() < 0.4) cmd.replace = true;
      return cmd;
    }
    case 'disconnect': {
      if (r() < 0.7) return { type, id: cableId() };
      const p = randomPort(r, state, r() < 0.5 ? 'in' : 'out');
      return { type, device: p.device, port: p.port };
    }
    case 'bypass': return r() < 0.5 ? { type, id: anyId() } : { type, id: anyId(), value: r() < 0.5 };
    case 'collapse': return { type, id: anyId(), group: r() < 0.5 ? undefined : false, ...(r() < 0.5 ? { value: r() < 0.5 } : {}) };
    case 'duplicate': return { type, id: anyId(), routing: pick(r, ['none', 'inputs', 'outputs', 'both', 'weird']) };
    case 'rename': return { type, id: anyId(), name: pick(r, ['Alpha', 'Beta gamma', 'a\u0000b', '', '  ', 'x'.repeat(70), 'Piano ♪']) };
    case 'setParam': {
      const device = state.devices.length ? pick(r, state.devices) : null;
      if (!device) return { type, id: 'none', param: 'x', value: 1 };
      const params = DEVICE_KINDS[device.kind].params;
      const keys = Object.keys(params);
      if (!keys.length || r() < 0.05) return { type, id: device.id, param: pick(r, ['nope', '__proto__', 'constructor']), value: 1 };
      const key = pick(r, keys);
      const def = params[key];
      const value = r() < 0.8 ? def.min + (def.max - def.min) * r() : pick(r, [def.min - 1, def.max + 1, NaN, '3', null]);
      return { type, id: device.id, param: key, value };
    }
    case 'group': return { type, ids: [anyId(), anyId(), ...(r() < 0.3 ? [anyId()] : [])], ...(r() < 0.3 ? { group: pick(r, ['gx', 'g1']) } : {}) };
    case 'ungroup': return r() < 0.5 ? { type, group: pick(r, ['g1', 'g2', 'gx']) } : { type, ids: [anyId()] };
    case 'autoConnect': return { type, id: anyId() };
    case 'addCabinet': return r() < 0.7 ? { type } : { type, id: pick(r, ['extra', 'cab1', 'bad id']) };
    case 'removeCabinet': return { type, id: pick(r, state.cabinets).id };
    case 'setPlugin': {
      const hosts = state.devices.filter(d => DEVICE_KINDS[d.kind].role === 'host');
      if (!hosts.length) return { type, id: anyId(), plugin: null };
      const host = pick(r, hosts);
      return { type, id: host.id, plugin: r() < 0.3 ? null : randomPlugin(r, r() < 0.1 ? 'plugin-wam' : host.kind) };
    }
    case 'select': return { type, ids: r() < 0.9 ? ids.filter(() => r() < 0.3) : ['ghost'] };
    case 'setView': return { type, view: r() < 0.9 ? pick(r, ['front', 'rear']) : 'side' };
    case 'flip': return { type, id: anyId(), side: pick(r, ['front', 'rear', null]) };
    case 'batch': {
      const commands = [];
      for (let i = 0, n = int(r, 0, 4); i < n; i++) commands.push(randomCommand(r, state, { ...options, depth: 1 }));
      return { type, commands };
    }
    default: return pick(r, [{ type: 'nope' }, { type: 'restore', state: { version: 1 } }, null, 'string', { type: 'addDevice' }, JSON.parse('{"type":"rename","id":"x","name":"a","__proto__":{"polluted":1}}')]);
  }
}
