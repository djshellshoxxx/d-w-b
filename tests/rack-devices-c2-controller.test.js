// Tests for the plugin host controller (src/rack/devices/plugin-controller.js) with fake loader, instances,
// audio runtime and views: load / replace / unload races, the editor lifecycle (open once, close at once,
// never a leaked editor), state storage rules, failures and placeholders, retry, disposal. No wasm, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PluginController, classifyFailure, bundledDescriptor, descriptorKey, safeId, sha256Of } from '../src/rack/devices/plugin-controller.js';
import { FakeInstance, FakeRuntime, fakeView, makeRig, fakeLoader, FAKE_CATALOGUE } from './rack-devices-c2-fakes.js';

const tick = (ms = 0) => new Promise(res => setTimeout(res, ms));
const plugin = (rig, id = 'wclap') => rig.state().devices.find(d => d.id === id).plugin;
const rig0 = (o = {}) => makeRig({ PluginController, ...o });
const stateWrites = rig => rig.dispatched.filter(d => d.cmd.type === 'setPlugin' && d.cmd.plugin?.state !== undefined);

test('pure helpers: failure classes, descriptors, safe ids, hashing', async () => {
  assert.equal(classifyFailure('needs-isolation'), 'unsupported');
  assert.equal(classifyFailure('unsupported'), 'unsupported');
  assert.equal(classifyFailure('unavailable'), 'unsupported');
  assert.equal(classifyFailure('fetch-failed'), 'failed');
  assert.equal(classifyFailure(undefined), 'failed');
  const info = FAKE_CATALOGUE[0];
  assert.deepEqual(bundledDescriptor(info), { adapter: 'wclap', pluginId: 'fake-clap-reverb', version: '1.0.0', assetSha256: 'a'.repeat(64) });
  assert.equal(descriptorKey(bundledDescriptor(info)), `wclap|fake-clap-reverb|1.0.0|${'a'.repeat(64)}`);
  assert.equal(safeId('url:https://x.y/a b?c=d', 128), 'url:https://x.y/a-b-c-d');
  assert.equal(safeId('', 8), 'plugin');
  assert.equal(safeId('a'.repeat(300), 32).length, 32);
  assert.equal(await sha256Of(new Uint8Array([])), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('constructor needs getState and dispatch', () => {
  assert.throws(() => new PluginController({}), TypeError);
  assert.throws(() => new PluginController({ getState: () => ({}) }), TypeError);
});

test('attach publishes the empty status and the adapter-filtered catalogue', async () => {
  const rig = rig0();
  const view = fakeView();
  assert.equal(rig.controller.attach('wclap', view), true);
  await tick();
  assert.equal(view.status.state, 'empty');
  assert.equal(view.status.format, 'WebCLAP');
  assert.deepEqual(view.catalogue.map(p => p.id), ['fake-clap-reverb', 'fake-clap-synth', 'fake-clap-nogo']);
  const wamView = fakeView();
  rig.controller.attach('wam', wamView);
  await tick();
  assert.equal(wamView.status.format, 'WAM 2');
  assert.deepEqual(wamView.catalogue.map(p => p.id), ['fake-wam-dist']);
  assert.equal(rig.controller.attach('wclap', null), false);
  assert.equal(rig.controller.attach('x'.repeat(100), view), false);
});

test('load a bundled plugin: rack state gets the descriptor, status becomes ready with parameters', async () => {
  const rig = rig0();
  const view = fakeView();
  rig.controller.attach('wclap', view);
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' }), true);
  assert.deepEqual(plugin(rig), { adapter: 'wclap', pluginId: 'fake-clap-reverb', version: '1.0.0', assetSha256: 'a'.repeat(64) });
  const st = rig.controller.getStatus('wclap');
  assert.equal(st.state, 'ready');
  assert.equal(st.format, 'WebCLAP');
  assert.equal(st.busy, false);
  assert.equal(st.origin, 'bundled');
  assert.equal(st.params.length, 1);
  assert.equal(st.params[0].id, 'gain');
  assert.equal(st.params[0].value, 0.5);
  assert.equal(st.audio, 'running');
  assert.equal(view.status.state, 'ready');
  assert.deepEqual(rig.dispatched.map(d => d.meta?.label), ['Load plugin']);
  assert.equal(rig.runtime.getAdapter('wclap').instance, rig.loader.instances[0]);
});

test('catalogue refusals: unknown id, wrong format, dev-only build', async () => {
  const rig = rig0();
  assert.equal(await rig.controller.load('wclap', { pluginId: 'nope' }), false);
  assert.equal(rig.controller.getStatus('wclap').state, 'failed');
  assert.equal(rig.controller.getStatus('wclap').code, 'not-found');
  assert.equal(plugin(rig), undefined);
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-wam-dist' }), false);
  assert.match(rig.controller.getStatus('wclap').reason, /WAM 2 plugin/);
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-clap-nogo' }), false);
  assert.equal(rig.controller.getStatus('wclap').state, 'unsupported');
  assert.match(rig.controller.getStatus('wclap').reason, /development/);
  assert.equal(await rig.controller.load('wclap', {}), false);
  assert.equal(rig.controller.getStatus('wclap').code, 'bad-descriptor');
  assert.equal(rig.dispatched.length, 0);
});

test('editor: open creates exactly one container, close releases it and stores the state once', async () => {
  const rig = rig0();
  const view = fakeView();
  rig.controller.attach('wclap', view);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  const inst = rig.loader.instances[0];
  assert.equal(await rig.controller.openEditor('wclap'), true);
  assert.equal(rig.controller.getStatus('wclap').editor, 'open');
  assert.equal(view.containers.length, 1);
  assert.equal(inst.liveGuis, 1);
  assert.equal(await rig.controller.openEditor('wclap'), true, 'a second open does nothing');
  assert.equal(view.containers.length, 1);
  assert.equal(inst.liveGuis, 1);
  assert.equal(await rig.controller.closeEditor('wclap'), true);
  assert.equal(rig.controller.getStatus('wclap').editor, 'closed');
  assert.equal(inst.liveGuis, 0);
  assert.deepEqual(view.released, view.containers);
  assert.equal(inst.disposed, false, 'closing the editor never touches the processor');
  assert.equal(plugin(rig).state, 'AQID');
  assert.equal(stateWrites(rig).length, 1);
  await rig.controller.closeEditor('wclap');
  assert.equal(stateWrites(rig).length, 1, 'unchanged state is not written again');
});

test('editor: two simultaneous opens build one editor', async () => {
  const rig = rig0({ loaderOptions: { make: () => new FakeInstance({ guiDelay: 10 }) } });
  const view = fakeView();
  rig.controller.attach('wclap', view);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  const [a, b] = await Promise.all([rig.controller.openEditor('wclap'), rig.controller.openEditor('wclap')]);
  assert.equal(a, true);
  assert.equal(b, true);
  assert.equal(view.containers.length, 1);
  assert.equal(rig.loader.instances[0].liveGuis, 1);
});

test('editor: close while it is still being built leaves nothing behind', async () => {
  const rig = rig0({ loaderOptions: { make: () => new FakeInstance({ guiDelay: 30 }) } });
  const view = fakeView();
  rig.controller.attach('wclap', view);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  const opening = rig.controller.openEditor('wclap');
  await tick(5);
  assert.equal(rig.controller.getStatus('wclap').editor, 'opening');
  await rig.controller.closeEditor('wclap');
  assert.equal(rig.controller.getStatus('wclap').editor, 'closed');
  assert.equal(await opening, false);
  assert.equal(rig.loader.instances[0].liveGuis, 0);
  assert.equal(view.released.length, view.containers.length);
  assert.equal(rig.controller.getStatus('wclap').editor, 'closed');
});

test('editor: open, close, open again works and each editor is torn down', async () => {
  const rig = rig0();
  const view = fakeView();
  rig.controller.attach('wclap', view);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  const inst = rig.loader.instances[0];
  for (let i = 0; i < 3; i++) {
    assert.equal(await rig.controller.openEditor('wclap'), true);
    assert.equal(inst.liveGuis, 1);
    await rig.controller.closeEditor('wclap');
    assert.equal(inst.liveGuis, 0);
  }
  assert.equal(view.containers.length, 3);
  assert.equal(view.released.length, 3);
});

test('editor: a failing editor reports the error and does not break the plugin', async () => {
  const rig = rig0({ loaderOptions: { make: () => new FakeInstance({ failGui: true }) } });
  const view = fakeView();
  rig.controller.attach('wclap', view);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  assert.equal(await rig.controller.openEditor('wclap'), false);
  const st = rig.controller.getStatus('wclap');
  assert.equal(st.editor, 'error');
  assert.match(st.editorNote, /failed to open: gui failed/);
  assert.equal(st.state, 'ready');
  assert.equal(view.released.length, 1);
});

test('editor: a plugin without an editor says so; without a view or plugin nothing opens', async () => {
  const rig = rig0({ loaderOptions: { make: () => new FakeInstance({ gui: false }) } });
  assert.equal(await rig.controller.openEditor('wclap'), false, 'no view');
  const view = fakeView();
  rig.controller.attach('wclap', view);
  assert.equal(await rig.controller.openEditor('wclap'), false, 'no plugin');
  assert.match(rig.controller.getStatus('wclap').editorNote, /no running plugin/);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  assert.equal(await rig.controller.openEditor('wclap'), false);
  assert.match(rig.controller.getStatus('wclap').editorNote, /no editor/);
  assert.equal(rig.controller.getStatus('wclap').editor, 'closed');
});

test('generated parameter panel is reported as editor "params"', async () => {
  const rig = rig0({ loaderOptions: { make: () => new FakeInstance({ hasNativeGui: false }) } });
  const view = fakeView();
  rig.controller.attach('wclap', view);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  assert.equal(await rig.controller.openEditor('wclap'), true);
  assert.equal(rig.controller.getStatus('wclap').editor, 'params');
});

test('detach closes the editor at once, a re-attached view gets it back', async () => {
  const rig = rig0();
  const first = fakeView();
  rig.controller.attach('wclap', first);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  await rig.controller.openEditor('wclap');
  rig.controller.detach('wclap', first);
  assert.equal(rig.controller.getStatus('wclap').editor, 'closed');
  assert.equal(rig.loader.instances[0].liveGuis, 0);
  assert.equal(first.released.length, 1);
  const second = fakeView();
  rig.controller.attach('wclap', second);
  await tick(5);
  assert.equal(rig.controller.getStatus('wclap').editor, 'open', 'the editor the user had open comes back');
  assert.equal(second.containers.length, 1);
  rig.controller.detach('wclap', first);
  assert.equal(rig.controller.getStatus('wclap').editor, 'open', 'detaching a stale view is ignored');
});

test('state is stored only when the editor is closed, only when changed, and never over 128 KB', async () => {
  const rig = rig0();
  const view = fakeView();
  rig.controller.attach('wclap', view);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  const inst = rig.loader.instances[0];
  await rig.controller.openEditor('wclap');
  inst.stateBytes = new Uint8Array([9, 9, 9]);
  assert.equal(await rig.controller.saveState('wclap'), false, 'not while the editor is open (it would rebuild the face)');
  assert.equal(stateWrites(rig).length, 0);
  await rig.controller.closeEditor('wclap');
  assert.equal(plugin(rig).state, 'CQkJ');
  inst.stateBytes = new Uint8Array([1, 1, 1]);
  assert.equal(await rig.controller.saveState('wclap'), true);
  assert.equal(plugin(rig).state, 'AQEB');
  assert.equal(await rig.controller.saveState('wclap'), false);
  const writes = stateWrites(rig).length;
  inst.stateBytes = new Uint8Array(100_000).fill(7);
  assert.equal(await rig.controller.saveState('wclap'), false);
  assert.equal(stateWrites(rig).length, writes);
  assert.match(rig.controller.getStatus('wclap').notice, /too large/);
  assert.equal(plugin(rig).state, 'AQEB', 'the previous stored state stays');
  assert.ok(rig.dispatched.filter(d => d.meta?.label === 'Store plugin state').every(d => typeof d.meta.coalesce === 'string' && d.meta.silent === true));
});

test('persistAll skips devices whose editor is open and counts changes', async () => {
  const rig = rig0();
  const a = fakeView(), b = fakeView();
  rig.controller.attach('wclap', a);
  rig.controller.attach('wam', b);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  await rig.controller.load('wam', { pluginId: 'fake-wam-dist' });
  await rig.controller.openEditor('wam');
  assert.equal(await rig.controller.persistAll(), 1);
  assert.equal(plugin(rig, 'wclap').state, 'AQID');
  assert.equal(plugin(rig, 'wam').state, undefined);
});

test('unload stores the state, removes the plugin and releases the adapter', async () => {
  const rig = rig0();
  const view = fakeView();
  rig.controller.attach('wclap', view);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  await rig.controller.openEditor('wclap');
  assert.equal(await rig.controller.unload('wclap'), true);
  assert.equal(plugin(rig), undefined);
  assert.equal(rig.controller.getStatus('wclap').state, 'empty');
  assert.equal(rig.runtime.getAdapter('wclap'), null);
  assert.equal(rig.loader.instances[0].disposed, true);
  assert.equal(rig.loader.instances[0].liveGuis, 0);
  assert.equal(await rig.controller.unload('nothing-here'), false, 'a device that does not exist has nothing to unload');
  assert.equal(rig.controller.getStatus('nothing-here').state, 'empty');
});

test('race: unload while a load is in flight wins, nothing leaks', async () => {
  const rig = rig0({ loaderOptions: { hold: true } });
  const view = fakeView();
  rig.controller.attach('wclap', view);
  const loading = rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  await tick(5);
  assert.equal(rig.controller.getStatus('wclap').state, 'loading');
  assert.equal(rig.controller.getStatus('wclap').busy, true);
  const unloading = rig.controller.unload('wclap');
  rig.loader.release();
  assert.equal(await loading, false);
  assert.equal(await unloading, true);
  assert.equal(plugin(rig), undefined);
  assert.equal(rig.controller.getStatus('wclap').state, 'empty');
  assert.equal(rig.loader.instances.length, 0, 'the aborted load never produced an instance');
  assert.equal(rig.controller.getStatus('wclap').busy, false);
});

test('race: a newer load replaces an older one, the older completion is dropped', async () => {
  const rig = rig0({ loaderOptions: { hold: true } });
  rig.controller.attach('wclap', fakeView());
  const first = rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  await tick(5);
  const second = rig.controller.load('wclap', { pluginId: 'fake-clap-synth' });
  rig.loader.release();
  await tick(5);
  rig.loader.release();
  assert.equal(await first, false);
  assert.equal(await second, true);
  assert.equal(plugin(rig).pluginId, 'fake-clap-synth');
  assert.equal(rig.controller.getStatus('wclap').state, 'ready');
  assert.equal(rig.controller.getStatus('wclap').busy, false);
  assert.ok(rig.loader.instances.every((i, n) => n === rig.loader.instances.length - 1 || i.disposed));
});

test('replacement that fails to load keeps the running plugin and only reports a notice', async () => {
  const rig = rig0({ loaderOptions: { fail: ['fake-clap-synth'], failWith: 'download broke' } });
  rig.controller.attach('wclap', fakeView());
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  const first = rig.loader.instances[0];
  const writes = rig.dispatched.length;
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-clap-synth' }), false);
  const st = rig.controller.getStatus('wclap');
  assert.equal(st.state, 'ready');
  assert.match(st.notice, /Could not load: download broke/);
  assert.equal(plugin(rig).pluginId, 'fake-clap-reverb');
  assert.equal(rig.dispatched.length, writes, 'the rack was not touched');
  assert.equal(first.disposed, false);
  assert.equal(rig.runtime.getAdapter('wclap').instance, first);
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' }), true, 'choosing the running plugin again is harmless');
  assert.equal(first.disposed, false);
});

test('replacement that works swaps the instance without loading it twice', async () => {
  const rig = rig0();
  rig.controller.attach('wclap', fakeView());
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  await rig.controller.load('wclap', { pluginId: 'fake-clap-synth' });
  assert.equal(plugin(rig).pluginId, 'fake-clap-synth');
  assert.equal(rig.loader.calls.length, 2);
  assert.equal(rig.loader.instances[0].disposed, true);
  assert.equal(rig.loader.instances[1].disposed, false);
  assert.equal(rig.controller.getStatus('wclap').state, 'ready');
});

test('refused catalogue replacement leaves the old plugin untouched', async () => {
  const rig = rig0();
  rig.controller.attach('wclap', fakeView());
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  const writes = rig.dispatched.length;
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-clap-nogo' }), false);
  const st = rig.controller.getStatus('wclap');
  assert.equal(st.state, 'ready');
  assert.match(st.notice, /Could not load/);
  assert.equal(plugin(rig).pluginId, 'fake-clap-reverb');
  assert.equal(rig.dispatched.length, writes);
  assert.equal(rig.runtime.getAdapter('wclap').instance.disposed, false);
});

test('failure: loader error shows a failed status with the reason and offers retry', async () => {
  let good = false;
  const rig = rig0({ loaderOptions: { make: () => new FakeInstance() } });
  const real = rig.loader.loadPlugin;
  rig.loader.loadPlugin = async (d, o) => { if (!good) { const e = new Error('network down'); e.code = 'fetch-failed'; throw e; } return real(d, o); };
  rig.controller.attach('wclap', fakeView());
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' }), false);
  let st = rig.controller.getStatus('wclap');
  assert.equal(st.state, 'failed');
  assert.match(st.reason, /network down/);
  assert.equal(st.retryable, true);
  assert.equal(plugin(rig).pluginId, 'fake-clap-reverb', 'the descriptor stays in the rack so the project keeps its identity');
  good = true;
  assert.equal(await rig.controller.retry('wclap'), true);
  st = rig.controller.getStatus('wclap');
  assert.equal(st.state, 'ready');
  const cmds = rig.dispatched.slice(-2).map(d => [d.cmd.type, d.cmd.plugin === null ? 'null' : 'plugin', d.meta.label]);
  assert.deepEqual(cmds, [['setPlugin', 'null', 'Retry plugin'], ['setPlugin', 'plugin', 'Retry plugin']]);
});

test('placeholder instances are reported as failed or unsupported, never as running', async () => {
  const rig = rig0({ loaderOptions: { make: () => new FakeInstance({ placeholder: true, code: 'needs-isolation', reason: 'Needs cross-origin isolation.' }) } });
  rig.controller.attach('wclap', fakeView());
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  const st = rig.controller.getStatus('wclap');
  assert.equal(st.state, 'unsupported');
  assert.equal(st.reason, 'Needs cross-origin isolation.');
  assert.equal(st.code, 'needs-isolation');
  assert.equal(st.retryable, true);
  assert.equal(st.params.length, 0);
  assert.equal(await rig.controller.openEditor('wclap'), false);
  const rig2 = rig0({ loaderOptions: { make: () => new FakeInstance({ placeholder: true, code: 'fetch-failed', reason: 'gone' }) } });
  rig2.controller.attach('wclap', fakeView());
  await rig2.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  assert.equal(rig2.controller.getStatus('wclap').state, 'failed');
});

test('user file: loaded once, adopted by the adapter, descriptor is content-addressed', async () => {
  const rig = rig0();
  rig.controller.attach('wclap', fakeView());
  const file = new Blob([new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])]);
  assert.equal(await rig.controller.load('wclap', { file }), true);
  assert.equal(rig.loader.calls.length, 1, 'the instance prepared for the file is reused by the runtime adapter');
  assert.equal(plugin(rig).assetSha256, await sha256Of(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])));
  assert.match(plugin(rig).pluginId, /^file:/);
  assert.equal(rig.controller.getStatus('wclap').origin, 'user-file');
  assert.equal(rig.controller.getStatus('wclap').state, 'ready');
  assert.equal(await rig.controller.load('wclap', { file: { arrayBuffer: 5 } }), false);
});

