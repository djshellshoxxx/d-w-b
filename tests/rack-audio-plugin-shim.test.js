// Tests for the plugin adapter shim's host-contract behaviour: refreshState before save, placeholder surfacing + retry/swap, original
// state kept, timestamped params, any-kind GUI passthrough, abort/dispose during a load. Fake PluginInstances; the placeholder
// tests also use the real PlaceholderInstance from src/plugins. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RackRuntime, FALLBACK_DEPS, checkPluginInstance } from '../src/rack/audio/index.js';
import { createPluginAdapter } from '../src/rack/audio/adapters/plugin.js';
import { bytesToBase64 } from '../src/rack/audio/util.js';
import { PlaceholderInstance } from '../src/plugins/placeholder.js';
import { PluginError } from '../src/plugins/limits.js';
import { FakeContext, createManualTimers, audible, wired } from './rack-audio-fake.js';

const b64 = (...bytes) => bytesToBase64(Uint8Array.from(bytes));
const tick = async (n = 6) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
const device = (state = '', id = 'p') => ({ id, params: {}, plugin: { adapter: 'wclap', pluginId: 'x', version: '1', assetSha256: '', state } });
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

/** A PluginInstance that records every call (with its exact arguments) and can emit events. */
function fakeInstance(context, { inputs = 1, ...overrides } = {}) {
  const node = context.createGain();
  node.numberOfInputs = inputs;
  const calls = [];
  const listeners = new Map();
  const self = {
    node, calls, disposed: false, format: 'wclap', latencySamples: 0,
    status: { state: 'ready', reason: '', code: '', warnings: [] },
    params: [{ id: 'cutoff', name: 'Cutoff', min: 0, max: 1, default: 0.5 }],
    state: Uint8Array.from([5, 6, 7]),
    setParam: (...args) => { calls.push(['setParam', ...args]); return true; },
    getParam: () => 0,
    saveState: () => self.state,
    refreshState: async () => { calls.push(['refreshState']); return self.state; },
    loadState: async bytes => { calls.push(['loadState', [...bytes]]); return true; },
    createGui: async () => ({ kind: 'webview', destroy: () => calls.push(['handle.destroy']) }),
    destroyGui: () => calls.push(['destroyGui']),
    send: (bytes, t) => calls.push(['send', bytes, t]),
    dispose: () => { self.disposed = true; calls.push(['dispose']); },
    on(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); return () => listeners.get(type).delete(fn); },
    emit(type, detail) { for (const fn of [...(listeners.get(type) ?? [])]) fn(detail); },
    ...overrides,
  };
  return self;
}
const countOf = (instance, name) => instance.calls.filter(c => c[0] === name).length;

/** A real PlaceholderInstance whose retry() resolves whatever `next` returns. */
function placeholderOf(context, state, { retry = null, code = 'hash-mismatch', message = 'the asset does not match its hash', kind = 'effect' } = {}) {
  return new PlaceholderInstance({
    descriptor: { adapter: 'wclap', pluginId: 'x', state, kind }, context,
    error: new PluginError(code, message), retry,
  });
}

// ---- 1. refreshState before saveState ----------------------------------------------------------------

test('refreshState(): awaits instance.refreshState() so the saved blob is current; saveState() stays synchronous', async () => {
  const context = new FakeContext();
  const instance = fakeInstance(context, { refreshState: async () => { instance.calls.push(['refreshState']); instance.state = Uint8Array.from([9, 9, 9]); } });
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => instance });
  assert.equal(adapter.saveState(), '', 'nothing yet');
  await adapter.whenSettled();
  instance.state = Uint8Array.from([1, 2, 3]);
  assert.equal(typeof adapter.saveState(), 'string', 'saveState is synchronous');
  assert.equal(adapter.saveState(), b64(1, 2, 3), 'the cache as it is now');
  instance.state = Uint8Array.from([4, 4, 4]);
  const blob = await adapter.refreshState();
  assert.equal(blob, b64(9, 9, 9), 'refreshed state beats the stale cache');
  assert.equal(adapter.saveState(), b64(9, 9, 9));
  adapter.dispose();
  assert.equal(await adapter.refreshState(), b64(9, 9, 9), 'after dispose it just returns the last blob');
});

test('saveState() kicks a background refresh off the audio path so the next call is current; a hung refresh is time limited', async () => {
  const context = new FakeContext();
  let pending = 0;
  const instance = fakeInstance(context, { refreshState: async () => { pending++; instance.state = Uint8Array.from([7, 7]); } });
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => instance });
  await adapter.whenSettled();
  assert.equal(adapter.saveState(), b64(5, 6, 7));
  adapter.saveState();
  adapter.saveState();
  await tick();
  assert.equal(pending, 1, 'single-flight: three saves, one round trip');
  assert.equal(adapter.saveState(), b64(7, 7));
  // a refresh that never answers must not hang the caller
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 3000 ? 5 : ms, ...args);
  try {
    const hung = fakeInstance(context, { refreshState: () => new Promise(() => {}) });
    const b = createPluginAdapter(context, device(), { loadPlugin: async () => hung });
    await b.whenSettled();
    assert.equal(await b.refreshState(), b64(5, 6, 7), 'times out and returns the cache');
    const broken = fakeInstance(context, { refreshState: async () => { throw new Error('rpc down'); } });
    const c = createPluginAdapter(context, device(), { loadPlugin: async () => broken });
    await c.whenSettled();
    assert.equal(await c.refreshState(), b64(5, 6, 7), 'a throwing refresh keeps the last good state');
  } finally { globalThis.setTimeout = realSetTimeout; }
});

