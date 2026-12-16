// Seeded adversarial tests for the plugin adapter shim (src/rack/audio/adapters/plugin.js): random interleavings of load / retry / dispose /
// state / parameter / editor operations against fake PluginInstances whose every member can be slow, refused, throwing or never answering, plus the
// targeted races found while attacking it. Invariants: no unhandled rejection, every created instance disposed exactly once after dispose(),
// nothing left wired, exactly one instance live and wired while the adapter runs, the original state blob is never replaced by a plugin that did
// not accept it. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPluginAdapter } from '../src/rack/audio/adapters/plugin.js';
import { bytesToBase64 } from '../src/rack/audio/util.js';
import { PlaceholderInstance } from '../src/plugins/placeholder.js';
import { PluginError } from '../src/plugins/limits.js';
import { FakeContext, wired, xorshift } from './rack-audio-fake.js';

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const b64 = (...bytes) => bytesToBase64(Uint8Array.from(bytes));
const tick = async (n = 12) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
const settle = async () => { for (let i = 0; i < 6; i++) { await new Promise(resolve => setImmediate(resolve)); await tick(); } };
const device = (state = '') => ({ id: 'p', params: {}, plugin: { adapter: 'wclap', pluginId: 'x', version: '1', assetSha256: '', state } });
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

/** The shim's 3 s refresh time limits become manual timers fired by fireTimeouts(): deterministic, and a hung refreshState cannot slow the suite. */
const manualTimeouts = [];
const fireTimeouts = () => { for (const job of manualTimeouts.splice(0)) { if (!job.cancelled) job.cb(); } };
async function withFastTimeouts(fn) {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  globalThis.setTimeout = (cb, ms, ...args) => {
    if (ms !== 3000) return realSet(cb, ms, ...args);
    const job = { cb: () => cb(...args), cancelled: false };
    manualTimeouts.push(job);
    return job;
  };
  globalThis.clearTimeout = handle => { if (handle && typeof handle === 'object' && 'cancelled' in handle) handle.cancelled = true; else realClear(handle); };
  try { return await fn(); } finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; manualTimeouts.length = 0; }
}

/** Collect unhandled rejections for the duration of `fn` (each fuzz run asserts there are none). */
async function watchRejections(fn) {
  const seen = [];
  const on = reason => seen.push(reason);
  process.on('unhandledRejection', on);
  try { await fn(); await settle(); } finally { process.off('unhandledRejection', on); }
  assert.deepEqual(seen.map(r => String(r?.message ?? r)), [], 'unhandled rejection');
}

/**
 * One scripted world: a loader whose results the test controls, and a recorder of every instance it produced. `behaviour(rng)` picks, per
 * instance, how each member misbehaves.
 */