test('user URL: identity from the URL, bad input refused before any rack change', async () => {
  const rig = rig0();
  rig.controller.attach('wam', fakeView());
  assert.equal(await rig.controller.load('wam', { url: 'https://example.test/p/index.js' }), true);
  assert.equal(rig.controller.getStatus('wam').origin, 'user-url');
  assert.match(plugin(rig, 'wam').pluginId, /^url:/);
  assert.equal(plugin(rig, 'wam').adapter, 'wam');
  const rig2 = rig0();
  assert.equal(await rig2.controller.load('wclap', { file: undefined, url: undefined }), false);
  assert.equal(rig2.dispatched.length, 0);
});

test('no runtime: the controller holds the instance itself and disposes it on unload and dispose', async () => {
  const rig = rig0({ runtime: false });
  rig.controller.attach('wclap', fakeView());
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' }), true);
  const inst = rig.loader.instances[0];
  assert.equal(rig.controller.getStatus('wclap').state, 'ready');
  assert.equal(await rig.controller.openEditor('wclap'), true);
  await rig.controller.unload('wclap');
  assert.equal(inst.disposed, true);
  assert.equal(inst.liveGuis, 0);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-synth' });
  const second = rig.loader.instances[1];
  rig.controller.dispose();
  assert.equal(second.disposed, true);
});

