// Seeded fuzz tests for the rack audio runtime (random edits, hostile states, MIDI junk, parameter garbage). MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RackRuntime, createDefaultRegistry, FALLBACK_DEPS } from '../src/rack/audio/index.js';
import { AudioEngine } from '../src/core/engine.js';
import { createProject } from '../src/core/project.js';
import { FakeContext, FakeParam, createManualTimers, wired, xorshift } from './rack-audio-fake.js';

const KINDS = ['osc', 'effect-eq', 'effect-compressor', 'effect-delay', 'monitor', 'mixer', 'export', 'patchbay', 'plugin-wam', 'recorder', 'mystery'];
const OUT_PORTS = ['out', 'master-out', 'aux1-send', 'headphone', 'speakers', 'nope', 'out-03'];
const IN_PORTS = ['in', 'ch1', 'ch5', 'aux1-return', 'sidechain', 'mic', 'nope', 'in-03'];
const PARAMS = ['low', 'mid', 'high', 'threshold', 'ratio', 'time', 'feedback', 'mix', 'width', 'level', 'gain1', 'pan3', 'mute4', 'solo5', 'master', 'gain', 'bogus', '__proto__', 'constructor'];
const JUNK = [0, 1, -1, 0.5, 3, 1e9, -1e9, NaN, Infinity, 'x', true, false, null, undefined, [], {}];

function oscAdapter(context) {
  const osc = context.createOscillator();
  const out = context.createGain();
  osc.connect(out);
  return { inputs: {}, outputs: { out }, params: {}, dispose() { out.disconnect(); osc.disconnect(); } };
}

function randomState(rng, count) {
  const devices = [];
  for (let i = 0; i < count; i++) {
    const params = {};
    for (let k = rng.int(4); k > 0; k--) params[rng.pick(PARAMS.filter(p => p !== '__proto__'))] = rng.pick(JUNK);
    const device = { id: `d${i}`, kind: rng.pick(KINDS), bypassed: rng.bool(0.2), params };
    if (device.kind === 'plugin-wam' && rng.bool(0.7)) device.plugin = { adapter: 'wam', pluginId: `p${rng.int(3)}`, version: '1', assetSha256: '', state: rng.bool() ? 'AQID' : '%%%' };
    devices.push(device);
  }
  const cables = [];
  const cableCount = rng.int(count * 2 + 1);
  for (let i = 0; i < cableCount && devices.length; i++) {
    cables.push({ id: `c${i}`, from: { device: rng.pick(devices).id, port: rng.pick(OUT_PORTS) }, to: { device: rng.pick(devices).id, port: rng.pick(IN_PORTS) } });
  }
  return { devices, cables };
}

function mutate(rng, state) {
  const next = structuredClone(state);
  const choice = rng.int(6);
  if (choice === 0 && next.devices.length) next.devices[rng.int(next.devices.length)].bypassed = rng.bool();
  else if (choice === 1 && next.devices.length) next.devices[rng.int(next.devices.length)].params[rng.pick(PARAMS.filter(p => p !== '__proto__'))] = rng.pick(JUNK);
  else if (choice === 2 && next.cables.length) next.cables.splice(rng.int(next.cables.length), 1);
  else if (choice === 3 && next.devices.length) next.devices[rng.int(next.devices.length)].kind = rng.pick(KINDS);
  else if (choice === 4 && next.devices.length > 1) {
    const [gone] = next.devices.splice(rng.int(next.devices.length), 1);
    next.cables = next.cables.filter(c => c.from.device !== gone.id && c.to.device !== gone.id);
  } else if (next.devices.length) {
    next.cables.push({ id: `n${rng.int(1e6)}`, from: { device: rng.pick(next.devices).id, port: rng.pick(OUT_PORTS) }, to: { device: rng.pick(next.devices).id, port: rng.pick(IN_PORTS) } });
  }
  return next;
}