test('refreshState() never asks a placeholder or a kept-state plugin and never replaces the original blob', async () => {
  const context = new FakeContext();
  const original = b64(1, 2, 3, 4);
  const ph = placeholderOf(context, original);
  ph.refreshState = async () => { throw new Error('must not be called'); };
  const adapter = createPluginAdapter(context, device(original), { loadPlugin: async () => ph });
  await adapter.whenSettled();
  assert.equal(await adapter.refreshState(), original);
  assert.equal(adapter.saveState(), original);
});

test('runtime.snapshotPluginStates() reads the shim cache; refreshState() on the adapter makes it current', async () => {
  const context = new FakeContext();
  let instance;
  const runtime = new RackRuntime({ context, deps: FALLBACK_DEPS, timers: createManualTimers(), services: { loadPlugin: async () => { instance = fakeInstance(context, { refreshState: async () => { instance.state = Uint8Array.from([8, 8]); } }); return instance; } } });
  runtime.apply({ devices: [{ id: 'p', kind: 'plugin-wclap', bypassed: false, params: {}, plugin: { adapter: 'wclap', pluginId: 'x', version: '1', assetSha256: '', state: '' } }], cables: [] });
  const adapter = runtime.getAdapter('p');
  await adapter.whenSettled();
  assert.equal(runtime.snapshotPluginStates().p, b64(5, 6, 7));
  await adapter.refreshState();
  assert.equal(runtime.snapshotPluginStates().p, b64(8, 8));
  runtime.dispose();
});

// ---- 2. placeholder surfaced + retry/swap ---------------------------------------------------------------

test('a PlaceholderInstance is surfaced as status placeholder with code and reason, stays pass-through and keeps its blob', async () => {
  const context = new FakeContext();
  const original = b64(1, 2, 3, 4);
  const ph = placeholderOf(context, original);
  const events = [];
  const adapter = createPluginAdapter(context, device(original), { loadPlugin: async () => ph, onStatus: e => events.push([e.status, e.code, e.reason]) });
  assert.equal(adapter.status.state, 'loading');
  await adapter.whenSettled();
  assert.equal(adapter.status.state, 'placeholder');
  assert.equal(adapter.status.code, 'hash-mismatch');
  assert.equal(adapter.status.reason, 'the asset does not match its hash');
  assert.equal(adapter.status.error, adapter.status.reason, 'error stays an alias of reason');
  assert.equal(adapter.status.stateKept, true);
  assert.equal(adapter.stateKept, true);
  assert.equal(adapter.retryable, true, 'no retry function on this placeholder, but the loader can run again');
  assert.equal(createPluginAdapter(context, device(), {}).retryable, false, 'nothing to retry without a loader');
  assert.equal(adapter.instance, ph);
  assert.ok(audible(adapter.inputs.in, adapter.outputs.out), 'effect placeholder passes audio');
  assert.deepEqual(events.map(e => e[0]), ['loading', 'placeholder']);
  assert.deepEqual(events[1].slice(1), ['hash-mismatch', 'the asset does not match its hash']);
  assert.equal(adapter.saveState(), original);
  // the blob survives even when something hands the placeholder different bytes
  await ph.loadState(Uint8Array.from([42]));
  assert.equal(adapter.saveState(), original, 'the shim never reads a placeholder back');
  assert.equal(adapter.refreshState && await adapter.refreshState(), original);
});

test('retry(): swaps a new instance in atomically, restores state, replays params, disposes the old placeholder, leaks nothing', async () => {
  const context = new FakeContext();
  const original = b64(1, 2, 3, 4);
  const events = [];
  let ph;
  let real;
  const order = [];
  ph = placeholderOf(context, original, { retry: async () => {
    real = fakeInstance(context, { loadState: async bytes => { order.push(['loadState', [...bytes], wired(adapter.inputs.in, ph.node)]); real.calls.push(['loadState', [...bytes]]); return true; } });
    return real;
  } });
  const adapter = createPluginAdapter(context, device(original), { loadPlugin: async () => ph, onStatus: e => events.push(e.status) });
  await adapter.whenSettled();
  const instanceEvents = [];
  adapter.on('instance', i => instanceEvents.push(i));
  assert.equal(adapter.retryable, true);
  adapter.setParam('cutoff', 0.3);
  assert.equal(adapter.setParam('cutoff', 0.35), false, 'a placeholder takes no parameters; the value is held');
  const phNode = ph.node;
  const result = await adapter.retry();
  assert.equal(result, true);
  assert.equal(adapter.status.state, 'ready');
  assert.equal(adapter.status.retrying, false);
  assert.equal(adapter.instance, real);
  assert.deepEqual(instanceEvents, [real]);
  assert.deepEqual(order, [['loadState', [1, 2, 3, 4], true]], 'the old placeholder stayed wired while the new instance restored its state');
  assert.deepEqual(real.calls.filter(c => c[0] === 'setParam'), [['setParam', 'cutoff', 0.35]], 'held params replayed with exactly two arguments');
  assert.ok(ph.disposed, 'old placeholder disposed');
  assert.equal(ph.node, null);
  assert.ok(!wired(adapter.inputs.in, phNode) && phNode.out.size === 0 && phNode.inputs.size === 0, 'old placeholder fully unwired');
  assert.ok(audible(adapter.inputs.in, real.node) && audible(real.node, adapter.outputs.out), 'new instance wired in/out');
  assert.ok(!audible(adapter.inputs.in, adapter.outputs.out, { passThrough: n => n !== real.node }), 'dry path closed again');
  assert.ok(events.includes('placeholder') && events.at(-1) === 'ready');
  assert.equal(adapter.stateKept, false, 'the state was accepted: the blob is live now');
  assert.equal(adapter.saveState(), b64(5, 6, 7));
  assert.equal(await adapter.retry(), true, 'retry on a running plugin is a no-op that reports ready');
  assert.equal(countOf(real, 'loadState'), 1);
});