function createWorld(context, rng, { hostile = true } = {}) {
  const world = { all: [], pending: [], gates: [], loads: 0, current: null };
  const gate = () => { const d = deferred(); world.gates.push(d); return d.promise; };
  const pickOr = (list, fallback) => (hostile ? rng.pick(list) : fallback);

  function realInstance() {
    const node = context.createGain();
    node.numberOfInputs = rng.bool(0.7) ? 1 : 2;
    const calls = [];
    const listeners = new Map();
    const handles = new Set();
    let generation = 0;
    const mode = {
      loadState: pickOr(['true', 'true', 'false', 'throw', 'slow'], rng.pick(['true', 'slow'])),
      refresh: pickOr(['ok', 'ok', 'reject', 'hang', 'slow'], rng.pick(['ok', 'slow'])),
      save: pickOr(['bytes', 'bytes', 'bytes', 'bytes', 'empty', 'throw', 'string', rng.bool(0.15) ? 'huge' : 'bytes'], 'bytes'),
      gui: pickOr(['ok', 'ok', 'null', 'throw', 'slow'], rng.pick(['ok', 'slow'])),
      setParam: pickOr(['true', 'false', 'throw'], 'true'),
      dispose: pickOr(['ok', 'ok', 'throw', 'reject'], 'ok'),
    };
    const self = {
      node, calls, mode, kind: 'real', disposeCount: 0, guiOpen: 0,
      status: { state: 'ready', reason: '', code: '', warnings: [] },
      state: Uint8Array.from([rng.int(250) + 1, rng.int(250) + 1]),
      params: [{ id: 'cutoff' }],
      setParam: (...args) => {
        calls.push(['setParam', ...args]);
        if (mode.setParam === 'throw') throw new Error('setParam boom');
        return mode.setParam === 'true';
      },
      saveState: () => {
        if (mode.save === 'throw') throw new Error('save boom');
        if (mode.save === 'empty') return new Uint8Array(0);
        if (mode.save === 'string') return 'not bytes';
        if (mode.save === 'huge') return new Uint8Array(1024 * 1024).fill(9);
        return self.state;
      },
      refreshState: () => {
        calls.push(['refreshState']);
        if (mode.refresh === 'reject') return Promise.reject(new Error('rpc down'));
        if (mode.refresh === 'hang') return new Promise(() => {});
        if (mode.refresh === 'slow') return gate().then(() => { self.state = Uint8Array.from([rng.int(250) + 1]); });
        self.state = Uint8Array.from([rng.int(250) + 1, rng.int(250) + 1, 1]);
        return Promise.resolve();
      },
      loadState: bytes => {
        calls.push(['loadState', bytes.length]);
        if (mode.loadState === 'throw') return Promise.reject(new PluginError('bad-state', 'state is not valid JSON'));
        if (mode.loadState === 'never') return new Promise(() => {});
        if (mode.loadState === 'slow') return gate().then(() => true);
        return Promise.resolve(mode.loadState === 'true');
      },
      // Same discipline as the real hosts: a generation counter, a second create tears down the first, destroyGui() also cancels a pending create.
      createGui: async (container, size) => {
        calls.push(['createGui']);
        const mine = ++generation;
        for (const handle of [...handles]) handle.destroy();
        if (mode.gui === 'slow') await gate();
        if (mode.gui === 'throw') throw new Error('gui boom');
        if (mode.gui === 'null' || mine !== generation || self.disposeCount > 0) return null;
        self.guiOpen++;
        let open = true;
        const handle = { kind: 'parameters', size, destroy: () => { if (open) { open = false; self.guiOpen--; handles.delete(handle); } } };
        handles.add(handle);
        return handle;
      },
      destroyGui: () => { calls.push(['destroyGui']); generation++; for (const handle of [...handles]) handle.destroy(); },
      send: () => { throw new Error('midi boom'); },
      dispose: () => {
        self.disposeCount++;
        calls.push(['dispose']);
        generation++;
        for (const handle of [...handles]) handle.destroy();
        if (mode.dispose === 'throw') throw new Error('dispose boom');
        if (mode.dispose === 'reject') return Promise.reject(new Error('dispose rejected'));
        return undefined;
      },
      on(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); return () => listeners.get(type).delete(fn); },
      emit(type, detail) { for (const fn of [...(listeners.get(type) ?? [])]) fn(detail); },
    };
    return self;
  }

  function placeholder() {
    const inst = new PlaceholderInstance({
      descriptor: { adapter: 'wclap', pluginId: 'x', state: b64(77, 78, 79), kind: rng.bool(0.8) ? 'effect' : 'instrument' }, context,
      error: new PluginError(rng.pick(['hash-mismatch', 'timeout', 'fetch-failed']), 'reason'),
      retry: rng.bool(0.8) ? () => produce('retry') : null,
    });
    inst.kind2 = 'placeholder';
    let disposeCount = 0;
    const base = inst.dispose.bind(inst);
    inst.dispose = () => { disposeCount++; return base(); };
    Object.defineProperty(inst, 'disposeCount', { get: () => disposeCount });
    return inst;
  }

  /** What one load attempt resolves: real, placeholder, malformed, rejection, abort, same-as-before. */
  function produce(why) {
    world.loads++;
    const roll = rng.int(100);
    if (!hostile) return maybeSlow(() => (roll < 70 ? tracked(realInstance()) : tracked(placeholder())));
    if (roll < 36) return maybeSlow(() => tracked(realInstance()));
    if (roll < 40) return maybeSlow(() => world.current?.() ?? null);
    if (roll < 62) return maybeSlow(() => tracked(placeholder()));
    if (roll < 70) return maybeSlow(() => { const bad = { node: {}, disposeCount: 0, dispose() { bad.disposeCount++; } }; world.all.push(bad); return bad; });
    if (roll < 76) return maybeSlow(() => { const bad = { dispose() { throw new Error('nope'); }, node: null, status: null }; return bad; });
    if (roll < 84) return Promise.reject(new PluginError('failed', `load ${why} failed`));
    if (roll < 88) return Promise.reject(new PluginError('aborted', 'load aborted'));
    if (roll < 92) throw new Error('synchronous loader failure');
    return maybeSlow(() => null);
  }
  const tracked = inst => { world.all.push(inst); return inst; };
  const maybeSlow = make => (rng.bool(0.5) ? Promise.resolve().then(make) : gate().then(make));

  world.loadPlugin = (descriptor, options) => {
    world.signal = options.signal;
    return produce('load');
  };
  world.releaseAll = async () => {
    fireTimeouts();
    for (let round = 0; round < 8 && world.gates.length; round++) {
      const gates = world.gates.splice(0);
      for (const g of gates) g.resolve();
      await settle();
    }
  };
  return world;
}

