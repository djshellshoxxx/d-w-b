// Tests for the rack audio adapters (mixer, monitor, input, recorder, plugin shim, synth, passive, patchbay), registry and helpers. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RackRuntime, createDefaultRegistry, createRegistry, FALLBACK_DEPS, checkPluginInstance, levelToGain, dbToGain, UNITY_LEVEL,
} from '../src/rack/audio/index.js';
import { createMixerAdapter } from '../src/rack/audio/adapters/mixer.js';
import { createMonitorAdapter } from '../src/rack/audio/adapters/monitor.js';
import { createInputAdapter } from '../src/rack/audio/adapters/input.js';
import { createRecorderAdapter } from '../src/rack/audio/adapters/recorder.js';
import { createPluginAdapter } from '../src/rack/audio/adapters/plugin.js';
import { createSynthAdapter } from '../src/rack/audio/adapters/synth.js';
import { createPassiveAdapter } from '../src/rack/audio/adapters/passive.js';
import { createPatchbayAdapter } from '../src/rack/audio/adapters/patchbay.js';
import { base64ToBytes, bytesToBase64, clamp, finiteOr, isSafeId, ramp, readAnalyser, MAX_STATE_BASE64 } from '../src/rack/audio/util.js';
import { AudioEngine } from '../src/core/engine.js';
import { createProject } from '../src/core/project.js';
import { FakeContext, FakeParam, createManualTimers, audible, wired, xorshift } from './rack-audio-fake.js';

const engines = [];
test.afterEach(async () => { while (engines.length) await engines.pop().close(); });

function routed(project = createProject()) {
  const context = new FakeContext();
  const engine = new AudioEngine({ context });
  engine.setProject(project);
  engines.push(engine);
  const routing = engine.attachRouting();
  return { context, engine, routing };
}

// ---- util ---------------------------------------------------------------------

test('levelToGain: 0.7 is unity, monotonic, clamped, NaN-safe', () => {
  assert.equal(levelToGain(0), 0);
  assert.equal(levelToGain(UNITY_LEVEL), 1);
  assert.equal(levelToGain(1), 2);
  assert.equal(levelToGain(5), 2);
  assert.equal(levelToGain(-3), 0);
  assert.equal(levelToGain(NaN), 0);
  assert.equal(levelToGain('x'), 0);
  let last = -1;
  for (let v = 0; v <= 1.0001; v += 0.01) { const g = levelToGain(v); assert.ok(g >= last); last = g; }
  assert.ok(Math.abs(dbToGain(0) - 1) < 1e-12);
  assert.ok(Math.abs(dbToGain(-6.0206) - 0.5) < 1e-4);
  assert.equal(dbToGain(1e9), dbToGain(24));
  assert.equal(dbToGain(NaN), 1);
});

test('helpers: ids, clamp, finiteOr, base64 round trip and bounds', () => {
  assert.ok(isSafeId('abc_1-2'));
  for (const bad of ['', 'a b', 'x'.repeat(65), '__proto__', 'constructor', 'prototype', 3, null, 'ä']) assert.ok(!isSafeId(bad), String(bad));
  assert.equal(clamp(5, 0, 1), 1);
  assert.equal(clamp(NaN, 0, 1), 0);
  assert.equal(finiteOr(Infinity, 7), 7);
  const rng = xorshift(7);
  for (let n = 0; n < 40; n++) {
    const bytes = Uint8Array.from({ length: rng.int(50) }, () => rng.int(256));
    assert.deepEqual([...base64ToBytes(bytesToBase64(bytes))], [...bytes]);
  }
  assert.equal(bytesToBase64(Uint8Array.from([77, 97, 110])), 'TWFu');
  for (const bad of ['abc', '!!!!', 'ab==c', 5, null, 'A'.repeat(MAX_STATE_BASE64 + 4)]) assert.equal(base64ToBytes(bad), null);
});

test('ramp holds the present value then ramps; falls back on minimal params', () => {
  const param = new FakeParam(0.5);
  ramp(param, 1, 3, 0.008);
  assert.deepEqual(param.events, [['cancel', 3], ['set', 0.5, 3], ['ramp', 1, 3.008]]);
  const bare = { value: 0 };
  ramp(bare, 2, 1);
  assert.equal(bare.value, 2);
  ramp(null, 1, 0);
});

test('readAnalyser reads peak/rms and tolerates missing analysers', () => {
  assert.deepEqual(readAnalyser(null), { peak: 0, rms: 0 });
  assert.deepEqual(readAnalyser({}), { peak: 0, rms: 0 });
  const ctx = new FakeContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  analyser.fill = -0.25;
  assert.deepEqual(readAnalyser(analyser), { peak: 0.25, rms: 0.25 });
});

// ---- registry ---------------------------------------------------------------------

