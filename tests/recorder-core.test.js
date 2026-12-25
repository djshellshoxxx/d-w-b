// Recorder core (src/recorder-core.js): the capture state machine and the take keeper, driven with fake devices.
// Covers setup, stop, the 60 second cap, finalize timeout, permission denial, device loss, suspended contexts, hostile
// worklet messages, the shared-context (tap) source the rack uses, and the keeper's recovery/draft rules. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RecorderCapture, RecorderKeeper, microphoneConstraints, browserCaptureEnv, UNSUPPORTED_MESSAGE, CAPTURE_LIMITS } from '../src/recorder-core.js';
import { RecorderTake } from '../src/core/recorder-take.js';
import { decodePcm16Wav } from '../src/core/media.js';
import { FakeContext, FakeNode, FakeStream, FakeTrack, fakeEnv, chunk, settle, memoryStores } from './recorder-fakes.js';

function make(options = {}) {
  const sim = fakeEnv(options);
  const log = { phases: [], chunks: 0, ends: [] };
  const capture = new RecorderCapture({
    env: sim.env,
    hooks: {
      onPhase: phase => log.phases.push(phase),
      onChunk: () => { log.chunks++; },
      onEnd: end => log.ends.push(end),
      ...(options.hooks ?? {})
    }
  });
  return { ...sim, capture, log };
}

// Finish setup of a device capture and return the worklet node.
async function started(m, startOptions = {}) {
  const done = m.capture.start(startOptions);
  await done;
  return m.world.nodes[m.world.nodes.length - 1];
}

test('device capture: constraints, wiring, phases, chunks, stop and release of everything it opened', async () => {
  const m = make();
  const node = await started(m, { deviceId: 'mic-2' });
  assert.deepEqual(m.log.phases, ['requesting', 'recording']);
  assert.deepEqual(m.world.constraints[0], microphoneConstraints('mic-2'));
  assert.deepEqual(m.world.constraints[0].audio.deviceId, { exact: 'mic-2' });
  assert.equal(m.world.constraints[0].audio.echoCancellation.ideal, false);
  assert.equal(m.world.constraints[0].video, false);
  assert.equal(m.world.workletOptions[0].processorOptions.maxFrames, 48000 * 60);
  const context = m.world.contexts[0];
  assert.ok(context.sources[0].targets.has(node), 'the stream feeds the worklet');
  assert.ok(node.targets.has(context.destination), 'the silent worklet output keeps the graph running');
  assert.equal(m.capture.phase, 'recording');
  node.port.emit({ type: 'pcm', channels: chunk(2048, 0.5) });
  node.port.emit({ type: 'pcm', channels: chunk(2048, -0.25) });
  assert.equal(m.log.chunks, 2);
  assert.equal(m.capture.session.take.frames, 4096);
  m.capture.stop();
  assert.equal(m.capture.phase, 'finalizing');
  assert.deepEqual(node.port.posted, ['stop']);
  node.port.emit({ type: 'pcm', channels: chunk(100, 0.1) });
  node.port.emit({ type: 'end', reason: 'stopped' });
  assert.equal(m.log.ends.length, 1);
  const end = m.log.ends[0];
  assert.equal(end.outcome, 'take');
  assert.equal(end.kind, 'stopped');
  assert.equal(end.take.frames, 4196);
  const decoded = decodePcm16Wav(await end.take.wav.arrayBuffer());
  assert.equal(decoded.sampleRate, 48000);
  assert.equal(decoded.channels.length, 2);
  assert.ok(Math.abs(decoded.channels[0][0] - 0.5) < 1e-3);
  assert.ok(m.world.streams[0].tracks.every(t => t.stopped), 'microphone tracks stopped');
  assert.equal(context.closed, true, 'an owned context is closed');
  assert.equal(node.port.closed, true);
  assert.equal(m.clock.pending, 0, 'no timer survives the capture');
  assert.equal(m.capture.active, false);
  assert.equal(m.capture.phase, 'idle');
});

