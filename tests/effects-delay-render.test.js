// Offline Drift rendering: stage planning, worker protocol, failure, cancellation and the main-thread fallback. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderEffectsWav } from '../src/core/effects-render.js';
import { decodePcm16Wav } from '../src/core/media.js';
import { encodeWav } from '../src/core/synthesis.js';

const RATE = 48000;
const drift = (id, params = {}) => ({ id, kind: 'delay', bypassed: false, params: { time: 50, feedback: 0.5, width: 1, mix: 1, ...params } });
const eq = (id, low = 0) => ({ id, kind: 'eq', bypassed: false, params: { low, mid: 0, high: 0 } });
const layoutOf = devices => ({ version: 1, devices, chain: devices.map(d => d.id) });
const wav = (channels, rate = RATE) => encodeWav({ sampleRate: rate, length: channels[0].length, numberOfChannels: channels.length, getChannelData: i => channels[i] });
const impulse = (frames, value = -0.5) => { const x = new Float32Array(frames); x[0] = value; return x; };
const decode = async blob => decodePcm16Wav(await blob.arrayBuffer());
const echoes = x => { const at = []; x.forEach((v, n) => { if (Math.abs(v) > 0.001) at.push(n); }); return at; };
const isAbort = error => error?.name === 'AbortError';
async function until(ready) {
  const deadline = Date.now() + 5000;
  while (!ready()) { assert.ok(Date.now() < deadline, 'the awaited render stage never started'); await new Promise(resolve => setImmediate(resolve)); }
}

