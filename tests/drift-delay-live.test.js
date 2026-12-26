// Live Drift delay: worklet processor, native fallback, hand-over, disposal during load and processor failure. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDelayAdapter } from '../src/rack/audio/adapters/effect-delay.js';
import { createEqAdapter } from '../src/rack/audio/adapters/effect-eq.js';
import { RackRuntime } from '../src/rack/audio/runtime.js';
import { FALLBACK_DEPS } from '../src/rack/audio/core-deps.js';
import { TYPES } from '../src/core/effects-layout.js';
import { FakeContext, FakeNode, FakeParam, audible, createManualTimers, wired } from './rack-audio-fake.js';

const nodes = [];
/** AudioWorkletNode stand-in: records options, port messages and parameters. */
class FakeWorkletNode extends FakeNode {
  constructor(context, name, options) {
    if (context.refuse) throw new DOMException('no such processor', 'InvalidStateError');
    super(context, 'worklet', { name, options, messages: [], port: null });
    this.port = { postMessage: message => this.messages.push(message) };
    this.parameters = new Map(Object.entries(options.parameterData).map(([id, value]) => [id, new FakeParam(value)]));
    nodes.push(this);
  }
}

function workletContext({ fail = false, now = 0 } = {}) {
  const context = new FakeContext();
  let open;
  const gate = new Promise((resolve, reject) => { open = () => (fail ? reject(new Error('blocked')) : resolve()); });
  context.currentTime = now;
  context.modules = [];
  context.audioWorklet = { addModule: url => { context.modules.push(url); return gate; } };
  return { context, load: open };
}

test.beforeEach(() => { nodes.length = 0; globalThis.AudioWorkletNode = FakeWorkletNode; });
test.afterEach(() => { delete globalThis.AudioWorkletNode; });

const PARAMS = { time: 50, feedback: 0.5, width: 1, mix: 0.5 };
const native = context => context.nodes.filter(n => n.kind === 'delay' && n.inputs.size);

test('the native graph carries the sound while the module loads, then the worklet alone', async () => {
  const { context, load } = workletContext();
  const adapter = createDelayAdapter(context, { params: PARAMS });
  const { in: input } = adapter.inputs, { out } = adapter.outputs;
  assert.deepEqual(adapter.readTelemetry(), { engine: 'native' });
  assert.ok(audible(input, out));
  assert.equal(native(context).length, 1);
  load();
  await adapter.whenEngineReady();
  assert.deepEqual(adapter.readTelemetry(), { engine: 'worklet' });
  assert.equal(nodes.length, 1);
  const [node] = nodes;
  assert.deepEqual([node.options.numberOfInputs, node.options.outputChannelCount, node.options.channelCount, node.options.channelCountMode, node.options.channelInterpretation],
    [1, [2], 2, 'explicit', 'speakers'], 'a mono feed reaches both channels');
  assert.deepEqual(node.options.parameterData, PARAMS);
  assert.equal(native(context).length, 0, 'nothing had sounded yet, so the native graph is gone at once');
  assert.ok(audible(input, node) && audible(node, out));
  adapter.setBypassed(true);
  assert.ok(!audible(node, out), 'bypass still cuts the effect');
  assert.ok(audible(input, out), 'and passes the input');
  adapter.dispose();
});

