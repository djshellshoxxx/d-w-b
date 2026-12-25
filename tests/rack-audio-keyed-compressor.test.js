// Keyed compressor (the Press unit's sidechain): the DSP block against an independent reference, the worklet source
// run in a sandbox with a fake worklet scope, the worklet and ScriptProcessor builders, and the adapter's keyed path.
// MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { keyedCompressorBlock, keyedWorkletSource, createKeyedProcessor, loadKeyedWorklet, KEYED_PROCESSOR, FALLBACK_BLOCK } from '../src/rack/audio/keyed-compressor.js';
import { createCompressorAdapter } from '../src/rack/audio/adapters/effect-compressor.js';
import { nativeReductionDb } from '../src/rack/audio/adapters/effect.js';
import { RackRuntime, createDefaultRegistry, FALLBACK_DEPS } from '../src/rack/audio/index.js';
import { FakeContext, FakeNode, createManualTimers, audible, wired, xorshift } from './rack-audio-fake.js';

const RATE = 48000;
const P = { threshold: -30, ratio: 4, attack: 2, release: 80 };

// ---- reference: the textbook design written independently (dB domain, one channel loop, no blocks) ----------------
function reference(main, key, { threshold, ratio, attack, release }, rate = RATE) {
  const aA = Math.exp(-1 / (attack / 1000 * rate)), aR = Math.exp(-1 / (release / 1000 * rate));
  const out = main.map(ch => new Float32Array(ch.length));
  const reduction = new Float64Array(main[0].length);
  let yl = 0;
  for (let n = 0; n < main[0].length; n++) {
    const peak = Math.max(...key.map(ch => Math.abs(ch[n])));
    const xdb = peak > 1e-6 ? 20 * Math.log10(peak) : -120;
    const ydb = xdb <= threshold ? xdb : threshold + (xdb - threshold) / ratio;
    const xg = xdb - ydb;
    yl = xg > yl ? aA * yl + (1 - aA) * xg : aR * yl + (1 - aR) * xg;
    if (yl < 1e-9) yl = 0;
    reduction[n] = yl;
    for (let c = 0; c < main.length; c++) out[c][n] = main[c][n] * 10 ** (-yl / 20);
  }
  return { out, reduction };
}

const tone = (frames, freq, amp, from = 0) => Float32Array.from({ length: frames }, (_, n) => (n >= from ? amp * Math.sin(2 * Math.PI * freq * n / RATE) : 0));
const noise = (frames, seed, amp) => { const r = xorshift(seed).next; return Float32Array.from({ length: frames }, () => (r() * 2 - 1) * amp); };

function runBlocks(main, key, params, sizes) {
  const frames = main[0].length;
  const out = main.map(() => new Float32Array(frames));
  const state = { gr: 0 };
  let at = 0, i = 0;
  while (at < frames) {
    const size = Math.min(sizes[i++ % sizes.length], frames - at);
    const slice = chs => chs.map(ch => ch.subarray(at, at + size));
    keyedCompressorBlock(state, slice(main), key ? slice(key) : key, slice(out), size, RATE, params.threshold, params.ratio, params.attack, params.release);
    at += size;
  }
  return { out, state };
}

const maxDiff = (a, b) => { let m = 0; for (let c = 0; c < a.length; c++) for (let i = 0; i < a[c].length; i++) m = Math.max(m, Math.abs(a[c][i] - b[c][i])); return m; };

test('block DSP equals the independent reference for stereo signals, any block split', () => {
  const frames = 24000;
  const main = [tone(frames, 220, 0.6), tone(frames, 330, 0.5)];
  const key = [noise(frames, 7, 0.9), noise(frames, 8, 0.2)].map((ch, i) => ch.map((v, n) => v * (n > 6000 && n < 15000 ? 1 : 0.02) * (i + 1)));
  const want = reference(main, key, P);
  for (const sizes of [[128], [1], [512, 7, 1024], [frames]]) {
    const got = runBlocks(main, key, P, sizes);
    assert.ok(maxDiff(got.out, want.out) < 1e-5, `block sizes ${sizes}: ${maxDiff(got.out, want.out)}`);
  }
  assert.ok(want.reduction.some(r => r > 5), 'the loud key part really compresses (the test is not vacuous)');
});