test('retry() is single-flight: concurrent calls join one load; the retrying flag is visible and then cleared', async () => {
  const context = new FakeContext();
  const gate = deferred();
  let calls = 0;
  const real = fakeInstance(context);
  const ph = placeholderOf(context, '', { retry: async () => { calls++; await gate.promise; return real; } });
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => ph });
  await adapter.whenSettled();
  const a = adapter.retry();
  const b = adapter.retry();
  assert.equal(a, b, 'same promise');
  await tick();
  assert.equal(adapter.status.retrying, true);
  assert.equal(adapter.status.state, 'placeholder', 'still the placeholder while the new one loads');
  const settled = adapter.whenSettled();
  gate.resolve();
  assert.equal(await a, true);
  await settled;
  assert.equal(calls, 1);
  assert.equal(adapter.status.retrying, false);
  assert.equal(adapter.status.state, 'ready');
});

test('retry(): a failing retry keeps the placeholder in place and can be tried again; a new placeholder replaces the old one', async () => {
  const context = new FakeContext();
  const results = [() => { throw new PluginError('unsupported', 'This placeholder cannot retry.'); }, 'placeholder', 'invalid', 'real'];
  const made = [];
  const retry = async () => {
    const step = results.shift();
    if (typeof step === 'function') step();
    if (step === 'placeholder') { const p = placeholderOf(context, '', { retry, code: 'timeout', message: 'the load timed out' }); made.push(p); return p; }
    if (step === 'invalid') return { node: {}, dispose() { made.push('invalid-disposed'); } };
    const r = fakeInstance(context); made.push(r); return r;
  };
  const first = placeholderOf(context, b64(1), { retry });
  const adapter = createPluginAdapter(context, device(b64(1)), { loadPlugin: async () => first });
  await adapter.whenSettled();
  assert.equal(await adapter.retry(), false);
  assert.equal(adapter.status.state, 'placeholder');
  assert.match(adapter.status.reason, /cannot retry/);
  assert.equal(adapter.status.retrying, false);
  assert.equal(adapter.instance, first, 'untouched');
  assert.equal(await adapter.retry(), false);
  assert.equal(adapter.instance, made[0], 'the new placeholder replaced the old one');
  assert.equal(adapter.status.code, 'timeout');
  assert.ok(first.disposed);
  assert.equal(adapter.stateKept, true);
  assert.equal(await adapter.retry(), false, 'a malformed instance is rejected and disposed');
  assert.ok(made.includes('invalid-disposed'));
  assert.equal(adapter.instance, made[0]);
  assert.equal(await adapter.retry(), true);
  assert.equal(adapter.instance, made.at(-1));
  assert.ok(made[0].disposed);
  assert.equal(adapter.status.state, 'ready');
});

test('retry() after a failed load uses the loader again; a plugin that fails at runtime is reported and can be replaced', async () => {
  const context = new FakeContext();
  const instances = [];
  let n = 0;
  const loadPlugin = async () => { if (n++ === 0) throw new Error('wasm trap'); const i = fakeInstance(context); instances.push(i); return i; };
  const adapter = createPluginAdapter(context, device(b64(3)), { loadPlugin });
  await adapter.whenSettled();
  assert.equal(adapter.status.state, 'failed');
  assert.equal(adapter.retryable, true);
  assert.equal(await adapter.retry(), true);
  assert.equal(adapter.status.state, 'ready');
  assert.equal(adapter.instance, instances[0]);
  // runtime failure of the instance: surfaced through its 'status' event
  const first = instances[0];
  first.status = { state: 'failed', reason: 'processor trapped', code: 'failed', warnings: [] };
  first.emit('status', first.status);
  assert.equal(adapter.status.state, 'failed');
  assert.equal(adapter.status.reason, 'processor trapped');
  assert.equal(adapter.retryable, true);
  assert.equal(await adapter.retry(), true);
  assert.equal(adapter.instance, instances[1]);
  assert.ok(first.disposed);
  assert.equal(countOf(first, 'dispose'), 1);
  // no loader at all: nothing to retry
  const none = createPluginAdapter(context, device(), {});
  assert.equal(await none.retry(), false);
  assert.equal(none.retryable, false);
});

test('retry(): a retry cancelled by dispose() leaves no node behind and disposes the late instance once', async () => {
  const context = new FakeContext();
  const gate = deferred();
  const late = fakeInstance(context);
  const ph = placeholderOf(context, '', { retry: async () => { await gate.promise; return late; } });
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => ph });
  await adapter.whenSettled();
  const pending = adapter.retry();
  await tick();
  adapter.dispose();
  gate.resolve();
  assert.equal(await pending, false);
  assert.deepEqual(late.calls, [['dispose']], 'never wired, never touched, disposed once');
  assert.ok(ph.disposed);
  assert.equal(adapter.instance, null);
  assert.equal(await adapter.retry(), false, 'retry after dispose does nothing');
});

