// Tests for RackRuntime: patch/unpatch/bypass/remove graph edges, validation, MIDI routing, engine integration. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RackRuntime, createDefaultRegistry, FALLBACK_DEPS, RETIRE_MS } from '../src/rack/audio/index.js';
import { AudioEngine } from '../src/core/engine.js';
import { createProject } from '../src/core/project.js';
import { FakeContext, createManualTimers, audible, wired } from './rack-audio-fake.js';

const dev = (id, kind, extra = {}) => ({ id, kind, bypassed: false, params: {}, ...extra });
const cab = (id, from, fromPort, to, toPort) => ({ id, from: { device: from, port: fromPort }, to: { device: to, port: toPort } });
const state = (devices, cables = []) => ({ devices, cables });

// A source that is an oscillator behind a gain "jack"; midi-capable fake kinds for routing tests.
function oscAdapter(context) {
  const osc = context.createOscillator();
  const out = context.createGain();
  osc.connect(out);
  const meter = context.createAnalyser();
  out.connect(meter);
  return { inputs: {}, outputs: { out }, params: {}, meter, osc, dispose() { out.disconnect(); osc.disconnect(); } };
}

const INST = { kind: 'inst', ports: [{ id: 'midi-in', dir: 'in', type: 'midi' }, { id: 'out', dir: 'out', type: 'audio' }] };
const DESCRIPTORS = {
  seq: { kind: 'seq', ports: [{ id: 'midi-out', dir: 'out', type: 'midi' }] },
  inst: INST, 'inst-a': INST, 'inst-b': INST, 'inst-bad': INST, synth: INST, drums: INST,
};

function rig({ engine = null, services = {}, deps = {} } = {}) {
  const context = engine?.context ?? new FakeContext();
  const timers = createManualTimers();
  const registry = createDefaultRegistry();
  registry.register('osc', oscAdapter);
  const runtime = new RackRuntime({
    context, engine, registry, timers, services,
    deps: { ...FALLBACK_DEPS, getKind: kind => DESCRIPTORS[kind] ?? null, ...deps },
  });
  return { context, timers, runtime, registry };
}

const out = (runtime, id, port = 'out') => runtime.getAdapter(id).outputs[port];
const input = (runtime, id, port = 'in') => runtime.getAdapter(id).inputs[port];

const chainState = (eqBypassed = false) => state(
  [dev('src', 'osc'), dev('eq', 'effect-eq', { bypassed: eqBypassed, params: { low: 6 } }), dev('mon', 'monitor')],
  [cab('c1', 'src', 'out', 'eq', 'in'), cab('c2', 'eq', 'out', 'mon', 'in')],
);

test('patching connects source to destination through cable gains; unpatching ramps then disconnects', () => {
  const { runtime, context, timers } = rig();
  runtime.apply(state([dev('src', 'osc'), dev('mon', 'monitor')], [cab('c1', 'src', 'out', 'mon', 'in')]));
  const source = out(runtime, 'src');
  assert.ok(audible(source, context.destination), 'cable carries the source to the output');
  assert.deepEqual(runtime.getEdges(), ['c1']);
  const cableGain = [...source.out.keys()].find(node => node.kind === 'gain');
  assert.ok(cableGain, 'a cable gain node sits between the jacks');
  assert.deepEqual(cableGain.gain.events.at(-1).slice(0, 2), ['ramp', 1], 'cable fades in');
  runtime.apply(state([dev('src', 'osc'), dev('mon', 'monitor')]));
  assert.deepEqual(runtime.getEdges(), []);
  const fade = cableGain.gain.events.filter(e => e[0] === 'ramp').at(-1);
  assert.equal(fade[1], 0, 'cable fades out first');
  assert.ok(Math.abs(fade[2] - 0.008) < 1e-9, '8 ms ramp');
  assert.ok(!audible(source, context.destination), 'silent immediately');
  assert.ok(wired(source, cableGain), 'edge is still wired until the fade is over');
  assert.equal(timers.size, 1);
  timers.flush();
  assert.ok(!wired(source, cableGain), 'edge removed after the fade');
  assert.equal(cableGain.out.size, 0);
});

