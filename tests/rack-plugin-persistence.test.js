// Plugin settings must survive: PluginController + the real RackRuntime + the real plugin adapter + RackHistory, wired the way app.js wires them, with
// a plugin double that keeps its state the way the WebCLAP host does (values change at once, the state blob follows after a round trip, 'params' and
// 'state' events). Covers reload, autosave, undo / redo / import / remote changes, slow and failed loads, read-only pages and the page-exit flush. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PluginController, bundledDescriptor } from '../src/rack/devices/plugin-controller.js';
import { RackRuntime } from '../src/rack/audio/index.js';
import { RackHistory, createDefaultRack } from '../src/rack/core/rack-state.js';
import { decodeRackFile, encodeRackFile } from '../src/rack/store.js';
import { FakeContext, createManualTimers } from './rack-audio-fake.js';
import { fakeLoader, fakeView, FAKE_CATALOGUE } from './rack-devices-c2-fakes.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const PLUGIN = bundledDescriptor(FAKE_CATALOGUE[0]);
const encode = values => Buffer.from(JSON.stringify(values)).toString('base64');
const decode = text => JSON.parse(Buffer.from(text, 'base64').toString());
const LAG = 20;

/** Poll until `probe()` is truthy (bounded). */
async function until(probe, what, ms = 3000) {
  const end = Date.now() + ms;
  while (!probe()) {
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await sleep(5);
  }
}

/** A plugin whose settings are `values` and whose state blob is their JSON. */
class StatefulPlugin {
  constructor({ loadMs = 0, refuse = false, normalise = v => v } = {}) {
    Object.assign(this, { loadMs, refuse, normalise });
    this.name = 'Stateful'; this.vendor = 'test'; this.version = '1.0.0'; this.hasGui = true; this.hasNativeGui = false; this.latencySamples = 0;
    this.status = { state: 'ready', reason: '', code: '', warnings: [] };
    this.params = [{ id: 'gain', name: 'Gain', min: -60, max: 24, default: 0, unit: 'dB' }, { id: 'tone', name: 'Tone', min: 0, max: 1, default: 0, unit: '' }];
    this.values = { gain: 0, tone: 0 };
    this.bytes = this.#encode();
    this.listeners = new Map();
    this.loads = [];
    this.refreshes = 0;
    this.disposed = false;
  }
  #encode() { return new TextEncoder().encode(JSON.stringify(this.normalise(this.values))); }
  on(type, fn) { const set = this.listeners.get(type) ?? new Set(); set.add(fn); this.listeners.set(type, set); return () => set.delete(fn); }
  emit(type, detail) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn(detail); }
  getParam(id) { return this.values[id]; }
  setParam(id, value) {
    this.values = { ...this.values, [id]: value };
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.refreshState(); }, LAG);
    return true;
  }
  saveState() { return this.bytes.slice(); }
  async refreshState() {
    this.refreshes++;
    await sleep(1);
    const next = this.#encode();
    const changed = Buffer.compare(Buffer.from(next), Buffer.from(this.bytes)) !== 0;
    this.bytes = next;
    if (changed) this.emit('state', next.length);
    return this.saveState();
  }
  async loadState(bytes) {
    if (this.loadMs) await sleep(this.loadMs);
    if (this.refuse) return false;
    const values = JSON.parse(new TextDecoder().decode(bytes));
    this.loads.push(values.gain);
    this.values = { gain: values.gain, tone: values.tone };
    this.bytes = bytes.slice();
    this.emit('params', null); // like the real hosts: before the adapter has adopted the instance on a first load
    await this.refreshState();
    return true;
  }
  async createGui() { return { kind: 'parameters', destroy() {} }; }
  destroyGui() {}
  dispose() { this.disposed = true; clearTimeout(this.timer); this.status = { ...this.status, state: 'disposed' }; this.emit('status', this.status); }
}

/**
 * The page around the controller, reduced to what app.js does: dispatch goes through the undo history, and every changed rack is given to the
 * runtime (when there is one) and then to `controller.sync`.
 */