test('sync: a stored plugin without an engine is reported honestly; removed devices are released', async () => {
  const rig = rig0({ runtime: false });
  rig.history.apply({ type: 'setPlugin', id: 'wclap', plugin: bundledDescriptor(FAKE_CATALOGUE[0]) });
  rig.controller.sync(rig.state());
  await tick();
  const st = rig.controller.getStatus('wclap');
  assert.equal(st.state, 'empty');
  assert.match(st.reason, /no audio engine/);
  const rig2 = rig0();
  const view = fakeView();
  rig2.controller.attach('wclap', view);
  await rig2.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  await rig2.controller.openEditor('wclap');
  rig2.controller.sync({ devices: [] });
  assert.equal(view.released.length, 1, 'the editor is torn down when the unit disappears');
  assert.equal(rig2.loader.instances[0].liveGuis, 0);
  assert.equal(rig2.controller.getStatus('wclap').state, 'empty');
  assert.deepEqual(Object.keys(rig2.controller.getAllStatus()), []);
});

test('sync with a stored plugin and a runtime: shows loading, then the real status', async () => {
  const rig = rig0({ loaderOptions: { delay: 20 } });
  rig.history.apply({ type: 'setPlugin', id: 'wclap', plugin: bundledDescriptor(FAKE_CATALOGUE[0]) });
  rig.runtime.apply(rig.state());
  rig.controller.sync(rig.state());
  await tick(1);
  assert.equal(rig.controller.getStatus('wclap').state, 'loading');
  await tick(60);
  assert.equal(rig.controller.getStatus('wclap').state, 'ready');
});