test('the key, not the main signal, decides the reduction', () => {
  const frames = 9600;
  const loudMain = [tone(frames, 440, 0.8), tone(frames, 440, 0.8)];
  const quietKey = [new Float32Array(frames), new Float32Array(frames)];
  const loudKey = [tone(frames, 1000, 0.9), tone(frames, 1000, 0.9)];
  const open = runBlocks(loudMain, quietKey, P, [128]);
  assert.ok(maxDiff(open.out, loudMain) < 1e-6, 'a silent key leaves a loud main untouched');
  const keyed = runBlocks(loudMain, loudKey, P, [128]);
  assert.ok(keyed.state.gr > 10, `a loud key reduces the quiet-keyed main: ${keyed.state.gr} dB`);
  const tail = keyed.out[0].subarray(frames - 480);
  const peak = Math.max(...tail.map(Math.abs));
  assert.ok(Math.abs(20 * Math.log10(peak / 0.8) + keyed.state.gr) < 0.5, 'the main is attenuated by the reported reduction');
});

test('steady key level: reduction = (level - threshold) * (1 - 1/ratio); attack and release follow their time constants', () => {
  const run = (frames, key) => { const s = { gr: 0 }; const out = [new Float32Array(frames)]; keyedCompressorBlock(s, [new Float32Array(frames).fill(0.1)], key, out, frames, RATE, -30, 4, 10, 100); return s.gr; };
  const dc = (frames, v) => [new Float32Array(frames).fill(v)];
  const level = 20 * Math.log10(0.5);
  const target = (level + 30) * (1 - 1 / 4);
  assert.ok(Math.abs(run(RATE, dc(RATE, 0.5)) - target) < 1e-6, 'one second of a steady key reaches the static curve');
  // attack: after one attack time constant (10 ms) the reduction is 1 - 1/e of the target
  const attackFrames = Math.round(0.010 * RATE);
  assert.ok(Math.abs(run(attackFrames, dc(attackFrames, 0.5)) / target - (1 - Math.exp(-1))) < 0.002, 'attack time constant');
  // release: key stops after reaching the target; one release time constant (100 ms) later it is target / e
  const frames = RATE, key = [new Float32Array(frames)];
  key[0].fill(0.5, 0, RATE / 2);
  const released = (() => { const s = { gr: 0 }; keyedCompressorBlock(s, [new Float32Array(frames).fill(0.1)], key.map(c => c.subarray(0, RATE / 2)), [new Float32Array(RATE / 2)], RATE / 2, RATE, -30, 4, 10, 100);
    const after = Math.round(0.100 * RATE); keyedCompressorBlock(s, [new Float32Array(after).fill(0.1)], [new Float32Array(after)], [new Float32Array(after)], after, RATE, -30, 4, 10, 100); return s.gr; })();
  assert.ok(Math.abs(released / target - Math.exp(-1)) < 0.002, `release time constant: ${released / target}`);
});

test('no key connected: the main signal keys itself; no main: silence; hostile samples never reach the output', () => {
  const frames = 4800;
  const main = [tone(frames, 440, 0.9)];
  const selfKeyed = runBlocks(main, [], P, [128]);
  const missing = runBlocks(main, null, P, [128]);
  assert.ok(maxDiff(selfKeyed.out, missing.out) === 0, 'an empty key list and a missing one behave alike');
  assert.ok(selfKeyed.state.gr > 5, 'a loud main compresses itself');
  const nothing = [new Float32Array(16).fill(7)];
  keyedCompressorBlock({ gr: 0 }, [], [], nothing, 16, RATE, -30, 4, 10, 100);
  assert.deepEqual([...nothing[0]], new Array(16).fill(0));
  const bad = [Float32Array.from([NaN, Infinity, -Infinity, 0.5, 1e9])];
  const out = [new Float32Array(5)];
  keyedCompressorBlock({ gr: 0 }, bad, bad, out, 5, RATE, -30, 4, 10, 100);
  assert.ok([...out[0]].every(Number.isFinite), 'finite output');
  assert.equal(out[0][0], 0);
  const mono = [Float32Array.from([0.1, 0.1])], stereoOut = [new Float32Array(2), new Float32Array(2)];
  keyedCompressorBlock({ gr: 0 }, mono, [], stereoOut, 2, RATE, 0, 1, 10, 100);
  assert.deepEqual([...stereoOut[0]], [...stereoOut[1]], 'a mono main feeds both output channels');
});

