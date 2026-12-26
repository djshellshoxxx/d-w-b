// The real WCLAP AudioWorklet processor + the real vendored wasm plugins, driven block by block in Node through a fake AudioWorkletGlobalScope:
// sample-exact events at any render quantum (1, 7, 128, 4096), chunk-size determinism, sample rates, state round trip, fail-safe behaviour,
// output sanitising, queue caps and dispose. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProcessor, run, rpc, rmsOf, sameFloats } from './plugin-fake.js';

const GAIN = { rel: 'assets/wclap/clack/clack_plugin_gain.wasm', pluginId: 'org.rust-audio.clack.gain' };
const DAEWAEB_GAIN = { rel: 'assets/wclap/daewaeb-basics/basics.wclap.wasm', pluginId: 'app.daewaeb.gain' };
const DAEWAEB_SYNTH = { rel: 'assets/wclap/daewaeb-basics/basics.wclap.wasm', pluginId: 'app.daewaeb.synth' };
const POLY = { rel: 'assets/wclap/clack/clack_plugin_polysynth.wasm', pluginId: 'org.rust-audio.clack.polysynth' };
const tone = sr => (f, c) => 0.5 * Math.sin(2 * Math.PI * 440 * f / sr) * (c === 0 ? 1 : 0.5);

test('processor announces ready with ports, params and descriptor for every vendored plugin kind', async () => {
  for (const spec of [GAIN, DAEWAEB_GAIN, DAEWAEB_SYNTH, POLY]) {
    const proc = await createProcessor(spec);
    const ready = proc.port.sent.find(m => m.type === 'ready');
    assert.ok(ready, `${spec.pluginId}: ready message`);
    assert.equal(ready.descriptor.id, spec.pluginId);
    assert.ok(ready.params.length >= 1, `${spec.pluginId}: params`);
    assert.ok(ready.audio.outputs.length >= 1, `${spec.pluginId}: an audio output`);
    assert.equal(proc.failed, null);
  }
});

test('a timestamped parameter change lands on the exact sample at every render quantum and chunk size', async () => {
  const sr = 48000, at = 12345, frames = 24000;
  let reference = null;
  for (const [quantum, chunk] of [[128, 128], [1, 1], [7, 3], [4096, 1024], [4096, 4096], [300, 128], [64, 1000]]) {
    const proc = await createProcessor({ ...GAIN, sr, options: { chunkFrames: chunk, maxFrames: Math.max(chunk, 1024) } });
    proc.onMessage({ type: 'events', events: [{ type: 'param', id: 1, value: 0.25, time: at / sr }] });
    const { out } = run(proc, frames, { quantum, input: tone(sr) });
    const x = Float32Array.from({ length: frames }, (_, i) => tone(sr)(i, 0));
    for (let i = Math.max(0, at - 50); i < at; i++) assert.equal(out[0][i], x[i], `q${quantum}/c${chunk}: sample ${i} is untouched before the stamp`);
    assert.ok(Math.abs(out[0][at + 20] - 0.25 * x[at + 20]) < 1e-6, `q${quantum}/c${chunk}: volume applied from the stamped sample`);
    let first = -1; for (let i = 0; i < frames; i++) if (Math.abs(out[0][i] - x[i]) > 1e-7) { first = i; break; }
    // the very first sample after the stamp can coincide with a sine zero crossing, so the first CHANGED sample is within a few samples of the stamp
    assert.ok(first >= at && first <= at + 4, `q${quantum}/c${chunk}: first changed sample ${first} vs stamp ${at}`);
    if (!reference) reference = out; else assert.ok(sameFloats(out[0], reference[0]) && sameFloats(out[1], reference[1]), `q${quantum}/c${chunk}: bit-exact with the 128/128 render`);
  }
});

test('one-sample render quanta and a 4096-frame quantum produce bit-identical audio (instrument with notes)', async () => {
  const sr = 44100, frames = 20000;
  const events = [{ type: 'note_on', time: 1000 / sr, key: 69, velocity: 0.8, channel: 0, noteId: 1 }, { type: 'note_off', time: 12000.0 / sr, key: 69, channel: 0, noteId: 1 }];
  let ref = null;
  for (const quantum of [128, 1, 4096, 50]) {
    const proc = await createProcessor({ ...POLY, sr, options: { chunkFrames: quantum > 1024 ? 1024 : quantum, maxFrames: 1024 } });
    proc.onMessage({ type: 'events', events });
    const { out } = run(proc, frames, { quantum });
    if (!ref) {
      ref = out;
      assert.equal(rmsOf(out[0], 0, 990), 0, 'silent before the note');
      assert.ok(rmsOf(out[0], 2000, 11000) > 0.01, 'audible while held');
    } else assert.ok(sameFloats(out[0], ref[0]), `quantum ${quantum} bit-exact`);
  }
});

