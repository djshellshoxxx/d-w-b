// Rack app: AudioHost lifecycle (src/rack/app/audio-host.js) with a fake context and runtime. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioHost } from '../src/rack/app/audio-host.js';

class FakeContext extends EventTarget {
  constructor(state = 'suspended') { super(); this.state = state; this.resumes = 0; }
  resume() { this.resumes++; this.state = 'running'; return Promise.resolve(); }
}
class FakeRuntime {
  static last = null;
  constructor(options) { this.options = options; this.applied = []; this.disposed = false; this.armed = []; FakeRuntime.last = this; }
  apply(state) { if (state === 'bad') throw new Error('rejected'); this.applied.push(state); }
  readMeters() { return { power: { peak: 0.1 } }; }
  getReport() { return { devices: 1 }; }
  async armInput(id) { this.armed.push(id); return 'live'; }
  getAdapter() { return { release: () => { this.released = true; } }; }
  dispose() { this.disposed = true; }
}

function make({ owner = true, engine = { context: null }, createContext = () => new FakeContext(), loadRuntime = async () => ({ RackRuntime: FakeRuntime }) } = {}) {
  const state = { devices: [] };
  const flags = { owner };
  const host = new AudioHost({ getEngine: () => engine, getState: () => state, isOwner: () => flags.owner, createContext, loadRuntime, services: () => ({ setTrack() {} }) });
  return { host, flags, engine, state };
}

test('nothing is created before a gesture asks for audio, and never on a viewer page', async () => {
  let created = 0;
  const viewer = make({ owner: false, createContext: () => { created++; return new FakeContext(); } });
  assert.equal(viewer.host.phase, 'none');
  assert.equal(await viewer.host.ensure(), false);
  assert.equal(created, 0, 'a viewer never creates an AudioContext');
  assert.equal(viewer.host.context, null);
  assert.equal(viewer.host.readMeters(), null);
});

test('ensure() creates one context and one runtime, resumes inside the gesture, and is idempotent', async () => {
  let created = 0;
  const { host } = make({ createContext: () => { created++; return new FakeContext(); } });
  const first = host.ensure();
  assert.equal(host.context.resumes, 1, 'resume() is called synchronously, before any await');
  assert.equal(host.phase, 'starting');
  assert.equal(await first, true);
  assert.equal(await host.ensure(), true);
  assert.equal(created, 1);
  assert.equal(host.phase, 'ready');
  assert.equal(FakeRuntime.last.options.context, host.context);
  assert.deepEqual(FakeRuntime.last.applied.length, 0, 'the initial state is passed to the constructor, not applied twice');
  assert.equal(typeof FakeRuntime.last.options.services.onStatus, 'function');
  assert.equal(typeof FakeRuntime.last.options.services.setTrack, 'function');
});

test('ensure() is true once the runtime is ready, even while a slow output device is still resuming', async () => {
  const context = new FakeContext();
  let wake;
  context.resume = () => { context.resumes++; return new Promise(resolve => { wake = () => { context.state = 'running'; resolve(); }; }); };
  const { host } = make({ createContext: () => context });
  assert.equal(await host.ensure(), true, 'the first press is not refused');
  assert.deepEqual([host.phase, host.contextState], ['ready', 'suspended']);
  assert.equal(await host.ensure(), true, 'a second press gets the same answer');
  wake();
  assert.equal(host.contextState, 'running');
});

test('an engine that already has a context shares it', async () => {
  const context = new FakeContext('running');
  const { host } = make({ engine: { context }, createContext: () => assert.fail('must not create a second context') });
  await host.ensure();
  assert.equal(host.context, context);
});

test('no Web Audio means unavailable, with the reason; a loader failure means failed and an error event', async () => {
  const none = make({ createContext: () => null });
  assert.equal(await none.host.ensure(), false);
  assert.equal(none.host.phase, 'unavailable');
  assert.match(none.host.error.message, /unavailable/);
  assert.equal(await none.host.ensure(), false, 'does not retry forever');
  const broken = make({ loadRuntime: async () => { throw new Error('module missing'); } });
  const errors = [];
  broken.host.addEventListener('error', event => errors.push(event.detail.message));
  assert.equal(await broken.host.ensure(), false);
  assert.equal(broken.host.phase, 'failed');
  assert.deepEqual(errors, ['module missing']);
});