test('the worklet module source runs in a worklet-like scope and processes exactly like the block function', () => {
  const registered = {};
  class Base { constructor() { this.port = { onmessage: null, messages: [], postMessage(m) { this.messages.push(m); } }; } }
  const factory = new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', `${keyedWorkletSource()}\nreturn DwbKeyedCompressor;`);
  const Processor = factory(Base, (name, cls) => { registered[name] = cls; }, RATE);
  assert.equal(registered[KEYED_PROCESSOR], Processor);
  assert.deepEqual(Processor.parameterDescriptors.map(d => d.name), ['threshold', 'ratio', 'attack', 'release']);
  const processor = new Processor();
  const frames = 128 * 40;
  const main = [tone(frames, 440, 0.7), tone(frames, 440, 0.7)], key = [tone(frames, 1000, 0.9), tone(frames, 1000, 0.9)];
  const want = runBlocks(main, key, P, [128]);
  const got = main.map(() => new Float32Array(frames));
  for (let at = 0; at < frames; at += 128) {
    const keep = process => process;
    const params = { threshold: [P.threshold], ratio: [P.ratio], attack: [P.attack], release: [P.release] };
    assert.equal(keep(processor.process([main.map(c => c.subarray(at, at + 128)), key.map(c => c.subarray(at, at + 128))], [got.map(c => c.subarray(at, at + 128))], params)), true);
  }
  assert.equal(maxDiff(got, want.out), 0);
  assert.ok(processor.port.messages.length >= 2 && processor.port.messages.every(Number.isFinite), 'the reduction is posted to the main thread');
  assert.equal(processor.process([[], []], [[]], { threshold: [-30], ratio: [4], attack: [2], release: [80] }), true, 'an output without channels is tolerated');
  processor.port.onmessage({ data: 'stop' });
  assert.equal(processor.process([main, key], [got], { threshold: [-30], ratio: [4], attack: [2], release: [80] }), false, 'stop ends the processor');
});

// ---- builders -------------------------------------------------------------------------------------------------------

function withWorkletGlobals(fn) {
  const saved = { Blob: globalThis.Blob, URL: globalThis.URL, AudioWorkletNode: globalThis.AudioWorkletNode };
  return async () => {
    const created = [], revoked = [];
    globalThis.URL = Object.assign(function URLShim() {}, { createObjectURL: () => `blob:fake-${created.push(1)}`, revokeObjectURL: url => revoked.push(url) });
    globalThis.AudioWorkletNode = class extends FakeNode {
      constructor(context, name, options) {
        super(context, 'worklet', { workletName: name, options, parameters: new Map(Object.keys(options.parameterData).map(k => [k, { value: options.parameterData[k] }])), port: { messages: [], onmessage: null, postMessage(m) { this.messages.push(m); } } });
        context.workletNodes.push(this);
      }
    };
    try { await fn({ created, revoked }); } finally { Object.assign(globalThis, saved); }
  };
}

function workletContext({ fail = false } = {}) {
  const context = new FakeContext();
  context.workletNodes = [];
  context.modules = [];
  context.audioWorklet = { addModule: async url => { context.modules.push(url); if (fail) throw new Error('module failed'); } };
  return context;
}

test('loadKeyedWorklet adds the module once per context from a revoked blob URL; failure and absence resolve false', withWorkletGlobals(async ({ created, revoked }) => {
  const context = workletContext();
  assert.equal(await loadKeyedWorklet(context), true);
  assert.equal(await loadKeyedWorklet(context), true);
  assert.equal(context.modules.length, 1, 'once per context');
  assert.equal(created.length, 1);
  assert.deepEqual(revoked, ['blob:fake-1']);
  assert.equal(await loadKeyedWorklet(workletContext({ fail: true })), false);
  assert.equal(await loadKeyedWorklet(new FakeContext()), false, 'no audioWorklet');
  assert.equal(await loadKeyedWorklet(null), false);
}));

