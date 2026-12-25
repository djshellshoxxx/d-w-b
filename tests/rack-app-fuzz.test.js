// Adversarial fuzz of the rack APP layer (I4): command streams through RackModel + mapping routes with an independent
// cable-rule oracle (patchbay, sidechain, multi inputs, cycles), hostile RackSync traffic against a real RackHistory,
// tampered stored records loaded through RackModel, the writer-lock hand-over of two pages opened together, plugin blobs
// over the caps, and hostile rack-state messages to the sync client. Deterministic seeds, no dependencies. The real
// browser counterpart is scripts/rack-fuzz-qa.py. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RackStore, MemoryBackend } from '../src/rack/store.js';
import { RackModel, READ_ONLY_MESSAGE } from '../src/rack/app/rack-model.js';
import { createPluginPersistence } from '../src/rack/app/persist.js';
import { RackSyncHost, channelName, envelope, SYNC_LIMITS } from '../src/rack/app/rack-sync.js';
import { routeCommand, isTransientCommand } from '../src/rack/app/mappings.js';
import { RackSyncClient } from '../src/rack/sync-client.js';
import { createDefaultRack, RackHistory, validateRack, RackError, applyCommand } from '../src/rack/core/rack-state.js';
import { DEVICE_KINDS, RACK_LIMITS, getKind } from '../src/rack/core/device-kinds.js';
import { xorshift, pick, int, randomCommand } from './rack-core-helpers.js';

const PROTOTYPE_KEYS = Object.getOwnPropertyNames(Object.prototype).sort().join(',');
const noPollution = label => {
  assert.equal(Object.getOwnPropertyNames(Object.prototype).sort().join(','), PROTOTYPE_KEYS, `${label}: Object.prototype changed`);
  assert.equal({}.polluted, undefined, `${label}: prototype polluted`);
};

// ------------------------------------------------------------------ an oracle that does not share code with the validator

/** Every rule a stored rack must obey, checked by plain loops over the descriptor table. Returns a list of violations. */
function cableViolations(state) {
  const out = [];
  const byId = new Map(state.devices.map(d => [d.id, d]));
  const port = (ref, dir) => {
    const device = byId.get(ref.device);
    const p = device && DEVICE_KINDS[device.kind].ports.find(x => x.id === ref.port);
    return p && p.dir === dir ? p : null;
  };
  if (state.cables.length > 256) out.push('more than 256 cables');
  const into = new Map();
  const pairs = new Set();
  const ids = new Set();
  for (const cable of state.cables) {
    if (ids.has(cable.id)) out.push(`duplicate cable id ${cable.id}`);
    ids.add(cable.id);
    const from = port(cable.from, 'out'), to = port(cable.to, 'in');
    if (!from) out.push(`${cable.id}: start is not an output`);
    if (!to) out.push(`${cable.id}: end is not an input`);
    if (!from || !to) continue;
    if (cable.from.device === cable.to.device) out.push(`${cable.id}: same device`);
    if (from.type !== to.type) out.push(`${cable.id}: ${from.type} into ${to.type}`);
    if (from.channels === 2 && to.channels === 1) out.push(`${cable.id}: stereo into mono`);
    if (cable.dualMono === true && !(from.channels === 1 && to.channels === 2)) out.push(`${cable.id}: dualMono flag on a non mono->stereo cable`);
    if (from.channels === 1 && to.channels === 2 && from.type === 'audio' && cable.dualMono !== true) out.push(`${cable.id}: mono into stereo without the flag`);
    const key = `${cable.to.device}/${cable.to.port}`;
    into.set(key, (into.get(key) ?? 0) + 1);
    if (into.get(key) > 1 && !to.multi) out.push(`${cable.id}: second cable into ${key}`);
    const pair = `${cable.from.device}/${cable.from.port}>${key}`;
    if (pairs.has(pair)) out.push(`${cable.id}: duplicate of another cable`);
    pairs.add(pair);
  }
  // Loops: Kahn over the port graph. Edges = cables + each non-delay device's internal in->out paths.
  const edges = new Map();
  const add = (a, b) => { if (!edges.has(a)) edges.set(a, new Set()); if (!edges.has(b)) edges.set(b, new Set()); edges.get(a).add(b); };
  for (const device of state.devices) {
    const kind = DEVICE_KINDS[device.kind];
    if (kind.delay) continue;
    for (const [i, o] of kind.paths) add(`${device.id}/${i}`, `${device.id}/${o}`);
  }
  for (const c of state.cables) add(`${c.from.device}/${c.from.port}`, `${c.to.device}/${c.to.port}`);
  const indegree = new Map([...edges.keys()].map(k => [k, 0]));
  for (const targets of edges.values()) for (const t of targets) indegree.set(t, indegree.get(t) + 1);
  const queue = [...indegree].filter(([, n]) => n === 0).map(([k]) => k);
  let seen = 0;
  while (queue.length) {
    const node = queue.pop();
    seen++;
    for (const t of edges.get(node)) { indegree.set(t, indegree.get(t) - 1); if (indegree.get(t) === 0) queue.push(t); }
  }
  if (seen !== edges.size) out.push('the cables form a feedback loop');
  return out;
}