test('an unpatched output reaches nothing', () => {
  const { runtime, context } = rig();
  runtime.apply(state([dev('src', 'osc'), dev('mon', 'monitor')]));
  assert.ok(!audible(out(runtime, 'src'), context.destination));
  assert.ok(audible(input(runtime, 'mon'), context.destination), 'monitor input is live on its own');
});

test('effect in the path: signal flows through the EQ bands; bypass is true pass-through', () => {
  const { runtime, context } = rig();
  runtime.apply(chainState(false));
  const source = out(runtime, 'src');
  const bands = context.nodes.filter(n => n.kind === 'biquad');
  assert.equal(bands.length, 3);
  const tail = bands.at(-1);
  const noBands = node => node.kind !== 'biquad';
  assert.ok(audible(source, context.destination), 'processed path audible');
  assert.ok(audible(tail, context.destination), 'EQ output feeds the monitor');
  assert.ok(!audible(source, context.destination, { passThrough: noBands }), 'no dry path while active');
  runtime.apply(chainState(true));
  assert.ok(audible(source, context.destination, { passThrough: noBands }), 'bypassed: audible around the bands');
  assert.ok(!audible(tail, context.destination), 'bypassed: the wet path is closed');
  runtime.apply(chainState(false));
  assert.ok(!audible(source, context.destination, { passThrough: noBands }), 'un-bypassed: dry path closed again');
  assert.ok(audible(tail, context.destination));
});

test('bypassing a source or the monitor silences it', () => {
  const { runtime, context } = rig();
  const base = [dev('src', 'osc'), dev('mon', 'monitor')];
  const cables = [cab('c1', 'src', 'out', 'mon', 'in')];
  runtime.apply(state(base, cables));
  assert.ok(audible(out(runtime, 'src'), context.destination));
  runtime.apply(state([base[0], { ...base[1], bypassed: true }], cables));
  assert.ok(!audible(out(runtime, 'src'), context.destination));
  runtime.apply(state(base, cables));
  assert.ok(audible(out(runtime, 'src'), context.destination));
});

test('removing a device ramps its cables, then disposes the adapter', () => {
  const { runtime, context, timers } = rig();
  runtime.apply(chainState());
  const eq = runtime.getAdapter('eq');
  const band = context.nodes.find(n => n.kind === 'biquad');
  runtime.apply(state([dev('src', 'osc'), dev('mon', 'monitor')], []));
  assert.equal(runtime.getAdapter('eq'), null);
  assert.ok(!audible(out(runtime, 'src'), context.destination));
  assert.ok(band.out.size > 0, 'adapter not torn down mid-fade');
  timers.flush();
  assert.equal(band.out.size, 0, 'adapter nodes are disconnected after the fade');
  assert.equal(eq.outputs.out.out.size, 0);
  assert.equal(timers.size, 0);
});

test('re-applying an identical state creates nothing and connects nothing', () => {
  const { runtime, context } = rig();
  runtime.apply(chainState());
  const nodes = context.nodes.length;
  const connects = context.connectCalls.length;
  runtime.apply(chainState());
  runtime.apply(JSON.parse(JSON.stringify(chainState())));
  assert.equal(context.nodes.length, nodes);
  assert.equal(context.connectCalls.length, connects);
});

test('parameter changes ramp over 8 ms instead of jumping', () => {
  const { runtime, context } = rig();
  runtime.apply(chainState());
  const low = context.nodes.filter(n => n.kind === 'biquad')[0];
  assert.equal(low.gain.value, 6);
  context.currentTime = 1;
  runtime.apply(state(chainState().devices.map(d => (d.id === 'eq' ? { ...d, params: { low: -4 } } : d)), chainState().cables));
  const ramp = low.gain.events.filter(e => e[0] === 'ramp').at(-1);
  assert.deepEqual(ramp, ['ramp', -4, 1.008]);
  const hold = low.gain.events.filter(e => e[0] === 'set').at(-1);
  assert.equal(hold[2], 1, 'ramp starts from the held current value');
  runtime.apply(state(chainState().devices.map(d => (d.id === 'eq' ? { ...d, params: { low: 999, mid: 'loud' } } : d)), chainState().cables));
  assert.equal(low.gain.value, -4, 'out-of-range values are ignored');
});