test('retry() during the first load waits for it instead of loading twice', async () => {
  const context = new FakeContext();
  const gate = deferred();
  const real = fakeInstance(context);
  const adapter = createPluginAdapter(context, device(), { loadPlugin: () => gate.promise });
  const early = adapter.retry();
  await tick();
  assert.equal(adapter.status.state, 'loading');
  gate.resolve(real);
  assert.equal(await early, true, 'the first load finished ready; nothing to retry');
  assert.equal(countOf(real, 'dispose'), 0);
});

test('an open editor moves to the new instance on a swap, and closing it clears that intent', async () => {
  const context = new FakeContext();
  const container = { ownerDocument: null };
  const phGui = { kind: 'placeholder', destroy: () => {} };
  const real = fakeInstance(context, { createGui: async c => { real.calls.push(['createGui', c]); return { kind: 'parameters', destroy: () => {} }; } });
  const ph = placeholderOf(context, '', { retry: async () => real });
  ph.createGui = async () => phGui;
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => ph });
  const guiEvents = [];
  adapter.on('gui', h => guiEvents.push(h?.kind));
  await adapter.whenSettled();
  assert.equal(await adapter.createGui(container, { width: 4, height: 3 }), phGui);
  assert.equal(adapter.guiKind, 'placeholder');
  assert.equal(await adapter.retry(), true);
  await tick();
  assert.deepEqual(real.calls.filter(c => c[0] === 'createGui'), [['createGui', container]]);
  assert.equal(adapter.guiKind, 'parameters');
  assert.deepEqual(guiEvents, ['parameters']);
  adapter.destroyGui();
  assert.equal(adapter.guiKind, '');
  assert.equal(countOf(real, 'destroyGui'), 1);
});

// ---- 3. original blob kept ------------------------------------------------------------------------------

test('loadState() returning false keeps the ORIGINAL blob; nothing overwrites it until the state is adopted', async () => {
  const context = new FakeContext();
  const original = b64(1, 2, 3, 4);
  const instance = fakeInstance(context, { loadState: async () => false });
  const adapter = createPluginAdapter(context, device(original), { loadPlugin: async () => instance });
  await adapter.whenSettled();
  assert.equal(adapter.status.state, 'ready', 'the plugin runs');
  assert.equal(adapter.status.code, 'bad-state');
  assert.match(adapter.status.reason, /did not accept/);
  assert.equal(adapter.stateKept, true);
  assert.equal(adapter.saveState(), original, 'instance.saveState() would give [5,6,7]');
  assert.equal(await adapter.refreshState(), original);
  assert.equal(countOf(instance, 'refreshState'), 0, 'no point refreshing what will not be used');
  instance.state = Uint8Array.from([6, 6]);
  assert.equal(await adapter.adoptLiveState(), b64(6, 6), 'explicit adoption replaces it');
  assert.equal(adapter.stateKept, false);
  assert.equal(adapter.status.code, '');
  assert.equal(adapter.saveState(), b64(6, 6));
});

test('a throwing loadState and a plugin that cannot load state also keep the original; no blob means the live state is saved', async () => {
  const context = new FakeContext();
  const original = b64(9, 8, 7);
  const throwing = createPluginAdapter(context, device(original), { loadPlugin: async () => fakeInstance(context, { loadState: async () => { throw new PluginError('bad-state', 'state is not valid JSON'); } }) });
  await throwing.whenSettled();
  assert.equal(throwing.status.state, 'ready');
  assert.match(throwing.status.reason, /not valid JSON/);
  assert.equal(throwing.saveState(), original);
  const stateless = createPluginAdapter(context, device(original), { loadPlugin: async () => fakeInstance(context, { loadState: undefined }) });
  await stateless.whenSettled();
  assert.equal(stateless.saveState(), original);
  const fresh = createPluginAdapter(context, device(''), { loadPlugin: async () => fakeInstance(context) });
  await fresh.whenSettled();
  assert.equal(fresh.stateKept, false);
  assert.equal(fresh.saveState(), b64(5, 6, 7));
  const accepted = createPluginAdapter(context, device(original), { loadPlugin: async () => fakeInstance(context) });
  await accepted.whenSettled();
  assert.equal(accepted.saveState(), b64(5, 6, 7), 'a state that loaded is replaced by what the plugin saves');
  assert.equal(accepted.status.code, '');
  // an empty state is not a real state: it never erases a blob
  const empty = createPluginAdapter(context, device(original), { loadPlugin: async () => fakeInstance(context, { loadState: async () => false, state: new Uint8Array(0) }) });
  await empty.whenSettled();
  assert.equal(await empty.adoptLiveState(), original);
});

test('through the runtime: a refused blob survives snapshotPluginStates()', async () => {
  const context = new FakeContext();
  const original = b64(1, 2, 3, 4);
  const runtime = new RackRuntime({ context, deps: FALLBACK_DEPS, timers: createManualTimers(), services: { loadPlugin: async () => fakeInstance(context, { loadState: async () => false }) } });
  runtime.apply({ devices: [{ id: 'p', kind: 'plugin-wclap', bypassed: false, params: {}, plugin: { adapter: 'wclap', pluginId: 'x', version: '1', assetSha256: '', state: original } }], cables: [] });
  await runtime.getAdapter('p').whenSettled();
  assert.equal(runtime.snapshotPluginStates().p, original);
  runtime.dispose();
});