test('actions: routing, release events ignored, params validated', async () => {
  const rig = rig0();
  rig.controller.attach('wclap', fakeView());
  assert.equal(await rig.controller.handleAction('wclap', 'plugin-load', { pluginId: 'fake-clap-reverb', value: 0 }), false, 'a key release is ignored');
  assert.equal(await rig.controller.handleAction('wclap', 'plugin-load', { pluginId: 'fake-clap-reverb' }), true);
  assert.equal(await rig.controller.handleAction('wclap', 'nonsense', {}), false);
  assert.equal(await rig.controller.handleAction(5, 'plugin-open', {}), false);
  assert.equal(await rig.controller.handleAction('wclap', 'plugin-param', { id: 'gain', value: 0.9 }), true);
  assert.equal(rig.loader.instances[0].values.get('gain'), 0.9);
  assert.equal(rig.controller.getStatus('wclap').params[0].value, 0.9);
  assert.equal(await rig.controller.handleAction('wclap', 'plugin-param', { id: 'gain', value: Infinity }), false);
  assert.equal(await rig.controller.handleAction('wclap', 'plugin-param', { id: '__proto__', value: 1 }), false);
  assert.equal(await rig.controller.handleAction('wclap', 'plugin-param', { id: 'x'.repeat(100), value: 1 }), false);
  assert.equal(await rig.controller.handleAction('wclap', 'plugin-param', { id: 'gain', value: '1' }), false);
  assert.equal(await rig.controller.handleAction('wclap', 'plugin-open', null), true);
  assert.equal(await rig.controller.handleAction('wclap', 'plugin-close'), true);
  assert.equal(await rig.controller.handleAction('wclap', 'plugin-save'), false, 'nothing changed since the close stored it');
  assert.equal(await rig.controller.handleAction('wclap', 'plugin-unload'), true);
});