test('changing a device kind rebuilds it and re-resolves its cables', () => {
  const { runtime, context, timers } = rig();
  runtime.apply(chainState());
  const before = runtime.getAdapter('eq');
  const next = chainState();
  next.devices[1] = dev('eq', 'effect-delay');
  runtime.apply(next);
  timers.flush();
  const after = runtime.getAdapter('eq');
  assert.notEqual(before, after);
  assert.ok(audible(out(runtime, 'src'), context.destination));
  assert.equal(before.outputs.out.out.size, 0, 'old adapter is disposed');
  assert.deepEqual(runtime.getEdges().sort(), ['c1', 'c2']);
});

test('invalid states are rejected before anything changes', () => {
  const { runtime, context } = rig();
  runtime.apply(chainState());
  const nodes = context.nodes.length;
  const good = chainState();
  const dup = { ...good, devices: [...good.devices, dev('src', 'osc')] };
  const dangling = { ...good, cables: [cab('x', 'src', 'out', 'ghost', 'in')] };
  const dupCable = { ...good, cables: [good.cables[0], { ...good.cables[0] }] };
  const badId = { ...good, devices: [dev('__proto__', 'osc')] };
  const loop = state([dev('a', 'effect-eq'), dev('b', 'effect-eq')], [cab('x', 'a', 'out', 'b', 'in'), cab('y', 'b', 'out', 'a', 'in')]);
  const tooMany = state(Array.from({ length: 65 }, (_, i) => dev(`d${i}`, 'osc')));
  const tooManyCables = { ...good, cables: Array.from({ length: 257 }, (_, i) => cab(`c${i}`, 'src', 'out', 'eq', 'in')) };
  for (const bad of [null, 5, 'x', [], { devices: 'no' }, { devices: [] , cables: 3 }, dup, dangling, dupCable, badId, loop, tooMany, tooManyCables,
    state([{ id: 'a', kind: 7 }]), state([{ id: 'a', kind: 'osc', params: [] }]), state([{ ...dev('a', 'osc'), kind: '' }]),
    state([dev('a', 'osc')], [{ id: 'c', from: { device: 'a' }, to: { device: 'a', port: 'x' } }])]) {
    assert.throws(() => runtime.apply(bad), TypeError);
  }
  assert.equal(context.nodes.length, nodes, 'rejected states build nothing');
  assert.deepEqual(runtime.getEdges().sort(), ['c1', 'c2']);
});

test('a feedback loop through a delay is accepted; the same loop through an EQ is not', () => {
  const { runtime } = rig();
  const loop = kind => state([dev('a', 'effect-eq'), dev('b', kind)], [cab('x', 'a', 'out', 'b', 'in'), cab('y', 'b', 'out', 'a', 'in')]);
  assert.doesNotThrow(() => runtime.apply(loop('effect-delay')));
  assert.throws(() => runtime.apply(loop('effect-eq')), /feedback loop/);
});

test('unknown ports and kinds are reported, not fatal; throwing adapters become inert', () => {
  const { runtime, registry } = rig();
  registry.register('boom', () => { throw new Error('nope'); });
  const report = runtime.apply(state(
    [dev('src', 'osc'), dev('mon', 'monitor'), dev('mystery', 'no-such-kind'), dev('b', 'boom')],
    [cab('c1', 'src', 'out', 'mon', 'nowhere'), cab('c2', 'src', 'nowhere', 'mon', 'in'), cab('c3', 'src', 'out', 'b', 'in')],
  ));
  assert.equal(report.unresolved.length, 3);
  assert.ok(report.errors.some(e => e.startsWith('b:')));
  assert.equal(report.adapters.mystery, 'passive');
  assert.deepEqual(runtime.getEdges(), []);
});