test('meters only while the context runs; apply() reports rejection instead of throwing', async () => {
  const { host } = make();
  await host.ensure();
  assert.deepEqual(host.readMeters(), { power: { peak: 0.1 } });
  host.context.state = 'suspended';
  assert.equal(host.readMeters(), null, 'no running context, no meter motion');
  const errors = [];
  host.addEventListener('error', event => errors.push(event.detail.message));
  assert.equal(host.apply({ ok: 1 }), true);
  assert.equal(host.apply('bad'), false);
  assert.deepEqual(errors, ['rejected']);
});

test('microphone status is tracked from adapter status callbacks, and armInput goes to the runtime', async () => {
  const { host } = make();
  await host.ensure();
  const { onStatus } = FakeRuntime.last.options.services;
  onStatus({ device: 'recorder', kind: 'recorder', status: 'arming' });
  onStatus({ device: 'plugin1', kind: 'plugin', status: 'ready' });
  assert.deepEqual(host.micStatus(), { recorder: 'arming' });
  assert.equal(await host.armInput('recorder'), 'live');
  host.releaseInput('recorder');
  assert.equal(FakeRuntime.last.released, true);
  assert.deepEqual(host.micStatus(), { recorder: 'idle' });
  assert.deepEqual(host.report(), { devices: 1 });
});

test('dispose releases the runtime and stops everything', async () => {
  const { host } = make();
  await host.ensure();
  host.dispose();
  assert.equal(FakeRuntime.last.disposed, true);
  assert.equal(host.phase, 'disposed');
  assert.equal(await host.ensure(), false);
  host.dispose();
});

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

test('ownership lost during the runtime import closes only the host context and starts no runtime', async () => {
  const gate = deferred();
  let created = 0;
  const context = new FakeContext();
  context.closes = 0;
  context.close = async () => { context.closes++; context.state = 'closed'; };
  class Runtime extends FakeRuntime { constructor(options) { super(options); created++; } }
  const { host, flags } = make({ createContext: () => context, loadRuntime: () => gate.promise });
  const started = host.ensure();
  flags.owner = false;
  gate.resolve({ RackRuntime: Runtime });
  assert.equal(await started, false);
  assert.equal(created, 0);
  assert.equal(context.closes, 1);
  host.dispose();
  assert.equal(context.closes, 1, 'the already-released owner context is not closed twice');
});

test('dispose during startup fences the late runtime and closes its unused context', async () => {
  const gate = deferred();
  let created = 0;
  const context = new FakeContext();
  context.close = async () => { context.state = 'closed'; };
  class Runtime extends FakeRuntime { constructor(options) { super(options); created++; } }
  const { host } = make({ createContext: () => context, loadRuntime: () => gate.promise });
  const started = host.ensure();
  host.dispose();
  gate.resolve({ RackRuntime: Runtime });
  assert.equal(await started, false);
  assert.equal(created, 0);
  assert.equal(context.state, 'closed');
  assert.equal(host.phase, 'disposed');
});

test('ownership loss releases running adapters immediately and never closes an engine-owned context', async () => {
  const context = new FakeContext('running');
  context.close = () => assert.fail('the controller alone closes an engine-owned context');
  const { host, flags } = make({ engine: { context } });
  await host.ensure();
  const runtime = FakeRuntime.last;
  flags.owner = false;
  assert.equal(host.checkOwnership(), false);
  assert.equal(runtime.disposed, true);
  assert.equal(host.runtime, null);
  assert.equal(host.readMeters(), null);
  assert.equal(await host.armInput('recorder'), 'unsupported');
  host.dispose();
});

test('startup failure closes a context created by the host exactly once', async () => {
  const context = new FakeContext();
  context.closes = 0;
  context.close = async () => { context.closes++; context.state = 'closed'; };
  const { host } = make({ createContext: () => context, loadRuntime: async () => { throw Error('module unavailable'); } });
  assert.equal(await host.ensure(), false);
  assert.equal(context.closes, 1);
  host.dispose();
  assert.equal(context.closes, 1);
});

test('ownership loss hands a closed context back to the engine; disposal leaves its close delegate alone', async () => {
  for (const dispose of [false, true]) {
    const gate = deferred();
    const context = new FakeContext('running');
    context.close = async () => { await gate.promise; context.state = 'closed'; };
    const released = [];
    const engine = { context: null, adoptContext(value) { this.context = value; }, releaseContext(value) { released.push([value, value.state]); this.context = null; } };
    const { host, flags } = make({ engine, createContext: () => context });
    assert.equal(await host.ensure(), true);
    flags.owner = false;
    host.checkOwnership();
    assert.deepEqual(released, [], 'the engine keeps its close delegate until the context has closed');
    if (dispose) host.dispose();
    gate.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(released, dispose ? [] : [[context, 'closed']]);
    host.dispose();
  }
});