test('audio suspended is reported and resume-audio resumes the context', async () => {
  const rig = rig0();
  rig.runtime.context.suspend();
  const view = fakeView();
  rig.controller.setRuntime(rig.runtime);
  rig.controller.attach('wclap', view);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  assert.equal(rig.controller.getStatus('wclap').audio, 'suspended');
  assert.equal(await rig.controller.handleAction('wclap', 'resume-audio', {}), true);
  assert.equal(rig.controller.getStatus('wclap').audio, 'running');
  assert.equal(view.status.audio, 'running');
  const bare = rig0({ runtime: false });
  assert.equal(await bare.controller.resumeAudio(), false, 'no context, nothing to resume');
});

test('status subscribers hear changes; a throwing subscriber or view cannot break the controller', async () => {
  const rig = rig0();
  const heard = [];
  const off = rig.controller.on('status', (id, st) => heard.push([id, st.state]));
  rig.controller.on('status', () => { throw new Error('boom'); });
  rig.controller.attach('wclap', { container() { return {}; }, release() {}, setStatus() { throw new Error('view broke'); } });
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  assert.ok(heard.some(([id, s]) => id === 'wclap' && s === 'loading'));
  assert.ok(heard.some(([id, s]) => id === 'wclap' && s === 'ready'));
  off();
  const n = heard.length;
  await rig.controller.unload('wclap');
  assert.equal(heard.length, n);
  assert.equal(rig.controller.on('other', () => {}).constructor, Function);
});