/** Release gates (including ones created while we wait) until `promise` settles; fails instead of hanging. */
async function drive(world, promise, label, describe = () => '') {
  let finished = false;
  const guarded = promise.then(value => { finished = true; return value; }, error => { finished = true; throw error; });
  for (let round = 0; round < 60 && !finished; round++) { await world.releaseAll(); await settle(); }
  assert.ok(finished, `${label}: still pending after every gate was released ${describe()}`);
  return guarded;
}

/** Everything that must hold when the adapter is idle and not disposed. */
function assertIdleInvariants(adapter, world, label) {
  const live = adapter.instance;
  const alive = world.all.filter(i => (i.disposeCount ?? (i.disposed ? 1 : 0)) === 0 && i.node && typeof i.node.connect === 'function');
  for (const inst of world.all) {
    if (inst !== live && inst.node && typeof inst.node.connect === 'function') {
      assert.ok(!wired(adapter.inputs.in, inst.node) && !wired(inst.node, adapter.outputs.out), `${label}: a retired instance is still wired`);
    }
  }
  for (const inst of world.all) {
    const count = inst.disposeCount ?? (inst.disposed ? 1 : 0);
    if (inst !== live) assert.ok(count <= 1, `${label}: disposed ${count} times`);
  }
  if (live) assert.equal(live.disposeCount ?? 0, 0, `${label}: the adapter holds a disposed instance`);
  void alive;
  assert.ok(['empty', 'loading', 'ready', 'placeholder', 'failed'].includes(adapter.status.state), `${label}: status ${adapter.status.state}`);
  assert.equal(typeof adapter.saveState(), 'string');
  assert.match(adapter.saveState(), BASE64, `${label}: saveState() is not base64`);
}

function assertDisposedInvariants(adapter, world, nodesBefore, context, label) {
  assert.equal(adapter.instance, null, `${label}: instance after dispose`);
  for (const inst of world.all) {
    const count = inst.disposeCount ?? (inst.disposed ? 1 : 0);
    if (inst.node && typeof inst.node.connect === 'function') assert.ok(!wired(adapter.inputs.in, inst.node), `${label}: instance node still wired from the input`);
    assert.ok(count <= 1, `${label}: an instance was disposed ${count} times`);
    if (inst.kind === 'real' || inst.kind2 === 'placeholder') assert.equal(count, 1, `${label}: an instance was never disposed`);
    if (inst.kind === 'real') assert.equal(inst.guiOpen, 0, `${label}: an editor was left open`);
  }
  for (const node of context.nodes.slice(nodesBefore)) {
    if (node.kind === 'analyser') continue;
    assert.ok(node.out.size === 0 && node.inputs.size === 0 || world.all.some(i => i.node === node), `${label}: adapter node left connected`);
  }
  for (const node of context.nodes.slice(nodesBefore)) {
    if (world.all.some(i => i.node === node)) assert.ok(node.out.size === 0 && node.inputs.size === 0, `${label}: instance node left connected`);
  }
}

