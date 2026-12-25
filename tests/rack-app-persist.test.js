// Rack app: plugin state persistence (persist before save/export/flush, cached blobs when waiting is impossible) and the
// silent store that keeps it out of the undo stack. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RackStore, MemoryBackend } from '../src/rack/store.js';
import { createDefaultRack, RackHistory } from '../src/rack/core/rack-state.js';
import { RackModel } from '../src/rack/app/rack-model.js';
import { createPluginPersistence, PERSIST_INTERVAL_MS } from '../src/rack/app/persist.js';
import { RACK_LIMITS } from '../src/rack/core/device-kinds.js';

const SHA = 'ab'.repeat(32);
const b64 = text => Buffer.from(text).toString('base64');
const descriptor = id => ({ adapter: id === 'wam' ? 'wam' : 'wclap', pluginId: `test.${id}`, version: '1', assetSha256: SHA });
const makeStore = (backend = new MemoryBackend()) => new RackStore({ session: 'qa', backend, locks: null, debounceMs: 0 });

/** A model with a plugin loaded into each host unit, and a runtime fake whose adapters hold a "live" blob that refreshState() reveals. */
async function rig({ writable = true, plugins = true } = {}) {
  const model = new RackModel({ store: makeStore() });
  await model.load();
  for (const id of ['wclap', 'wam']) model.apply({ type: 'setPlugin', id, plugin: descriptor(id) });
  const adapters = {
    wclap: { cache: b64('cache-a'), live: b64('live-a'), refreshed: 0, async refreshState() { this.refreshed++; this.cache = this.live; return this.cache; } },
    wam: { cache: b64('cache-b'), live: b64('live-b'), refreshed: 0, async refreshState() { this.refreshed++; this.cache = this.live; return this.cache; } }
  };
  const runtime = {
    getAdapter: id => adapters[id] ?? null,
    snapshotPluginStates: () => Object.fromEntries(Object.entries(adapters).map(([id, a]) => [id, a.cache]))
  };
  const stored = [];
  const controllerCalls = [];
  const controller = plugins ? { persistAll: async () => { controllerCalls.push('persistAll'); return 0; } } : null;
  const state = { owner: writable, runtime };
  const persistence = createPluginPersistence({
    getRuntime: () => state.runtime,
    getPlugins: () => controller,
    getState: () => model.state,
    dispatch: (command, meta) => { stored.push({ command, meta }); return model.apply(command, meta); },
    canWrite: () => state.owner
  });
  const stateOf = id => model.state.devices.find(d => d.id === id).plugin.state;
  return { model, adapters, persistence, stored, controllerCalls, state, stateOf };
}

test('persist(): every adapter refreshes first, so the stored blob is the plugin\'s CURRENT state, then the controller stores', async () => {
  const r = await rig();
  const changed = await r.persistence.persist();
  assert.equal(r.adapters.wclap.refreshed, 1);
  assert.equal(r.adapters.wam.refreshed, 1);
  assert.deepEqual(r.controllerCalls, ['persistAll']);
  assert.equal(r.stateOf('wclap'), b64('live-a'), 'the refreshed (live) blob is stored, not the stale cache');
  assert.equal(r.stateOf('wam'), b64('live-b'));
  assert.equal(changed, 2);
  assert.equal(await r.persistence.persist(), 0, 'a second pass with nothing new stores nothing');
  await r.model.close();
});

test('stores are silent: saved, but neither an undo step nor a redo-clearing edit', async () => {
  const r = await rig();
  r.model.apply({ type: 'bypass', id: 'eq' });
  assert.equal(r.model.undoDepth, 3, 'two plugin loads and the bypass');
  const depth = r.model.undoDepth;
  await r.persistence.persist();
  assert.equal(r.model.undoDepth, depth, 'storing plugin state adds no undo step');
  assert.ok(r.stored.length >= 2);
  assert.ok(r.stored.every(s => s.meta.silent === true && /^plugin-state:/.test(s.meta.coalesce)));
  assert.equal(r.model.dirty, true, 'but it is a saved change');
  const undone = r.model.undo();
  assert.equal(undone.label.length > 0, true);
  r.model.apply({ type: 'setPlugin', id: 'wam', plugin: { ...r.model.state.devices.find(d => d.id === 'wam').plugin, state: b64('x') } }, { silent: true });
  assert.equal(r.model.canRedo, true, 'a silent store does not clear the redo stack');
  await r.model.close();
});

test('persistSync(): stores the cached blobs without awaiting any plugin', async () => {
  const r = await rig();
  const changed = r.persistence.persistSync();
  assert.equal(changed, 2);
  assert.equal(r.stateOf('wclap'), b64('cache-a'), 'the cache, not the live blob');
  assert.equal(r.adapters.wclap.refreshed, 0, 'no refresh is started');
  assert.equal(r.persistence.persistSync(), 0);
  r.adapters.wclap.cache = b64('cache-a2');
  assert.equal(r.persistence.persistSync(), 1);
  assert.equal(r.stateOf('wclap'), b64('cache-a2'));
  await r.model.close();
});

test('persistence is skipped on a page that cannot write or has no runtime', async () => {
  const viewer = await rig({ writable: false });
  assert.equal(await viewer.persistence.persist(), 0);
  assert.equal(viewer.persistence.persistSync(), 0);
  assert.equal(viewer.adapters.wclap.refreshed, 0, 'a viewer does not even ask the plugins');
  assert.equal(viewer.stored.length, 0);
  const noAudio = await rig();
  noAudio.state.runtime = null;
  assert.equal(await noAudio.persistence.persist(), 0);
  assert.equal(noAudio.persistence.persistSync(), 0);
  await Promise.all([viewer.model.close(), noAudio.model.close()]);
});