test('registry resolves plugin > alias > kind > effect alias > passive and rejects bad names', () => {
  const registry = createDefaultRegistry();
  assert.equal(registry.resolve({ kind: 'synth' }).name, 'synth');
  assert.equal(registry.resolve({ kind: 'contour-eq' }).name, 'effect-eq');
  assert.equal(registry.resolve({ kind: 'press-compressor' }).name, 'effect-compressor');
  assert.equal(registry.resolve({ kind: 'drift-delay' }).name, 'effect-delay');
  assert.equal(registry.resolve({ kind: 'plugin-wclap' }).name, 'plugin');
  assert.equal(registry.resolve({ kind: 'synth', plugin: { pluginId: 'x' } }).name, 'plugin');
  assert.equal(registry.resolve({ kind: 'arranger' }).name, 'media-playback');
  assert.equal(registry.resolve({ kind: 'recorder' }).name, 'recorder');
  assert.equal(registry.resolve({ kind: 'weird-new', }, { effect: 'delay' }).name, 'effect-delay');
  assert.equal(registry.resolve({ kind: 'export' }).name, 'passive');
  assert.equal(registry.resolve({}).name, 'passive');
  assert.throws(() => registry.register('__proto__', () => {}), TypeError);
  assert.throws(() => registry.register('ok', 5), TypeError);
  assert.throws(() => registry.alias('x'.repeat(65), 'passive'), TypeError);
  assert.throws(() => createRegistry().resolve({ kind: 'a' }), /No audio adapter/);
  const a = createDefaultRegistry();
  const b = createDefaultRegistry();
  a.register('mine', () => ({}));
  assert.ok(!b.names().includes('mine'), 'registries do not share state');
});

// ---- synth / drums gates ------------------------------------------------------------

test('synth adapter: bus -> gate -> out; gate follows the MIDI cable; bypass mutes', () => {
  const { context, routing } = routed();
  const adapter = createSynthAdapter(context, { id: 's', params: {} }, { routing, midiGated: true });
  const bus = routing.sources.get('keys');
  assert.ok(wired(bus, adapter.outputs.out));
  assert.ok(!audible(bus, adapter.outputs.out), 'closed without a MIDI cable');
  adapter.setMidiSources(['seq'], true);
  assert.ok(audible(bus, adapter.outputs.out));
  adapter.setBypassed(true);
  assert.ok(!audible(bus, adapter.outputs.out));
  adapter.setBypassed(false);
  adapter.setMidiSources([], true);
  assert.ok(!audible(bus, adapter.outputs.out));
  adapter.setMidiSources([], false);
  assert.ok(audible(bus, adapter.outputs.out), 'a device without a MIDI jack is never gated');
  adapter.bind(null);
  assert.ok(!wired(bus, adapter.outputs.out), 'detached from the engine');
  assert.equal(adapter.connectedToEngine, false);
  adapter.dispose();
  adapter.dispose();
});

test('synth shape params are forwarded to the project hook as plain values', () => {
  const { context, routing } = routed();
  const calls = [];
  const adapter = createSynthAdapter(context, { id: 's', params: {} }, { routing, setInstrument: patch => calls.push(patch) });
  adapter.params.waveform(2);
  adapter.params.waveform(9);
  adapter.params.waveform(0.4);
  adapter.params.cutoff(5000);
  adapter.params.release(0.5);
  adapter.params.attack('slow');
  adapter.params.level(0.35);
  assert.deepEqual(calls, [{ waveform: 'sawtooth' }, { waveform: 'sine' }, { cutoff: 5000 }, { release: 0.5 }]);
  assert.equal(Object.getPrototypeOf(adapter.params), null);
  assert.equal(adapter.params.constructor, undefined);
});

// ---- mixer ---------------------------------------------------------------------------

function mixerRig(extra = {}) {
  const { context, engine, routing } = routed();
  const calls = { track: [], master: [] };
  const services = {
    routing, getProject: () => engine.project,
    setTrack: (id, patch) => calls.track.push([id, patch]),
    setMaster: value => calls.master.push(value),
    ...extra,
  };
  const mixer = createMixerAdapter(context, { id: 'mx', params: {} }, services);
  return { context, engine, routing, mixer, calls };
}

test('mixer: channels 1-2 are the project strips, 3+ are local strips, all sum into the engine master', () => {
  const { mixer, routing, context } = mixerRig();
  assert.equal(mixer.inputs.ch1, routing.strips.get('keys').input);
  assert.equal(mixer.inputs.ch2, routing.strips.get('drums').input);
  assert.notEqual(mixer.inputs.ch3, undefined);
  const master = mixer.outputs['master-out'];
  for (const n of [1, 2, 3, 8]) assert.ok(audible(mixer.inputs[`ch${n}`], master), `ch${n} reaches master out`);
  assert.ok(audible(mixer.inputs.ch1, mixer.outputs.headphone));
  assert.ok(!wired(master, context.destination), 'the mixer never wires itself to the speakers');
  assert.equal(mixer.meter, routing.master.output);
  assert.deepEqual([...mixer.meters.keys()].slice(0, 3), ['ch1', 'ch2', 'ch3']);
  assert.deepEqual(mixer.portOrder.out, ['master-out', 'aux1-send', 'aux2-send', 'headphone']);
});

