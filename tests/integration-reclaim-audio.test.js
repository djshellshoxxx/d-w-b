// Integration guard: Bridge audio survives losing and reclaiming ownership, and the first Play survives a slow output
// device. Production controller, engine, AudioHost, RackRuntime and action table; only the AudioContext is modeled. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeController } from '../src/core/bridge-controller.js';
import { SessionHost as ProtocolHost } from '../src/core/session.js';
import { SessionHost as RackSessionHost } from '../src/rack/app/session-host.js';
import { AudioHost } from '../src/rack/app/audio-host.js';
import { createActions } from '../src/rack/app/actions.js';
import { createDefaultRack } from '../src/rack/core/rack-state.js';
import { AudioEngine } from '../src/core/engine.js';
import { createProject } from '../src/core/project.js';
import { FakeContext, audible } from './rack-audio-fake.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

class Context extends FakeContext {
  constructor({ resume = 0 } = {}) { super(); this.state = 'suspended'; this.delay = resume; this.closes = 0; }
  async resume() {
    if (this.state === 'closed') throw new Error('Cannot resume a closed AudioContext.');
    if (this.delay) await new Promise(resolve => setTimeout(resolve, this.delay));
    this.state = 'running';
    this.dispatchEvent(new Event('statechange'));
  }
  holdClose() { this.closeGate = new Promise(resolve => { this.finishClose = resolve; }); }
  async close() { this.closes++; await this.closeGate; this.state = 'closed'; this.dispatchEvent(new Event('statechange')); }
}

async function setup(t, options) {
  const previous = globalThis.document;
  globalThis.document = new EventTarget();
  const bridge = new BridgeController('integration-reclaim-audio');
  bridge.engine.setProject(bridge.project);
  // Election and browser storage are left out; everything else runs unchanged.
  const host = new ProtocolHost({ getSnapshot: () => ({}) });
  host.active = true;
  host.channel = new BroadcastChannel(`reclaim-${crypto.randomUUID()}`);
  bridge.host = host;
  bridge.init = async () => bridge;
  bridge.checkpoint = async () => {};
  bridge.queueSave = () => {};
  bridge.writable = true;
  const session = new RackSessionHost({ create: () => bridge, session: bridge.session });
  await session.start();
  const contexts = [], notices = [], rack = createDefaultRack();
  session.addEventListener('notice', event => notices.push(event.detail.message));
  const audio = new AudioHost({
    getEngine: () => bridge.engine, getState: () => rack, isOwner: () => bridge.writable,
    createContext: () => { contexts.push(new Context(options)); return contexts.at(-1); }
  });
  const errors = [];
  audio.addEventListener('error', event => errors.push(event.detail));
  const actions = createActions({ session, audio, ui: {}, notice: message => notices.push(message) });
  t.after(async () => {
    for (const context of contexts) context.finishClose?.();
    audio.dispose();
    await bridge.close().catch(() => {});
    host.close();
    if (previous === undefined) delete globalThis.document; else globalThis.document = previous;
  });
  return { bridge, audio, contexts, notices, errors, press: name => actions.run({ id: 'bridge', kind: 'bridge' }, name) };
}

test('Play works again after ownership was lost and claimed back', async t => {
  const h = await setup(t);
  await h.press('play');
  assert.equal(h.bridge.engine.playing, true);
  await h.press('stop');
  h.bridge.writable = false; // what a failed recovery migration does
  h.audio.checkOwnership();
  await settle();
  assert.deepEqual([h.audio.phase, h.contexts[0].state], ['none', 'closed']);
  h.bridge.writable = true;
  await h.press('play');
  assert.deepEqual(h.notices, []);
  assert.deepEqual(h.errors, []);
  assert.equal(h.contexts.length, 2, 'one new context, created by the audio host');
  assert.equal(h.bridge.engine.playing, true);
  // Identity as booleans: a failed deep diff of two audio graphs takes seconds to print.
  assert.equal(h.bridge.engine.context === h.contexts[1] && h.audio.context === h.contexts[1], true, 'engine and rack share it');
  assert.equal(h.audio.contextState, 'running');
  assert.equal(audible(h.bridge.engine.graph.channels.get('keys').input, h.contexts[1].destination), true, 'routed through the new rack runtime');
  // Page close must still close the second context before ownership may move on.
  await h.bridge.close();
  assert.deepEqual(h.contexts.map(context => context.closes), [1, 1]);
});

test('Play is refused, never silent, while the lost context is still closing; the next press works', async t => {
  const h = await setup(t);
  await h.press('play');
  await h.press('stop');
  h.contexts[0].holdClose();
  h.bridge.writable = false;
  h.audio.checkOwnership();
  h.bridge.writable = true; // claimed back before a slow device let go
  await h.press('play');
  assert.deepEqual([h.bridge.engine.playing, h.audio.phase, h.contexts.length], [false, 'none', 1]);
  assert.match(h.notices.at(-1), /audio is unavailable\. Retry/);
  h.contexts[0].finishClose();
  await settle();
  await h.press('play');
  assert.deepEqual([h.bridge.engine.playing, h.audio.contextState, h.contexts.length], [true, 'running', 2]);
  assert.equal(audible(h.bridge.engine.graph.channels.get('keys').input, h.contexts[1].destination), true);
});

test('the first Play press starts playback on an output device that wakes slowly', async t => {
  const h = await setup(t, { resume: 150 });
  await h.press('play');
  assert.deepEqual(h.notices, []);
  assert.equal(h.audio.contextState, 'running');
  assert.equal(h.bridge.engine.playing, true);
});

test('releaseContext drops only the adopted context, keeps the project and accepts a new context', async t => {
  const engine = new AudioEngine();
  t.after(() => engine.close());
  const project = createProject();
  engine.setProject(project);
  const first = new Context(), second = new Context();
  let closes = 0;
  engine.adoptContext(first, { close: async () => { closes++; } });
  await engine.start();
  engine.releaseContext(second);
  engine.releaseContext(null);
  assert.equal(engine.context === first, true, 'a foreign context is ignored');
  assert.equal(engine.playing, true);
  await first.close();
  engine.releaseContext(first);
  await settle();
  assert.deepEqual([engine.context === null, engine.graph === null, engine.playing, engine.getStats().state], [true, true, false, 'idle']);
  assert.equal(first.closes, 1, 'the engine never closes a context it was lent');
  engine.adoptContext(second);
  await engine.start();
  assert.equal(engine.playing, true);
  assert.deepEqual(engine.project, project);
  await engine.close();
  assert.equal(closes, 0, 'the delegate of the released context is gone');
});

test('releaseContext after terminal close leaves the pending close delegate in charge', async () => {
  const engine = new AudioEngine();
  engine.setProject(createProject());
  const context = new Context();
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  engine.adoptContext(context, { close: () => gate });
  let done = false;
  const closing = engine.close().then(() => { done = true; });
  engine.releaseContext(context);
  await settle();
  assert.equal(done, false, 'ownership still waits for the host to close its context');
  finish();
  await closing;
  assert.equal(done, true);
});