const port = (device, p) => ({ device, port: p });

/** Cable commands aimed at the new stereo patchbay, the sidechain jack and multi inputs (the random generator rarely hits them). */
function patchCommand(r, state) {
  const outs = [], ins = [];
  for (const device of state.devices) {
    for (const p of DEVICE_KINDS[device.kind].ports) {
      if (p.type !== 'audio') continue;
      (p.dir === 'out' ? outs : ins).push(port(device.id, p.id));
    }
  }
  const patchbays = state.devices.filter(d => d.kind === 'patchbay');
  const prefer = list => { const hit = list.filter(x => patchbays.some(d => d.id === x.device) || x.port === 'sidechain'); return hit.length && r() < 0.7 ? pick(r, hit) : pick(r, list); };
  const roll = r();
  if (roll < 0.62) return { type: 'connect', from: prefer(outs), to: prefer(ins), ...(r() < 0.5 ? { replace: true } : {}), ...(r() < 0.15 ? { dualMono: true } : {}) };
  if (roll < 0.74 && state.cables.length) return { type: 'disconnect', id: pick(r, state.cables).id };
  if (roll < 0.82 && patchbays.length < 3) return { type: 'addDevice', kind: 'patchbay', autoConnect: r() < 0.5 };
  if (roll < 0.9 && state.cables.length) return { type: 'insertIntoChain', id: pick(r, state.devices).id, cable: pick(r, state.cables).id };
  if (roll < 0.95) return { type: 'removeDevice', id: pick(r, state.devices).id, closeGap: r() < 0.6 };
  return { type: 'duplicate', id: pick(r, state.devices).id, routing: pick(r, ['inputs', 'outputs', 'both']) };
}