test('mixer: mute, solo (global across project and local strips) and pan on local channels', () => {
  const { mixer, engine, routing } = mixerRig();
  const keys = engine.graph.channels.get('keys').gain.gain;
  const local = n => mixer.inputs[`ch${n}`].out.keys().next().value; // jack -> strip gain
  mixer.params.gain3(0.5);
  mixer.params.gain4(0.6);
  assert.equal(local(3).gain.value, 0.5);
  mixer.params.mute3(1);
  assert.equal(local(3).gain.value, 0);
  mixer.params.mute3(0);
  assert.equal(local(3).gain.value, 0.5);
  mixer.params.solo3(true);
  assert.equal(local(4).gain.value, 0, 'other local channels drop');
  assert.equal(keys.value, 0, 'project strips drop through the engine solo flag');
  assert.equal(routing.setExternalSolo !== undefined, true);
  mixer.params.solo3(false);
  assert.equal(local(4).gain.value, 0.6);
  assert.ok(keys.value > 0);
  mixer.params.pan3(-2);
  assert.equal(local(3).out.keys().next().value.pan.value, -1, 'pan is clamped');
  mixer.params.gain3('loud');
  assert.equal(local(3).gain.value, 0.5, 'junk is ignored');
});

test('mixer: a soloed project track silences local channels (onProject)', () => {
  const { mixer, engine } = mixerRig();
  const local = mixer.inputs.ch3.out.keys().next().value;
  mixer.params.gain3(0.5);
  const project = structuredClone(engine.project);
  project.tracks[0].solo = true;
  engine.setProject(project);
  mixer.onProject(engine.project);
  assert.equal(local.gain.value, 0);
  project.tracks[0].solo = false;
  engine.setProject(project);
  mixer.onProject(engine.project);
  assert.equal(local.gain.value, 0.5);
});

test('mixer: project-owned values go through hooks, never straight to the strips', () => {
  const { mixer, calls, engine } = mixerRig();
  const before = engine.graph.channels.get('keys').gain.gain.value;
  mixer.params.gain1(0.2);
  mixer.params.pan2(0.5);
  mixer.params.mute1(1);
  mixer.params.solo2(1);
  mixer.params.master(0.9);
  assert.deepEqual(calls.track, [['keys', { gain: 0.2 }], ['drums', { pan: 0.5 }], ['keys', { mute: true }], ['drums', { solo: true }]]);
  assert.deepEqual(calls.master, [0.9]);
  assert.equal(engine.graph.channels.get('keys').gain.gain.value, before, 'the project stays the source of truth');
});

test('mixer: aux sends tap the channels (never the returns); returns join the master', () => {
  const { mixer } = mixerRig();
  assert.ok(audible(mixer.inputs.ch1, mixer.outputs['aux1-send']));
  assert.ok(audible(mixer.inputs.ch5, mixer.outputs['aux2-send']));
  assert.ok(audible(mixer.inputs['aux1-return'], mixer.outputs['master-out']));
  assert.ok(audible(mixer.inputs['aux2-return'], mixer.outputs.headphone));
  assert.ok(!wired(mixer.inputs['aux1-return'], mixer.outputs['aux1-send']), 'send -> effect -> return cannot loop');
  mixer.params['aux1-return'](0);
  const gain = mixer.inputs['aux1-return'].out.keys().next().value;
  assert.equal(gain.gain.value, 0);
});

test('mixer: bypass closes every output; hp-level scales the phones feed', () => {
  const { mixer } = mixerRig();
  mixer.setBypassed(true);
  for (const port of ['master-out', 'headphone']) assert.ok(!audible(mixer.inputs.ch1, mixer.outputs[port]), port);
  assert.ok(!audible(mixer.inputs.ch1, mixer.outputs['aux1-send']));
  mixer.setBypassed(false);
  for (const port of ['master-out', 'headphone', 'aux1-send']) assert.ok(audible(mixer.inputs.ch1, mixer.outputs[port]), port);
  mixer.params['hp-level'](0);
  assert.ok(!audible(mixer.inputs.ch1, mixer.outputs.headphone));
});

test('mixer: rebinding to a rebuilt engine graph moves the strips; detach falls back to its own master', () => {
  const { mixer, engine } = mixerRig();
  const oldKeys = mixer.inputs.ch1;
  engine.attachRouting({ onRouting: routing => mixer.bind(routing) });
  engine.detachRouting();
  engine.attachRouting({ onRouting: routing => mixer.bind(routing) });
  assert.notEqual(mixer.inputs.ch1, oldKeys);
  assert.equal(mixer.inputs.ch1, engine.routing.strips.get('keys').input);
  assert.ok(audible(mixer.inputs.ch1, mixer.outputs['master-out']));
  mixer.bind(null);
  assert.ok(audible(mixer.inputs.ch1, mixer.outputs['master-out']), 'standalone mixer sums its local strips');
  mixer.params.master(0.5);
  mixer.dispose();
});

test('mixer without an engine is a plain eight channel mixer', () => {
  const context = new FakeContext();
  const mixer = createMixerAdapter(context, { id: 'mx', params: { gain1: 0.7 } }, {});
  for (let n = 1; n <= 8; n++) assert.ok(audible(mixer.inputs[`ch${n}`], mixer.outputs['master-out']), `ch${n}`);
  mixer.params.gain1(0.4);
  const gain = mixer.inputs.ch1.out.keys().next().value;
  assert.equal(gain.gain.value, 0.4);
  mixer.params.master(0.3);
  assert.equal(mixer.params.hasOwnProperty, undefined);
});