async function runOnce(seed, { hostile = true, steps = 60, original = b64(1, 2, 3, 4) } = {}) {
  const rng = xorshift(seed);
  const context = new FakeContext();
  const world = createWorld(context, rng, { hostile });
  const before = context.nodes.length;
  const adapter = createPluginAdapter(context, device(rng.bool(0.8) ? original : ''), { loadPlugin: world.loadPlugin, onStatus: () => { if (rng.bool(0.05)) throw new Error('host callback'); } });
  adapter.on('status', () => { if (rng.bool(0.05)) throw new Error('listener'); });
  world.current = () => adapter.instance;
  const label = `seed ${seed}`;
  const pendingCalls = [];
  const track = (name, promise) => { const entry = { name, done: false }; pendingCalls.push(promise.then(v => { entry.done = true; return v; })); pendingCalls.names = (pendingCalls.names ?? []).concat(entry); };
  const container = { ownerDocument: null };
  let disposed = false;
  const ops = [
    () => track('retry', adapter.retry()),
    () => track('retry', adapter.retry()),
    () => track('refreshState', adapter.refreshState()),
    () => track('adoptLiveState', adapter.adoptLiveState()),
    () => track('createGui', adapter.createGui(container, { width: 4, height: 4 }).catch(() => null)),
    () => adapter.destroyGui(),
    () => { adapter.saveState(); },
    () => { adapter.setParam(rng.pick(['cutoff', 'res', '__proto__', 'x'.repeat(80)]), rng.pick([0, 0.5, 1, NaN, Infinity, 'x']), rng.pick([undefined, 0, 1.5, -2, NaN])); },
    () => adapter.setBypassed(rng.bool()),
    () => adapter.midi({ t: 0, status: 0x90, d1: 60, d2: 100 }),
    () => { const inst = adapter.instance; if (inst?.kind === 'real') { inst.status = { state: rng.pick(['ready', 'failed']), reason: 'r', code: 'failed', warnings: ['w'] }; inst.emit('status', inst.status); } },
    () => { for (const g of world.gates.splice(0, rng.int(3) + 1)) g.resolve(); },
    () => { void adapter.whenSettled(); },
    () => fireTimeouts(),
  ];
  for (let i = 0; i < steps && !disposed; i++) {
    if (rng.bool(0.04) && i > 3) { adapter.dispose(); disposed = true; if (rng.bool(0.3)) adapter.dispose(); continue; }
    try { rng.pick(ops)(); } catch (error) { assert.fail(`${label}: adapter op threw synchronously: ${error?.stack ?? error}`); }
    if (rng.bool(0.5)) await tick(rng.int(6) + 1);
    if (rng.bool(0.1)) await new Promise(resolve => setImmediate(resolve));
    assert.ok(Object.isFrozen(adapter.status), `${label}: status must be frozen`);
  }
  await drive(world, Promise.all(pendingCalls), label, () => `${JSON.stringify((pendingCalls.names ?? []).filter(n => !n.done))} status=${adapter.status.state} retrying=${adapter.status.retrying} instance=${adapter.instance?.kind ?? adapter.instance?.kind2 ?? adapter.instance?.constructor?.name}`).catch(error => assert.fail(`${label}: an adapter promise rejected or hung: ${error?.message ?? error}`));
  await drive(world, adapter.whenSettled(), label);
  if (!disposed) {
    assertIdleInvariants(adapter, world, label);
    // Quiescent and not disposed: at most one instance may still be undisposed and it must be the adopted one.
    const stillLive = world.all.filter(i => i.node && typeof i.node.connect === 'function' && (i.disposeCount ?? 0) === 0 && wired(adapter.inputs.in, i.node));
    assert.ok(stillLive.length <= 1, `${label}: ${stillLive.length} instances wired at once`);
    if (stillLive.length === 1) assert.equal(stillLive[0], adapter.instance, `${label}: a wired instance that the adapter does not hold`);
    assert.equal(adapter.status.retrying, false, `${label}: retrying stuck`);
    adapter.dispose();
  }
  await world.releaseAll();
  await settle();
  assertDisposedInvariants(adapter, world, before, context, label);
  assert.equal(world.signal?.aborted ?? true, true, `${label}: the load signal must be aborted by dispose()`);
  assert.match(adapter.saveState(), BASE64);
}