test('a running context hands the input over: one engine is fed, old echoes ring out, then the native graph closes', async () => {
  const { context, load } = workletContext({ now: 3 });
  const timers = createManualTimers();
  const adapter = createDelayAdapter(context, { params: PARAMS }, { timers });
  const { in: input } = adapter.inputs, { out } = adapter.outputs;
  const [delay] = native(context);
  load();
  await adapter.whenEngineReady();
  assert.ok(audible(input, nodes[0]));
  assert.ok(!audible(input, delay), 'no doubled signal: the native graph no longer hears the input');
  assert.ok(audible(delay, out), 'its echoes still ring out');
  const fades = context.nodes.filter(n => n.kind === 'gain').flatMap(n => n.gain.events.filter(e => e[0] === 'ramp').map(e => [e[1], Number(e[2].toFixed(4))]));
  assert.deepEqual(fades.sort((a, b) => a[0] - b[0]), [[0, 3.028], [1, 3.028]], 'both fades share one future start');
  adapter.params.time(300);
  assert.equal(delay.delayTime.value, 0.3, 'controls also move the echoes that still ring');
  assert.equal(nodes[0].parameters.get('time').value, 300);
  timers.flush();
  assert.ok(!audible(delay, out), 'faded');
  adapter.params.mix(0.8);
  assert.ok(!audible(delay, out), 'a control cannot bring it back');
  timers.flush();
  assert.equal(native(context).length, 0);
  assert.equal(timers.size, 0);
  assert.equal(adapter.readTelemetry().engine, 'worklet');
  adapter.dispose();
});

test('controls moved during the load reach the worklet; later ones are validated', async () => {
  const { context, load } = workletContext();
  const adapter = createDelayAdapter(context, { params: PARAMS });
  adapter.params.time(700);
  adapter.params.feedback(0.9);
  adapter.params.feedback(0.95);
  load();
  await adapter.whenEngineReady();
  assert.deepEqual(nodes[0].options.parameterData, { ...PARAMS, time: 700, feedback: 0.9 });
  adapter.params.width(0);
  adapter.params.mix(2);
  adapter.params.time(Number.NaN);
  assert.deepEqual([...nodes[0].parameters].map(([id, p]) => [id, p.value]), [['time', 700], ['feedback', 0.9], ['width', 0], ['mix', 0.5]]);
  adapter.dispose();
});

test('disposal during the load stays silent for good', async () => {
  const { context, load } = workletContext({ now: 1 });
  const adapter = createDelayAdapter(context, { params: PARAMS });
  const { in: input } = adapter.inputs, { out } = adapter.outputs;
  adapter.dispose();
  const calls = context.connectCalls.length;
  load();
  await adapter.whenEngineReady();
  assert.equal(nodes.length, 0, 'no worklet node is created afterwards');
  assert.equal(context.connectCalls.length, calls);
  assert.ok(!wired(input, out));
  assert.equal(input.out.size + out.out.size, 0);
  adapter.dispose();
});

test('disposal with the worklet running stops the processor and cancels the ring-out', async () => {
  const { context, load } = workletContext({ now: 1 });
  const timers = createManualTimers();
  const adapter = createDelayAdapter(context, { params: PARAMS }, { timers });
  const { in: input } = adapter.inputs, { out } = adapter.outputs;
  load();
  await adapter.whenEngineReady();
  adapter.dispose();
  assert.deepEqual(nodes[0].messages, ['stop']);
  assert.equal(nodes[0].out.size, 0);
  assert.ok(!wired(input, out));
  assert.equal(timers.size, 0);
  assert.ok(context.nodes.every(n => n.out.size === 0), 'every node is disconnected');
});

test('without a worklet, with a blocked module or a refused node, the native graph simply stays', async () => {
  const cases = [
    ['no AudioWorklet', { context: new FakeContext(), load() {} }],
    ['blocked module', workletContext({ fail: true })],
    ['refused node', workletContext()],
    ['no node class', workletContext()],
  ];
  cases[2][1].context.refuse = true;
  for (const [name, { context, load }] of cases) {
    if (name === 'no node class') delete globalThis.AudioWorkletNode;
    const adapter = createDelayAdapter(context, { params: PARAMS });
    load();
    await adapter.whenEngineReady();
    assert.deepEqual(adapter.readTelemetry(), { engine: 'native' }, name);
    assert.ok(audible(adapter.inputs.in, adapter.outputs.out), name);
    adapter.params.time(80);
    assert.equal(native(context)[0].delayTime.value, 0.08, name);
    adapter.dispose();
    assert.ok(context.nodes.every(n => n.out.size === 0), name);
  }
});

