// Integration guard: Rack-owned AudioContext closure must drain before the real Bridge releases ownership. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeController } from '../src/core/bridge-controller.js';
import { SessionHost } from '../src/core/session.js';
import { AudioHost } from '../src/rack/app/audio-host.js';
import { FakeContext } from './rack-audio-fake.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

async function setup(t) {
  const previous = globalThis.document;
  globalThis.document = new EventTarget();
  const bridge = new BridgeController('integration-adopted-close');
  bridge.engine.setProject(bridge.project);
  const session = new SessionHost({ getSnapshot: () => ({}) });
  session.active = true;
  session.channel = new BroadcastChannel(`adopted-close-${crypto.randomUUID()}`);
  let releases = 0, closeCalls = 0;
  session.release = () => { releases++; };
  bridge.host = session;
  bridge.writable = true;
  const gate = deferred();
  const context = new FakeContext();
  context.state = 'running';
  context.close = () => {
    closeCalls++;
    return gate.promise.then(() => { context.state = 'closed'; });
  };
  // The engine/controller/AudioHost are production implementations; only the
  // browser context and runtime graph-allocation boundary are modeled here.
  class Runtime {
    constructor({ context: adopted, engine }) {
      this.engine = engine;
      engine.adoptContext(adopted);
      engine.attachRouting(this);
    }
    dispose() { this.engine.detachRouting(); }
  }
  const audio = new AudioHost({
    getEngine: () => bridge.engine,
    getState: () => ({ devices: [] }),
    isOwner: () => bridge.writable && session.active,
    createContext: () => context,
    loadRuntime: async () => ({ RackRuntime: Runtime }),
  });
  await audio.ensure();
  t.after(async () => {
    gate.resolve();
    audio.dispose();
    await bridge.close().catch(() => {});
    session.close();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  return { bridge, audio, gate, releases: () => releases, closeCalls: () => closeCalls };
}

test('Rack teardown retains Bridge ownership while adopted context closure is unresolved', async t => {
  const h = await setup(t);
  // Same order as the Rack's real pagehide handler.
  h.audio.dispose();
  const closing = h.bridge.close();
  await tick();
  assert.equal(h.closeCalls(), 1, 'one context owner initiates closure');
  assert.equal(h.releases(), 0, 'unconfirmed adopted audio cleanup must hold the session lock');
  h.gate.resolve();
  await closing;
  await tick();
  assert.equal(h.releases(), 1);
  assert.equal(h.closeCalls(), 1);
});

test('rejected Rack context closure remains observable and cannot release Bridge ownership', async t => {
  const h = await setup(t);
  h.audio.dispose();
  const closing = h.bridge.close();
  const rejected = assert.rejects(closing, /injected adopted close failure/);
  h.gate.reject(new Error('injected adopted close failure'));
  await rejected;
  await tick();
  assert.equal(h.releases(), 0, 'failed adopted audio cleanup keeps the session lock');
  assert.match(h.bridge.statusText, /Close this Bridge page/);
});