test('fuzz: random interleavings of load/retry/dispose/state/param/editor leave nothing behind (200 seeds)', async () => {
  await withFastTimeouts(() => watchRejections(async () => {
    for (let seed = 1; seed <= 200; seed++) await runOnce(seed * 7919);
  }));
});

test('fuzz: longer runs, well-behaved plugins with slow gates still converge to one wired instance (60 seeds)', async () => {
  await withFastTimeouts(() => watchRejections(async () => {
    for (let seed = 1; seed <= 60; seed++) await runOnce(seed * 104729, { hostile: false, steps: 120 });
  }));
});

test('fuzz: the original blob survives any sequence in which no plugin accepts it and nothing adopts the live state', async () => {
  await withFastTimeouts(() => watchRejections(async () => {
    const original = b64(1, 2, 3, 4);
    for (let seed = 1; seed <= 120; seed++) {
      const rng = xorshift(seed * 31337);
      const context = new FakeContext();
      let adapter;
      const make = () => {
        const roll = rng.int(5);
        if (roll === 0) throw new PluginError('failed', 'boom');
        const node = context.createGain(); node.numberOfInputs = 1;
        const refuse = rng.pick([async () => false, async () => { throw new PluginError('bad-state', 'x'); }, undefined]);
        const self = {
          node, disposed: false, status: { state: 'ready', reason: '', code: '', warnings: [] }, state: Uint8Array.from([200, 201]),
          setParam: () => true, saveState: () => self.state, refreshState: async () => { self.state = Uint8Array.from([rng.int(200) + 1]); },
          loadState: refuse, createGui: async () => null, dispose: () => { self.disposed = true; }, on: () => () => {},
        };
        return roll === 1
          ? new PlaceholderInstance({ descriptor: { adapter: 'wclap', pluginId: 'x', state: original, kind: 'effect' }, context, error: new PluginError('timeout', 't'), retry: () => Promise.resolve().then(make) })
          : self;
      };
      adapter = createPluginAdapter(context, device(original), { loadPlugin: async () => make() });
      await adapter.whenSettled();
      for (let i = 0; i < 25; i++) {
        const op = rng.int(5);
        if (op === 0) await adapter.retry();
        else if (op === 1) await adapter.refreshState();
        else if (op === 2) adapter.saveState();
        else if (op === 3) adapter.setParam('cutoff', rng.next());
        else await tick(rng.int(4));
        const inst = adapter.instance;
        const accepted = inst && !(inst instanceof PlaceholderInstance) && typeof inst.loadState === 'function' && adapter.status.code !== 'bad-state';
        if (!accepted) assert.equal(adapter.saveState(), original, `seed ${seed}: the original blob was replaced by a plugin that did not accept it`);
      }
      adapter.dispose();
    }
  }));
});

// ---- targeted races found by the review ----------------------------------------------------------------------------