test('a second start while one is active is ignored; a finished capture can be followed by another', async () => {
  const m = make();
  const node = await started(m);
  await m.capture.start();
  assert.equal(m.world.contexts.length, 1);
  node.port.emit({ type: 'pcm', channels: chunk(128) });
  m.capture.stop();
  node.port.emit({ type: 'end', reason: 'stopped' });
  await m.capture.start();
  assert.equal(m.world.contexts.length, 2);
  assert.equal(m.log.ends.length, 1);
});

test('permission denied ends the setup with the error text, keeps nothing and closes the context', async () => {
  const m = make({ getUserMedia: async () => { throw Object.assign(new Error('Fixture denied'), { name: 'NotAllowedError' }); } });
  await m.capture.start();
  assert.equal(m.log.ends.length, 1);
  assert.equal(m.log.ends[0].outcome, 'discarded');
  assert.equal(m.log.ends[0].reason, 'Fixture denied');
  assert.equal(m.log.ends[0].kept, false);
  assert.equal(m.world.contexts[0].closed, true);
  assert.equal(m.capture.active, false);
});

test('unsupported browsers fail with the explicit message before anything is created', async () => {
  const m = make({ supported: false });
  await m.capture.start();
  assert.equal(m.log.ends[0].reason, UNSUPPORTED_MESSAGE);
  assert.equal(m.world.contexts.length, 0);
});

test('Stop while the permission prompt is open cancels; a stream that arrives late is released at once', async () => {
  let release;
  const m = make({ getUserMedia: () => new Promise(resolve => { release = resolve; }) });
  const done = m.capture.start();
  await settle();
  m.capture.stop();
  assert.equal(m.log.ends[0].outcome, 'discarded');
  assert.equal(m.log.ends[0].reason, 'stopped');
  const late = new FakeStream();
  release(late);
  await done;
  assert.ok(late.tracks.every(t => t.stopped), 'the late stream is stopped');
  assert.equal(m.log.ends.length, 1);
  assert.equal(m.world.nodes.length, 0, 'no worklet was created');
});

test('a track that ends (device unplugged) keeps what was captured', async () => {
  const m = make();
  const node = await started(m);
  node.port.emit({ type: 'pcm', channels: chunk(2048) });
  m.world.streams[0].tracks[0].unplug();
  const end = m.log.ends[0];
  assert.equal(end.reason, 'Input disconnected');
  assert.equal(end.kind, 'interrupted');
  assert.equal(end.outcome, 'take');
  assert.equal(end.take.frames, 2048);
});

test('a track stopped without an ended event is found by the poll', async () => {
  const m = make();
  const node = await started(m);
  node.port.emit({ type: 'pcm', channels: chunk(2048) });
  m.world.streams[0].tracks[0].stop();
  m.clock.advance(CAPTURE_LIMITS.watchMs);
  assert.equal(m.log.ends[0].reason, 'Input disconnected');
  assert.equal(m.log.ends[0].take.frames, 2048);
});

test('a context that stops running keeps the complete chunks and does not wait for a flush', async () => {
  const m = make();
  const node = await started(m);
  node.port.emit({ type: 'pcm', channels: chunk(2048) });
  m.world.contexts[0].setState('suspended');
  assert.equal(m.log.ends.length, 1);
  assert.equal(m.log.ends[0].reason, 'Audio device interrupted');
  assert.equal(m.log.ends[0].outcome, 'take');
  assert.deepEqual(node.port.posted, [], 'a suspended context is not asked to flush');
});

test('the 60 second cap ends as `limit` with the whole take', async () => {
  const m = make();
  const node = await started(m);
  const total = 48000 * 60;
  for (let done = 0; done + 2048 <= total; done += 2048) node.port.emit({ type: 'pcm', channels: chunk(2048, 0.1) });
  node.port.emit({ type: 'pcm', channels: chunk(total % 2048, 0.1) });
  assert.equal(m.capture.session.take.frames, total);
  node.port.emit({ type: 'end', reason: 'limit' });
  assert.equal(m.log.ends[0].kind, 'limit');
  assert.equal(m.log.ends[0].take.frames, total);
  assert.equal(m.log.ends[0].outcome, 'take');
});