test('effect gain is exact at 22050, 44100, 48000 and 96000 Hz, mono input too', async () => {
  for (const sr of [22050, 44100, 48000, 96000]) {
    const proc = await createProcessor({ ...DAEWAEB_GAIN, sr });
    proc.onMessage({ type: 'events', events: [{ type: 'param', id: 0, value: -6, time: 0 }] });
    const { out } = run(proc, sr, { input: tone(sr), inChannels: 1 });
    const x = Float32Array.from({ length: sr }, (_, i) => tone(sr)(i, 0));
    const ratio = rmsOf(out[0], sr / 2, sr) / rmsOf(x, sr / 2, sr);
    assert.ok(Math.abs(20 * Math.log10(ratio) + 6) < 0.01, `${sr} Hz: ${20 * Math.log10(ratio)} dB`);
  }
});

test('state round trip: save, new processor, load, identical audio; garbage and oversize state are rejected, not fatal', async () => {
  const sr = 48000;
  const a = await createProcessor({ ...DAEWAEB_GAIN, sr });
  a.onMessage({ type: 'events', events: [{ type: 'param', id: 0, value: -9, time: 0 }] });
  run(a, 4800, { input: tone(sr) });
  const saved = rpc(a, { type: 'save' });
  assert.ok(saved.bytes instanceof Uint8Array && saved.bytes.length > 0 && !saved.error);
  const first = run(a, 9600, { input: tone(sr) }).out[0];
  const b = await createProcessor({ ...DAEWAEB_GAIN, sr });
  assert.equal(rpc(b, { type: 'load', bytes: saved.bytes }).ok, true);
  const again = rpc(b, { type: 'save' });
  assert.deepEqual([...again.bytes], [...saved.bytes], 'save after load returns the same bytes');
  globalThis.currentFrame = 4800;
  const second = run(b, 9600, { input: tone(sr), startFrame: 4800 }).out[0];
  assert.ok(Math.abs(rmsOf(second, 4800, 9600) / rmsOf(first, 4800, 9600) - 1) < 1e-4, 'same level after restore');
  const c = await createProcessor({ ...DAEWAEB_GAIN, sr });
  assert.equal(rpc(c, { type: 'load', bytes: new Uint8Array([1, 2, 3, 4, 5]) }).ok, false, 'garbage state refused');
  assert.equal(rpc(c, { type: 'load', bytes: new Uint8Array(2 * 1024 * 1024) }).ok, false, '2 MiB state refused before it reaches the plugin');
  assert.equal(c.failed, null, 'a refused state is not a plugin failure');
  assert.ok(run(c, 512, { input: tone(sr) }).out[0].some(v => v !== 0), 'still renders');
});

test('a trapping plugin becomes a fail-safe: effects pass audio through, instruments are silent, one error is reported', async () => {
  const sr = 48000;
  const fx = await createProcessor({ ...GAIN, sr });
  fx.plugin.process = () => { throw new RangeError('wasm trap: unreachable'); };
  const out = run(fx, 1024, { input: tone(sr) }).out;
  assert.ok(sameFloats(out[0], Float32Array.from({ length: 1024 }, (_, i) => tone(sr)(i, 0))), 'effect passes input through');
  assert.equal(fx.port.take('error').length, 1, 'exactly one error message');
  run(fx, 1024, { input: tone(sr), startFrame: 1024 });
  assert.equal(fx.port.take('error').length, 0, 'the failure is reported once, not per block');
  assert.equal(rpc(fx, { type: 'params' }).error?.includes('trap'), true, 'RPCs answer with the failure, not a hang');
  const inst = await createProcessor({ ...POLY, sr });
  inst.plugin.process = () => { throw new Error('boom'); };
  assert.equal(rmsOf(run(inst, 1024).out[0]), 0, 'instrument is silent after a trap');
});

test('non-finite and huge plugin output is sanitised (NaN/Infinity -> 0, clamped to +-256)', async () => {
  const sr = 48000;
  const proc = await createProcessor({ ...GAIN, sr });
  const real = proc.plugin.process.bind(proc.plugin);
  proc.plugin.process = args => { const status = real(args); const o = args.outputs[0]; o[0][0] = NaN; o[0][1] = Infinity; o[0][2] = -Infinity; o[0][3] = 1e9; o[1][0] = -1e9; return status; };
  const out = run(proc, 256, { input: tone(sr) }).out;
  assert.equal(out[0][0], 0); assert.equal(out[0][1], 0); assert.equal(out[0][2], 0);
  assert.equal(out[0][3], 256); assert.equal(out[1][0], -256);
  assert.ok(out.every(ch => ch.every(Number.isFinite)));
});