test('cable rules hold after every command of 120 seeded streams (patchbay, sidechain, multi inputs, loops), judged by an independent oracle', () => {
  let applied = 0, rejected = 0, loopsRefused = 0, sidechain = 0, patchbayCables = 0;
  for (let seed = 1; seed <= 120; seed++) {
    const r = xorshift(seed * 7919 + 13);
    let start = createDefaultRack();
    for (const kind of ['patchbay', 'press-compressor', 'contour-eq', 'drift-delay']) start = applyCommand(start, { type: 'addDevice', kind }).state;
    const history = new RackHistory(start);
    for (let step = 0; step < 60; step++) {
      const command = r() < 0.75 ? patchCommand(r, history.state) : randomCommand(r, history.state);
      const before = history.state;
      try { history.apply(command); applied++; } catch (error) {
        assert.ok(error instanceof RackError, `seed ${seed} step ${step}: ${error?.stack}`);
        assert.equal(history.state, before);
        rejected++;
        if (error.code === 'feedback-loop') loopsRefused++;
      }
      const violations = cableViolations(history.state);
      assert.deepEqual(violations, [], `seed ${seed} step ${step} ${JSON.stringify(command)}`);
      validateRack(history.state);
    }
    sidechain += history.state.cables.filter(c => c.to.port === 'sidechain').length;
    patchbayCables += history.state.cables.filter(c => c.from.device.startsWith('patchbay') || c.to.device.startsWith('patchbay')).length;
  }
  assert.ok(applied > 1500 && rejected > 500, `applied ${applied}, rejected ${rejected}`);
  assert.ok(loopsRefused >= 5, `the generator should hit feedback loops: ${loopsRefused}`);
  assert.ok(patchbayCables > 100 && sidechain > 0, `patchbay cables ${patchbayCables}, sidechain ${sidechain}`);
});

test('patchbay: stereo end to end, a loop through any point is refused, legacy dual-mono cables load without the flag, other shapes stay invalid', () => {
  let s = createDefaultRack();
  for (const [kind, id] of [['patchbay', 'pb'], ['press-compressor', 'c2'], ['contour-eq', 'e2'], ['drift-delay', 'd2']]) s = applyCommand(s, { type: 'addDevice', kind, id }).state;
  const connect = (state, from, to, extra = {}) => applyCommand(state, { type: 'connect', from, to, ...extra }).state;
  const refused = (state, from, to, extra, code) => assert.throws(() => connect(state, from, to, extra), error => error instanceof RackError && error.code === code, `${code}: ${JSON.stringify([from, to])}`);
  s = connect(s, port('e2', 'out'), port('pb', 'in-01'));
  s = connect(s, port('pb', 'out-01'), port('c2', 'in'));
  assert.equal(getKind('patchbay').ports.find(p => p.id === 'in-01').channels, 2, 'patchbay jacks are stereo');
  refused(s, port('c2', 'out'), port('e2', 'in'), {}, 'feedback-loop');
  refused(s, port('pb', 'out-01'), port('e2', 'in'), {}, 'feedback-loop');
  s = connect(s, port('c2', 'out'), port('pb', 'in-02'));
  refused(s, port('pb', 'out-02'), port('c2', 'sidechain'), {}, 'feedback-loop');
  refused(s, port('c2', 'out'), port('pb', 'in-01'), {}, 'input-occupied');
  refused(s, port('c2', 'out'), port('pb', 'in-05'), { dualMono: true }, 'dual-mono-invalid');
  refused(s, port('pb', 'out-05'), port('pb', 'in-06'), {}, 'same-device');
  refused(s, port('sequencer', 'midi-out'), port('pb', 'in-05'), {}, 'type-mismatch');
  // One output may feed many inputs (fan out); an input never takes two cables unless the jack is `multi`.
  s = connect(s, port('pb', 'out-02'), port('d2', 'in'));
  assert.equal(s.cables.filter(c => c.from.device === 'pb' && c.from.port === 'out-02').length, 1);
  // A rack saved while the patchbay jacks were mono: a dual-mono flag on a cable that STARTS at the patchbay loads, flag dropped.
  const legacy = JSON.parse(JSON.stringify(s));
  legacy.cables.push({ id: 'legacy1', from: port('pb', 'out-07'), to: port('e2', 'in'), dualMono: true });
  assert.equal(validateRack(legacy).cables.find(c => c.id === 'legacy1').dualMono, undefined);
  // ...but the same flag from any other unit, into the patchbay, or on a cable of another type stays invalid.
  for (const [from, to] of [[port('c2', 'out'), port('d2', 'in')], [port('d2', 'out'), port('pb', 'in-07')], [port('sequencer', 'midi-out'), port('synth', 'midi-in')]]) {
    const bad = JSON.parse(JSON.stringify(s));
    bad.cables.push({ id: 'legacy2', from, to, dualMono: true });
    assert.throws(() => validateRack(bad), RackError, JSON.stringify([from, to]));
  }
});