test('retry() when the loader hands back the instance that is already running does not dispose the running instance', async () => {
  const context = new FakeContext();
  const calls = [];
  const node = context.createGain(); node.numberOfInputs = 1;
  const same = {
    node, status: { state: 'failed', reason: 'trap', code: 'failed', warnings: [] }, saveState: () => Uint8Array.from([1]), loadState: async () => true,
    dispose: () => calls.push('dispose'), on: () => () => {},
  };
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => same });
  await adapter.whenSettled();
  assert.equal(await adapter.retry(), false, 'it is still the failed instance');
  assert.deepEqual(calls, [], 'a memoising loader must not make the adapter dispose what it just installed');
  assert.equal(adapter.instance, same);
  assert.ok(wired(adapter.inputs.in, same.node) || adapter.status.state === 'failed');
  adapter.dispose();
  assert.deepEqual(calls, ['dispose']);
});

test('a state the adapter cached but cannot decode again (over the util cap) is kept, not silently replaced by defaults on retry', async () => {
  const context = new FakeContext();
  const big = new Uint8Array(400 * 1024).fill(7); // ~546 K base64 characters: above MAX_STATE_BASE64
  const made = [];
  const loadPlugin = async () => {
    const node = context.createGain(); node.numberOfInputs = 1;
    const loads = [];
    const inst = {
      node, loads, status: { state: 'ready', reason: '', code: '', warnings: [] }, state: made.length === 0 ? big : Uint8Array.from([1, 2]),
      saveState: () => inst.state, loadState: async bytes => { loads.push(bytes.length); return true; }, dispose() {}, on: () => () => {},
    };
    made.push(inst);
    return inst;
  };
  const adapter = createPluginAdapter(context, device(), { loadPlugin });
  await adapter.whenSettled();
  const blob = adapter.saveState();
  assert.ok(blob.length > 512 * 1024);
  made[0].status = { state: 'failed', reason: 'trap', code: 'failed', warnings: [] };
  assert.equal(await adapter.retry(), true);
  assert.deepEqual(made[1].loads, [], 'it could not be decoded, so nothing was loaded');
  assert.equal(adapter.stateKept, true, 'the blob that could not be restored is kept, not replaced by the new plugin defaults');
  assert.equal(adapter.status.code, 'bad-state');
  assert.equal(adapter.saveState(), blob);
  assert.equal(await adapter.refreshState(), blob);
  adapter.dispose();
});

test('a malformed original blob is kept as the original (not overwritten by the plugin defaults) until the live state is adopted', async () => {
  const context = new FakeContext();
  for (const junk of ['%%%', 'AQI', 'A===', '=AAA', ' AQID']) {
    const node = context.createGain(); node.numberOfInputs = 1;
    const loads = [];
    const inst = { node, status: { state: 'ready', reason: '', code: '', warnings: [] }, saveState: () => Uint8Array.from([5, 5]), refreshState: async () => {}, loadState: async b => { loads.push(b); return true; }, dispose() {}, on: () => () => {} };
    const adapter = createPluginAdapter(context, device(junk), { loadPlugin: async () => inst });
    await adapter.whenSettled();
    assert.deepEqual(loads, [], `${JSON.stringify(junk)}: nothing decodable to load`);
    assert.equal(adapter.saveState(), junk, `${JSON.stringify(junk)}: the original is kept`);
    assert.equal(await adapter.refreshState(), junk);
    assert.equal(adapter.stateKept, true);
    assert.equal(await adapter.adoptLiveState(), b64(5, 5), 'adopting replaces it');
    adapter.dispose();
  }
});