test('fan-in sums sources into a multi input; fan-out feeds several sinks', () => {
  const { runtime, context } = rig();
  runtime.apply(state(
    [dev('a', 'osc'), dev('b', 'osc'), dev('m1', 'monitor'), dev('m2', 'monitor')],
    [cab('c1', 'a', 'out', 'm1', 'in'), cab('c2', 'b', 'out', 'm1', 'in'), cab('c3', 'a', 'out', 'm2', 'in')],
  ));
  assert.ok(audible(out(runtime, 'a'), context.destination));
  assert.ok(audible(out(runtime, 'b'), context.destination));
  assert.equal(runtime.getEdges().length, 3);
  runtime.apply(state(
    [dev('a', 'osc'), dev('b', 'osc'), dev('m1', 'monitor'), dev('m2', 'monitor')],
    [cab('c2', 'b', 'out', 'm1', 'in'), cab('c3', 'a', 'out', 'm2', 'in')],
  ));
  assert.equal(runtime.getEdges().length, 2);
});

test('stereo jacks force an explicit two-channel layout (mono cables become dual-mono)', () => {
  const { runtime } = rig();
  runtime.apply(chainState());
  for (const node of [input(runtime, 'eq'), input(runtime, 'mon'), out(runtime, 'eq')]) {
    assert.equal(node.channelCount, 2);
    assert.equal(node.channelCountMode, 'explicit');
    assert.equal(node.channelInterpretation, 'speakers');
  }
});

test('meters are real analyser reads: silent adapters read zero', () => {
  const { runtime, context } = rig();
  runtime.apply(chainState());
  let meters = runtime.readMeters();
  assert.deepEqual(meters.src, { peak: 0, rms: 0 });
  assert.equal(meters.eq.peak, 0);
  const analyser = context.nodes.find(n => n === runtime.getAdapter('src').meter);
  analyser.fill = 0.5;
  meters = runtime.readMeters();
  assert.equal(meters.src.peak, 0.5);
  assert.ok(Math.abs(meters.src.rms - 0.5) < 1e-6);
  analyser.fill = Number.NaN;
  assert.equal(runtime.readMeters().src.peak, 0, 'non-finite samples never count as signal');
  assert.equal(Object.getPrototypeOf(meters), null);
});

test('power unit gates the mains; bypassed or off silences the monitor output', () => {
  const { runtime, context } = rig();
  const body = (on, bypassed = false) => state(
    [dev('p', 'power', { params: { on }, bypassed }), dev('src', 'osc'), dev('mon', 'monitor')],
    [cab('c1', 'src', 'out', 'mon', 'in')],
  );
  runtime.apply(body(1));
  assert.ok(audible(out(runtime, 'src'), context.destination));
  runtime.apply(body(0));
  assert.ok(!audible(out(runtime, 'src'), context.destination));
  runtime.apply(body(1, true));
  assert.ok(!audible(out(runtime, 'src'), context.destination));
  runtime.apply(body(1));
  assert.ok(audible(out(runtime, 'src'), context.destination));
});

test('dispose disconnects everything, is idempotent and blocks further use', () => {
  const { runtime, context, timers } = rig();
  runtime.apply(chainState());
  runtime.dispose();
  runtime.dispose();
  assert.equal(timers.size, 0);
  assert.equal(runtime.getEdges().length, 0);
  for (const node of context.nodes) if (node !== context.destination) assert.equal(node.out.size, 0, `${node.kind} still connected`);
  assert.throws(() => runtime.apply(chainState()), /disposed/);
});

test('constructor validates its context and applies an initial state', () => {
  assert.throws(() => new RackRuntime({}), /AudioContext/);
  assert.throws(() => new RackRuntime({ context: {} }), /AudioContext/);
  const context = new FakeContext();
  const runtime = new RackRuntime({ context, state: state([dev('mon', 'monitor')]), deps: FALLBACK_DEPS, timers: createManualTimers() });
  assert.ok(runtime.getAdapter('mon'));
  runtime.dispose();
});