function makePage({ state = createDefaultRack(), make = () => new StatefulPlugin(), writable = true, loaderOptions = {} } = {}) {
  const page = { history: new RackHistory(state), writes: [], written: 0, refused: 0, writable, runtime: null, context: null };
  const loader = fakeLoader({ make, ...loaderOptions });
  let applied = null;
  page.paint = () => {
    if (page.history.state === applied) return;
    applied = page.history.state;
    page.runtime?.apply(applied);
    page.controller.sync(applied);
  };
  page.dispatch = (command, meta) => {
    if (!page.writable) { page.refused++; throw Object.assign(new Error('read-only'), { code: 'read-only' }); }
    const result = page.history.apply(command, meta);
    page.writes.push({ command, meta });
    page.paint();
    return result;
  };
  page.controller = new PluginController({
    runtime: null, getState: () => page.history.state, dispatch: page.dispatch, loader,
    services: { confirm: async () => true, canStore: () => page.writable, onStored: () => { page.written++; } }
  });
  page.startAudio = () => {
    page.context = Object.assign(new FakeContext(), { state: 'running' });
    page.runtime = new RackRuntime({ context: page.context, state: page.history.state, timers: createManualTimers(), services: { loadPlugin: page.controller.loadPlugin } });
    page.controller.setRuntime(page.runtime);
  };
  page.step = which => { const done = page.history[which](); page.paint(); return done; };
  page.replace = next => { page.history.apply({ type: 'restore', state: next }, { label: 'Import rack' }); page.paint(); };
  page.plugin = () => page.history.state.devices.find(d => d.id === 'wclap').plugin;
  page.stored = () => (page.plugin()?.state ? decode(page.plugin().state) : null);
  page.live = () => page.runtime?.getAdapter('wclap')?.instance ?? null;
  page.status = () => page.controller.getStatus('wclap');
  page.stores = () => page.writes.filter(w => w.command.type === 'setPlugin' && w.command.plugin?.state !== undefined).length;
  page.loader = loader;
  page.close = () => { page.controller.dispose(); page.runtime?.dispose(); };
  return page;
}

const withPlugin = (values = null) => {
  const history = new RackHistory(createDefaultRack());
  history.apply({ type: 'setPlugin', id: 'wclap', plugin: values ? { ...PLUGIN, state: encode(values) } : { ...PLUGIN } });
  return history.state;
};

/** A page that has just booted from a saved rack and whose audio has started. */
async function boot(options) {
  const page = makePage(options);
  page.view = fakeView();
  page.paint();
  page.controller.attach('wclap', page.view);
  page.startAudio();
  await until(() => page.status().state === 'ready', 'the stored plugin is running');
  return page;
}

// ---- reload ------------------------------------------------------------------------------------------------

for (const [name, values] of [['without a stored state', null], ['with a stored state', { gain: -12, tone: 1 }]]) {
  test(`reload: a saved plugin ${name} reattaches when audio starts, with working editor and unload keys`, async () => {
    const page = makePage({ state: withPlugin(values), loaderOptions: { delay: 5 } });
    const view = fakeView();
    page.paint();
    page.controller.attach('wclap', view);
    assert.equal(page.status().state, 'empty', 'no engine yet');
    assert.match(page.status().reason, /no audio engine/);
    page.startAudio();
    await until(() => page.runtime.getAdapter('wclap').status.state === 'ready', 'the adapter runs the plugin');
    await sleep(10);
    assert.equal(page.status().state, 'ready');
    assert.equal(page.status().reason, '');
    assert.equal(page.status().params[0].value, values?.gain ?? 0);
    assert.equal(await page.controller.openEditor('wclap'), true);
    await page.controller.closeEditor('wclap');
    assert.equal(page.history.undoDepth, 0, 'looking at a plugin is not an edit');
    assert.equal(await page.controller.unload('wclap'), true);
    assert.equal(page.plugin(), undefined);
    page.close();
  });
}