test('dispose: stores state, closes editors, ignores later calls', async () => {
  const rig = rig0();
  const view = fakeView();
  rig.controller.attach('wclap', view);
  await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' });
  await rig.controller.openEditor('wclap');
  rig.controller.dispose();
  assert.equal(rig.loader.instances[0].liveGuis, 0);
  assert.equal(view.released.length, 1);
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' }), false);
  assert.equal(rig.controller.attach('wclap', view), false);
  rig.controller.dispose();
});

test('the number of tracked devices is bounded', () => {
  const devices = Array.from({ length: 120 }, (_, i) => ({ id: `d${i}`, kind: 'plugin-wclap' }));
  const controller = new PluginController({ getState: () => ({ devices }), dispatch: () => {}, loader: fakeLoader() });
  let accepted = 0;
  for (let i = 0; i < 120; i++) if (controller.attach(`d${i}`, fakeView())) accepted++;
  assert.equal(accepted, 64);
  assert.equal(controller.attach('not-a-device', fakeView()), false);
});

test('a runtime that arrives after the first sync (the page builds audio on the first gesture) picks up the stored plugin', async () => {
  const rig = rig0({ runtime: false, loaderOptions: { delay: 10 } });
  rig.history.apply({ type: 'setPlugin', id: 'wclap', plugin: bundledDescriptor(FAKE_CATALOGUE[0]) });
  rig.controller.sync(rig.state());
  await tick();
  assert.equal(rig.controller.getStatus('wclap').state, 'empty', 'no audio engine yet');
  const runtime = new FakeRuntime({ services: {} });
  runtime.services.loadPlugin = rig.controller.loadPlugin;
  runtime.apply(rig.state());
  rig.controller.setRuntime(runtime);
  await tick(1);
  assert.equal(rig.controller.getStatus('wclap').state, 'loading');
  await tick(60);
  const st = rig.controller.getStatus('wclap');
  assert.equal(st.state, 'ready', 'the status follows the adapter instead of staying "loading" forever');
  assert.equal(st.params.length, 1);
  assert.equal(runtime.getAdapter('wclap').instance, rig.loader.instances[0]);
  rig.controller.dispose();
});