test('mixer reads its channel list from the descriptor', () => {
  const context = new FakeContext();
  const descriptor = { ports: [{ id: 'ch1', dir: 'in', type: 'audio' }, { id: 'ch2', dir: 'in', type: 'audio' }, { id: 'master-out', dir: 'out', type: 'audio' }] };
  const mixer = createMixerAdapter(context, { id: 'mx', params: {} }, { descriptor });
  assert.deepEqual(Object.keys(mixer.inputs), ['ch1', 'ch2']);
  assert.equal(mixer.outputs['aux1-send'], undefined, 'no aux without the descriptor ports');
});

// ---- monitor -------------------------------------------------------------------------

test('monitor: in -> speakers -> destination; phones tap; mute/dim/bypass', () => {
  const context = new FakeContext();
  const timers = createManualTimers();
  const mon = createMonitorAdapter(context, { id: 'm', params: { level: 0.8 } }, { timers });
  assert.ok(audible(mon.inputs.in, context.destination));
  assert.ok(audible(mon.inputs.in, mon.outputs.headphone));
  assert.ok(wired(mon.outputs.speakers, context.destination));
  mon.params.mute(1);
  assert.ok(!audible(mon.inputs.in, context.destination));
  assert.ok(audible(mon.inputs.in, mon.outputs.headphone), 'phones are independent of the speaker mute');
  mon.params.mute(0);
  mon.params.dim(1);
  const dim = [...context.nodes].find(n => n.kind === 'gain' && n.gain.value === 0.1);
  assert.ok(dim, 'dim is -20 dB');
  mon.params.dim(0);
  mon.setBypassed(true);
  assert.ok(!audible(mon.inputs.in, context.destination));
  assert.ok(!audible(mon.inputs.in, mon.outputs.headphone));
  mon.setBypassed(false);
  mon.params['hp-level'](0);
  assert.ok(!audible(mon.inputs.in, mon.outputs.headphone));
  mon.dispose();
  assert.ok(!wired(mon.outputs.speakers, context.destination));
});

test('monitor: phones sink attach/detach', () => {
  const context = new FakeContext();
  const sink = context.createGain();
  const mon = createMonitorAdapter(context, { id: 'm', params: {} }, { phonesSink: sink });
  assert.ok(audible(mon.inputs.in, sink));
  const other = context.createGain();
  mon.attachPhonesSink(other);
  assert.ok(!wired(mon.outputs.headphone, sink));
  assert.ok(wired(mon.outputs.headphone, other));
  mon.attachPhonesSink(null);
  assert.ok(!wired(mon.outputs.headphone, other));
});

// ---- microphone -----------------------------------------------------------------------

function fakeMedia() {
  const track = { stopped: false, stop() { this.stopped = true; } };
  const state = { calls: 0, constraints: null, track, release: null };
  const mediaDevices = {
    getUserMedia(constraints) {
      state.calls++;
      state.constraints = constraints;
      if (state.reject) return Promise.reject(state.reject);
      if (state.hold) return new Promise(resolve => { state.release = () => resolve({ getTracks: () => [track] }); });
      return Promise.resolve({ getTracks: () => [track] });
    },
  };
  return { mediaDevices, state, track };
}

test('input adapter never touches the microphone until armed; arm is idempotent; release stops tracks', async () => {
  const context = new FakeContext();
  const { mediaDevices, state, track } = fakeMedia();
  const events = [];
  const adapter = createInputAdapter(context, { id: 'in1', params: {} }, { mediaDevices, onStatus: e => events.push(e.status) });
  assert.equal(state.calls, 0, 'creating the adapter requests nothing');
  assert.equal(adapter.status, 'idle');
  assert.equal(await adapter.arm(), 'live');
  assert.equal(await adapter.arm(), 'live');
  assert.equal(state.calls, 1);
  assert.equal(state.constraints.video, false);
  assert.equal(state.constraints.audio.echoCancellation, false);
  const source = context.nodes.find(n => n.kind === 'mediastream');
  assert.ok(audible(source, adapter.outputs.out), 'live mic reaches the out jack');
  adapter.setBypassed(true);
  assert.ok(!audible(source, adapter.outputs.out));
  adapter.release();
  assert.equal(track.stopped, true);
  assert.equal(adapter.status, 'idle');
  assert.ok(!wired(source, adapter.outputs.out));
  assert.deepEqual(events, ['arming', 'live', 'idle']);
});

test('input adapter: denied, unsupported, failed and resumed-from-suspended states', async () => {
  const context = new FakeContext();
  const denied = fakeMedia();
  denied.state.reject = Object.assign(new Error('blocked'), { name: 'NotAllowedError' });
  const a = createInputAdapter(context, { id: 'a', params: {} }, { mediaDevices: denied.mediaDevices });
  assert.equal(await a.arm(), 'denied');
  const b = createInputAdapter(context, { id: 'b', params: {} }, {});
  assert.equal(await b.arm(), 'unsupported');
  const failing = fakeMedia();
  failing.state.reject = new Error('device busy');
  const c = createInputAdapter(context, { id: 'c', params: {} }, { mediaDevices: failing.mediaDevices });
  assert.equal(await c.arm(), 'error');
  assert.equal(context.nodes.some(n => n.kind === 'mediastream'), false, 'no stream source without a stream');
  context.state = 'suspended';
  let resumed = 0;
  context.resume = async () => { resumed++; context.state = 'running'; };
  const ok = fakeMedia();
  const d = createInputAdapter(context, { id: 'd', params: {} }, { mediaDevices: ok.mediaDevices });
  assert.equal(await d.arm(), 'live');
  assert.equal(resumed, 1, 'arming from a gesture resumes a suspended context');
});