test('createKeyedProcessor: a worklet node with two inputs; parameters pass through; dispose stops the processor', withWorkletGlobals(async () => {
  const context = workletContext();
  const main = context.createGain(), key = context.createGain(), destination = context.createGain();
  const processor = await createKeyedProcessor(context, P);
  assert.equal(processor.kind, 'worklet');
  const node = context.workletNodes[0];
  assert.equal(node.workletName, KEYED_PROCESSOR);
  assert.equal(node.options.numberOfInputs, 2);
  assert.deepEqual(node.options.outputChannelCount, [2]);
  processor.connect(main, key, destination);
  assert.ok(context.connectCalls.some(([a, b, o, i]) => a === main && b === node && o === 0 && i === 0), 'main -> input 0');
  assert.ok(context.connectCalls.some(([a, b, o, i]) => a === key && b === node && o === 0 && i === 1), 'key -> input 1');
  assert.ok(wired(main, destination) && wired(key, destination));
  processor.setParam('threshold', -40);
  assert.equal(node.parameters.get('threshold').value, -40);
  processor.setParam('nonsense', 1);
  node.port.onmessage({ data: 7.5 });
  assert.equal(processor.gainReduction(), 7.5);
  node.port.onmessage({ data: 'noise' });
  assert.equal(processor.gainReduction(), 7.5, 'only numbers are taken');
  processor.disconnect();
  assert.ok(!wired(main, destination));
  processor.dispose();
  assert.deepEqual(node.port.messages, ['stop']);
}));

test('createKeyedProcessor without a worklet: a ScriptProcessor runs the same DSP; null when nothing can run it', async () => {
  const none = await createKeyedProcessor({ audioWorklet: null, sampleRate: RATE }, P);
  assert.equal(none, null);
  const context = new FakeContext();
  const processor = await createKeyedProcessor(context, P);
  assert.equal(processor.kind, 'script');
  const script = context.nodes.find(n => n.kind === 'script');
  assert.equal(script.bufferSize, FALLBACK_BLOCK);
  assert.equal(script.inputChannels, 4);
  const main = context.createGain(), key = context.createGain(), destination = context.createGain();
  processor.connect(main, key, destination);
  assert.ok(wired(main, script) && wired(key, script) && wired(script, destination));
  const mergeIn = context.connectCalls.filter(([, to]) => to.kind === 'merger').map(([from, , o, i]) => `${from.kind}:${o}>${i}`);
  assert.deepEqual(mergeIn.sort(), ['splitter:0>0', 'splitter:0>2', 'splitter:1>1', 'splitter:1>3']);
  const frames = FALLBACK_BLOCK * 8;
  const mainCh = [tone(frames, 440, 0.7), tone(frames, 440, 0.7)], keyCh = [tone(frames, 1000, 0.9), tone(frames, 1000, 0.9)];
  const want = runBlocks(mainCh, keyCh, P, [FALLBACK_BLOCK]);
  const got = mainCh.map(() => new Float32Array(frames));
  for (let at = 0; at < frames; at += FALLBACK_BLOCK) {
    const view = chs => ({ length: FALLBACK_BLOCK, numberOfChannels: chs.length, getChannelData: c => chs[c].subarray(at, at + FALLBACK_BLOCK) });
    script.onaudioprocess({ inputBuffer: view([...mainCh, ...keyCh]), outputBuffer: view(got) });
  }
  assert.equal(maxDiff(got, want.out), 0, 'identical to the worklet maths');
  assert.ok(processor.gainReduction() > 5);
  processor.setParam('threshold', 0);
  processor.setParam('ratio', Number.NaN);
  processor.disconnect();
  assert.ok(!wired(main, script));
  processor.dispose();
});

// ---- the adapter -------------------------------------------------------------------------------------------------