test('the faceplate follows what the plugin does on its own: the state event and, while an editor is open, a poll of the parameters', async () => {
  const rig = rig0();
  rig.controller.attach('wclap', fakeView());
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' }), true);
  const inst = rig.loader.instances[0];
  inst.refreshParams = async () => { inst.log.push('refreshParams'); inst.emit('params', null); return []; };
  // a parameter set through the editor panel reaches the instance, which announces the refreshed state, not a 'params' event
  inst.values.set('gain', 0.25);
  inst.emit('state', 3);
  assert.equal(rig.controller.getStatus('wclap').params[0].value, 0.25);
  // a plugin GUI (WAM) moves parameters without any event: while the editor is open they are pulled a few times a second
  assert.equal(await rig.controller.openEditor('wclap'), true);
  inst.values.set('gain', 0.9);
  await tick(600);
  assert.equal(rig.controller.getStatus('wclap').params[0].value, 0.9, 'the status followed the editor');
  assert.ok(inst.log.includes('refreshParams'));
  // closing the editor ends the polling at once
  await rig.controller.closeEditor('wclap');
  const polled = inst.log.filter(l => l === 'refreshParams').length;
  await tick(900);
  assert.equal(inst.log.filter(l => l === 'refreshParams').length, polled, 'no polling once the editor is closed');
  rig.controller.dispose();
});