// ---- 4. timestamped parameters ---------------------------------------------------------------------------

test('setParam(id, value, time) forwards the time; two-argument call sites are unchanged', async () => {
  const context = new FakeContext();
  const instance = fakeInstance(context);
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => instance });
  assert.equal(adapter.setParam('cutoff', 0.2, 5), false, 'held while loading');
  await adapter.whenSettled();
  assert.deepEqual(instance.calls.filter(c => c[0] === 'setParam'), [['setParam', 'cutoff', 0.2]], 'replay is immediate (no stale timestamp)');
  instance.calls.length = 0;
  assert.equal(adapter.setParam('cutoff', 0.4, 1.25), true);
  assert.equal(adapter.setParam('cutoff', 0.5), true);
  assert.equal(adapter.setParam('cutoff', 0.6, 0), true);
  assert.equal(adapter.setParam('cutoff', 0.7, -3), true);
  assert.equal(adapter.setParam('cutoff', 0.8, NaN), true);
  assert.equal(adapter.setParam('cutoff', 0.9, 'soon'), true);
  assert.deepEqual(instance.calls, [
    ['setParam', 'cutoff', 0.4, 1.25], ['setParam', 'cutoff', 0.5], ['setParam', 'cutoff', 0.6, 0], ['setParam', 'cutoff', 0.7, 0],
    ['setParam', 'cutoff', 0.8], ['setParam', 'cutoff', 0.9],
  ]);
  assert.equal(adapter.setParam('__proto__', 1, 1), false);
  assert.equal(adapter.setParam('cutoff', NaN, 1), false);
  assert.equal(adapter.setParam('cutoff', 1, Infinity), true, 'a non-finite time is treated as immediate');
  const refuses = createPluginAdapter(context, device(), { loadPlugin: async () => fakeInstance(context, { setParam: () => false }) });
  await refuses.whenSettled();
  assert.equal(refuses.setParam('nope', 1, 2), false);
  const thrower = createPluginAdapter(context, device(), { loadPlugin: async () => fakeInstance(context, { setParam: () => { throw new Error('x'); } }) });
  await thrower.whenSettled();
  assert.doesNotThrow(() => thrower.setParam('cutoff', 1, 2));
});

test('the runtime still reaches adapter.setParam(key, value) with two arguments for native plugin params', async () => {
  const context = new FakeContext();
  const instance = fakeInstance(context);
  const runtime = new RackRuntime({ context, deps: FALLBACK_DEPS, timers: createManualTimers(), services: { loadPlugin: async () => instance } });
  runtime.apply({ devices: [{ id: 'p', kind: 'plugin-wclap', bypassed: false, params: { cutoff: 0.75 }, plugin: { adapter: 'wclap', pluginId: 'x', version: '1', assetSha256: '', state: '' } }], cables: [] });
  await runtime.getAdapter('p').whenSettled();
  assert.deepEqual(instance.calls.filter(c => c[0] === 'setParam'), [['setParam', 'cutoff', 0.75]]);
  runtime.dispose();
});

// ---- 5. GUI passthrough of any kind -----------------------------------------------------------------------

test('createGui/destroyGui pass any editor kind through (webview, wam, parameters, placeholder) and wait for a load in progress', async () => {
  const context = new FakeContext();
  for (const kind of ['webview', 'wam', 'parameters', 'placeholder']) {
    const handle = { kind, size: { width: 10, height: 5 }, destroy() {} };
    const gate = deferred();
    const instance = fakeInstance(context, { createGui: async (c, s) => { instance.calls.push(['createGui', c, s]); return handle; } });
    const adapter = createPluginAdapter(context, device(), { loadPlugin: () => gate.promise });
    const container = {};
    const pending = adapter.createGui(container, { width: 10, height: 5 });
    gate.resolve(instance);
    assert.equal(await pending, handle, `${kind}: the very same handle`);
    assert.equal(adapter.guiKind, kind);
    assert.deepEqual(instance.calls.find(c => c[0] === 'createGui'), ['createGui', container, { width: 10, height: 5 }]);
    adapter.destroyGui();
    assert.equal(countOf(instance, 'destroyGui'), 1);
    assert.equal(adapter.guiKind, '');
    assert.ok(audible(instance.node, adapter.outputs.out), 'closing the editor leaves the audio alone');
  }
  assert.equal(await createPluginAdapter(context, device(), {}).createGui({}, {}), null, 'no plugin, no editor');
  assert.equal(await createPluginAdapter(context, device(), { loadPlugin: async () => fakeInstance(context, { createGui: undefined }) }).createGui({}, {}), null);
  assert.equal(await createPluginAdapter(context, device(), { loadPlugin: async () => fakeInstance(context) }).createGui(null, {}), null, 'a missing container is refused');
  // an instance without destroyGui: the handle's own destroy() is used
  let destroyed = 0;
  const bare = fakeInstance(context, { destroyGui: undefined, createGui: async () => ({ kind: 'parameters', destroy: () => destroyed++ }) });
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => bare });
  await adapter.createGui({}, {});
  adapter.destroyGui();
  assert.equal(destroyed, 1);
  // a rejecting editor surfaces to the caller and does not poison the adapter
  const bad = createPluginAdapter(context, device(), { loadPlugin: async () => fakeInstance(context, { createGui: async () => { throw new Error('gui boom'); } }) });
  await assert.rejects(() => bad.createGui({}, {}), /gui boom/);
  assert.equal(bad.guiKind, '');
});