test('a plugin whose refresh fails, an empty blob and an oversized blob never break or corrupt the store', async () => {
  const r = await rig();
  r.adapters.wclap.refreshState = async () => { throw new Error('rpc down'); };
  r.adapters.wam.live = 'A'.repeat(RACK_LIMITS.maxPluginState + 4);
  r.adapters.wam.refreshState = async function refresh() { this.cache = this.live; };
  assert.equal(await r.persistence.persist(), 1, 'only the healthy device stored: the cache of the failing one');
  assert.equal(r.stateOf('wclap'), b64('cache-a'));
  assert.equal(r.stateOf('wam'), undefined, 'an oversized blob is not stored');
  r.adapters.wclap.cache = '';
  assert.equal(r.persistence.persistSync(), 0, 'an empty blob is never stored');
  await r.model.close();
});

test('without a plugin controller the cached blobs are still stored; a throwing controller is survived', async () => {
  const none = await rig({ plugins: false });
  assert.equal(await none.persistence.persist(), 2);
  assert.equal(none.stateOf('wam'), b64('live-b'));
  const broken = await rig();
  const bad = createPluginPersistence({
    getRuntime: () => broken.state.runtime, getPlugins: () => ({ persistAll: async () => { throw new Error('boom'); } }),
    getState: () => broken.model.state, dispatch: (c, m) => broken.model.apply(c, m), canWrite: () => true
  });
  assert.equal(await bad.persist(), 2);
  await Promise.all([none.model.close(), broken.model.close()]);
});

test('persist() calls in the same turn share one pass; a later call does not', async () => {
  const r = await rig();
  const [a, b] = await Promise.all([r.persistence.persist(), r.persistence.persist()]);
  assert.equal(a, b);
  assert.equal(r.adapters.wclap.refreshed, 1);
  assert.equal(r.controllerCalls.length, 1);
  await r.persistence.persist();
  assert.equal(r.adapters.wclap.refreshed, 2, 'a later call runs again');
  await r.model.close();
});

test('a call that arrives while a pass waits on the plugins gets a FRESH follow-up pass, so a change made meanwhile is stored', async () => {
  const r = await rig();
  const gates = [];
  r.adapters.wclap.refreshState = function refresh() {
    this.refreshed++;
    return new Promise(resolve => { gates.push(() => { this.cache = this.live; resolve(this.cache); }); });
  };
  const first = r.persistence.persist();
  await new Promise(resolve => setTimeout(resolve, 0)); // the pass is now waiting on the plugin
  r.adapters.wclap.live = b64('changed-after-the-first-pass-asked');
  const second = r.persistence.persist();
  const third = r.persistence.persist();
  assert.equal(second, third, 'callers that arrive meanwhile share the one follow-up pass');
  assert.equal(r.adapters.wclap.refreshed, 1, 'the follow-up has not started: it waits for the running pass');
  gates.shift()();
  await first;
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(r.adapters.wclap.refreshed, 2, 'the follow-up asked the plugin again');
  gates.shift()();
  await second;
  assert.equal(r.stateOf('wclap'), b64('changed-after-the-first-pass-asked'), 'the second caller sees the value that changed after the first pass began');
  await r.model.close();
});

test('an export or flush after persist() carries the live blob; the saved record survives a reload', async () => {
  const backend = new MemoryBackend();
  const a = new RackModel({ store: makeStore(backend) });
  await a.load();
  a.apply({ type: 'setPlugin', id: 'wclap', plugin: descriptor('wclap') });
  const adapter = { live: b64('LIVE'), async refreshState() { this.cache = this.live; }, cache: b64('OLD') };
  const p = createPluginPersistence({
    getRuntime: () => ({ getAdapter: () => adapter, snapshotPluginStates: () => ({ wclap: adapter.cache }) }),
    getPlugins: () => null, getState: () => a.state, dispatch: (c, m) => a.apply(c, m), canWrite: () => true
  });
  await p.persist();
  const exported = JSON.parse(a.exportText());
  const plugin = (exported.rack ?? exported).devices.find(d => d.id === 'wclap').plugin;
  assert.equal(plugin.state, b64('LIVE'), 'the exported rack file holds the live state');
  await a.flush();
  await a.close();
  const b = new RackModel({ store: makeStore(backend) });
  await b.load();
  assert.equal(b.state.devices.find(d => d.id === 'wclap').plugin.state, b64('LIVE'), 'the saved rack holds it too');
  await b.close();
});

test('RackHistory: a silent command is applied but not recorded; redo survives; coalesced edits still merge', () => {
  const h = new RackHistory(createDefaultRack());
  h.apply({ type: 'bypass', id: 'eq' });
  h.undo();
  assert.equal(h.canRedo, true);
  h.apply({ type: 'setPlugin', id: 'wclap', plugin: descriptor('wclap') }, { silent: true });
  assert.equal(h.undoDepth, 0);
  assert.equal(h.canRedo, true, 'silent leaves redo alone');
  assert.equal(h.state.devices.find(d => d.id === 'wclap').plugin.pluginId, 'test.wclap');
  h.apply({ type: 'setParam', id: 'eq', param: 'low', value: 3 }, { coalesce: 'k' });
  assert.equal(h.undoDepth, 1);
  assert.equal(h.canRedo, false, 'a normal edit clears redo');
});

test('the refresh interval is a sane bound', () => {
  assert.ok(PERSIST_INTERVAL_MS >= 2000 && PERSIST_INTERVAL_MS <= 60000);
});