test('retirement uses the injected timers with the documented delay', () => {
  const calls = [];
  const context = new FakeContext();
  const runtime = new RackRuntime({
    context, deps: FALLBACK_DEPS,
    timers: { setTimeout(fn, ms) { calls.push(ms); return calls.length; }, clearTimeout() {} },
  });
  runtime.apply(state([dev('mon', 'monitor')]));
  runtime.apply(state([]));
  assert.deepEqual(calls, [RETIRE_MS]);
  runtime.dispose();
});

// ---- MIDI -----------------------------------------------------------------

function midiRig() {
  const engine = new AudioEngine({ context: new FakeContext() });
  engine.setProject(createProject());
  const heard = { a: [], b: [] };
  const handle = new Map();
  const r = rig({ engine });
  for (const id of ['a', 'b']) {
    r.registry.register(`inst-${id}`, () => ({
      inputs: {}, outputs: {}, params: {},
      midi: m => heard[id].push(m),
      setMidiSources: (ids, gated) => handle.set(id, { ids, gated }),
      dispose() {},
    }));
  }
  return { ...r, engine, heard, handle };
}

const midiState = (cables, extra = {}) => state(
  [dev('seq', 'seq', extra.seq), dev('a', 'inst-a'), dev('b', 'inst-b')],
  cables,
);
const emitMidi = (engine, data, timestamp = 1.5) => engine.dispatchEvent(new CustomEvent('midi', { detail: { data, source: 'sequence', timestamp } }));

test('MIDI cables carry timestamped engine events only to the instruments they reach', async () => {
  const { runtime, engine, heard, handle } = midiRig();
  runtime.apply(midiState([cab('m1', 'seq', 'midi-out', 'a', 'midi-in')]));
  emitMidi(engine, [0x90, 60, 100], 2.25);
  assert.deepEqual(heard.a, [{ status: 0x90, d1: 60, d2: 100, t: 2.25, source: 'sequence' }]);
  assert.deepEqual(heard.b, []);
  assert.deepEqual(handle.get('a'), { ids: ['seq'], gated: true });
  assert.deepEqual(handle.get('b'), { ids: [], gated: true });
  runtime.apply(midiState([cab('m1', 'seq', 'midi-out', 'a', 'midi-in'), cab('m2', 'seq', 'midi-out', 'b', 'midi-in')]));
  emitMidi(engine, [0x80, 60, 0]);
  assert.equal(heard.a.length, 2);
  assert.equal(heard.b.length, 1);
  runtime.apply(midiState([]));
  emitMidi(engine, [0x90, 61, 90]);
  assert.equal(heard.a.length, 2, 'unplugging the MIDI cable stops delivery');
  assert.deepEqual(handle.get('a').ids, []);
  runtime.dispose();
  await engine.close();
});

test('MIDI: bypassed source or destination, junk events and injection', async () => {
  const { runtime, engine, heard } = midiRig();
  const cables = [cab('m1', 'seq', 'midi-out', 'a', 'midi-in')];
  runtime.apply(midiState(cables, { seq: { bypassed: true } }));
  emitMidi(engine, [0x90, 60, 100]);
  assert.equal(heard.a.length, 0, 'a bypassed sequencer sends nothing');
  runtime.apply(midiState(cables));
  for (const junk of [null, [], [1], [0x90, 300, 1], [0x90, -1, 1], [0x90, 1.5, 1], 'x', [0x90, 1, 2, 3], [NaN]]) emitMidi(engine, junk);
  assert.equal(heard.a.length, 0, 'malformed events are dropped');
  assert.equal(runtime.sendMidi('seq', { status: 0x90, d1: 64, d2: 80, t: 3 }), 1);
  assert.equal(runtime.sendMidi('b', { status: 0x90, d1: 64, d2: 80 }), 0, 'only cabled sources deliver');
  assert.equal(runtime.sendMidi('seq', { status: 5 }), 0);
  assert.deepEqual(heard.a.map(m => m.d1), [64]);
  runtime.dispose();
  emitMidi(engine, [0x90, 60, 100]);
  assert.equal(heard.a.length, 1, 'disposed runtime stops listening');
  await engine.close();
});