test('nativeReductionDb: reduction is a negative dB number (or an AudioParam in old browsers); anything else is "no reading"', () => {
  assert.equal(nativeReductionDb({ reduction: -7.5 }), 7.5);
  assert.equal(nativeReductionDb({ reduction: { value: -3 } }), 3);
  assert.equal(nativeReductionDb({ reduction: 0 }), 0);
  assert.equal(nativeReductionDb({ reduction: 2 }), 0, 'a (never reported) positive value is clamped');
  for (const bad of [{}, null, undefined, { reduction: 'x' }, { reduction: Number.NaN }, { reduction: {} }]) assert.ok(Number.isNaN(nativeReductionDb(bad)));
});

test('compressor adapter: real gain reduction and sidechain state in readTelemetry', () => {
  const context = new FakeContext();
  const adapter = createCompressorAdapter(context, { id: 'c', params: {} }, {});
  const compressor = context.nodes.find(n => n.kind === 'compressor');
  compressor.reduction.value = -9;
  assert.deepEqual(adapter.readTelemetry(), { sidechain: 'open', gainReduction: 9 });
  compressor.reduction.value = 0;
  assert.equal(adapter.readTelemetry().gainReduction, 0);
  compressor.reduction = undefined;
  assert.deepEqual(adapter.readTelemetry(), { sidechain: 'open' }, 'a browser that reports nothing gives no reading, never a made-up one');
  adapter.setBypassed(true);
  assert.equal(adapter.readTelemetry().gainReduction, 0, 'a bypassed unit applies no reduction');
});

test('compressor adapter: a cable on the sidechain jack keys the unit through the keyed processor (ScriptProcessor path)', async () => {
  const context = new FakeContext();
  const adapter = createCompressorAdapter(context, { id: 'c', params: { threshold: -30 } }, {});
  const { in: input, sidechain } = adapter.inputs;
  const out = adapter.outputs.out;
  const compressor = context.nodes.find(n => n.kind === 'compressor');
  assert.ok(audible(input, out, { passThrough: n => n !== sidechain }), 'unpatched: through the native compressor');
  assert.equal(adapter.readTelemetry().sidechain, 'open');
  adapter.setPatched({ in: ['in', 'sidechain'], out: ['out'] });
  assert.equal(adapter.readTelemetry().sidechain, 'pending', 'loading the keyed processor');
  await adapter.whenKeyReady();
  assert.equal(adapter.readTelemetry().sidechain, 'keyed');
  const script = context.nodes.find(n => n.kind === 'script');
  assert.ok(script, 'a processor was built');
  assert.ok(wired(input, script) && wired(sidechain, script), 'main and key both reach the processor');
  assert.ok(audible(script, out), 'the processor feeds the output through the keyed gate');
  assert.ok(!audible(compressor, out), 'the native compressor is no longer heard');
  script.onaudioprocess({ inputBuffer: { length: 8, numberOfChannels: 4, getChannelData: c => new Float32Array(8).fill(c < 2 ? 0.5 : 0.9) }, outputBuffer: { length: 8, numberOfChannels: 2, getChannelData: () => new Float32Array(8) } });
  assert.ok(adapter.readTelemetry().gainReduction > 0, 'the reduction comes from the keyed processor');
  adapter.setBypassed(true);
  assert.ok(!audible(script, out), 'bypass silences the keyed path');
  assert.ok(audible(input, out, { passThrough: n => n !== script }), 'and passes the dry signal');
  adapter.setBypassed(false);
  adapter.setPatched({ in: ['in'], out: ['out'] });
  assert.equal(adapter.readTelemetry().sidechain, 'open');
  assert.ok(!wired(input, script), 'unpatching unlinks the processor');
  assert.ok(audible(compressor, out), 'the native compressor is back');
  adapter.setPatched({ in: ['in', 'sidechain'], out: [] });
  assert.equal(adapter.readTelemetry().sidechain, 'keyed', 'patching again reuses the built processor');
  assert.equal(context.nodes.filter(n => n.kind === 'script').length, 1);
  adapter.dispose();
});

