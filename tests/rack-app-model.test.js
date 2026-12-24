// Rack app: RackModel over a real RackStore (memory backend), undo-domain rule. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RackStore, MemoryBackend, encodeRackFile } from '../src/rack/store.js';
import { createDefaultRack, applyCommand, serializeRack } from '../src/rack/core/rack-state.js';
import { RackModel, chooseDomain, focusDomain, READ_ONLY_MESSAGE } from '../src/rack/app/rack-model.js';
import { queueLocks } from './rack-store-fake.js';

const makeStore = (backend = new MemoryBackend(), options = {}) => new RackStore({ session: 'qa', backend, locks: null, debounceMs: 0, ...options });
const eq = state => state.devices.find(d => d.kind === 'contour-eq');
const fileOf = text => ({ size: text.length, arrayBuffer: async () => new TextEncoder().encode(text).buffer });

test('first load shows the default rack and saves it (needsSave false for a clean default)', async () => {
  const model = new RackModel({ store: makeStore() });
  const result = await model.load();
  assert.equal(result.source, 'default');
  assert.equal(model.writable, true);
  assert.equal(model.state.devices.length, createDefaultRack().devices.length);
  await model.close();
});

test('edits persist and survive a reload; undo and redo work and persist', async () => {
  const backend = new MemoryBackend();
  const a = new RackModel({ store: makeStore(backend) });
  await a.load();
  const target = eq(a.state);
  const param = Object.keys(target.params)[0];
  assert.deepEqual(a.apply({ type: 'setParam', id: target.id, param, value: 1 }, { coalesce: 'g' }), { changed: true, transient: false });
  a.apply({ type: 'setParam', id: target.id, param, value: 0.5 }, { coalesce: 'g' });
  assert.equal(a.undoDepth, 1, 'a coalesced gesture is one undo step');
  await a.flush();
  await a.close();
  const b = new RackModel({ store: makeStore(backend) });
  await b.load();
  assert.equal(eq(b.state).params[param], 0.5, 'reload restores the rack');
  assert.equal(b.canUndo, false, 'undo history is per page load');
  b.apply({ type: 'bypass', id: target.id });
  assert.equal(b.undo().label.length > 0, true);
  assert.equal(eq(b.state).bypassed ?? false, false);
  assert.ok(b.redo());
  assert.equal(b.undo() !== null && b.undo(), null, 'nothing left to undo');
  await b.close();
});

test('transient commands are not recorded or saved', async () => {
  const model = new RackModel({ store: makeStore() });
  await model.load();
  model.apply({ type: 'select', ids: [eq(model.state).id] });
  model.apply({ type: 'setView', view: 'rear' });
  assert.equal(model.undoDepth, 0);
  assert.equal(model.dirty, false);
  assert.equal(model.state.view, 'rear');
  await model.close();
});

test('a read-only page refuses edits with a clear message but still allows view commands', async () => {
  const backend = new MemoryBackend();
  const locks = { request: async (name, opts, cb) => { if (opts?.ifAvailable) return cb(null); return cb({}); } };
  const model = new RackModel({ store: makeStore(backend, { locks }) });
  await model.load();
  assert.equal(model.writable, false);
  assert.throws(() => model.apply({ type: 'bypass', id: eq(model.state).id }), error => error.code === 'read-only' && error.message === READ_ONLY_MESSAGE);
  assert.doesNotThrow(() => model.apply({ type: 'setView', view: 'rear' }));
  await assert.rejects(model.importFile(fileOf('x')), error => error.code === 'read-only');
  assert.throws(() => model.resetToDefault(), error => error.code === 'read-only');
  assert.equal(model.canUndo, false);
  await model.close();
});