test('a chunk that would pass the cap is refused and the take so far is kept', async () => {
  const m = make({ context: new FakeContext({ sampleRate: 8000 }) });
  const node = await started(m);
  const limit = 8000 * 60;
  for (let done = 0; done + 2048 <= limit; done += 2048) node.port.emit({ type: 'pcm', channels: chunk(2048, 0.1) });
  const frames = m.capture.session.take.frames;
  node.port.emit({ type: 'pcm', channels: chunk(2048, 0.1) });
  assert.match(m.log.ends[0].reason, /Invalid recording frame count/);
  assert.equal(m.log.ends[0].take.frames, frames);
});

test('hostile worklet messages end the capture as an interruption and never corrupt the take', async () => {
  const cases = [
    ['non-finite sample', () => [Float32Array.of(NaN), Float32Array.of(0)], /Invalid recording sample/],
    ['three channels', () => chunk(16, 0.1, 3), /channel count/],
    ['channel count change', () => chunk(16, 0.1, 1), /channel count/],
    ['not a Float32Array', () => [[0.1], [0.1]], /Invalid recording frame count/],
    ['empty', () => chunk(0), /Invalid recording frame count/],
    ['oversized', () => chunk(4096), /Invalid recording frame count/],
    ['ragged channels', () => [new Float32Array(10), new Float32Array(11)], /Invalid recording frame count/],
    ['null channels', () => null, /channel count/]
  ];
  for (const [label, bad, pattern] of cases) {
    const m = make();
    const node = await started(m);
    node.port.emit({ type: 'pcm', channels: chunk(2048, 0.3) });
    node.port.emit({ type: 'pcm', channels: bad() });
    assert.equal(m.log.ends.length, 1, label);
    assert.match(m.log.ends[0].reason, pattern, label);
    assert.equal(m.log.ends[0].take.frames, 2048, `${label}: the good chunk is kept`);
    assert.equal(m.log.ends[0].outcome, 'take', label);
  }
  const m = make();
  const node = await started(m);
  node.port.onmessage({ data: null });
  assert.equal(m.log.ends[0].kind, 'interrupted', 'a message without data is an interruption, not a crash');
  assert.equal(m.log.ends[0].outcome, 'discarded', 'nothing was captured yet');
});

test('a worklet message after the capture ended is ignored', async () => {
  const m = make();
  const node = await started(m);
  m.capture.stop();
  node.port.emit({ type: 'end', reason: 'stopped' });
  const frames = m.log.ends.length;
  node.port.onmessage?.({ data: { type: 'pcm', channels: chunk(2048) } });
  assert.equal(m.log.ends.length, frames);
});

test('a worklet that never answers Stop times out and keeps the received chunks', async () => {
  const m = make();
  const node = await started(m);
  node.port.emit({ type: 'pcm', channels: chunk(2048) });
  m.capture.stop();
  m.clock.advance(CAPTURE_LIMITS.finalizeMs - 1);
  assert.equal(m.log.ends.length, 0);
  m.clock.advance(1);
  assert.equal(m.log.ends[0].reason, 'Capture finalization timed out');
  assert.equal(m.log.ends[0].take.frames, 2048);
});

test('stop with no data cancels: nothing is kept and the reason stays `stopped`', async () => {
  const m = make();
  const node = await started(m);
  m.capture.stop();
  node.port.emit({ type: 'end', reason: 'stopped' });
  assert.equal(m.log.ends[0].outcome, 'discarded');
  assert.equal(m.log.ends[0].reason, 'stopped');
  assert.equal(m.log.ends[0].take, undefined);
});

test('a worklet that cannot be told to stop ends the capture with what it has', async () => {
  const m = make();
  const node = await started(m);
  node.port.emit({ type: 'pcm', channels: chunk(2048) });
  node.port.failPost = true;
  m.capture.stop();
  assert.equal(m.log.ends[0].reason, 'Capture finalization unavailable');
  assert.equal(m.log.ends[0].take.frames, 2048);
});