test('an editor reopened (or closed and reopened) while a swap remount is still pending is not destroyed by the stale remount', async () => {
  const context = new FakeContext();
  const gate = deferred();
  // An instance whose editor behaves like the WCLAP host: generation counter, destroyGui() bumps it, a superseded create resolves null.
  const guiModel = () => {
    const node = context.createGain(); node.numberOfInputs = 1;
    let generation = 0; let mounted = null; let queue = Promise.resolve(); let first = true;
    const inst = {
      node, status: { state: 'ready', reason: '', code: '', warnings: [] }, saveState: () => Uint8Array.from([1]), loadState: async () => true, dispose() {}, on: () => () => {},
      get mounted() { return mounted; },
      createGui() {
        const mine = ++generation;
        const run = async () => {
          if (mounted) { mounted.destroy(); mounted = null; }
          if (mine !== generation) return null;
          if (first) { first = false; await gate.promise; }
          if (mine !== generation) return null;
          const handle = { kind: 'parameters', destroy() { if (mounted === handle) mounted = null; handle.destroyed = true; } };
          mounted = handle;
          return handle;
        };
        const p = queue.then(run);
        queue = p.catch(() => {});
        return p;
      },
      destroyGui() { generation++; if (mounted) { mounted.destroy(); mounted = null; } },
    };
    return inst;
  };
  const fresh = guiModel();
  const ph = new PlaceholderInstance({ descriptor: { adapter: 'wclap', pluginId: 'x', state: '', kind: 'effect' }, context, error: new PluginError('timeout', 't'), retry: async () => fresh });
  ph.createGui = async () => ({ kind: 'placeholder', destroy() {} });
  const adapter = createPluginAdapter(context, device(), { loadPlugin: async () => ph });
  await adapter.whenSettled();
  const container = { ownerDocument: null };
  await adapter.createGui(container, {});
  assert.equal(await adapter.retry(), true);
  await tick();
  adapter.destroyGui();
  const reopened = adapter.createGui(container, {});
  gate.resolve();
  const handle = await reopened;
  await settle();
  assert.ok(handle, 'the reopened editor resolved a handle');
  assert.equal(handle.destroyed, undefined, 'and it was not destroyed behind the caller\'s back by the superseded remount');
  assert.equal(fresh.mounted, handle);
  assert.equal(adapter.guiKind, 'parameters');
  adapter.dispose();
});

test('concurrent retry + dispose, double dispose, and abort mid-swap leave one disposal per instance and zero connected nodes', async () => {
  await withFastTimeouts(() => watchRejections(async () => {
    const context = new FakeContext();
    const before = context.nodes.length;
    const gates = [];
    const made = [];
    const realInstance = () => {
      const node = context.createGain(); node.numberOfInputs = 1;
      const inst = { node, count: 0, status: { state: 'ready', reason: '', code: '', warnings: [] }, saveState: () => Uint8Array.from([4]), loadState: () => { const d = deferred(); gates.push(d); return d.promise; }, dispose() { inst.count++; }, on: () => () => {} };
      made.push(inst);
      return inst;
    };
    const ph = new PlaceholderInstance({ descriptor: { adapter: 'wclap', pluginId: 'x', state: b64(1), kind: 'effect' }, context, error: new PluginError('timeout', 't'), retry: async () => realInstance() });
    const adapter = createPluginAdapter(context, device(b64(1)), { loadPlugin: async () => ph });
    await adapter.whenSettled();
    const first = adapter.retry();
    const second = adapter.retry();
    await tick(20);
    assert.equal(made.length, 1);
    assert.equal(gates.length, 1, 'the new instance is waiting for its state to load');
    adapter.dispose();
    adapter.dispose();
    gates[0].resolve(true);
    assert.equal(await first, false);
    assert.equal(await second, false);
    assert.equal(made[0].count, 1, 'the candidate was disposed once');
    assert.ok(ph.disposed);
    for (const node of context.nodes.slice(before)) assert.ok(node.out.size === 0 && node.inputs.size === 0);
  }));
});