test('compressor adapter: parameters reach the keyed processor; with no way to run it the state says unavailable', async () => {
  const context = new FakeContext();
  const adapter = createCompressorAdapter(context, { id: 'c', params: { threshold: -30 } }, {});
  adapter.setPatched({ in: ['sidechain'], out: [] });
  await adapter.whenKeyReady();
  const block = frames => script.onaudioprocess({ inputBuffer: { length: frames, numberOfChannels: 4, getChannelData: () => new Float32Array(frames).fill(0.9) }, outputBuffer: { length: frames, numberOfChannels: 2, getChannelData: () => new Float32Array(frames) } });
  const script = context.nodes.find(n => n.kind === 'script');
  block(RATE);                                    // one second of a loud key at the default threshold (-30 dB here)
  const before = adapter.readTelemetry().gainReduction;
  assert.ok(Math.abs(before - (20 * Math.log10(0.9) + 30) * 0.75) < 0.05, `threshold -30 dB: ${before}`);
  adapter.params.threshold(-42);
  adapter.params.ratio(99);                       // out of range: ignored everywhere
  block(RATE);
  const after = adapter.readTelemetry().gainReduction;
  assert.ok(Math.abs(after - (20 * Math.log10(0.9) + 42) * 0.75) < 0.05, `threshold -42 dB reaches the keyed processor: ${after}`);
  const bare = new FakeContext();
  bare.createScriptProcessor = undefined;
  const adapter2 = createCompressorAdapter(bare, { id: 'd', params: {} }, {});
  adapter2.setPatched({ in: ['sidechain'], out: [] });
  await adapter2.whenKeyReady();
  assert.equal(adapter2.readTelemetry().sidechain, 'unavailable');
  assert.ok(audible(adapter2.inputs.in, adapter2.outputs.out), 'the unit still passes audio (self-keyed)');
  adapter2.setPatched({ in: ['sidechain'], out: [] });
  assert.equal(adapter2.readTelemetry().sidechain, 'unavailable', 'no retry loop');
  adapter.dispose(); adapter2.dispose();
});

test('the runtime reports patched jacks to adapters (only on change) and merges adapter telemetry into readMeters', () => {
  const context = new FakeContext();
  const registry = createDefaultRegistry();
  const calls = [];
  registry.register('probe', (ctx, device) => {
    const out = ctx.createGain(), inn = ctx.createGain();
    return { inputs: { in: inn, sidechain: ctx.createGain() }, outputs: { out }, params: {}, setPatched: ports => calls.push(ports), readTelemetry: () => ({ gainReduction: 4.5, sidechain: 'keyed', peak: 99, junk: { a: 1 }, long: 'x'.repeat(40), bad: Number.NaN }), dispose() {} };
  });
  registry.register('src', ctx => ({ inputs: {}, outputs: { out: ctx.createGain() }, params: {}, dispose() {} }));
  const runtime = new RackRuntime({ context, registry, timers: createManualTimers(), deps: { ...FALLBACK_DEPS, getKind: () => null } });
  const dev = (id, kind) => ({ id, kind, bypassed: false, params: {} });
  const cab = (id, from, fp, to, tp) => ({ id, from: { device: from, port: fp }, to: { device: to, port: tp } });
  runtime.apply({ devices: [dev('a', 'src'), dev('p', 'probe')], cables: [] });
  assert.deepEqual(calls, [{ in: [], out: [] }]);
  runtime.apply({ devices: [dev('a', 'src'), dev('p', 'probe')], cables: [cab('c1', 'a', 'out', 'p', 'sidechain')] });
  assert.deepEqual(calls.at(-1), { in: ['sidechain'], out: [] });
  const count = calls.length;
  runtime.apply({ devices: [dev('a', 'src'), dev('p', 'probe')], cables: [cab('c1', 'a', 'out', 'p', 'sidechain')] });
  assert.equal(calls.length, count, 'unchanged cabling is not re-announced');
  const reading = runtime.readMeters().p;
  assert.deepEqual({ ...reading }, { peak: 0, rms: 0, gainReduction: 4.5, sidechain: 'keyed' }, 'only real numbers and short labels; peak/rms stay the analyser\'s');
  runtime.dispose();
});