test('a processor error and an exception in a chunk hook are interruptions that keep the audio', async () => {
  const a = make();
  const nodeA = await started(a);
  nodeA.port.emit({ type: 'pcm', channels: chunk(2048) });
  nodeA.onprocessorerror();
  assert.equal(a.log.ends[0].reason, 'Audio processor interrupted');
  assert.equal(a.log.ends[0].take.frames, 2048);
  const b = make({ hooks: { onChunk: () => { throw new Error('display broke'); } } });
  const nodeB = await started(b);
  nodeB.port.emit({ type: 'pcm', channels: chunk(2048) });
  assert.equal(b.log.ends[0].reason, 'display broke');
  assert.equal(b.log.ends[0].take.frames, 2048);
});

test('interrupt keeps the take, abandon releases without any result', async () => {
  const a = make();
  const nodeA = await started(a);
  nodeA.port.emit({ type: 'pcm', channels: chunk(2048) });
  a.capture.interrupt('Page suspended');
  assert.equal(a.log.ends[0].reason, 'Page suspended');
  assert.equal(a.log.ends[0].take.frames, 2048);
  a.capture.interrupt('again');
  assert.equal(a.log.ends.length, 1);
  const b = make();
  await started(b);
  b.capture.abandon();
  assert.equal(b.log.ends.length, 0);
  assert.equal(b.capture.active, false);
  assert.ok(b.world.streams[0].tracks.every(t => t.stopped));
  assert.equal(b.world.contexts[0].closed, true);
  b.capture.abandon();
});

test('a take that cannot be encoded ends as finalize-failed with the error', async () => {
  const m = make();
  const node = await started(m);
  node.port.emit({ type: 'pcm', channels: chunk(2048) });
  const original = RecorderTake.prototype.finish;
  RecorderTake.prototype.finish = () => { throw new Error('encoder exploded'); };
  try {
    m.capture.stop();
    node.port.emit({ type: 'end', reason: 'stopped' });
  } finally { RecorderTake.prototype.finish = original; }
  assert.equal(m.log.ends[0].outcome, 'finalize-failed');
  assert.equal(m.log.ends[0].error.message, 'encoder exploded');
});

test('an unsupported sample rate fails the setup explicitly', async () => {
  const m = make({ context: new FakeContext({ sampleRate: 96000 }) });
  await m.capture.start();
  assert.match(m.log.ends[0].reason, /sample rate/);
  assert.equal(m.log.ends[0].outcome, 'discarded');
});

test('setup interrupted by a context that is not running fails explicitly', async () => {
  const context = new FakeContext();
  const m = make({ context, addWorklet: async c => { c.state = 'suspended'; } });
  await m.capture.start();
  assert.match(m.log.ends[0].reason, /interrupted during setup/);
  assert.ok(m.world.streams[0].tracks.every(t => t.stopped));
});

// ---- tap source: the rack records from a node of its own context

function tapSetup(options = {}) {
  const context = options.context ?? new FakeContext();
  const input = new FakeNode('tap');
  const other = new FakeNode('meter');
  input.connect(other);
  let lost = null;
  const tap = { context, node: input, health: () => lost };
  const m = make({ ...options, context });
  return { ...m, context, input, other, tap, lose: reason => { lost = reason; } };
}

test('tap capture: records from the given node, shares the context and never stops anything it does not own', async () => {
  const t = tapSetup();
  await t.capture.start({ tap: t.tap });
  const node = t.world.nodes[0];
  assert.equal(t.world.constraints.length, 0, 'no microphone request on a tap');
  assert.equal(t.world.contexts.length, 0, 'no context created');
  assert.ok(t.input.targets.has(node) && t.input.targets.has(t.other));
  assert.equal(t.context.onstatechange, null, 'a shared context property is left alone');
  assert.equal(t.context.listeners.size, 1);
  node.port.emit({ type: 'pcm', channels: chunk(2048, 0.4) });
  t.capture.stop();
  node.port.emit({ type: 'end', reason: 'stopped' });
  assert.equal(t.log.ends[0].outcome, 'take');
  assert.equal(t.context.closed, false, 'the rack context stays open');
  assert.equal(t.context.state, 'running');
  assert.ok(t.input.targets.has(t.other), 'the tap keeps its other connections');
  assert.ok(!t.input.targets.has(node), 'only the worklet was disconnected');
  assert.equal(t.context.listeners.size, 0, 'our statechange listener is removed');
});