/** OfflineAudioContext whose graph is not simulated: each native stage multiplies by `gain`, and is recorded. */
function fakeOffline({ gain = 1, started = null } = {}) {
  const contexts = [];
  class Offline {
    constructor(channels, frames, rate) { Object.assign(this, { channels, frames, sampleRate: rate, currentTime: 0, delays: 0, bands: 0, destination: {} }); contexts.push(this); }
    #node(extra = {}) { return { gain: {}, frequency: {}, Q: {}, delayTime: {}, connect() {}, ...extra }; }
    createGain() { return this.#node(); }
    createBiquadFilter() { this.bands++; return this.#node(); }
    createDelay() { this.delays++; return this.#node(); }
    createChannelSplitter() { return this.#node(); }
    createChannelMerger() { return this.#node(); }
    createBufferSource() { return this.source = this.#node({ start() {} }); }
    createBuffer(channels, frames, rate) {
      const data = Array.from({ length: channels }, () => new Float32Array(frames));
      return { numberOfChannels: channels, length: frames, sampleRate: rate, getChannelData: i => data[i], copyToChannel: (x, i) => data[i].set(x) };
    }
    async startRendering() {
      await started?.(this);
      const out = this.createBuffer(this.channels, this.frames, this.sampleRate);
      for (let c = 0; c < this.channels; c++) out.copyToChannel(this.source.buffer.getChannelData(c).map(v => v * gain), c);
      return out;
    }
  }
  return { Offline, contexts };
}

async function withGlobals(values, run) {
  const saved = Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  try { return await run(); } finally {
    for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
  }
}

test('positive feedback renders exact echoes, length and channels without any native feedback graph', async () => {
  const { Offline, contexts } = fakeOffline();
  await withGlobals({ OfflineAudioContext: Offline }, async () => {
    for (const [rate, step] of [[8000, 400], [44100, 2205], [48000, 2400]]) for (const count of [1, 2]) {
      const frames = step * 5 + 17;
      const input = wav(Array.from({ length: count }, () => impulse(frames)), rate);
      const before = new Uint8Array(await input.arrayBuffer());
      const result = await renderEffectsWav(input, layoutOf([drift('d')]));
      const audio = await decode(result.processed);
      assert.deepEqual([audio.sampleRate, audio.channels.length, audio.channels[0].length, result.count], [rate, count, frames, 1]);
      for (const channel of audio.channels) assert.deepEqual(echoes(channel), [1, 2, 3, 4, 5].map(k => k * step), `${rate} Hz`);
      assert.deepEqual(new Uint8Array(await result.original.arrayBuffer()), before);
    }
  });
  assert.equal(contexts.length, 0);
});

test('native effects are grouped around the delay stages, in order, with float audio between them', async () => {
  const { Offline, contexts } = fakeOffline({ gain: 8 });
  await withGlobals({ OfflineAudioContext: Offline }, async () => {
    // eq, eq, zero-feedback delay | delay, delay | eq  -> the 8x stages would clip in PCM16; float keeps the true level.
    const devices = [eq('a', 4), eq('b'), drift('z', { feedback: 0 }), drift('p', { feedback: 0.5 }), drift('q', { feedback: 0.25, time: 60 }), eq('c')];
    const audio = await decode((await renderEffectsWav(wav([impulse(12000, -0.25)]), layoutOf(devices))).processed);
    assert.deepEqual(contexts.map(c => [c.bands, c.delays]), [[6, 1], [3, 0]]);
    const between = contexts[1].source.buffer.getChannelData(0);
    // First pass of p (2,400) then q (2,880): -0.25 * 8 = -2, unclipped. Repeats follow each delay's own spacing.
    assert.deepEqual([between[5280], between[7680], between[8160], between[10080]], [-2, -1, -0.5, -0.5]);
    assert.equal(audio.channels[0].length, 12000);
  });
});

test('racks without positive feedback keep one native stage; bypassed and hosted devices do not count', async () => {
  const { Offline, contexts } = fakeOffline();
  const workers = [];
  class Worker { constructor() { workers.push(this); } }
  await withGlobals({ OfflineAudioContext: Offline, Worker }, async () => {
    const off = { ...drift('x'), bypassed: true };
    await renderEffectsWav(wav([impulse(50)]), layoutOf([eq('a'), off, drift('z', { feedback: 0 }), eq('b')]));
  });
  assert.deepEqual(contexts.map(c => [c.bands, c.delays]), [[6, 1]]);
  assert.equal(workers.length, 0);
});

test('cancellation: refused before work, after a native stage settles, and reported as AbortError', async () => {
  await assert.rejects(renderEffectsWav({ size: 100, arrayBuffer() { assert.fail('read after abort'); } }, layoutOf([drift('d')]), { signal: AbortSignal.abort() }), isAbort);
  // The second rack has no later stage that could notice the abort.
  for (const devices of [[eq('a'), drift('d'), eq('b')], [eq('a')]]) {
    const controller = new AbortController();
    let release;
    const { Offline, contexts } = fakeOffline({ started: () => new Promise(resolve => { release = resolve; }) });
    await withGlobals({ OfflineAudioContext: Offline }, async () => {
      let settled = false;
      const pending = renderEffectsWav(wav([impulse(5000)]), layoutOf(devices), { signal: controller.signal });
      pending.catch(() => {}).then(() => { settled = true; });
      await until(() => release);
      controller.abort();
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(settled, false, 'a native render cannot be interrupted, so it is drained first');
      release();
      await assert.rejects(pending, isAbort);
      assert.equal(contexts.length, 1, 'no later stage starts');
    });
  }
});

// ---- the worker boundary ---------------------------------------------------------------------------------------

const { renderDriftDelays } = await import('../src/core/drift-delay-offline.js');
const STAGES = [{ time: 50, feedback: 0.5, width: 0.4, mix: 0.7 }, { time: 61.7, feedback: 0.9, width: 1, mix: 0.5 }];
const ramp = (frames, k = 1) => Float32Array.from({ length: frames }, (_, n) => ((n * k) % 101) / 101 - 0.5);

// The production worker script, loaded once with a stand-in for its global scope.
// Each stand-in worker answers through the `self` of the job it is running (jobs never overlap here).
const scope = {};
globalThis.self = scope;
await import('../src/core/drift-delay-worker.js');
test.after(() => { delete globalThis.self; });

/** Worker stand-in with real transfer semantics. `reply` replaces the production script. */
function fakeWorker({ reply = null, log = [] } = {}) {
  return class {
    constructor(url, options) { Object.assign(this, { url, options, terminated: 0, sent: null }); log.push(this); }
    terminate() { this.terminated++; }
    postMessage(data, transfer) {
      this.sent = data;
      const received = structuredClone(data, { transfer });
      const post = (message, moved = []) => {
        const copy = structuredClone(message, { transfer: moved });
        setImmediate(() => { if (!this.terminated) this.onmessage?.({ data: copy }); });
      };
      if (reply) { reply(this, received, post); return; }
      scope.postMessage = post;
      scope.onmessage({ data: received });
    }
  };
}

test('the worker result equals the main-thread result bit for bit and the source audio is left alone', async () => {
  const log = [], input = [ramp(20000), ramp(20000, 7)], copy = input.map(c => c.slice());
  const Worker = fakeWorker({ log });
  await withGlobals({ Worker }, async () => {
    const viaWorker = await renderDriftDelays(input, 44100, STAGES);
    const viaPage = await renderDriftDelays(input, 44100, STAGES, { createWorker: () => null });
    assert.deepEqual(viaWorker, viaPage);
  });
  assert.deepEqual(input, copy);
  assert.equal(log.length, 1, 'consecutive delays share one worker');
  const [worker] = log;
  assert.equal(worker.url.href, new URL('../src/core/drift-delay-worker.js', import.meta.url).href);
  assert.deepEqual(worker.options, { type: 'module' });
  assert.equal(worker.terminated, 1);
  assert.deepEqual(worker.sent.channels.map(c => c.length), [0, 0], 'the copies are transferred, not cloned');
});

test('a blocked Worker constructor falls back to the page thread', async () => {
  await withGlobals({ Worker: class { constructor() { throw new DOMException('blocked', 'SecurityError'); } } }, async () => {
    const audio = await decode((await renderEffectsWav(wav([impulse(5000)]), layoutOf([drift('d')]))).processed);
    assert.deepEqual(echoes(audio.channels[0]), [2400, 4800]);
  });
});

test('worker failure, unreadable, malformed, early and non-finite replies reject once and terminate', async () => {
  const good = [new Float32Array(100), new Float32Array(100)];
  const done = post => STAGES.forEach((_, stage) => post({ stage }));
  const bad = [...good]; bad[1] = new Float32Array(100); bad[1][99] = NaN;
  const cases = {
    'script error': [(w) => setImmediate(() => w.onerror({ message: 'boom', preventDefault() {} })), /boom/],
    'load error without a message': [(w) => setImmediate(() => w.onerror({})), /could not start/],
    'unreadable message': [(w) => setImmediate(() => w.onmessageerror({})), /unreadable/],
    'reported error': [(w, d, post) => post({ error: 'out of memory' }), /out of memory/],
    'no payload': [(w, d, post) => { done(post); post(null); }, /invalid audio/],
    'wrong channel count': [(w, d, post) => { done(post); post({ channels: [good[0]] }); }, /invalid audio/],
    'wrong length': [(w, d, post) => { done(post); post({ channels: [good[0], new Float32Array(99)] }); }, /invalid audio/],
    'wrong type': [(w, d, post) => { done(post); post({ channels: [good[0], new Float64Array(100)] }); }, /invalid audio/],
    'not finite': [(w, d, post) => { done(post); post({ channels: bad }); }, /invalid audio/],
    'result before the last stage': [(w, d, post) => { post({ stage: 0 }); post({ channels: good }); }, /incomplete/],
    'stages out of order': [(w, d, post) => { post({ stage: 1 }); }, /incomplete/],
    'refused message': [() => { throw new DOMException('cannot clone', 'DataCloneError'); }, /cannot clone/],
  };
  for (const [name, [reply, message]] of Object.entries(cases)) {
    const log = [], Worker = fakeWorker({ reply, log });
    await assert.rejects(renderDriftDelays([ramp(100), ramp(100)], RATE, STAGES, { createWorker: () => new Worker() }), message, name);
    assert.equal(log[0].terminated, 1, name);
    assert.deepEqual([log[0].onmessage, log[0].onerror, log[0].onmessageerror], [null, null, null], name);
  }
});

test('a worker that stops reporting is terminated; progress keeps a slow one alive', async () => {
  const silent = [], Silent = fakeWorker({ reply() {}, log: silent });
  await assert.rejects(renderDriftDelays([ramp(100)], RATE, STAGES, { createWorker: () => new Silent(), timeoutMs: 20 }), /stopped responding/);
  assert.equal(silent[0].terminated, 1);
  const Slow = fakeWorker({ reply(w, data, post) {
    setTimeout(post, 200, { stage: 0 }); setTimeout(post, 400, { stage: 1 }); setTimeout(post, 600, { channels: data.channels });
  } });
  assert.equal((await renderDriftDelays([ramp(100)], RATE, STAGES, { createWorker: () => new Slow(), timeoutMs: 500 }))[0].length, 100);
});

test('aborting terminates the worker at once, a late reply is ignored and the next render works', async () => {
  const log = [];
  let answer;
  const Worker = fakeWorker({ log, reply(w, data, post) { answer = () => { STAGES.forEach((_, stage) => post({ stage })); post({ channels: data.channels }); }; } });
  const controller = new AbortController();
  const pending = renderDriftDelays([ramp(100)], RATE, STAGES, { signal: controller.signal, createWorker: () => new Worker() });
  const handler = log[0].onmessage;
  controller.abort();
  assert.equal(log[0].terminated, 1);
  await assert.rejects(pending, isAbort);
  answer();
  handler({ data: { channels: [ramp(100)] } });
  await new Promise(resolve => setTimeout(resolve, 5));
  await withGlobals({ Worker: fakeWorker({ log }) }, async () => {
    const live = new AbortController();
    const file = wav([impulse(5000)]);
    const stopped = renderEffectsWav(file, layoutOf([drift('d')]), { signal: live.signal });
    await until(() => log.length >= 2);
    live.abort();
    await assert.rejects(stopped, isAbort);
    const audio = await decode((await renderEffectsWav(file, layoutOf([drift('d')]), { signal: new AbortController().signal })).processed);
    assert.deepEqual(echoes(audio.channels[0]), [2400, 4800]);
  });
  assert.deepEqual(log.map(w => w.terminated), [1, 1, 1]);
});

test('the page-thread fallback yields to the page and stops when aborted', async () => {
  const long = [ramp(RATE * 30), ramp(RATE * 30, 3)], stages = Array(8).fill(STAGES[0]);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  const controller = new AbortController();
  try {
    await renderDriftDelays(long, RATE, stages, { createWorker: () => null });
    assert.ok(ticks >= 5, `${ticks} timer ticks during the render`);
    setTimeout(() => controller.abort(), 15);
    const started = performance.now();
    await assert.rejects(renderDriftDelays(long, RATE, Array(400).fill(STAGES[0]), { createWorker: () => null, signal: controller.signal }), isAbort);
    assert.ok(performance.now() - started < 3000);
  } finally { clearInterval(timer); }
});

test('invalid audio or parameters are refused before a worker exists', async () => {
  const createWorker = () => assert.fail('worker created');
  const nan = ramp(100); nan[3] = NaN;
  for (const [channels, rate, stages] of [
    [[], RATE, STAGES], [[ramp(10), ramp(10), ramp(10)], RATE, STAGES], [[ramp(10), ramp(9)], RATE, STAGES], [[new Float32Array(0)], RATE, STAGES],
    [[[0, 1]], RATE, STAGES], [[nan], RATE, STAGES], [[ramp(10)], NaN, STAGES], [[ramp(10)], 1e9, STAGES], [[ramp(10)], RATE, []],
    [[ramp(10)], RATE, [{ ...STAGES[0], feedback: 1 }]], [null, RATE, STAGES],
  ]) await assert.rejects(renderDriftDelays(channels, rate, stages, { createWorker }));
});