// ------------------------------------------------------------------ the app layer: model + project routing

test('project-owned knobs never reach rack history, whatever the command stream (routeCommand fuzz)', () => {
  const project = { transport: { bpm: 120 }, master: { gain: 0.7 }, instrument: { waveform: 'sine', attack: 0.01, release: 0.2, cutoff: 8000 },
    tracks: Array.from({ length: 8 }, (_, i) => ({ id: `t${i + 1}`, gain: 0.7, pan: 0, mute: false, solo: false })) };
  let split = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const r = xorshift(seed * 104729);
    let state = createDefaultRack();
    const sent = [];
    for (let step = 0; step < 40; step++) {
      let command = randomCommand(r, state, { transient: true });
      if (r() < 0.35) {
        const knob = pick(r, [['bridge', 'tempo', 40, 240], ['mixer', 'gain3', 0, 1], ['mixer', 'pan2', -1, 1], ['mixer', 'mute1', 0, 1], ['synth', 'cutoff', 0, 1], ['mixer', 'master', 0, 1]]);
        const one = { type: 'setParam', id: knob[0], param: knob[1], value: knob[2] + (knob[3] - knob[2]) * r() };
        command = r() < 0.5 ? one : { type: 'batch', commands: [one, r() < 0.5 ? randomCommand(r, state, { depth: 1 }) : { type: 'bypass', id: 'eq', value: r() < 0.5 }, { ...one, value: knob[2] }] };
      }
      let route;
      assert.doesNotThrow(() => { route = routeCommand(command, state, project); }, `routeCommand threw for ${JSON.stringify(command)}`);
      for (const part of route.project) { split++; sent.push(part); assert.match(part.key, /^rack:/); }
      if (route.rack) {
        // A route never hands the rack a project-owned param.
        const flat = route.rack.type === 'batch' ? route.rack.commands : [route.rack];
        for (const c of flat) if (c?.type === 'setParam') {
          const device = state.devices.find(d => d.id === c.id);
          if (device && ['bridge', 'mixer', 'synth'].includes(device.kind)) assert.equal(routeCommand(c, state, project).project.length, 0, 'a mapped param stayed in the rack part');
        }
        try { state = applyCommand(state, route.rack).state; } catch (error) { assert.ok(error instanceof RackError); }
      }
    }
    const bridge = state.devices.find(d => d.id === 'bridge');
    if (bridge) assert.equal(bridge.params.tempo, 120, `seed ${seed}: the rack's own tempo never moved`);
  }
  assert.ok(split > 300, `${split} project routes exercised`);
  for (const garbage of [null, undefined, 5, 'x', [], {}, { type: 5 }, { type: 'batch' }, { type: 'batch', commands: 'x' }, { type: 'batch', commands: [null, 5, {}] }, { type: 'setParam', id: {}, param: [], value: NaN }]) {
    assert.doesNotThrow(() => routeCommand(garbage, createDefaultRack(), project), JSON.stringify(garbage));
    assert.doesNotThrow(() => isTransientCommand(garbage));
  }
});

const makeStore = (backend = new MemoryBackend(), extra = {}) => new RackStore({ session: 'qa', backend, locks: null, debounceMs: 0, ...extra });

const sessionOnly = state => JSON.stringify({ ...state, view: 'front', selection: [], devices: state.devices.map(({ side, ...rest }) => rest) });