test('an editor that finishes opening after the instance was swapped or disposed is torn down, not left behind', async () => {
  const context = new FakeContext();
  const gate = deferred();
  let handle;
  const instance = fakeInstance(context, { destroyGui: undefined, createGui: async () => { await gate.promise; handle = { kind: 'webview', destroy: () => instance.calls.push(['handle.destroy']) }; return handle; } });
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => instance });
  await adapter.whenSettled();
  const opening = adapter.createGui({}, {});
  await tick();
  adapter.dispose();
  gate.resolve();
  assert.equal(await opening, null);
  assert.equal(countOf(instance, 'handle.destroy'), 1);
});

// ---- 6. abort + dispose ------------------------------------------------------------------------------------

test('dispose() during a load aborts it through the signal and leaves zero connected nodes', async () => {
  const context = new FakeContext();
  const before = context.nodes.length;
  let seen;
  const late = fakeInstance(context);
  const loadPlugin = (descriptor, options) => new Promise((resolve, reject) => {
    seen = options.signal;
    assert.ok(options.signal instanceof AbortSignal);
    options.signal.addEventListener('abort', () => reject(new PluginError('aborted', 'load aborted')));
  });
  const adapter = createPluginAdapter(context, device(), { loadPlugin, onStatus: e => { assert.notEqual(e.status, 'failed', 'an abort caused by dispose is not a failure'); } });
  const mine = context.nodes.slice(before);
  assert.ok(mine.length >= 7);
  assert.equal(seen.aborted, false);
  adapter.dispose();
  assert.equal(seen.aborted, true, 'the loader was told to stop');
  await adapter.whenSettled();
  assert.equal(adapter.instance, null);
  for (const node of mine) assert.ok(node.out.size === 0 && node.inputs.size === 0, 'node left connected');
  assert.equal(late.calls.length, 0);
  adapter.dispose();
  assert.equal(adapter.params.gain(-3), undefined, 'a late param change after dispose is harmless');
});

test('dispose() while a loader ignores the signal: the late instance is disposed once and never wired', async () => {
  const context = new FakeContext();
  const gate = deferred();
  const late = fakeInstance(context);
  const adapter = createPluginAdapter(context, device(), { loadPlugin: () => gate.promise });
  adapter.dispose();
  gate.resolve(late);
  await adapter.whenSettled();
  assert.deepEqual(late.calls, [['dispose']]);
  assert.ok(!wired(adapter.inputs.in, late.node) && !wired(late.node, adapter.outputs.out));
});

test('dispose() during the state restore releases the instance at once, even if loadState never answers', async () => {
  const context = new FakeContext();
  const stuck = fakeInstance(context, { loadState: () => new Promise(() => {}) });
  const adapter = createPluginAdapter(context, device(b64(1, 2)), { loadPlugin: async () => stuck });
  await tick(10);
  assert.equal(adapter.status.state, 'loading');
  adapter.dispose();
  assert.deepEqual(stuck.calls.filter(c => c[0] === 'dispose'), [['dispose']]);
  assert.ok(!wired(adapter.inputs.in, stuck.node));
  const late = deferred();
  const slow = fakeInstance(context, { loadState: () => late.promise });
  const b = createPluginAdapter(context, device(b64(1, 2)), { loadPlugin: async () => slow });
  await tick(10);
  b.dispose();
  late.resolve(true);
  await b.whenSettled();
  assert.equal(countOf(slow, 'dispose'), 1, 'disposed exactly once');
  assert.equal(b.instance, null);
  assert.ok(!wired(b.inputs.in, slow.node));
});

test('dispose() of a running adapter is idempotent and tears down editor, instance and nodes', async () => {
  const context = new FakeContext();
  const instance = fakeInstance(context);
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => instance });
  await adapter.whenSettled();
  await adapter.createGui({}, {});
  adapter.dispose();
  adapter.dispose();
  assert.deepEqual(instance.calls.slice(-2), [['destroyGui'], ['dispose']]);
  assert.equal(countOf(instance, 'dispose'), 1);
  assert.equal(adapter.instance, null);
  assert.ok(!wired(adapter.inputs.in, instance.node) && !wired(instance.node, adapter.outputs.out));
  assert.equal(adapter.setParam('cutoff', 1, 2), false);
  assert.equal(await adapter.createGui({}, {}), null);
  assert.equal(await adapter.retry(), false);
});

test('the signal reaches a loader through the runtime and removal of the device aborts a pending load', async () => {
  const context = new FakeContext();
  const signals = [];
  const runtime = new RackRuntime({
    context, deps: FALLBACK_DEPS, timers: createManualTimers(),
    services: { loadPlugin: (d, o) => new Promise((resolve, reject) => { signals.push(o.signal); o.signal.addEventListener('abort', () => reject(new PluginError('aborted', 'load aborted'))); }) },
  });
  const rack = devices => ({ devices, cables: [] });
  const plug = { id: 'p', kind: 'plugin-wclap', bypassed: false, params: {}, plugin: { adapter: 'wclap', pluginId: 'x', version: '1', assetSha256: '', state: '' } };
  runtime.apply(rack([plug]));
  const adapter = runtime.getAdapter('p');
  runtime.apply(rack([]));
  runtime.flush();
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true);
  await adapter.whenSettled();
  runtime.dispose();
});