test('tap capture: a lost input (health) keeps the take; a lost input at setup fails explicitly', async () => {
  const t = tapSetup();
  await t.capture.start({ tap: t.tap });
  t.world.nodes[0].port.emit({ type: 'pcm', channels: chunk(2048) });
  t.lose('Input disconnected');
  t.clock.advance(CAPTURE_LIMITS.watchMs);
  assert.equal(t.log.ends[0].reason, 'Input disconnected');
  assert.equal(t.log.ends[0].take.frames, 2048);
  const u = tapSetup();
  u.lose('Input disconnected');
  await u.capture.start({ tap: u.tap });
  assert.equal(u.log.ends[0].reason, 'Input disconnected');
  assert.equal(u.log.ends[0].outcome, 'discarded');
  assert.equal(u.context.closed, false);
});

test('tap capture: a suspended shared context stops the take without closing the context', async () => {
  const t = tapSetup();
  await t.capture.start({ tap: t.tap });
  t.world.nodes[0].port.emit({ type: 'pcm', channels: chunk(2048) });
  t.context.setState('suspended');
  assert.equal(t.log.ends[0].reason, 'Audio device interrupted');
  assert.equal(t.context.closed, false);
});

test('tap capture needs no getUserMedia: the environment is asked about the tap mode only', async () => {
  const seen = [];
  const t = tapSetup();
  t.env.supported = mode => { seen.push(mode); return true; };
  await t.capture.start({ tap: t.tap });
  assert.deepEqual(seen, ['tap']);
});

test('browserCaptureEnv asks the global object at call time and needs getUserMedia only for a device', () => {
  const root = { navigator: {} };
  const env = browserCaptureEnv(root);
  assert.equal(env.supported('tap'), false);
  root.AudioContext = class {};
  root.AudioWorkletNode = class {};
  assert.equal(env.supported('tap'), true);
  assert.equal(env.supported('device'), false);
  root.navigator.mediaDevices = { getUserMedia: async () => 'stream' };
  assert.equal(env.supported('device'), true);
  assert.ok(env.createContext() instanceof root.AudioContext);
});

// ---- keeper

function keeperFor(stores, events) {
  return new RecorderKeeper({
    ...stores,
    hooks: { onChange: () => events.push(['change']), onRecovery: e => events.push(['recovery', e.kind, e]), onDraft: e => events.push(['draft', e.kind, e]) }
  });
}
const kinds = events => events.filter(e => e[0] !== 'change').map(e => `${e[0]}:${e[1]}`);
function liveSession(frames = 48000) {
  const take = new RecorderTake(48000);
  for (let done = 0; done < frames; done += 2048) take.append(chunk(Math.min(2048, frames - done), 0.2));
  return { take };
}

test('keeper restore: an empty store opens the gate; a take is reported; unreadable stores are reported and never throw', async () => {
  const stores = memoryStores();
  const events = [];
  const keeper = keeperFor(stores, events);
  assert.equal(keeper.restoring, true);
  assert.equal(keeper.canStart, false);
  await keeper.restore();
  assert.deepEqual(kinds(events), ['recovery:empty', 'draft:none']);
  assert.equal(keeper.restoring, false);
  assert.equal(keeper.canStart, true);
  assert.equal(keeper.knownBaseline, true);
  assert.equal(keeper.draftAvailable, true);

  const withTake = memoryStores();
  withTake.recovery.bytes = new Uint8Array(4).buffer; withTake.recovery.token = 'a'.repeat(32);
  const e2 = [];
  await keeperFor(withTake, e2).restore();
  assert.equal(e2.find(e => e[1] === 'restored')[2].recoveredPrevious, false);

  const broken = memoryStores();
  broken.recovery.failRead = new Error('db blocked'); broken.drafts.failRead = new Error('db blocked too');
  const e3 = [];
  const k3 = keeperFor(broken, e3);
  await k3.restore();
  assert.deepEqual(kinds(e3), ['recovery:read-failed', 'draft:read-failed']);
  assert.equal(k3.knownBaseline, false);
  assert.equal(k3.draftAvailable, false);
  assert.equal(k3.canStart, true, 'a page with no storage can still record and download');
});