test('a RackModel survives 25 seeded streams: undo-all returns to the start, redo-all to the end, and a reload shows what was saved', async () => {
  for (let seed = 1; seed <= 25; seed++) {
    const r = xorshift(seed * 31337);
    const backend = new MemoryBackend();
    const model = new RackModel({ store: makeStore(backend) });
    await model.load();
    const start = model.state;
    let applied = 0;
    for (let step = 0; step < 40; step++) {
      const command = randomCommand(r, model.state, { transient: false });
      const before = model.state;
      try { model.apply(command); applied++; } catch (error) {
        assert.ok(error instanceof RackError, `seed ${seed}: ${error?.stack}`);
        assert.equal(model.state, before);
      }
    }
    assert.ok(applied > 5);
    const end = model.state;
    while (model.undo());
    assert.equal(sessionOnly(model.state), sessionOnly(start), `seed ${seed}: undo-all`);
    while (model.redo());
    assert.equal(sessionOnly(model.state), sessionOnly(end), `seed ${seed}: redo-all`);
    await model.flush();
    await model.close();
    const reopened = new RackModel({ store: makeStore(backend) });
    await reopened.load();
    assert.equal(sessionOnly(reopened.state), sessionOnly(end), `seed ${seed}: reload shows what was saved`);
    await reopened.close();
  }
});

// ------------------------------------------------------------------ tampered stored state

function huge(n) { return 'x'.repeat(n); }

function nest(depth) { let v = {}; for (let i = 0; i < depth; i++) v = { n: v }; return v; }

test('tampered stored records and legacy layouts never break loading: a valid rack, a warning or a backup, no prototype pollution', async () => {
  const good = (await (async () => { const b = new MemoryBackend(); const m = new RackModel({ store: makeStore(b) }); await m.load(); m.apply({ type: 'bypass', id: 'eq' }); await m.flush(); await m.close(); return b.snapshot().get('rack:qa'); })());
  const entry = json => ({ json, savedAt: new Date().toISOString() });
  const proto = '{"version":1,"cabinets":[],"devices":[],"cables":[],"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}}}';
  const planted = [
    ['a string of 6 MB', huge(6 * 1024 * 1024)],
    ['a number', 7], ['null', null], ['an array', [1, 2, 3]], ['an empty object', {}],
    ['foreign format', { format: 'someone.else', version: 1 }],
    ['future version', { ...good, version: 99 }],
    ['wrong token', { ...good, token: 'not hex' }],
    ['revision NaN-ish', { ...good, revision: 2 ** 40 }],
    ['latest not an entry', { ...good, latest: 'text' }],
    ['latest json of 3 MB', { ...good, latest: entry(huge(3 * 1024 * 1024)) }],
    ['latest json truncated', { ...good, latest: entry(good.latest.json.slice(0, 200)) }],
    ['latest json with __proto__ and constructor keys', { ...good, latest: entry(proto) }],
    ['latest json a depth bomb', { ...good, latest: entry(JSON.stringify(nest(3000))) }],
    ['latest json wrong version', { ...good, latest: entry('{"version":2,"cabinets":[],"devices":[],"cables":[]}') }],
    ['latest json with a cable loop', { ...good, latest: entry(JSON.stringify({ ...JSON.parse(good.latest.json), cables: [{ id: 'a', from: port('eq', 'out'), to: port('comp', 'in') }, { id: 'b', from: port('comp', 'out'), to: port('eq', 'in') }] })) }],
    ['latest json with a plugin state over the cap', { ...good, latest: entry(JSON.stringify({ ...JSON.parse(good.latest.json), devices: JSON.parse(good.latest.json).devices.map(d => (d.id === 'wclap' ? { ...d, plugin: { adapter: 'wclap', pluginId: 'x', version: '1', assetSha256: 'ab'.repeat(32), state: 'QUJD'.repeat(40000) } } : d)) })) }],
    ['previous is garbage, latest fine', { ...good, previous: { json: 5 } }],
    ['both unreadable', { ...good, latest: entry('{'), previous: entry('[') }],
    ['extra keys', { ...good, extra: 1 }]
  ];
  for (const [label, value] of planted) {
    const backend = new MemoryBackend();
    backend.plant('rack:qa', value);
    const model = new RackModel({ store: makeStore(backend) });
    let result;
    await assert.doesNotReject(async () => { result = await model.load(); }, label);
    assert.doesNotThrow(() => validateRack(model.state), label);
    assert.ok(model.state.devices.length >= 1, label);
    assert.doesNotThrow(() => model.apply({ type: 'bypass', id: 'eq' }), `${label}: the loaded rack is editable`);
    await model.flush();
    await model.close();
    noPollution(label);
    assert.ok(result.warnings.length > 0 || result.source === 'saved', `${label}: unreadable data is reported (source ${result.source})`);
  }
  // The legacy Effects layout lives in localStorage: hostile text must not break the boot either.
  for (const text of [huge(200000), '{', '{"version":1,"chain":["a"],"devices":[{"id":"a","kind":"eq","__proto__":{"polluted":1}}]}', JSON.stringify(nest(500)), '[]', 'null', '{"format":"daewaeb.effects","layout":5}']) {
    const model = new RackModel({ store: makeStore(new MemoryBackend(), { legacyStorage: { getItem: () => text } }) });
    await assert.doesNotReject(model.load());
    validateRack(model.state);
    await model.close();
    noPollution('legacy layout');
  }
});