test('checkPluginInstance also validates the members the shim now calls', () => {
  const context = new FakeContext();
  assert.equal(checkPluginInstance(fakeInstance(context)), null);
  assert.match(checkPluginInstance({ dispose() {}, refreshState: 1 }), /refreshState/);
  assert.match(checkPluginInstance({ dispose() {}, retry: 'x' }), /retry/);
  assert.match(checkPluginInstance({ dispose() {}, on: {} }), /on is not/);
});

test('closing an editor while loading cancels its intent and never opens it after the plugin arrives', async () => {
  const context = new FakeContext();
  const load = deferred();
  let opened = 0;
  const instance = fakeInstance(context, { createGui: async () => { opened++; return { kind: 'parameters', destroy() {} }; } });
  const adapter = createPluginAdapter(context, device(), { loadPlugin: () => load.promise });
  const opening = adapter.createGui({}, {});
  adapter.destroyGui();
  load.resolve(instance);
  assert.equal(await opening, null);
  assert.equal(opened, 0);
  adapter.dispose();
});

test('a stale editor handle closes itself without closing a newer editor on the same instance', async () => {
  const context = new FakeContext();
  const first = deferred();
  let opened = 0;
  let oldDestroyed = 0;
  let newDestroyed = 0;
  const oldHandle = { kind: 'webview', destroy() { oldDestroyed++; } };
  const newHandle = { kind: 'parameters', destroy() { newDestroyed++; } };
  const instance = fakeInstance(context, { createGui: async () => { if (++opened === 1) { await first.promise; return oldHandle; } return newHandle; } });
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => instance });
  await adapter.whenSettled();
  const pending = adapter.createGui({}, {});
  await tick();
  adapter.destroyGui();
  assert.equal(await adapter.createGui({}, {}), newHandle);
  first.resolve();
  assert.equal(await pending, null);
  assert.equal(oldDestroyed, 1);
  assert.equal(newDestroyed, 0);
  assert.equal(adapter.guiKind, 'parameters');
  assert.equal(countOf(instance, 'destroyGui'), 1, 'stale completion cannot issue broad destroyGui again');
  adapter.dispose();
});

// ---- a newer rack state (undo, redo, import, another page) -------------------------------------------------

/** A plugin whose loadState really takes the bytes; `hold` makes each call wait for `release()`. */
function takingInstance(context, { hold = false, ...overrides } = {}) {
  const waiting = [];
  const instance = fakeInstance(context, {
    loadState: async bytes => {
      instance.calls.push(['loadState', [...bytes]]);
      if (hold) await new Promise(resolve => waiting.push(resolve));
      instance.state = bytes.slice();
      return true;
    },
    ...overrides,
  });
  instance.release = () => waiting.shift()?.();
  return instance;
}
const loadsOf = instance => instance.calls.filter(c => c[0] === 'loadState').map(c => c[1]);

test('restoreState(): the running plugin takes a newer state in place; its own text coming back is only noted', async () => {
  const context = new FakeContext();
  let made = 0;
  const instance = takingInstance(context);
  const adapter = createPluginAdapter(context, device(b64(1)), { loadPlugin: async () => { made++; return instance; } });
  await adapter.whenSettled();
  assert.equal(adapter.rackState, b64(1));
  assert.equal(adapter.unsavedState, null, 'just restored');
  instance.state = Uint8Array.from([2]);
  assert.equal(adapter.unsavedState, b64(2), 'an edit');
  assert.equal(await adapter.restoreState(adapter.saveState()), true, 'the rack stored it');
  assert.equal(adapter.unsavedState, null);
  assert.deepEqual(loadsOf(instance), [[1]], 'nothing was loaded back');
  assert.equal(await adapter.restoreState(b64(1)), true, 'undo');
  assert.deepEqual(loadsOf(instance), [[1], [1]]);
  assert.equal(adapter.saveState(), b64(1));
  assert.equal(adapter.unsavedState, null);
  assert.equal(made, 1, 'the plugin was not restarted');
  assert.equal(instance.disposed, false);
  adapter.dispose();
  assert.equal(await adapter.restoreState(b64(3)), false, 'disposed');
});

test('restoreState(): the newest state wins, and nothing is captured from the plugin on the way', async () => {
  const context = new FakeContext();
  const instance = takingInstance(context, { hold: true });
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => instance });
  await adapter.whenSettled();
  const first = adapter.restoreState(b64(1));
  const second = adapter.restoreState(b64(2));
  const third = adapter.restoreState(b64(3));
  assert.equal(adapter.saveState(), b64(3), 'a save now stores the rack\'s state, not the plugin\'s older one');
  assert.equal(adapter.unsavedState, null);
  await tick();
  instance.release();
  await tick();
  instance.release();
  assert.deepEqual(await Promise.all([first, second, third]), [true, true, true]);
  assert.deepEqual(loadsOf(instance), [[1], [3]], 'one at a time, the middle one skipped');
  assert.equal(adapter.saveState(), b64(3));
  assert.equal(adapter.unsavedState, null);
  adapter.dispose();
});

test('restoreState(): a plugin that is still loading starts with the newest state, and drops the parameters held for the old one', async () => {
  const context = new FakeContext();
  const load = deferred();
  const instance = takingInstance(context, { hold: true });
  const adapter = createPluginAdapter(context, device(b64(1)), { loadPlugin: () => load.promise });
  adapter.setParam('cutoff', 0.9);
  await adapter.restoreState(b64(2));
  load.resolve(instance);
  await tick();
  await adapter.restoreState(b64(3)); // arrives while the plugin takes its first state
  instance.release();
  await tick();
  instance.release();
  await adapter.whenSettled();
  assert.deepEqual(loadsOf(instance), [[2], [3]]);
  assert.equal(countOf(instance, 'setParam'), 0);
  assert.equal(adapter.saveState(), b64(3));
  adapter.dispose();
});