test('setRuntime: the same runtime again starts nothing; losing it is shown and a new one is picked up', async () => {
  const page = await boot({ state: withPlugin({ gain: 3, tone: 0 }) });
  const seen = page.view.statuses.length;
  page.controller.setRuntime(page.runtime);
  page.controller.setRuntime(page.runtime);
  await sleep(5);
  assert.equal(page.view.statuses.length, seen, 'app.js calls setRuntime on every audio event');
  const old = page.runtime;
  page.runtime = null;
  old.dispose();
  page.controller.setRuntime(null);
  assert.equal(page.status().state, 'empty');
  assert.match(page.status().reason, /no audio engine/);
  page.startAudio();
  await until(() => page.status().state === 'ready', 'running on the new engine');
  assert.equal(page.live().values.gain, 3);
  page.close();
});

test('a plugin that fails to load on reload keeps its stored state and never writes', async () => {
  const page = makePage({ state: withPlugin({ gain: 9, tone: 0 }), loaderOptions: { fail: [PLUGIN.pluginId], failWith: 'download broke' } });
  page.paint();
  page.startAudio();
  await until(() => page.status().state === 'failed', 'the failure is shown');
  await page.controller.setParam('wclap', 'gain', 1);
  assert.equal(await page.controller.persistAll({ includeOpen: true }), 0);
  assert.equal(await page.controller.load('wclap', { pluginId: PLUGIN.pluginId }), false);
  assert.deepEqual(page.stored(), { gain: 9, tone: 0 }, 'choosing the same plugin again does not drop its settings');
  page.close();
});

// ---- autosave ----------------------------------------------------------------------------------------------

test('a parameter change is stored without STORE, survives a reload and costs one undo step per gesture', async () => {
  const page = await boot({ state: withPlugin() });
  const started = Date.now();
  for (let i = 1; i <= 24; i++) { await page.controller.setParam('wclap', 'gain', i); await sleep(4); }
  assert.equal(page.controller.unsaved, true, 'a page exit now must warn');
  await until(() => page.stored()?.gain === 24, 'the last value is stored');
  const most = 2 + Math.floor((Date.now() - started) / 1000); // a loaded machine stretches the gesture
  assert.ok(page.stores() <= most, `24 knob steps made ${page.stores()} writes`);
  assert.equal(page.history.undoDepth, 1, 'one gesture, one undo step');
  assert.equal(page.controller.unsaved, false);
  assert.equal(page.written, page.stores(), 'the page is told each time, so it can write the rack out');
  assert.deepEqual(page.live().loads, [], 'the controller\'s own write is never loaded back');
  const writes = page.stores();
  await sleep(600);
  assert.equal(page.stores(), writes, 'nothing changed, nothing written');
  const next = await boot({ state: decodeRackFile(encodeRackFile(page.history.state)).rack });
  assert.equal(next.live().values.gain, 24);
  assert.equal(next.status().params[0].value, 24);
  page.close();
  next.close();
});

test('a long drag is stored while it lasts, at a bounded rate', async () => {
  const page = await boot({ state: withPlugin() });
  const started = Date.now();
  for (let i = 0; Date.now() < started + 2300; i++) { await page.controller.setParam('wclap', 'gain', i % 24); await sleep(10); }
  const during = page.stores();
  assert.ok(during >= 1 && during <= Math.ceil((Date.now() - started) / 1000), `${during} writes in ${Date.now() - started} ms`);
  await sleep(500);
  assert.equal(page.history.undoDepth, 1);
  page.close();
});

test('an edit made inside the open editor is stored while the editor stays open', async () => {
  const page = await boot({ state: withPlugin({ gain: -6, tone: 0 }) });
  assert.equal(await page.controller.openEditor('wclap'), true);
  page.live().setParam('gain', 11); // the panel talks to the instance, not to the controller
  await until(() => page.stored().gain === 11, 'stored with the editor open');
  assert.equal(page.status().editor, 'params');
  assert.equal(page.view.released.length, 0, 'the editor was not rebuilt');
  page.close();
});