test('a throwing instrument does not stop MIDI reaching the others', async () => {
  const { runtime, engine, heard, registry } = midiRig();
  registry.register('inst-bad', () => ({ inputs: {}, outputs: {}, params: {}, midi() { throw new Error('x'); }, dispose() {} }));
  runtime.apply(state(
    [dev('seq', 'seq'), dev('bad', 'inst-bad'), dev('a', 'inst-a')],
    [cab('m1', 'seq', 'midi-out', 'bad', 'midi-in'), cab('m2', 'seq', 'midi-out', 'a', 'midi-in')],
  ));
  emitMidi(engine, [0x90, 60, 100]);
  assert.equal(heard.a.length, 1);
  runtime.dispose();
  await engine.close();
});

// ---- engine integration -----------------------------------------------------

test('synth + drums + mixer + monitor: project instruments reach the output only through cables', async () => {
  const engine = new AudioEngine({ context: new FakeContext() });
  engine.setProject(createProject());
  const { runtime, context, timers } = rig({ engine });
  assert.equal(engine.graph.routed, true);
  assert.equal(engine.context, context);
  const cables = [
    cab('m1', 'seq', 'midi-out', 'synth', 'midi-in'),
    cab('a1', 'synth', 'out', 'mixer', 'ch1'),
    cab('a2', 'drums', 'out', 'mixer', 'ch2'),
    cab('a3', 'mixer', 'master-out', 'mon', 'in'),
  ];
  const rack = cs => state([dev('seq', 'seq'), dev('synth', 'synth'), dev('drums', 'drums'), dev('mixer', 'mixer'), dev('mon', 'monitor')], cs);
  runtime.apply(rack(cables));
  const keysBus = engine.routing.sources.get('keys');
  const drumsBus = engine.routing.sources.get('drums');
  assert.ok(audible(keysBus, context.destination), 'keys bus -> synth -> mixer ch1 -> master -> monitor -> out');
  assert.ok(!audible(drumsBus, context.destination), 'drums have no MIDI cable: gate closed');
  runtime.apply(rack([...cables, cab('m2', 'seq', 'midi-out', 'drums', 'midi-in')]));
  assert.ok(audible(drumsBus, context.destination), 'MIDI cable opens the drums');
  runtime.apply(rack(cables.filter(c => c.id !== 'a1')));
  assert.ok(!audible(keysBus, context.destination), 'cutting the audio cable silences the synth');
  runtime.apply(rack(cables.filter(c => c.id !== 'm1')));
  assert.ok(!audible(keysBus, context.destination), 'cutting the MIDI cable gates the synth');
  runtime.apply(rack(cables));
  timers.flush();
  assert.ok(audible(keysBus, context.destination));
  runtime.dispose();
  assert.equal(engine.graph.routed, undefined, 'dispose detaches the routing');
  await engine.close();
});

test('runtime refuses an engine that owns a different context', () => {
  const engine = new AudioEngine({ context: new FakeContext() });
  engine.setProject(createProject());
  assert.throws(() => new RackRuntime({ context: new FakeContext(), engine, deps: FALLBACK_DEPS }), /share one AudioContext/);
  return engine.close();
});

test('an engine without a project is attached on the first apply after one is loaded', async () => {
  const context = new FakeContext();
  const engine = new AudioEngine();
  const runtime = new RackRuntime({ context, engine, deps: FALLBACK_DEPS, timers: createManualTimers() });
  assert.equal(engine.context, null);
  engine.setProject(createProject());
  runtime.apply(state([dev('mon', 'monitor')]));
  assert.equal(engine.context, context);
  assert.equal(engine.graph.routed, true);
  runtime.dispose();
  await engine.close();
});