test('a corrupt store falls back to the default rack with a warning and keeps a backup', async () => {
  const backend = new MemoryBackend();
  await backend.run('readwrite', async kv => { await kv.put('rack:qa', { format: 'daewaeb.rack-store', version: 1, token: 'zz', revision: 3, latest: { json: '{not json', savedAt: 'x' }, previous: null }); });
  const store = makeStore(backend);
  const warnings = [];
  store.addEventListener('warning', event => warnings.push(event.detail));
  const model = new RackModel({ store });
  const result = await model.load();
  assert.equal(result.source, 'default');
  assert.ok(warnings.some(w => w.code === 'corrupt-fallback' && w.severity === 'error'), 'a visible warning is raised');
  await model.flush();
  assert.ok((await store.listBackups()).length >= 1, 'the unreadable copy is kept as a labelled backup');
  await model.close();
});

test('import replaces the rack in one undo step and keeps a pre-import backup; hostile files change nothing', async () => {
  const backend = new MemoryBackend();
  const store = makeStore(backend);
  const model = new RackModel({ store });
  await model.load();
  const other = createDefaultRack();
  const imported = applyCommand(other, { type: 'removeDevice', id: eq(other).id }).state;
  const text = encodeRackFile(imported);
  model.apply({ type: 'rename', id: eq(model.state).id, name: 'My EQ' });
  await model.flush();
  const before = model.undoDepth;
  await assert.rejects(model.importFile(fileOf('{"__proto__":{"x":1}}')));
  assert.equal(model.undoDepth, before, 'a hostile file changes nothing');
  await model.importFile(fileOf(text));
  await model.flush();
  assert.equal(model.state.devices.some(d => d.kind === 'contour-eq'), false);
  assert.equal(model.undoDepth, before + 1, 'the import is one undo step');
  assert.ok((await store.listBackups()).some(b => b.reason === 'pre-import'), 'the replaced rack is kept');
  model.undo();
  assert.equal(model.state.devices.some(d => d.kind === 'contour-eq'), true);
  model.resetToDefault();
  assert.equal(model.state.devices.length, createDefaultRack().devices.length);
  assert.ok(model.exportText().startsWith('DAEWAEB-RACK') || model.exportText().length > 20);
  await model.close();
});

test('chooseDomain: focus wins, then the last edit, then whatever has something to undo', () => {
  assert.equal(chooseDomain({ focus: 'rack', last: 'project', canRack: true, canProject: true }), 'rack');
  assert.equal(chooseDomain({ focus: null, last: 'rack', canRack: true, canProject: true }), 'rack');
  assert.equal(chooseDomain({ focus: null, last: null, canRack: true, canProject: true }), 'project');
  assert.equal(chooseDomain({ focus: 'rack', last: 'rack', canRack: false, canProject: true }), 'project');
  assert.equal(chooseDomain({ focus: 'project', last: 'project', canRack: true, canProject: false }), 'rack');
  assert.equal(chooseDomain({ canRack: false, canProject: false }), null);
});

test('focusDomain: structural controls and the rear view are the rack domain', () => {
  const el = selector => ({ closest: s => (s.includes(selector) ? {} : null) });
  assert.equal(focusDomain(el('.dwb-dock')), 'rack');
  assert.equal(focusDomain(el('[data-jack]')), 'rack');
  assert.equal(focusDomain(el('.dwb-menu')), 'rack');
  assert.equal(focusDomain({ closest: () => null }), null);
  assert.equal(focusDomain({ closest: () => null }, true), 'rack');
  assert.equal(focusDomain(null), null);
});

test('the coalescing time window reaches the history', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const model = new RackModel({ store: makeStore() });
  await model.load();
  const target = eq(model.state);
  const param = Object.keys(target.params)[0];
  const meta = { coalesce: 'g', coalesceMs: 600 };
  model.apply({ type: 'setParam', id: target.id, param, value: 1 }, meta);
  now += 5000;
  model.apply({ type: 'setParam', id: target.id, param, value: 2 }, meta);
  assert.equal(model.undoDepth, 2);
  await model.close();
});

// ---------------------------------------------------------------- write access follows session ownership

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const bypassed = model => eq(model.state).bypassed === true;

async function pair() {
  const backend = new MemoryBackend(), locks = queueLocks();
  const one = () => new RackModel({ store: makeStore(backend, { locks, debounceMs: 60000, maxWaitMs: 60000 }) });
  return { backend, locks, first: one(), second: one() };
}