test('restoring a saved state is not an edit, even for a plugin that rewrites its state', async () => {
  const page = await boot({ state: withPlugin({ gain: 5, tone: 0 }), make: () => new StatefulPlugin({ normalise: v => ({ ...v, format: 2 }) }) });
  await sleep(400);
  assert.equal(await page.controller.persistAll({ includeOpen: true }), 0);
  await page.controller.openEditor('wclap');
  await page.controller.closeEditor('wclap');
  assert.equal(page.stores(), 0);
  assert.equal(page.history.undoDepth, 0);
  page.close();
});

test('bypass, fold and other rack edits neither lose nor resend plugin settings', async () => {
  const page = await boot({ state: withPlugin() });
  page.dispatch({ type: 'bypass', id: 'wclap', value: true });
  await page.controller.setParam('wclap', 'gain', 7);
  page.dispatch({ type: 'setParam', id: 'wclap', param: 'gain', value: -3 });
  await until(() => page.stored()?.gain === 7, 'stored while bypassed');
  page.dispatch({ type: 'bypass', id: 'wclap', value: false });
  assert.equal(page.live().values.gain, 7);
  assert.deepEqual(page.live().loads, []);
  page.close();
});

test('edits made while the audio context is suspended are stored once it runs again', async () => {
  const page = await boot({ state: withPlugin() });
  const plugin = page.live();
  const real = plugin.refreshState;
  plugin.refreshState = async () => plugin.saveState(); // no blocks are processed, so the plugin has not seen the change yet
  page.context.state = 'suspended';
  await page.controller.setParam('wclap', 'gain', 13);
  await sleep(450);
  assert.equal(page.stored(), null);
  assert.equal(page.controller.unsaved, true, 'still unsaved: the page exit guard must know');
  plugin.refreshState = real;
  page.context.state = 'running';
  page.context.dispatchEvent(new Event('statechange'));
  await until(() => page.stored()?.gain === 13, 'stored after resume');
  assert.equal(page.controller.unsaved, false);
  page.close();
});

test('an encoder turned while the plugin is still loading reaches it and is stored', async () => {
  const page = makePage({ state: withPlugin({ gain: 1, tone: 1 }), loaderOptions: { delay: 20 } });
  page.paint();
  page.startAudio();
  await sleep(5);
  await page.controller.setParam('wclap', 'gain', 14);
  await until(() => page.stored()?.gain === 14, 'stored');
  assert.deepEqual(page.stored(), { gain: 14, tone: 1 }, 'on top of the restored settings');
  page.close();
});

test('losing the engine leaves nothing behind that could write, and nothing that warns for ever', async () => {
  const page = await boot({ state: withPlugin({ gain: 1, tone: 0 }) });
  await page.controller.openEditor('wclap');
  await page.controller.setParam('wclap', 'gain', 8);
  const old = page.runtime;
  page.runtime = null;
  old.dispose();
  page.controller.setRuntime(null);
  assert.equal(page.status().editor, 'closed');
  assert.equal(page.controller.unsaved, false);
  assert.equal(page.controller.persistNow(), 0);
  await sleep(450);
  assert.equal(page.stored().gain, 1);
  page.controller.dispose();
});

test('a unit without a plugin keeps the reason of a failed load while the rack changes around it', async () => {
  const page = makePage();
  page.paint();
  page.startAudio();
  page.controller.attach('wclap', fakeView());
  assert.equal(await page.controller.load('wclap', { pluginId: 'not-in-the-catalogue' }), false);
  const before = page.status();
  assert.equal(before.state, 'failed');
  assert.notEqual(before.reason, '');
  page.dispatch({ type: 'setParam', id: 'comp', param: Object.keys(page.history.state.devices.find(d => d.id === 'comp').params)[0], value: 0 });
  assert.equal(page.status(), before);
  page.close();
});

// ---- undo, redo, import, remote -----------------------------------------------------------------------------