test('input adapter: dispose while the permission prompt is open stops the late stream', async () => {
  const context = new FakeContext();
  const { mediaDevices, state, track } = fakeMedia();
  state.hold = true;
  const adapter = createInputAdapter(context, { id: 'a', params: {} }, { mediaDevices });
  const pending = adapter.arm();
  await Promise.resolve();
  await Promise.resolve();
  adapter.dispose();
  state.release();
  await pending;
  assert.equal(track.stopped, true);
  assert.equal(context.nodes.some(n => n.kind === 'mediastream'), false);
});

test('runtime.armInput reaches adapters with arm() and reports unsupported otherwise', async () => {
  const context = new FakeContext();
  const { mediaDevices } = fakeMedia();
  const runtime = new RackRuntime({ context, deps: FALLBACK_DEPS, services: { mediaDevices }, timers: createManualTimers() });
  runtime.apply({ devices: [{ id: 'rec', kind: 'recorder', bypassed: false, params: {} }, { id: 'mon', kind: 'monitor', bypassed: false, params: {} }], cables: [] });
  assert.equal(await runtime.armInput('rec'), 'live');
  assert.equal(await runtime.armInput('mon'), 'unsupported');
  assert.equal(await runtime.armInput('ghost'), 'unsupported');
  runtime.dispose();
});

test('recorder adapter: line + mic sum into tap; playback is silent until fed; mic needs a gesture', async () => {
  const context = new FakeContext();
  const { mediaDevices, state } = fakeMedia();
  const rec = createRecorderAdapter(context, { id: 'r', params: { 'input-gain': 0.7 } }, { mediaDevices });
  assert.ok(audible(rec.inputs.in, rec.tap));
  assert.ok(audible(rec.inputs.mic, rec.tap));
  assert.ok(!audible(rec.inputs.in, rec.outputs.out), 'recording input never leaks to the playback jack');
  assert.ok(audible(rec.playback, rec.outputs.out));
  assert.equal(state.calls, 0);
  assert.equal(await rec.arm(), 'live');
  assert.ok(audible(context.nodes.find(n => n.kind === 'mediastream'), rec.tap));
  rec.params['input-gain'](0);
  assert.ok(!audible(rec.inputs.mic, rec.tap), 'input gain at zero mutes the mic path');
  rec.setBypassed(true);
  assert.ok(!audible(rec.playback, rec.outputs.out));
  rec.dispose();
});

// ---- plugin shim ------------------------------------------------------------------------

function fakePluginInstance(context, { inputs = 1, ...overrides } = {}) {
  const node = context.createGain();
  node.numberOfInputs = inputs;
  const calls = [];
  return {
    node, calls, latencySamples: 128,
    params: [{ id: 'cutoff', name: 'Cutoff', min: 0, max: 1, default: 0.5, unit: '' }],
    setParam: (id, value) => calls.push(['setParam', id, value]),
    getParam: () => 0,
    saveState: () => Uint8Array.from([5, 6, 7]),
    loadState: bytes => calls.push(['loadState', [...bytes]]),
    createGui: async () => ({ gui: true }),
    destroyGui: () => calls.push(['destroyGui']),
    send: (bytes, t) => calls.push(['send', bytes, t]),
    dispose: () => calls.push(['dispose']),
    ...overrides,
  };
}

const pluginDevice = (state = '') => ({ id: 'p', params: {}, plugin: { adapter: 'wclap', pluginId: 'x', version: '1', assetSha256: '', state } });

test('plugin shim: pass-through placeholder, then wet path once the instance is ready', async () => {
  const context = new FakeContext();
  const instance = fakePluginInstance(context);
  const statuses = [];
  const adapter = createPluginAdapter(context, pluginDevice(bytesToBase64(Uint8Array.from([9, 9]))), {
    loadPlugin: async (descriptor, options) => { assert.equal(options.context, context); assert.equal(options.deviceId, 'p'); return instance; },
    onStatus: e => statuses.push(e.status),
  });
  const noNode = n => n !== instance.node;
  assert.equal(adapter.status.state, 'loading');
  assert.ok(audible(adapter.inputs.in, adapter.outputs.out, { passThrough: noNode }), 'dry while loading');
  await adapter.whenSettled();
  assert.equal(adapter.status.state, 'ready');
  assert.deepEqual(instance.calls[0], ['loadState', [9, 9]]);
  assert.ok(audible(adapter.inputs.in, instance.node));
  assert.ok(audible(instance.node, adapter.outputs.out));
  assert.ok(!audible(adapter.inputs.in, adapter.outputs.out, { passThrough: noNode }), 'dry closed when wet');
  adapter.setBypassed(true);
  assert.ok(audible(adapter.inputs.in, adapter.outputs.out, { passThrough: noNode }), 'bypass = pass-through');
  assert.ok(!audible(instance.node, adapter.outputs.out));
  adapter.setBypassed(false);
  assert.equal(adapter.latencySamples, 128);
  assert.deepEqual(statuses, ['loading', 'ready']);
  assert.equal(adapter.saveState(), bytesToBase64(Uint8Array.from([5, 6, 7])));
  adapter.params.gain(-6.0206);
  adapter.dispose();
  assert.deepEqual(instance.calls.slice(-2), [['destroyGui'], ['dispose']]);
  assert.equal(adapter.instance, null);
});