test('restoreState(): a placeholder keeps the newest state for its retry', async () => {
  const context = new FakeContext();
  const real = takingInstance(context);
  let next = placeholderOf(context, b64(1));
  const adapter = createPluginAdapter(context, device(b64(1)), { loadPlugin: async () => next });
  await adapter.whenSettled();
  assert.equal(adapter.unsavedState, null);
  assert.equal(await adapter.restoreState(b64(2)), true);
  assert.equal(adapter.saveState(), b64(2));
  assert.equal(adapter.rackState, b64(2));
  next = real;
  assert.equal(await adapter.retry(), true);
  assert.deepEqual(loadsOf(real), [[2]]);
  adapter.dispose();
});

test('restoreState(\'\'): the plugin goes back to its initial settings, by a fresh start when it will not take them', async () => {
  const context = new FakeContext();
  const instance = takingInstance(context); // starts with 5, 6, 7
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => instance });
  await adapter.whenSettled();
  assert.deepEqual(loadsOf(instance), [], 'nothing saved, nothing restored');
  instance.state = Uint8Array.from([9]);
  await adapter.restoreState(adapter.saveState());
  assert.equal(await adapter.restoreState(''), true);
  assert.deepEqual(loadsOf(instance), [[5, 6, 7]]);
  assert.equal(adapter.unsavedState, null, 'the initial settings are not an edit');
  assert.equal(adapter.stateKept, false);
  adapter.dispose();

  const made = [];
  const stubborn = createPluginAdapter(context, device(b64(1)), { loadPlugin: async () => { made.push(fakeInstance(context, { loadState: async () => made.length < 2 && made[0].calls.push(['once']) < 2 })); return made.at(-1); } });
  await stubborn.whenSettled();
  assert.equal(await stubborn.restoreState(''), true);
  assert.equal(made.length, 2);
  assert.equal(made[0].disposed, true);
  assert.equal(stubborn.instance, made[1]);
  assert.equal(stubborn.stateKept, false);
  stubborn.dispose();
});

test('restoreState(): a refused state is kept as the original, and an accepted one afterwards clears that', async () => {
  const context = new FakeContext();
  const instance = fakeInstance(context, { loadState: async bytes => { instance.calls.push(['loadState', [...bytes]]); if (bytes[0] === 66) return false; instance.state = bytes.slice(); return true; } });
  const adapter = createPluginAdapter(context, device(b64(1)), { loadPlugin: async () => instance });
  await adapter.whenSettled();
  assert.equal(await adapter.restoreState(b64(66)), false);
  assert.equal(adapter.stateKept, true);
  assert.equal(adapter.saveState(), b64(66), 'the project\'s bytes');
  assert.equal(adapter.unsavedState, null, 'never offered for an automatic save');
  assert.match(adapter.status.reason, /did not accept/);
  assert.equal(await adapter.restoreState(b64(2)), true);
  assert.equal(adapter.stateKept, false);
  assert.equal(adapter.status.reason, '');
  assert.equal(await adapter.restoreState('not base64!'), false);
  assert.equal(adapter.saveState(), 'not base64!');
  adapter.dispose();
});

test('restoreState(): dispose() during a restore settles it, even when the plugin never answers', async () => {
  const context = new FakeContext();
  const instance = takingInstance(context, { hold: true });
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => instance });
  await adapter.whenSettled();
  const pending = adapter.restoreState(b64(1));
  await tick();
  adapter.dispose();
  assert.equal(await pending, false);
  assert.equal(adapter.saveState(), b64(1));
});

test('runtime: a changed plugin state is handed to the running plugin; storing its own state is not', async () => {
  const context = new FakeContext();
  const instance = takingInstance(context);
  let made = 0;
  const rack = (state, extra = {}) => ({ devices: [{ id: 'fx', kind: 'plugin-wclap', bypassed: false, params: {}, plugin: { adapter: 'wclap', pluginId: 'x', version: '1', assetSha256: 'a'.repeat(64), ...(state ? { state } : {}) }, ...extra }], cables: [] });
  const runtime = new RackRuntime({ context, deps: FALLBACK_DEPS, state: rack(b64(1)), timers: createManualTimers(), services: { loadPlugin: async () => { made++; return instance; } } });
  const adapter = runtime.getAdapter('fx');
  await adapter.whenSettled();
  instance.state = Uint8Array.from([2]);
  runtime.apply(rack(adapter.saveState()));
  await tick(20);
  assert.deepEqual(loadsOf(instance), [[1]]);
  runtime.apply(rack(b64(1)));
  await tick(20);
  assert.deepEqual(loadsOf(instance), [[1], [1]], 'undo');
  runtime.apply(rack(b64(1), { bypassed: true }));
  runtime.apply(rack(b64(1)));
  await tick(20);
  assert.equal(loadsOf(instance).length, 2, 'bypass does not reload the state');
  runtime.apply(rack(''));
  await tick(20);
  assert.deepEqual(loadsOf(instance).at(-1), [5, 6, 7], 'no state: the initial one');
  assert.equal(runtime.getAdapter('fx'), adapter);
  assert.equal(made, 1);
  runtime.dispose();
});