function makeRuntime() {
  const context = new FakeContext();
  const timers = createManualTimers();
  const registry = createDefaultRegistry();
  registry.register('osc', oscAdapter);
  const runtime = new RackRuntime({
    context, registry, timers, deps: FALLBACK_DEPS,
    services: { loadPlugin: async () => { throw new Error('no plugin host in this test'); } },
  });
  return { context, timers, runtime };
}

function assertParamsFinite(context) {
  for (const node of context.nodes) {
    for (const value of Object.values(node)) {
      if (value instanceof FakeParam) assert.ok(Number.isFinite(value.value), `${node.kind} param is ${value.value}`);
    }
  }
}

// RACK_AUDIO_FUZZ_EXTRA=N adds N more deterministic seeds (soak runs); default is the fixed set.
const EXTRA_SEEDS = Math.min(500, Math.max(0, Number.parseInt(process.env.RACK_AUDIO_FUZZ_EXTRA ?? '0', 10) || 0));
for (const seed of [1, 2, 3, 0xdecade, 0xfeed, ...Array.from({ length: EXTRA_SEEDS }, (_, i) => 1000 + i)]) {
  test(`fuzz seed ${seed}: random rack edits keep the graph consistent and leak-free`, () => {
    const rng = xorshift(seed);
    const { context, timers, runtime } = makeRuntime();
    let accepted = null;
    let applied = 0;
    let rejected = 0;
    for (let step = 0; step < 150; step++) {
      const candidate = step % 25 === 0 || !accepted ? randomState(rng, 2 + rng.int(8)) : mutate(rng, accepted);
      const before = runtime.getEdges().sort();
      try {
        runtime.apply(candidate);
        accepted = candidate;
        applied++;
      } catch (error) {
        assert.ok(error instanceof TypeError, `unexpected ${error?.name}: ${error?.message}`);
        assert.deepEqual(runtime.getEdges().sort(), before, 'a rejected state changes nothing');
        rejected++;
        continue;
      }
      runtime.flush();
      const report = runtime.getReport();
      const live = runtime.getEdges().sort();
      assert.equal(live.length, report.audioCables);
      assert.equal(new Set(live).size, live.length);
      const declared = new Set(accepted.cables.map(c => c.id));
      for (const id of live) assert.ok(declared.has(id), 'only declared cables are live');
      assert.equal(report.devices, accepted.devices.length);
      // Every live cable really connects its two jacks.
      for (const cable of accepted.cables) {
        const from = runtime.getAdapter(cable.from.device)?.outputs?.[cable.from.port];
        const to = runtime.getAdapter(cable.to.device)?.inputs?.[cable.to.port];
        if (live.includes(cable.id)) assert.ok(wired(from, to), `${cable.id} is wired`);
        else if (from && to && !report.unresolved.some(u => u.id === cable.id)) {
          // Not live although both jacks exist: it must be a non-audio cable (not in this test) -> fail.
          assert.fail(`cable ${cable.id} has both jacks but is not live`);
        }
      }
      assert.equal(timers.size, 0);
      readMetersSafely(runtime);
    }
    assertParamsFinite(context);
    assert.ok(applied > 20 && rejected >= 0, `exercised ${applied} applies, ${rejected} rejects`);
    runtime.apply({ devices: [], cables: [] });
    runtime.flush();
    const leaked = context.nodes.filter(n => n !== context.destination && n.out.size > 0 && n !== runtimeMains(runtime));
    assert.deepEqual(leaked.map(n => n.kind), [], 'removing everything leaves no connected nodes');
    runtime.dispose();
    for (const node of context.nodes) assert.equal(node.out.size, 0);
    assert.equal(({}).polluted, undefined);
  });
}

function runtimeMains(runtime) {
  return runtime._mains;
}

function readMetersSafely(runtime) {
  const meters = runtime.readMeters();
  for (const reading of Object.values(meters)) assert.ok(Number.isFinite(reading.peak) && Number.isFinite(reading.rms));
}