// ------------------------------------------------------------------ two pages opened together: the write lock follows the session

class FakeLocks {
  held = new Set();
  waiting = [];
  request(name, options, callback) {
    if (this.held.has(name)) {
      if (options.ifAvailable) return Promise.resolve(callback(null));
      return new Promise(resolve => this.waiting.push({ name, callback, resolve }));
    }
    this.held.add(name);
    const done = Promise.resolve(callback({ name })).finally(() => { this.held.delete(name); const next = this.waiting.findIndex(w => w.name === name); if (next >= 0) { const [w] = this.waiting.splice(next, 1); w.resolve(this.request(name, {}, w.callback)); } });
    return done;
  }
}

test('writer hand-over: the page that lost the election lets go, the winner takes the lock; a viewer holding it can never edit twice', async () => {
  const backend = new MemoryBackend();
  const locks = new FakeLocks();
  const a = new RackModel({ store: makeStore(backend, { locks }) });
  const b = new RackModel({ store: makeStore(backend, { locks }) });
  await a.load();
  await b.load();
  assert.deepEqual([a.writable, b.writable], [true, false], 'the page that booted first took the lock');
  // The race: session ownership went to b. b waits for the lock, a (the viewer) lets go.
  assert.equal(await b.takeWriter(), false, 'b cannot take it while a holds it');
  a.apply({ type: 'bypass', id: 'eq' });
  await a.releaseWriter();
  assert.equal(a.writable, false);
  assert.throws(() => a.apply({ type: 'bypass', id: 'comp' }), error => error.code === 'read-only' && error.message === READ_ONLY_MESSAGE);
  // A Web Lock is released asynchronously, so the winner retries (the app polls every 150 ms for up to 8 s).
  let took = false;
  for (let i = 0; i < 20 && !took; i++) { took = await b.takeWriter(); if (!took) await new Promise(resolve => setImmediate(resolve)); }
  assert.equal(took, true);
  assert.equal(b.writable, false, 'a lock that was just taken is not writable until the rack was re-read (an edit would be thrown away by the reload)');
  assert.throws(() => b.apply({ type: 'bypass', id: 'comp' }), error => error.code === 'read-only');
  await b.reload();
  assert.equal(b.writable, true);
  assert.equal(b.state.devices.find(d => d.id === 'eq').bypassed, true, 'what the viewer saved before letting go is not lost');
  b.apply({ type: 'bypass', id: 'comp' });
  assert.equal(b.state.devices.find(d => d.id === 'comp').bypassed, true);
  await a.close();
  await b.close();
  assert.equal(await a.takeWriter(), false, 'a closed model never takes the lock');
});

// ------------------------------------------------------------------ plugin state over the caps