test('retry() while the new instance\'s loadState never answers: dispose() releases it at once and every joined caller resolves false', async () => {
  const context = new FakeContext();
  const made = [];
  const hung = () => {
    const node = context.createGain(); node.numberOfInputs = 1;
    const inst = { node, count: 0, status: { state: 'ready', reason: '', code: '', warnings: [] }, saveState: () => Uint8Array.from([4]), loadState: () => new Promise(() => {}), dispose() { inst.count++; }, on: () => () => {} };
    made.push(inst);
    return inst;
  };
  const ph = new PlaceholderInstance({ descriptor: { adapter: 'wclap', pluginId: 'x', state: b64(1), kind: 'effect' }, context, error: new PluginError('timeout', 't'), retry: async () => hung() });
  const adapter = createPluginAdapter(context, device(b64(1)), { loadPlugin: async () => ph });
  await adapter.whenSettled();
  const joined = [adapter.retry(), adapter.retry()];
  const waiting = adapter.whenSettled();
  const gui = adapter.createGui({}, {});
  await tick(20);
  assert.equal(adapter.status.retrying, true);
  assert.equal(adapter.saveState(), b64(1), 'saveState() before the new instance is adopted is the original');
  adapter.dispose();
  assert.deepEqual(await Promise.all([...joined, waiting.then(() => 'settled'), gui]), [false, false, 'settled', null]);
  assert.equal(made[0].count, 1);
});

test('retry() after a runtime failure restores the failed plugin\'s last state, not an older capture', async () => {
  const context = new FakeContext();
  const made = [];
  const loadPlugin = async () => {
    const node = context.createGain(); node.numberOfInputs = 1;
    const loads = [];
    const inst = { node, loads, status: { state: 'ready', reason: '', code: '', warnings: [] }, state: Uint8Array.from([1]), saveState: () => inst.state, loadState: async bytes => { loads.push([...bytes]); return true; }, dispose() {}, on: () => () => {} };
    made.push(inst);
    return inst;
  };
  const adapter = createPluginAdapter(context, device(''), { loadPlugin });
  await adapter.whenSettled();
  made[0].state = Uint8Array.from([9, 9]); // the user changed something in the plugin's own editor; nobody has saved since
  made[0].status = { state: 'failed', reason: 'trap', code: 'failed', warnings: [] };
  assert.equal(await adapter.retry(), true);
  assert.deepEqual(made[1].loads, [[9, 9]], 'the new instance starts from the last state the failed one held');
  adapter.dispose();
});

test('a parameter set while a retry is restoring state is held and lands on the new instance; repeated placeholder retries leak nothing', async () => {
  const context = new FakeContext();
  const gate = deferred();
  const real = (() => {
    const node = context.createGain(); node.numberOfInputs = 1;
    const calls = [];
    return { node, calls, status: { state: 'ready', reason: '', code: '', warnings: [] }, saveState: () => Uint8Array.from([2]), loadState: async () => { await gate.promise; return true; }, setParam: (...a) => { calls.push(a); return true; }, dispose() {}, on: () => () => {} };
  })();
  let attempts = 0;
  const phs = [];
  const make = () => {
    const ph = new PlaceholderInstance({ descriptor: { adapter: 'wclap', pluginId: 'x', state: b64(1), kind: 'effect' }, context, error: new PluginError('timeout', 't'), retry: () => (++attempts < 39 ? Promise.resolve().then(make) : Promise.resolve(real)) });
    phs.push(ph);
    return ph;
  };
  const adapter = createPluginAdapter(context, device(b64(1)), { loadPlugin: async () => make() });
  await adapter.whenSettled();
  for (let i = 0; i < 38; i++) assert.equal(await adapter.retry(), false);
  assert.equal(adapter.instance, phs.at(-1));
  assert.ok(phs.slice(0, -1).every(p => p.disposed), 'every replaced placeholder was disposed');
  assert.equal(phs.filter(p => p.node && wired(adapter.inputs.in, p.node)).length, 1, 'only the current placeholder is wired');
  const swap = adapter.retry();
  await tick(30);
  assert.equal(adapter.setParam('cutoff', 0.9, 4), false, 'held: the running instance is still the placeholder');
  gate.resolve();
  assert.equal(await swap, true);
  assert.deepEqual(real.calls, [['cutoff', 0.9]], 'replayed once, immediately (the old timestamp is stale)');
  assert.equal(adapter.saveState(), b64(2));
  adapter.dispose();
});