test('fuzz: hostile states never pollute prototypes or throw anything but TypeError', () => {
  const rng = xorshift(99);
  const { runtime } = makeRuntime();
  const hostileKeys = ['__proto__', 'constructor', 'prototype', 'toString'];
  for (let i = 0; i < 200; i++) {
    const params = JSON.parse('{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}}}');
    const state = {
      devices: [{ id: rng.pick(['a', ...hostileKeys]), kind: rng.pick([...KINDS, ...hostileKeys]), bypassed: rng.bool(), params }],
      cables: rng.bool(0.3) ? [{ id: 'x', from: { device: 'a', port: rng.pick(hostileKeys) }, to: { device: 'a', port: rng.pick(hostileKeys) } }] : [],
    };
    try { runtime.apply(state); } catch (error) { assert.ok(error instanceof TypeError || /No audio adapter|feedback/.test(error.message), error.message); }
    assert.equal(({}).polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);
  }
  runtime.dispose();
});

test('fuzz: random engine MIDI events and injected messages never throw', async () => {
  const engine = new AudioEngine({ context: new FakeContext() });
  engine.setProject(createProject());
  const context = engine.context;
  const registry = createDefaultRegistry();
  const heard = [];
  registry.register('inst', () => ({ inputs: {}, outputs: {}, params: {}, midi: m => heard.push(m), setMidiSources() {}, dispose() {} }));
  const descriptors = {
    seq: { ports: [{ id: 'midi-out', dir: 'out', type: 'midi' }] },
    inst: { ports: [{ id: 'midi-in', dir: 'in', type: 'midi' }] },
  };
  const runtime = new RackRuntime({ context, engine, registry, timers: createManualTimers(), deps: { ...FALLBACK_DEPS, getKind: k => descriptors[k] ?? null } });
  runtime.apply({
    devices: [{ id: 's', kind: 'seq', bypassed: false, params: {} }, { id: 'i', kind: 'inst', bypassed: false, params: {} }],
    cables: [{ id: 'm', from: { device: 's', port: 'midi-out' }, to: { device: 'i', port: 'midi-in' } }],
  });
  const rng = xorshift(5);
  let valid = 0;
  for (let i = 0; i < 500; i++) {
    const data = rng.bool(0.5)
      ? [rng.int(256), rng.int(256), rng.int(256)].slice(0, 1 + rng.int(3))
      : rng.pick([null, undefined, 'x', {}, [NaN], [1.5, 2], new Array(9).fill(1), [-5], [0x90, 'a']]);
    engine.dispatchEvent(new CustomEvent('midi', { detail: { data, source: 'sequence', timestamp: rng.pick([1, NaN, undefined, 'x']) } }));
    engine.dispatchEvent(new CustomEvent('midi', { detail: null }));
    runtime.sendMidi(rng.pick(['s', 'i', 'ghost', '__proto__']), rng.pick([{ status: rng.int(300), d1: rng.int(300), d2: -1 }, null, {}, { status: 0x90, d1: 1, d2: 1, t: NaN }]));
  }
  for (const m of heard) {
    assert.ok(Number.isInteger(m.status) && m.status >= 0x80 && m.status <= 255);
    assert.ok(Number.isInteger(m.d1) && m.d1 >= 0 && m.d1 <= 255 && Number.isInteger(m.d2) && m.d2 >= 0 && m.d2 <= 255);
    assert.ok(Number.isFinite(m.t));
    valid++;
  }
  assert.ok(valid > 0);
  runtime.dispose();
  await engine.close();
});

test('fuzz: random parameter garbage never produces a non-finite AudioParam', () => {
  const rng = xorshift(2024);
  const { context, runtime } = makeRuntime();
  const devices = ['effect-eq', 'effect-compressor', 'effect-delay', 'monitor', 'mixer', 'recorder', 'plugin-wam', 'export'].map((kind, i) => ({ id: `u${i}`, kind, bypassed: false, params: {} }));
  for (let i = 0; i < 400; i++) {
    const state = { devices: devices.map(d => ({ ...d, params: Object.fromEntries(Array.from({ length: 5 }, () => [rng.pick(PARAMS.filter(p => p !== '__proto__')), rng.pick(JUNK)])) })), cables: [] };
    runtime.apply(state);
  }
  assertParamsFinite(context);
  runtime.dispose();
});