const SHA = 'ab'.repeat(32);
const b64 = n => Buffer.alloc(Math.floor(n * 3 / 4), 7).toString('base64');

test('plugin blobs: over the per-plugin cap or over the rack size limit are refused LOUDLY, never stored, and never break the rest', async () => {
  const model = new RackModel({ store: makeStore() });
  await model.load();
  for (const id of ['wclap', 'wam']) model.apply({ type: 'setPlugin', id, plugin: { adapter: id, pluginId: `t.${id}`, version: '1', assetSha256: SHA } });
  const cache = { wclap: b64(RACK_LIMITS.maxPluginState), wam: b64(RACK_LIMITS.maxPluginState) };
  const told = [];
  const attempts = [];
  const persistence = createPluginPersistence({
    getRuntime: () => ({ snapshotPluginStates: () => ({ ...cache }), getAdapter: () => null }),
    getPlugins: () => null,
    getState: () => model.state,
    dispatch: (command, meta) => { attempts.push(command.id); return model.apply(command, meta); },
    canWrite: () => true,
    notify: refusal => told.push(refusal)
  });
  assert.equal(await persistence.persist(), 1, 'the first blob fits, the second would push the rack over 256 KiB');
  const stored = model.state.devices.filter(d => d.plugin?.state);
  assert.equal(stored.length, 1);
  assert.equal(told.length >= 1, true);
  assert.equal(told[0].code, 'too-large');
  assert.match(told[0].message, /256 KiB/);
  assert.ok(JSON.stringify(model.state).length <= RACK_LIMITS.maxBytes);
  // One blob over the per-plugin cap: not even attempted.
  told.length = 0;
  attempts.length = 0;
  cache.wclap = b64(RACK_LIMITS.maxPluginState + 4);
  cache.wam = '';
  assert.equal(await persistence.persist(), 0);
  assert.deepEqual(attempts, [], 'an over-cap blob is not sent to the rack at all');
  assert.equal(told.length, 1);
  assert.equal(told[0].code, 'over-cap');
  assert.match(told[0].message, /128 KB/);
  // A notifier that throws must not break saving.
  const throwing = createPluginPersistence({ getRuntime: () => ({ snapshotPluginStates: () => ({ wclap: b64(RACK_LIMITS.maxPluginState + 8) }), getAdapter: () => null }),
    getPlugins: () => null, getState: () => model.state, dispatch: () => { throw new Error('unused'); }, canWrite: () => true, notify: () => { throw new Error('boom'); } });
  assert.equal(throwing.persistSync(), 0);
  await model.close();
});

// ------------------------------------------------------------------ hostile sync traffic against a real RackHistory

class Bus {
  channels = new Set();
  create(name) {
    const bus = this;
    const channel = { name, onmessage: null, closed: false,
      postMessage(data) { for (const other of bus.channels) if (other !== channel && other.name === name && !other.closed) other.onmessage?.({ data: structuredClone(data) }); },
      close() { channel.closed = true; bus.channels.delete(channel); } };
    this.channels.add(channel);
    return channel;
  }
}

const HOSTILE_VALUES = [null, undefined, 0, -1, 1e999, NaN, '', 'x'.repeat(5000), '__proto__', 'constructor', [], {}, true, 'a b', { type: 'restore', state: {} }, 2 ** 40];