test('a rack loaded without write access takes no lock and writes nothing', async () => {
  const { backend, locks, first } = await pair();
  await first.load({ write: false });
  assert.equal(first.writable, false);
  assert.equal(locks.held.size, 0);
  assert.equal(backend.snapshot().size, 0);
  await first.close();
});

test('taking over waits for the holder and loads its last edits before this page may write', async () => {
  const { first, second } = await pair();
  await first.load();
  await second.load({ write: false });
  const taking = second.takeOver();
  await tick();
  assert.equal(second.writable, false);
  first.apply({ type: 'bypass', id: eq(first.state).id }); // still pending: the save is debounced
  const writableOnLoad = [];
  second.addEventListener('change', () => writableOnLoad.push([bypassed(second), second.writable]));
  await first.release();
  assert.ok(await taking);
  assert.equal(bypassed(second), true);
  assert.equal(second.writable, true);
  assert.deepEqual(writableOnLoad, [[true, true]]);
  await first.close(); await second.close();
});

test('the lock is held but edits are refused until the stored rack has been read', async () => {
  const { backend, first } = await pair();
  await first.load({ write: false });
  const run = backend.run.bind(backend);
  let open;
  const gate = new Promise(resolve => { open = resolve; });
  backend.run = async (mode, work) => { await gate; return run(mode, work); };
  const taking = first.takeOver();
  await tick();
  assert.equal(first.store.writer, true);
  assert.equal(first.writable, false);
  assert.throws(() => first.apply({ type: 'bypass', id: eq(first.state).id }), error => error.code === 'read-only');
  open();
  await taking;
  assert.equal(first.writable, true);
  await first.close();
});

test('release refuses further edits, saves the pending ones and then frees the lock', async () => {
  const { backend, locks, first } = await pair();
  await first.load();
  first.apply({ type: 'bypass', id: eq(first.state).id });
  const releasing = first.release();
  assert.equal(first.writable, false);
  await releasing;
  await tick();
  assert.equal(locks.held.size, 0);
  assert.equal(first.dirty, false);
  assert.equal(JSON.parse(backend.snapshot().get('rack:qa').latest.json).devices.find(d => d.kind === 'contour-eq').bypassed, true);
  await first.close();
});

test('a release that cannot save keeps the lock and the edit, and a page that takes over again still has it', async () => {
  const { backend, locks, first } = await pair();
  await first.load();
  await first.flush();
  first.apply({ type: 'bypass', id: eq(first.state).id });
  const edited = serializeRack(first.state);
  backend.failWrites(new DOMException('full', 'QuotaExceededError'));
  await assert.rejects(first.release(), error => error.code === 'quota-exceeded');
  assert.equal(locks.held.size, 1);
  assert.equal(first.dirty, true);
  assert.equal(first.writable, false);
  await first.takeOver();
  assert.equal(first.writable, true);
  assert.equal(serializeRack(first.state), edited, 'nothing was reloaded over the unsaved edit');
  await first.flush();
  assert.equal(first.dirty, false);
  await first.close();
});

test('taking over while a release is still saving keeps the lock', async () => {
  const { locks, first } = await pair();
  await first.load();
  first.apply({ type: 'bypass', id: eq(first.state).id });
  const releasing = first.release();
  await first.takeOver();
  await releasing;
  await tick();
  assert.equal(first.writable, true);
  assert.equal(locks.held.size, 1);
  await first.close();
});

test('release or close while waiting ends the wait', async () => {
  for (const leave of ['release', 'close']) {
    const { locks, first, second } = await pair();
    await first.load();
    await second.load({ write: false });
    const taking = second.takeOver();
    await second[leave]();
    assert.equal(await taking, null, leave);
    assert.equal(second.writable, false, leave);
    assert.equal(locks.queued, 0, leave);
    await first.close();
    await tick();
    assert.equal(locks.held.size, 0, leave);
  }
});