test('keeper restore: a partial recording that is waiting blocks a new take until it is discarded', async () => {
  const stores = memoryStores();
  stores.drafts.bytes = new Uint8Array(4).buffer; stores.drafts.token = 'b'.repeat(32);
  const events = [];
  const keeper = keeperFor(stores, events);
  await keeper.restore();
  assert.ok(keeper.draftTake);
  assert.equal(keeper.canStart, false);
  assert.equal(keeper.canDiscard, true);
  assert.equal(events.find(e => e[1] === 'recovered')[2].discardable, true);
  await keeper.discardDraft();
  assert.equal(keeper.draftTake, null);
  assert.equal(stores.drafts.discards, 1);
  assert.equal(keeper.canStart, true);
  assert.ok(kinds(events).includes('draft:discarded'));
});

test('keeper commit: writes the take with the baseline token, then refuses a stale writer', async () => {
  const stores = memoryStores();
  const events = [];
  const keeper = keeperFor(stores, events);
  await keeper.restore();
  const session = liveSession();
  assert.equal(await keeper.commit(session, session.take.finish()), true);
  assert.equal(stores.recovery.saves, 1);
  assert.ok(kinds(events).includes('recovery:saving') && kinds(events).includes('recovery:saved'));
  // Another page wins the record.
  stores.recovery.token = 'c'.repeat(32);
  const second = liveSession();
  events.length = 0;
  assert.equal(await keeper.commit(second, second.take.finish()), false);
  assert.ok(kinds(events).includes('recovery:save-failed'));
  assert.match(events.find(e => e[1] === 'save-failed')[2].error.message, /Another page changed recorder recovery/);
  assert.equal(stores.recovery.saves, 1, 'the winning take was not overwritten');
  assert.equal(keeper.knownBaseline, false);
  events.length = 0;
  assert.equal(await keeper.commit(second, second.take.finish()), false);
  assert.ok(kinds(events).includes('recovery:no-baseline'), 'after a failure no further blind write is attempted');
  assert.equal(keeper.saving, false);
});

test('keeper commit: a full disk (quota) is reported and the take is not claimed as saved', async () => {
  const stores = memoryStores();
  stores.recovery.failSave = Object.assign(new Error('Local media recovery storage is full.'), { code: 'quota-exceeded' });
  const events = [];
  const keeper = keeperFor(stores, events);
  await keeper.restore();
  const session = liveSession();
  assert.equal(await keeper.commit(session, session.take.finish()), false);
  assert.ok(!kinds(events).includes('recovery:saved'));
  assert.match(events.find(e => e[1] === 'save-failed')[2].error.message, /full/);
});

test('keeper draft checkpoints: first after one second, then every five, one write at a time, and a failure turns them off', async () => {
  const stores = memoryStores();
  const events = [];
  const keeper = keeperFor(stores, events);
  await keeper.restore();
  const session = liveSession(24000);
  keeper.checkpointDraft(session);
  await settle();
  assert.equal(stores.drafts.saves, 0, 'less than one second');
  const longer = liveSession(48000 + 2048);
  keeper.checkpointDraft(longer);
  keeper.checkpointDraft(longer);
  await settle();
  assert.equal(stores.drafts.saves, 1, 'one write in flight, one checkpoint');
  assert.ok(events.find(e => e[1] === 'saved')[2].take.frames >= 48000);
  keeper.checkpointDraft(longer);
  await settle();
  assert.equal(stores.drafts.saves, 1, 'five seconds have not passed since the last checkpoint');
  const later = liveSession(48000 * 7);
  stores.drafts.failSave = new Error('quota');
  keeper.checkpointDraft(later);
  await settle();
  assert.equal(keeper.draftAvailable, false);
  assert.ok(kinds(events).includes('draft:save-failed'));
});