test('a processor that fails later gives the sound back to a native graph with the present settings', async () => {
  const { context, load } = workletContext();
  const adapter = createDelayAdapter(context, { params: PARAMS });
  load();
  await adapter.whenEngineReady();
  adapter.params.time(900);
  const failed = nodes[0].onprocessorerror;
  failed();
  failed();
  assert.equal(adapter.readTelemetry().engine, 'native');
  assert.deepEqual(native(context).map(n => n.delayTime.value), [0.9]);
  assert.ok(audible(adapter.inputs.in, adapter.outputs.out));
  assert.equal(nodes[0].out.size, 0);
  adapter.dispose();
  failed();
  assert.ok(context.nodes.every(n => n.out.size === 0));
});

test('one module load per context, whatever the number of delays; other effects never load it', async () => {
  const { context, load } = workletContext();
  const units = [1, 2, 3].map(() => createDelayAdapter(context, { params: PARAMS }));
  const eq = createEqAdapter(context, { params: {} });
  load();
  await Promise.all(units.map(u => u.whenEngineReady()));
  assert.equal(context.modules.length, 1);
  assert.equal(nodes.length, 3);
  assert.deepEqual(eq.readTelemetry(), {});
  for (const unit of [...units, eq]) unit.dispose();
});

test('the rack runtime reports the engine and may be disposed before the module arrives', async () => {
  const { context, load } = workletContext();
  const timers = createManualTimers();
  const state = { devices: [{ id: 'dly', kind: 'effect-delay', bypassed: false, params: { ...PARAMS } }], cables: [] };
  const runtime = new RackRuntime({ context, state, timers, deps: FALLBACK_DEPS });
  assert.equal(runtime.readMeters().dly.engine, 'native');
  const adapter = runtime.getAdapter('dly');
  runtime.apply({ devices: [], cables: [] });
  timers.flush();
  runtime.apply(state);
  const replacement = runtime.getAdapter('dly');
  assert.notEqual(replacement, adapter);
  load();
  await replacement.whenEngineReady();
  await adapter.whenEngineReady();
  assert.equal(nodes.length, 1, 'only the unit that still exists gets a processor');
  assert.equal(runtime.readMeters().dly.engine, 'worklet');
  runtime.dispose();
  assert.equal(nodes[0].out.size, 0);
});

test('the serialised processor runs alone: exact repeats, silence without input, and it ends when stopped', async () => {
  const { driftWorkletSource, DRIFT_PROCESSOR } = await import('../src/core/drift-delay-live.js');
  const registered = new Map();
  class Processor { constructor() { this.port = {}; } }
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', driftWorkletSource())(Processor, (name, type) => registered.set(name, type), 48000);
  const Drift = registered.get(DRIFT_PROCESSOR);
  assert.deepEqual(Drift.parameterDescriptors.map(d => [d.name, d.minValue, d.maxValue, d.automationRate]),
    Object.entries(TYPES.delay.parameters).map(([id, d]) => [id, d.min, d.max, 'k-rate']));
  const processor = new Drift();
  const params = { time: [50], feedback: [0.5], width: [1], mix: [1] };
  const heard = [[], []];
  for (let block = 0; block < 60; block++) {
    const input = block === 0 ? [new Float32Array(128), new Float32Array(128)] : [];
    if (block === 0) { input[0][5] = 1; input[1][9] = 1; }
    const output = [new Float32Array(128), new Float32Array(128)];
    assert.equal(processor.process([input], [output], params), true);
    output.forEach((channel, c) => channel.forEach((v, n) => { if (v) heard[c].push([block * 128 + n, v]); }));
  }
  assert.deepEqual(heard, [[[2405, 1], [4805, 0.5], [7205, 0.25]], [[2409, 1], [4809, 0.5], [7209, 0.25]]]);
  assert.equal(processor.process([[]], [[]], params), true, 'an unconnected output is harmless');
  processor.port.onmessage({ data: 'stop' });
  assert.equal(processor.process([[]], [[new Float32Array(128), new Float32Array(128)]], params), false);
});