function hostileMessage(r, state, hostId) {
  const sender = r() < 0.1 ? hostId : pick(r, ['evil-1', 'evil-2', 'client-9', 'a'.repeat(70), 'bad sender', `s${int(r, 0, 60)}`]);
  const base = envelope('qa', sender, pick(r, ['rack-hello', 'rack-command', 'rack-command', 'rack-command', 'rack-state', 'rack-result', 'rack-nope']),
    { kind: 'viewer', requestId: `q${int(r, 0, 1e6)}`, revision: r() < 0.5 ? 0 : int(r, -3, 9), command: randomCommand(r, state, { transient: true }) });
  const m = JSON.parse(JSON.stringify(base));
  switch (int(r, 0, 9)) {
    case 0: m.app = pick(r, HOSTILE_VALUES); break;
    case 1: m.proto = pick(r, HOSTILE_VALUES); break;
    case 2: m.v = pick(r, [0, 2, 1.5, '1', null]); break;
    case 3: m.session = pick(r, ['other', '', 5, null]); break;
    case 4: m[pick(r, ['extra', '__proto__x', 'to'])] = pick(r, HOSTILE_VALUES); break;
    case 5: m.command = pick(r, [...HOSTILE_VALUES, { type: 'batch', commands: [{ type: 'batch', commands: [{ type: 'batch', commands: [{ type: 'batch', commands: [] }] }] }] }, { type: 'rename', id: 'eq', name: 'y'.repeat(70000) }]); break;
    case 6: m.requestId = pick(r, HOSTILE_VALUES); break;
    case 7: m.revision = pick(r, HOSTILE_VALUES); break;
    case 8: m.type = pick(r, HOSTILE_VALUES); break;
    default: break;
  }
  return m;
}

test('hostile sync traffic (2000 seeded messages: oversize, bad envelope, forged sender, restore, flood) never corrupts the rack or throws', () => {
  for (let seed = 1; seed <= 4; seed++) {
    const r = xorshift(seed * 65537);
    const bus = new Bus();
    const history = new RackHistory(createDefaultRack());
    let clock = 0;
    let applied = 0;
    const host = new RackSyncHost({
      session: 'qa', getState: () => history.state, isOwner: () => true, createChannel: name => bus.create(name), now: () => clock, id: 'host-1',
      timers: { set: () => 1, clear: () => {} },
      apply: command => { clock += 2; applied++; history.apply(command); return { changed: true }; }
    });
    host.start();
    const attacker = bus.create(channelName('qa'));
    const inbox = [];
    attacker.onmessage = event => inbox.push(event.data);
    for (let i = 0; i < 2000; i++) {
      if (i % 60 === 0) clock += 1100;
      const message = hostileMessage(r, history.state, host.id);
      try { attacker.postMessage(message); } catch { /* a value that cannot be structured-cloned never arrives */ }
      if (i % 25 === 0) validateRack(history.state);
    }
    validateRack(history.state);
    assert.equal(cableViolations(history.state).length, 0);
    noPollution(`seed ${seed}`);
    const stats = host.stats;
    assert.ok(stats.rejected > 300, `rejections counted: ${JSON.stringify(stats)}`);
    assert.ok(stats.peers <= SYNC_LIMITS.senders);
    assert.ok(inbox.every(m => m.sender === host.id), 'only the host answers on the channel');
    assert.ok(inbox.filter(m => m.type === 'rack-result').length <= stats.commands, 'one answer per command at most');
    host.stop();
  }
});

// ------------------------------------------------------------------ hostile state sent to a tool page's sync client

test('the sync client ignores a rack-state nested deeper than the stack instead of throwing out of its handler', () => {
  let handler = null;
  const client = new RackSyncClient({ session: 'qa', createChannel: () => ({ postMessage() {}, close() {}, set onmessage(f) { handler = f; } }), timers: { set: () => 1, clear() {} }, id: 'cl-1' });
  client.start();
  for (const depth of [10, 4000, 20000, 80000]) {
    let deep = {};
    let cur = deep;
    for (let i = 0; i < depth; i++) { cur.n = {}; cur = cur.n; }
    assert.doesNotThrow(() => handler({ data: envelope('qa', 'host-1', 'rack-state', { revision: depth, state: { devices: [], cables: [], deep } }) }), `depth ${depth}`);
  }
  // A good state afterwards is still taken.
  handler({ data: envelope('qa', 'host-1', 'rack-state', { revision: 7, state: createDefaultRack() }) });
  assert.equal(client.revision, 7);
  assert.equal(client.status, 'connected');
});