test('keeper commit waits for a partial checkpoint in flight, then clears it only after the take is written', async () => {
  const stores = memoryStores();
  const events = [];
  const keeper = keeperFor(stores, events);
  await keeper.restore();
  const session = liveSession(48000 + 2048);
  keeper.checkpointDraft(session);
  const take = session.take.finish();
  assert.equal(await keeper.commit(session, take), true);
  assert.equal(stores.drafts.saves, 1);
  assert.equal(stores.drafts.discards, 1);
  const order = kinds(events);
  assert.ok(order.indexOf('recovery:saved') > order.indexOf('draft:cleared'), 'recovery is announced after the partial is gone');
  assert.equal(keeper.draftTake, null);
});

test('keeper commit: when the take could not be written the partial stays visible and blocks the next take', async () => {
  const stores = memoryStores();
  stores.recovery.failSave = new Error('disk full');
  const events = [];
  const keeper = keeperFor(stores, events);
  await keeper.restore();
  const session = liveSession(48000 + 2048);
  keeper.checkpointDraft(session);
  assert.equal(await keeper.commit(session, session.take.finish()), false);
  assert.ok(keeper.draftTake, 'the acknowledged partial is exposed');
  assert.equal(keeper.canStart, false);
  assert.equal(stores.drafts.discards, 0);
});

test('keeper commit: a partial that cannot be cleared is exposed and the discard control is off', async () => {
  const stores = memoryStores();
  stores.drafts.failDiscard = new Error('db busy');
  const events = [];
  const keeper = keeperFor(stores, events);
  await keeper.restore();
  const session = liveSession(48000 + 2048);
  keeper.checkpointDraft(session);
  assert.equal(await keeper.commit(session, session.take.finish()), true);
  assert.equal(keeper.draftAvailable, false);
  assert.ok(keeper.draftTake);
  assert.equal(events.filter(e => e[1] === 'recovered').pop()[2].discardable, false);
  assert.ok(kinds(events).includes('draft:clear-failed'));
  assert.equal(keeper.canDiscard, false);
});

test('keeper retainFailed exposes the acknowledged partial of a take that could not be finalized', async () => {
  const stores = memoryStores();
  const events = [];
  const keeper = keeperFor(stores, events);
  await keeper.restore();
  const none = liveSession(100);
  await keeper.retainFailed(none);
  assert.ok(kinds(events).includes('draft:unacknowledged'));
  assert.equal(keeper.draftTake, null);
  const session = liveSession(48000 + 2048);
  keeper.checkpointDraft(session);
  await keeper.retainFailed(session);
  assert.ok(keeper.draftTake);
  assert.equal(keeper.saving, false);
});

test('keeper discardDraft failure turns the discard control off and keeps the partial', async () => {
  const stores = memoryStores();
  stores.drafts.bytes = new Uint8Array(4).buffer; stores.drafts.token = 'd'.repeat(32);
  const events = [];
  const keeper = keeperFor(stores, events);
  await keeper.restore();
  stores.drafts.failDiscard = new Error('db busy');
  await keeper.discardDraft();
  assert.ok(keeper.draftTake);
  assert.equal(keeper.draftAvailable, false);
  assert.ok(kinds(events).includes('draft:discard-failed'));
  await keeper.discardDraft();
  assert.equal(stores.drafts.discards, 0, 'a disabled discard does nothing');
});

test('keeper constructor refuses missing stores', () => {
  assert.throws(() => new RecorderKeeper({ recovery: null, drafts: {} }), TypeError);
  assert.throws(() => new RecorderKeeper({ recovery: { read() {}, save() {} }, drafts: { read() {}, save() {} } }), TypeError);
});