test('the event queue is capped, junk events are dropped and counted, nothing throws', async () => {
  const proc = await createProcessor({ ...GAIN });
  const events = Array.from({ length: 1024 }, (_, i) => ({ type: 'param', id: 1, value: 0.5, time: 10 + i }));
  for (let i = 0; i < 8; i++) proc.onMessage({ type: 'events', events });
  const diag = rpc(proc, { type: 'diag' });
  assert.ok(diag.queued <= 4096, `queued ${diag.queued}`);
  assert.ok(diag.dropped >= 4096, `dropped ${diag.dropped}`);
  const before = diag.dropped;
  proc.onMessage({ type: 'events', events: [null, 1, 'x', { type: 'nope' }, { type: 'param' }, { type: '__proto__' }, { type: 'midi', time: NaN }] });
  for (const junk of [null, undefined, 7, 'x', [], {}, { type: 1 }, { type: 'events', events: 'no' }, { type: 'load' }, { type: 'texts', items: 'no' }, { type: 'webview-receive', bytes: 5 }]) proc.onMessage(junk);
  assert.ok(rpc(proc, { type: 'diag' }).dropped > before);
  assert.equal(proc.failed, null);
});

test('cancel takes back waiting notes from a time on, on one channel or all, and keeps parameters and other MIDI', async () => {
  const waiting = proc => proc.queue.map(({ ev }) => `${ev.type} ${ev.key ?? ev.id ?? ev.bytes[0]} ${ev.channel ?? 0}`);
  const fill = async () => {
    const proc = await createProcessor({ ...DAEWAEB_SYNTH });
    proc.onMessage({ type: 'events', events: [
      { type: 'note_on', time: 0.01, key: 60, velocity: 1, channel: 0 }, { type: 'note_off', time: 0.02, key: 60, velocity: 0, channel: 0 },
      { type: 'note_on', time: 0.02, key: 62, velocity: 1, channel: 0 }, { type: 'note_on', time: 0.02, key: 64, velocity: 1, channel: 9 },
      { type: 'param', time: 0.03, id: 1, value: 0 }, { type: 'midi', time: 0.03, bytes: [0xe0, 0, 64] },
    ] });
    return proc;
  };
  const cancel = (proc, extra) => proc.onMessage({ type: 'events', events: [{ type: 'cancel', ...extra }] });
  const one = await fill();
  cancel(one, { time: 0.02, channel: 0 });
  assert.deepEqual(waiting(one), ['note_on 60 0', 'note_on 64 9', 'param 1 0', 'midi 224 0']);
  assert.equal(one.stats.consumed, 3, 'two notes and the cancel are no longer in flight');
  cancel(one, { time: 0, channel: null });
  assert.deepEqual(waiting(one), ['param 1 0', 'midi 224 0']);
  for (const junk of [{}, { time: NaN }, { time: 'x', channel: 'y' }]) { const proc = await fill(); cancel(proc, junk); assert.ok(proc.queue.length >= 2, JSON.stringify(junk)); }
  run(one, 4096);
  const { queued, dropped, consumed } = rpc(one, { type: 'diag' });
  assert.deepEqual([queued, dropped, consumed], [0, 0, 8]);
});

test('dispose frees the plugin; process() then reports false and messages answer "disposed"', async () => {
  const proc = await createProcessor({ ...GAIN });
  run(proc, 256);
  proc.onMessage({ type: 'dispose', reqId: 99 });
  assert.equal(proc.plugin, null); assert.equal(proc.mod, null);
  assert.equal(proc.port.sent.some(m => m.type === 'disposed' && m.reqId === 99), true);
  assert.equal(run(proc, 128).stopped, true, 'process() returns false so the node can be collected');
  assert.equal(rpc(proc, { type: 'save' }).type, 'disposed');
});

test('events arriving late are applied at the next block, never lost', async () => {
  const sr = 48000;
  const proc = await createProcessor({ ...GAIN, sr });
  run(proc, 4800, { input: tone(sr) });
  proc.onMessage({ type: 'events', events: [{ type: 'param', id: 1, value: 0.5, time: 0.01 }] }); // stamp is in the past
  const out = run(proc, 256, { input: tone(sr), startFrame: 4800 }).out[0];
  assert.ok(Math.abs(out[100] - 0.5 * tone(sr)(4900, 0)) < 1e-6, 'applied from the first frame of the next block');
});

test('many events inside one render quantum are all delivered (split cap keeps the rest in the same call)', async () => {
  const sr = 48000;
  const proc = await createProcessor({ ...GAIN, sr });
  const events = Array.from({ length: 200 }, (_, i) => ({ type: 'param', id: 1, value: i % 2 ? 1 : 0.5, time: (64 + i * 0.5) / sr }));
  proc.onMessage({ type: 'events', events });
  run(proc, 512, { input: tone(sr) });
  const diag = rpc(proc, { type: 'diag' });
  assert.equal(diag.queued, 0); assert.equal(diag.dropped, 0); assert.ok(diag.consumed >= 200);
});