test('plugin shim: sidechain feeds input 1 of multi-input nodes; instruments take no audio input', async () => {
  const context = new FakeContext();
  const fx = fakePluginInstance(context, { inputs: 2 });
  const a = createPluginAdapter(context, pluginDevice(), { loadPlugin: async () => fx });
  await a.whenSettled();
  assert.ok(context.connectCalls.some(([from, to, , input]) => from === a.inputs.sidechain && to === fx.node && input === 1));
  const synth = fakePluginInstance(context, { inputs: 0 });
  const b = createPluginAdapter(context, pluginDevice(), { loadPlugin: () => synth });
  await b.whenSettled();
  assert.ok(!wired(b.inputs.in, synth.node), 'an instrument has no audio input');
  assert.ok(audible(synth.node, b.outputs.out));
});

test('plugin shim: missing, failing and malformed plugins stay pass-through placeholders and keep their saved state', async () => {
  const context = new FakeContext();
  const saved = bytesToBase64(Uint8Array.from([1, 2, 3, 4]));
  const none = createPluginAdapter(context, { id: 'n', params: {} }, {});
  assert.equal(none.status.state, 'empty');
  const noLoader = createPluginAdapter(context, pluginDevice(saved), {});
  assert.equal(noLoader.status.state, 'empty');
  assert.equal(noLoader.saveState(), saved);
  const failing = createPluginAdapter(context, pluginDevice(saved), { loadPlugin: async () => { throw new Error('wasm trap'); } });
  await failing.whenSettled();
  assert.equal(failing.status.state, 'failed');
  assert.match(failing.status.error, /wasm trap/);
  assert.ok(audible(failing.inputs.in, failing.outputs.out), 'signal still passes');
  assert.equal(failing.saveState(), saved);
  const disposed = [];
  const bad = createPluginAdapter(context, pluginDevice(saved), { loadPlugin: async () => ({ node: {}, dispose: () => disposed.push(1) }) });
  await bad.whenSettled();
  assert.equal(bad.status.state, 'failed');
  assert.equal(disposed.length, 1, 'a rejected instance is still disposed');
  const junk = createPluginAdapter(context, pluginDevice(saved), { loadPlugin: () => 42 });
  await junk.whenSettled();
  assert.equal(junk.status.state, 'failed');
  const wire = fakePluginInstance(context, { node: { connect() { throw new Error('bad node'); }, numberOfInputs: 1 } });
  const broken = createPluginAdapter(context, pluginDevice(), { loadPlugin: async () => wire });
  await broken.whenSettled();
  assert.equal(broken.status.state, 'failed');
});

test('plugin shim: state restore errors do not unload the plugin; dispose during load cleans up', async () => {
  const context = new FakeContext();
  const instance = fakePluginInstance(context, { loadState: () => { throw new Error('bad blob'); } });
  const adapter = createPluginAdapter(context, pluginDevice(bytesToBase64(Uint8Array.from([1]))), { loadPlugin: async () => instance });
  await adapter.whenSettled();
  assert.equal(adapter.status.state, 'ready');
  assert.match(adapter.status.error, /bad blob/);
  let release;
  const late = fakePluginInstance(context);
  const early = createPluginAdapter(context, pluginDevice(), { loadPlugin: () => new Promise(resolve => { release = () => resolve(late); }) });
  early.dispose();
  release();
  await early.whenSettled();
  assert.deepEqual(late.calls, [['dispose']], 'late instance is disposed, never wired');
  assert.ok(!wired(early.inputs.in, late.node));
});

test('plugin shim: MIDI goes to send(); falls back to noteOn/noteOff; ignored while bypassed or not ready', async () => {
  const context = new FakeContext();
  const instance = fakePluginInstance(context);
  const adapter = createPluginAdapter(context, pluginDevice(), { loadPlugin: async () => instance });
  adapter.midi({ status: 0x90, d1: 60, d2: 100, t: 1 });
  await adapter.whenSettled();
  assert.equal(instance.calls.filter(c => c[0] === 'send').length, 0, 'not ready yet');
  adapter.midi({ status: 0x90, d1: 60, d2: 100, t: 1.5 });
  assert.deepEqual(instance.calls.at(-1), ['send', [0x90, 60, 100], 1.5]);
  adapter.setBypassed(true);
  adapter.midi({ status: 0x90, d1: 61, d2: 100, t: 2 });
  assert.equal(instance.calls.filter(c => c[0] === 'send').length, 1);
  adapter.setBypassed(false);
  adapter.midi(null);
  const noSend = fakePluginInstance(context, { send: undefined, noteOn: (m, t) => noSend.calls.push(['on', m, t]), noteOff: (m, t) => noSend.calls.push(['off', m, t]) });
  const b = createPluginAdapter(context, pluginDevice(), { loadPlugin: async () => noSend });
  await b.whenSettled();
  b.midi({ status: 0x90, d1: 60, d2: 90, t: 1 });
  b.midi({ status: 0x90, d1: 60, d2: 0, t: 2 });
  b.midi({ status: 0x80, d1: 60, d2: 0, t: 3 });
  assert.deepEqual(noSend.calls.map(c => c[0]), ['on', 'off', 'off']);
  const thrower = fakePluginInstance(context, { send: () => { throw new Error('x'); } });
  const c = createPluginAdapter(context, pluginDevice(), { loadPlugin: async () => thrower });
  await c.whenSettled();
  assert.doesNotThrow(() => c.midi({ status: 0x90, d1: 60, d2: 90, t: 1 }));
});