test('undo brings a plugin back: the front attaches before the runtime has built the adapter, and the status still ends on ready', async () => {
  const rig = rig0({ loaderOptions: { delay: 5 } });
  const view = fakeView();
  rig.controller.attach('wclap', view);
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' }), true);
  assert.equal(await rig.controller.unload('wclap'), true);
  assert.equal(rig.controller.getStatus('wclap').state, 'empty');
  assert.equal(rig.runtime.getAdapter('wclap'), null, 'the adapter went with the plugin');
  // what the page does for an undo: rebuild the front (attach), then apply the state to the runtime, then tell the controller
  assert.ok(rig.history.undo(), 'there is an undo step to take');
  rig.controller.attach('wclap', view);
  rig.runtime.apply(rig.state());
  rig.controller.sync(rig.state());
  await tick(80);
  assert.equal(rig.controller.getStatus('wclap').state, 'ready', 'the faceplate must not stay on "loading" once the new adapter is ready');
  assert.equal(rig.controller.getStatus('wclap').params.length, 1);
  assert.equal(view.status.state, 'ready');
  // and a replaced adapter (undo of a replacement) is followed the same way: status changes of the OLD adapter are ignored
  const old = rig.runtime.getAdapter('wclap');
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-clap-synth' }), true);
  assert.notEqual(rig.runtime.getAdapter('wclap'), old);
  rig.controller.dispose();
});

test('a plugin whose state changed is stored in the rack state after a quiet moment (not only on the periodic store), and never while its editor is open', async () => {
  const rig = rig0();
  const view = fakeView();
  rig.controller.attach('wclap', view);
  assert.equal(await rig.controller.load('wclap', { pluginId: 'fake-clap-reverb' }), true);
  const inst = rig.loader.instances[0];
  const before = stateWrites(rig).length;
  inst.stateBytes = new Uint8Array([9, 9, 9, 9]);
  inst.emit('state', 4);
  inst.emit('state', 4);
  inst.emit('state', 4);
  assert.equal(stateWrites(rig).length, before, 'not written at once: a knob drag fires many state events');
  await tick(900);
  assert.equal(stateWrites(rig).length, before + 1, 'one write after the quiet time, however many events came');
  assert.equal(plugin(rig).state, 'CQkJCQ==');
  // an open editor is left alone: its face must not be rebuilt under it
  assert.equal(await rig.controller.openEditor('wclap'), true);
  inst.stateBytes = new Uint8Array([7, 7]);
  inst.emit('state', 2);
  await tick(900);
  assert.equal(plugin(rig).state, 'CQkJCQ==', 'unchanged while the editor is open');
  rig.controller.dispose();
});

test('choosing again the plugin a failed unit already names loads it (an unchanged rack state must not leave the failure in place)', async () => {
  const url = 'https://plugins.example/p.wasm';
  const stored = { adapter: 'wclap', pluginId: 'url:Fake', version: '1.0.0', assetSha256: await sha256Of(new TextEncoder().encode(url)) };
  // a saved project names a user plugin; the project keeps no address, so loading the stored descriptor fails
  const rig = rig0({ loaderOptions: { fail: ['url:Fake'], failWith: 'the project keeps no address', make: () => new FakeInstance({ id: 'Fake' }) } });
  const view = fakeView();
  rig.controller.attach('wclap', view);
  rig.history.apply({ type: 'setPlugin', id: 'wclap', plugin: stored });
  rig.runtime.apply(rig.state());
  rig.controller.sync(rig.state());
  await tick(40);
  assert.equal(rig.controller.getStatus('wclap').state, 'failed', 'the stored user plugin is a placeholder');
  // the user enters the same URL again: the descriptor that results is identical to the stored one
  assert.equal(await rig.controller.load('wclap', { url }), true, 'the plugin loaded ahead is used');
  const st = rig.controller.getStatus('wclap');
  assert.equal(st.state, 'ready');
  assert.equal(st.origin, 'user-url');
  assert.equal(rig.runtime.getAdapter('wclap').status.state, 'ready');
  assert.deepEqual(plugin(rig), stored, 'the rack names the same plugin as before');
  rig.controller.dispose();
});