test('undo and redo reach the running plugin and are not written over afterwards', async () => {
  const page = await boot({ state: withPlugin({ gain: -30, tone: 0 }) });
  await page.controller.setParam('wclap', 'gain', 24);
  assert.equal(await page.controller.persistAll({ includeOpen: true }), 1, 'the flush before an undo');
  assert.equal(page.stored().gain, 24);
  page.step('undo');
  assert.equal(page.stored().gain, -30);
  await until(() => page.live().values.gain === -30, 'the plugin followed the undo');
  await sleep(400);
  await page.controller.openEditor('wclap');
  await page.controller.closeEditor('wclap');
  assert.equal(page.stored().gain, -30);
  assert.equal(page.history.canRedo, true, 'nothing was recorded over the redo step');
  assert.equal(page.status().params[0].value, -30, 'the face follows');
  page.step('redo');
  await until(() => page.live().values.gain === 24, 'the plugin followed the redo');
  assert.equal(page.runtime.getAdapter('wclap').instance.disposed, false);
  page.close();
});

test('undoing the first edit of a plugin that had no stored state puts it back to its defaults', async () => {
  const page = await boot({ state: withPlugin() });
  const plugin = page.live();
  await page.controller.setParam('wclap', 'gain', 18);
  await until(() => page.stored()?.gain === 18, 'stored');
  page.step('undo');
  assert.equal(page.stored(), null);
  await until(() => page.live().values.gain === 0, 'back to the default');
  await sleep(400);
  assert.equal(page.stored(), null, 'the default is not stored as an edit');
  assert.equal(page.history.canRedo, true);
  assert.equal(page.live(), plugin, 'no reload was needed');
  page.close();
});

test('import: the imported state wins over an unsaved edit and a store that was already in flight', async () => {
  const page = await boot({ state: withPlugin({ gain: 1, tone: 0 }) });
  await page.controller.setParam('wclap', 'gain', -20);
  const storing = page.controller.saveState('wclap'); // awaiting the plugin's state round trip
  page.replace(withPlugin({ gain: 6, tone: 1 }));
  await storing;
  assert.equal(page.stored().gain, 6);
  await until(() => page.live().values.gain === 6, 'the plugin plays the imported state');
  await sleep(400);
  assert.deepEqual(page.stored(), { gain: 6, tone: 1 });
  page.close();
});

test('import: a rack without this plugin, or with another one, is what the unit shows', async () => {
  const page = await boot({ state: withPlugin({ gain: 1, tone: 0 }) });
  page.replace(createDefaultRack());
  assert.equal(page.status().state, 'empty');
  assert.equal(page.status().name, '');
  page.step('undo');
  await until(() => page.status().state === 'ready', 'undo brings the plugin back');
  assert.equal(page.live().values.gain, 1);
  page.close();
});

test('states that arrive faster than the plugin can load them: the last one wins', async () => {
  const page = await boot({ state: withPlugin({ gain: 1, tone: 0 }), make: () => new StatefulPlugin({ loadMs: 15 }) });
  for (const gain of [2, 3, 4]) { page.dispatch({ type: 'setPlugin', id: 'wclap', plugin: { ...PLUGIN, state: encode({ gain, tone: 0 }) } }); await sleep(4); }
  assert.equal(page.controller.persistNow(), 0, 'nothing is stored while a state is being restored');
  await until(() => page.live().values.gain === 4, 'the newest state');
  await sleep(400);
  assert.equal(page.live().values.gain, 4);
  assert.equal(page.stored().gain, 4);
  page.close();
});

test('a state that arrives while the plugin is still loading is the one it starts with', async () => {
  const page = makePage({ state: withPlugin({ gain: 1, tone: 0 }), make: () => new StatefulPlugin({ loadMs: 20 }), loaderOptions: { delay: 10 } });
  page.paint();
  page.startAudio();
  await sleep(2);
  page.replace(withPlugin({ gain: 2, tone: 0 })); // the download is running
  await sleep(18);
  page.replace(withPlugin({ gain: 3, tone: 0 })); // the plugin is taking its first state
  await until(() => page.status().state === 'ready', 'ready');
  await sleep(400);
  assert.equal(page.live().values.gain, 3);
  assert.equal(page.stored().gain, 3);
  assert.equal(page.stores(), 0);
  page.close();
});