test('plugin shim: native params are held until ready and replayed; GUI is separate from audio', async () => {
  const context = new FakeContext();
  const instance = fakePluginInstance(context);
  const adapter = createPluginAdapter(context, pluginDevice(), { loadPlugin: async () => instance });
  adapter.setParam('cutoff', 0.3);
  adapter.setParam('__proto__', 1);
  adapter.setParam('x'.repeat(65), 1);
  adapter.setParam('cutoff', NaN);
  await adapter.whenSettled();
  assert.deepEqual(instance.calls.filter(c => c[0] === 'setParam'), [['setParam', 'cutoff', 0.3]]);
  adapter.setParam('cutoff', 0.6);
  assert.deepEqual(instance.calls.at(-1), ['setParam', 'cutoff', 0.6]);
  assert.deepEqual(await adapter.createGui({}, { width: 1, height: 1 }), { gui: true });
  adapter.destroyGui();
  assert.ok(audible(instance.node, adapter.outputs.out), 'closing the editor leaves the audio path alone');
  assert.equal(await createPluginAdapter(context, pluginDevice(), {}).createGui({}, {}), null);
});

test('checkPluginInstance accepts the contract and names the first violation', () => {
  const context = new FakeContext();
  assert.equal(checkPluginInstance(fakePluginInstance(context)), null);
  assert.equal(checkPluginInstance({ dispose() {}, node: null }), null);
  assert.match(checkPluginInstance(null), /instance object/);
  assert.match(checkPluginInstance({}), /dispose/);
  assert.match(checkPluginInstance({ dispose() {}, node: {} }), /AudioNode/);
  assert.match(checkPluginInstance({ dispose() {}, setParam: 3 }), /setParam/);
});

test('plugin adapter in a runtime: identity change rebuilds the instance, states can be snapshotted', async () => {
  const context = new FakeContext();
  const created = [];
  const runtime = new RackRuntime({
    context, deps: FALLBACK_DEPS, timers: createManualTimers(),
    services: { loadPlugin: async descriptor => { const i = fakePluginInstance(context); created.push([descriptor.pluginId, i]); return i; } },
  });
  const rack = pluginId => ({ devices: [{ id: 'p', kind: 'plugin-wclap', bypassed: false, params: { gain: 0 }, plugin: { adapter: 'wclap', pluginId, version: '1', assetSha256: '', state: '' } }], cables: [] });
  runtime.apply(rack('one'));
  await runtime.getAdapter('p').whenSettled();
  runtime.apply(rack('one'));
  assert.equal(created.length, 1, 'same identity keeps the instance');
  runtime.apply(rack('two'));
  await runtime.getAdapter('p').whenSettled();
  assert.equal(created.length, 2);
  runtime.flush();
  assert.deepEqual(created[0][1].calls.at(-1), ['dispose'], 'old instance disposed');
  assert.deepEqual({ ...runtime.snapshotPluginStates() }, { p: bytesToBase64(Uint8Array.from([5, 6, 7])) });
  runtime.dispose();
  assert.deepEqual(created[1][1].calls.at(-1), ['dispose']);
});

// ---- passive / patchbay ------------------------------------------------------------------

test('passive adapter: descriptor-driven jacks, summed tap, silent outs until fed', () => {
  const context = new FakeContext();
  const descriptor = { ports: [
    { id: 'in', dir: 'in', type: 'audio', channels: 2 }, { id: 'mic', dir: 'in', type: 'audio', channels: 1 },
    { id: 'out', dir: 'out', type: 'audio', channels: 2 }, { id: 'link', dir: 'in', type: 'link' },
  ] };
  const unit = createPassiveAdapter(context, { id: 'u', params: {} }, { descriptor });
  assert.deepEqual(Object.keys(unit.inputs), ['in', 'mic']);
  assert.deepEqual(Object.keys(unit.outputs), ['out']);
  assert.ok(audible(unit.inputs.in, unit.tap));
  assert.ok(audible(unit.inputs.mic, unit.tap));
  assert.ok(!audible(unit.inputs.in, unit.outputs.out), 'inputs never leak to outputs');
  assert.ok(audible(unit.source, unit.outputs.out));
  unit.setBypassed(true);
  assert.ok(!audible(unit.source, unit.outputs.out));
  const bare = createPassiveAdapter(context, { id: 'b', params: {} }, {});
  assert.deepEqual([Object.keys(bare.inputs), Object.keys(bare.outputs)], [['in'], ['out']]);
  const sink = createPassiveAdapter(context, { id: 's', params: {} }, { descriptor: { ports: [] } });
  assert.equal(sink.meter, undefined);
  unit.dispose();
});

test('patchbay: normalled points wire in-NN to out-NN; bypass lifts the wires', () => {
  const context = new FakeContext();
  const bay = createPatchbayAdapter(context, { id: 'pb', params: {} }, {});
  assert.equal(Object.keys(bay.inputs).length, 24);
  assert.ok(audible(bay.inputs['in-07'], bay.outputs['out-07']));
  assert.ok(!wired(bay.inputs['in-07'], bay.outputs['out-08']));
  bay.setBypassed(true);
  assert.ok(!wired(bay.inputs['in-07'], bay.outputs['out-07']));
  bay.setBypassed(false);
  assert.ok(wired(bay.inputs['in-07'], bay.outputs['out-07']));
  const custom = createPatchbayAdapter(context, { id: 'c', params: {} }, { descriptor: { paths: [['a', 'b'], [1, 2], ['c', 'd']] } });
  assert.deepEqual(Object.keys(custom.inputs), ['a', 'c']);
});

test('patchbay: jacks are stereo (explicit two channels) unless the descriptor says a jack is mono', () => {
  const context = new FakeContext();
  const bay = createPatchbayAdapter(context, { id: 'pb', params: {} }, {});
  for (const node of [bay.inputs['in-01'], bay.outputs['out-01'], bay.inputs['in-24']]) {
    assert.equal(node.channelCount, 2);
    assert.equal(node.channelCountMode, 'explicit');
    assert.equal(node.channelInterpretation, 'speakers');
  }
  const descriptor = { ports: [{ id: 'm-in', channels: 1 }, { id: 'm-out', channels: 1 }, { id: 's-in', channels: 2 }, { id: 's-out', channels: 2 }], paths: [['m-in', 'm-out'], ['s-in', 's-out']] };
  const mixed = createPatchbayAdapter(context, { id: 'x', params: {} }, { descriptor });
  assert.notEqual(mixed.inputs['m-in'].channelCountMode, 'explicit', 'a mono jack keeps the default layout');
  assert.equal(mixed.inputs['s-in'].channelCountMode, 'explicit');
});

test('device -> patchbay -> device: the real descriptors let a unit feed a point and the point feed a unit', async () => {
  const { loadCoreDeps } = await import('../src/rack/audio/core-deps.js');
  const { addDevice, connect, createDefaultRack } = await import('../src/rack/core/rack-state.js');
  const deps = await loadCoreDeps();
  assert.equal(deps.authoritative, true);
  let rack = addDevice(createDefaultRack(), { kind: 'patchbay', id: 'bay', cabinet: 'tools' }).state;
  rack = connect(rack, { from: { device: 'synth', port: 'out' }, to: { device: 'bay', port: 'in-07' } }).state;
  rack = connect(rack, { from: { device: 'bay', port: 'out-07' }, to: { device: 'monitor', port: 'in' } }).state;
  const context = new FakeContext();
  const runtime = new RackRuntime({ context, deps, timers: createManualTimers() });
  const report = runtime.apply(rack);
  assert.deepEqual(report.unresolved, []);
  assert.deepEqual(report.errors, []);
  assert.equal(report.adapters.bay, 'patchbay');
  const bay = runtime.getAdapter('bay');
  const synth = runtime.getAdapter('synth');
  const monitor = runtime.getAdapter('monitor');
  assert.ok(audible(synth.outputs.out, bay.inputs['in-07'], { passThrough: n => n !== bay.outputs['out-07'] }), 'synth reaches point 7 in');
  assert.ok(audible(bay.inputs['in-07'], monitor.inputs.in), 'point 7 in reaches the monitor through its straight wire');
  assert.ok(!wired(bay.inputs['in-07'], bay.outputs['out-08']), 'other points stay separate');
  assert.equal(bay.inputs['in-07'].channelCountMode, 'explicit');
  runtime.apply({ ...rack, devices: rack.devices.map(d => (d.id === 'bay' ? { ...d, bypassed: true } : d)) });
  assert.ok(!wired(bay.inputs['in-07'], bay.outputs['out-07']), 'a bypassed patchbay lifts its wires');
  runtime.dispose();
});

// ---- unified: real rack core ----------------------------------------------------------------

test('the default rack from rack-core applies cleanly: every audio cable resolves to a jack', async (t) => {
  let core;
  try {
    core = { ...(await import('../src/rack/core/rack-state.js')), ...(await import('../src/rack/audio/core-deps.js')) };
  } catch { t.skip('rack core not present'); return; }
  const deps = await core.loadCoreDeps();
  if (!deps.authoritative) { t.skip('rack core validators not present'); return; }
  const context = new FakeContext();
  const runtime = new RackRuntime({ context, deps, timers: createManualTimers() });
  const rack = core.createDefaultRack();
  const report = runtime.apply(rack);
  assert.deepEqual(report.unresolved, []);
  assert.deepEqual(report.errors, []);
  const audioCables = rack.cables.filter(c => !/^link|clock/.test(c.from.port) && !/midi/.test(c.from.port));
  assert.equal(report.audioCables, audioCables.length);
  assert.ok(report.midiRoutes.some(r => r.to === 'synth'));
  for (const device of rack.devices) assert.ok(runtime.getAdapter(device.id), device.id);
  assert.throws(() => runtime.apply({ ...rack, version: 2 }), /version/i);
  assert.throws(() => runtime.apply({ devices: [], cables: [] }), Error, 'partial states fail the authoritative validator');
  runtime.dispose();
});