// ---- plugins that cannot take the state, read-only pages, page exit ----------------------------------------------

test('a plugin that refuses its stored state: autosave keeps the original, STORE replaces it, undo brings it back', async () => {
  const page = await boot({ state: withPlugin({ gain: 9, tone: 9 }), make: () => new StatefulPlugin({ refuse: true }) });
  assert.match(page.status().notice, /did not accept/i);
  await page.controller.setParam('wclap', 'gain', 2);
  await sleep(450);
  assert.deepEqual(page.stored(), { gain: 9, tone: 9 }, 'the original is not overwritten behind the user\'s back');
  assert.equal(await page.controller.saveState('wclap'), true);
  assert.deepEqual(page.stored(), { gain: 2, tone: 0 });
  assert.equal(page.status().notice, '');
  page.step('undo');
  assert.deepEqual(page.stored(), { gain: 9, tone: 9 });
  await until(() => page.status().notice !== '', 'refused again, said again');
  page.replace(createDefaultRack());
  assert.equal(page.status().notice, '', 'the notice goes with its plugin');
  page.close();
});

test('a page that may not write never tries to', async () => {
  const page = await boot({ state: withPlugin({ gain: 1, tone: 0 }) });
  page.writable = false;
  await page.controller.setParam('wclap', 'gain', 8);
  await sleep(450);
  assert.equal(page.controller.persistNow(), 0);
  assert.equal(await page.controller.persistAll({ includeOpen: true }), 0);
  await page.controller.saveState('wclap');
  assert.equal(page.controller.unsaved, false, 'a viewer has nothing to warn about');
  page.close();
  assert.equal(page.refused, 0);
  assert.equal(page.stored().gain, 1);
  // a viewer has no engine at all: the unit says so and its UNLOAD key changes nothing
  const viewer = makePage({ state: withPlugin({ gain: 1, tone: 0 }), writable: false });
  viewer.paint();
  const reason = viewer.status().reason;
  assert.equal(await viewer.controller.unload('wclap'), false);
  assert.equal(viewer.status().state, 'empty');
  assert.equal(viewer.status().reason, reason);
  viewer.controller.dispose();
});

test('page exit: persistNow() and dispose() store synchronously what the plugin last reported', async () => {
  const page = await boot({ state: withPlugin() });
  await page.controller.openEditor('wclap');
  await page.controller.setParam('wclap', 'gain', 21);
  const reported = () => page.runtime.getAdapter('wclap').unsavedState !== null; // the host has the new blob, the autosave has not run yet
  await until(reported, 'the plugin reports its new state');
  assert.equal(page.stored(), null);
  assert.equal(page.controller.persistNow(), 1);
  assert.equal(page.stored().gain, 21);
  await page.controller.setParam('wclap', 'gain', 22);
  await until(reported, 'the plugin reports its new state');
  page.controller.dispose();
  assert.equal(page.stored().gain, 22);
  const writes = page.stores();
  await sleep(400);
  assert.equal(page.stores(), writes, 'no timer outlives the controller');
  page.runtime.dispose();
});

test('a runtime that is gone cannot make its dead plugin write', async () => {
  const page = await boot({ state: withPlugin({ gain: 1, tone: 0 }) });
  await page.controller.setParam('wclap', 'gain', 8);
  page.runtime.dispose();
  await sleep(450);
  assert.equal(page.stores(), 0);
  page.controller.dispose();
});

test('the runtime is given the rack as the page shows it, not the raw one', async () => {
  const page = makePage();
  const applied = [];
  const runtime = { context: { state: 'running' }, apply: s => applied.push(s), getAdapter: () => null };
  let shown = 0;
  const controller = new PluginController({ runtime, getState: () => page.history.state, dispatch: page.history.apply.bind(page.history), loader: fakeLoader(), services: { applyRack: () => { shown++; } } });
  await controller.load('wclap', { pluginId: PLUGIN.pluginId });
  assert.equal(applied.length, 0, 'project-owned mixer values are not in the raw rack: applying it would reset the mix');
  assert.ok(shown > 0);
  controller.dispose();
});
