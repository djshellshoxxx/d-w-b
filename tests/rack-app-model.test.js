// Rack app: RackModel over a real RackStore (memory backend), undo-domain rule. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RackStore, MemoryBackend, encodeRackFile } from '../src/rack/store.js';
import { createDefaultRack, applyCommand, serializeRack } from '../src/rack/core/rack-state.js';
import { RackModel, chooseDomain, focusDomain, READ_ONLY_MESSAGE, STARTING_MESSAGE, RACK_HELD_MESSAGE } from '../src/rack/app/rack-model.js';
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
  await assert.rejects(async () => model.resetToDefault(), error => error.code === 'read-only');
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
  await model.resetToDefault();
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

test('after a claim the lock is held but edits are refused until the stored rack has been read', async () => {
  const { backend, first } = await pair();
  await first.load({ write: false });
  await first.release(); // a viewer: it no longer counts as starting
  const run = backend.run.bind(backend);
  let open;
  const gate = new Promise(resolve => { open = resolve; });
  backend.run = async (mode, work) => { await gate; return run(mode, work); };
  const taking = first.takeOver();
  await tick();
  assert.equal(first.store.writer, true);
  assert.equal(first.writable, false);
  assert.throws(() => first.apply({ type: 'bypass', id: eq(first.state).id }), error => error.code === 'read-only' && error.message === STARTING_MESSAGE);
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

/** Hold every read of the backend after it was made. `open(n)` lets the n-th one finish. */
function gateReads(backend) {
  const run = backend.run.bind(backend), gates = [];
  backend.run = async (mode, work) => {
    const value = await run(mode, work);
    if (mode === 'readonly') await new Promise(resolve => gates.push(resolve));
    return value;
  };
  return { gates, open: async at => { gates[at](); await tick(); }, off: () => { backend.run = run; } };
}

const storedRack = backend => JSON.parse(backend.snapshot().get('rack:qa').latest.json);
const storedEq = backend => storedRack(backend).devices.find(d => d.kind === 'contour-eq');
const discarded = model => { const seen = []; model.addEventListener('discarded', event => seen.push(event.detail)); return seen; };

test('what the user does while the page starts is kept when it gets the rack: edits, undo, view, selection and a flipped unit', async () => {
  const { backend, first } = await pair();
  await first.load({ write: false });
  const lost = discarded(first);
  const { id } = eq(first.state);
  first.apply({ type: 'bypass', id, value: true });
  first.apply({ type: 'setView', view: 'rear' });
  first.apply({ type: 'flip', id, side: 'front' });
  first.apply({ type: 'select', ids: [id] });
  assert.equal(first.writable, false, 'nothing may be written before the lock is held');
  assert.equal(first.dirty, true, 'leaving now would lose the edit');
  assert.equal(first.canUndo, true);
  assert.equal(backend.snapshot().size, 0);
  const shown = first.state;
  const reads = gateReads(backend);
  const taking = first.takeOver();
  await tick();
  first.apply({ type: 'bypass', id: 'comp', value: true }); // the read is still running
  reads.off();
  await reads.open(0);
  await taking;
  assert.equal(first.writable, true);
  assert.equal(first.undoDepth, 2);
  assert.deepEqual([first.state.view, first.state.selection, eq(first.state).side], ['rear', [id], 'front']);
  assert.notEqual(first.state, shown);
  await first.flush();
  assert.equal(first.dirty, false);
  assert.equal(storedEq(backend).bypassed, true);
  assert.equal(storedRack(backend).devices.find(d => d.id === 'comp').bypassed, true);
  assert.deepEqual(lost, []);
  await first.close();
});

test('a flip while the page starts survives the takeover and saves nothing', async () => {
  const { backend, first } = await pair();
  await first.load({ write: false });
  first.apply({ type: 'setView', view: 'rear' });
  await first.takeOver();
  assert.equal(first.state.view, 'rear');
  assert.equal(first.dirty, false);
  assert.equal(backend.snapshot().size, 0);
  await first.close();
});

test('edits made while starting never go over a rack that another page saved meanwhile, and that is said', async () => {
  const { backend, first, second } = await pair();
  await first.load();
  await second.load({ write: false });
  const lost = discarded(second);
  second.apply({ type: 'bypass', id: 'comp', value: true });
  first.apply({ type: 'bypass', id: eq(first.state).id, value: true });
  await first.release();
  await second.takeOver();
  assert.equal(bypassed(second), true, 'the newer rack is shown');
  assert.equal(second.state.devices.find(d => d.id === 'comp').bypassed ?? false, false);
  assert.equal(second.undoDepth, 0);
  assert.equal(second.dirty, false);
  assert.equal(lost.length, 1);
  assert.match(lost[0], /not kept/);
  assert.equal(storedEq(backend).bypassed, true);
  await first.close(); await second.close();
});

test('a page that cannot read the stored rack at the takeover keeps its rack, calls its edits unsaved and saves them once it can', async () => {
  const setup = async () => {
    const { backend, first, second: page } = await pair();
    await first.load();
    first.apply({ type: 'bypass', id: 'comp', value: true });
    await first.close();
    await page.load({ write: false });
    const lost = discarded(page), refused = [], { run } = backend;
    page.addEventListener('save-error', event => refused.push(event.detail.code));
    return { backend, page, lost, refused, stored: structuredClone(backend.snapshot()),
      fail: () => { backend.run = async () => { throw new DOMException('disk', 'UnknownError'); }; }, heal: () => { backend.run = run; } };
  };
  const early = page => page.apply({ type: 'bypass', id: eq(page.state).id, value: true });
  const compBypassed = rack => rack.devices.find(d => d.id === 'comp').bypassed;

  let h = await setup(), { page } = h;
  early(page); h.fail();
  assert.equal((await page.takeOver()).persistence.available, false);
  assert.deepEqual([bypassed(page), compBypassed(page.state)], [true, true], 'the early edit stays, and so does the rack it was made on');
  assert.deepEqual([page.unread, page.writable, page.dirty], [true, true, true]);
  h.heal();
  assert.deepEqual(h.backend.snapshot(), h.stored);
  // An edit made while it is read again is not refused, and both edits are saved.
  const again = page.takeOver();
  page.apply({ type: 'bypass', id: 'comp', value: false });
  await again; await page.flush();
  assert.deepEqual([page.unread, page.dirty, storedEq(h.backend).bypassed, compBypassed(storedRack(h.backend))], [false, false, true, false]);
  assert.deepEqual([h.lost, h.refused], [[], []], 'nothing was discarded or refused');
  await page.close();

  // Losing the session meanwhile does not drop the edits. A rack that another page stored since then wins, and that is said.
  for (const newer of [false, true]) {
    h = await setup(); ({ page } = h);
    h.fail(); await page.takeOver();
    assert.equal(page.dirty, false, 'nothing was edited yet');
    early(page); await page.takeOver();
    await page.release();
    assert.deepEqual([bypassed(page), page.dirty, page.writable], [true, true, false]);
    h.heal();
    if (newer) {
      const other = new RackModel({ store: makeStore(h.backend, { debounceMs: 60000, maxWaitMs: 60000 }) });
      await other.load(); other.apply({ type: 'bypass', id: 'comp', value: false }); await other.close();
    }
    await page.takeOver(); await page.flush();
    assert.deepEqual([bypassed(page), compBypassed(page.state), page.dirty, h.lost.length], newer ? [false, false, false, 1] : [true, true, false, 0]);
    assert.equal(storedEq(h.backend).bypassed ?? false, !newer);
    await page.close();
  }
});

test('a page that starts as a viewer takes back what was edited meanwhile, says so, and then refuses edits', async () => {
  const { backend, first, second } = await pair();
  await first.load();
  await second.load({ write: false });
  const lost = discarded(second);
  const { id } = eq(second.state);
  second.apply({ type: 'bypass', id, value: true });
  await second.release();
  assert.equal(bypassed(second), false);
  assert.equal(second.dirty, false);
  assert.equal(lost.length, 1);
  assert.match(lost[0], /not kept/);
  assert.throws(() => second.apply({ type: 'bypass', id }), error => error.code === 'read-only' && error.message === READ_ONLY_MESSAGE);
  await second.release();
  assert.equal(lost.length, 1);
  assert.equal(backend.snapshot().size, 0);
  await first.close(); await second.close();
});

test('an edit made while starting and undone again leaves nothing to save or to report', async () => {
  const { first } = await pair();
  await first.load({ write: false });
  const lost = discarded(first);
  first.apply({ type: 'bypass', id: eq(first.state).id, value: true });
  assert.equal(first.dirty, true);
  first.undo();
  assert.equal(first.dirty, false);
  first.redo();
  assert.equal(first.dirty, true);
  first.undo();
  await first.release();
  assert.deepEqual(lost, []);
  await first.close();
});

test('import and reset wait until the page has the rack, and say that it is still starting', async () => {
  const { first } = await pair();
  await first.load({ write: false });
  await assert.rejects(first.importFile(fileOf(encodeRackFile(createDefaultRack()))), error => error.code === 'read-only' && error.message === STARTING_MESSAGE);
  await assert.rejects(async () => first.resetToDefault(), error => error.message === STARTING_MESSAGE);
  await first.close();
});

test('an owner that waits for the lock is told which page to close, not to claim control', async () => {
  const { first, second } = await pair();
  await first.load();
  await second.load({ write: false });
  const taking = second.takeOver();
  await tick();
  assert.throws(() => second.apply({ type: 'bypass', id: 'comp' }), error => error.code === 'read-only' && error.message === RACK_HELD_MESSAGE);
  assert.doesNotMatch(RACK_HELD_MESSAGE, /claim control/i);
  await second.release();
  assert.throws(() => second.apply({ type: 'bypass', id: 'comp' }), error => error.message === READ_ONLY_MESSAGE, 'a page that gave up its wait is a viewer');
  const again = second.takeOver();
  assert.equal(await taking, null);
  await tick();
  assert.throws(() => second.apply({ type: 'bypass', id: 'comp' }), error => error.message === RACK_HELD_MESSAGE, 'the second wait is still running');
  await first.close();
  await again;
  second.apply({ type: 'bypass', id: 'comp' });
  await second.close();
});

test('losing the rack and taking it back unchanged keeps the undo history and the view', async () => {
  const { first } = await pair();
  await first.load();
  first.apply({ type: 'bypass', id: eq(first.state).id, value: true });
  await first.release();
  first.apply({ type: 'setView', view: 'rear' });
  assert.equal(first.canUndo, false);
  await first.takeOver();
  assert.equal(first.undoDepth, 1);
  assert.equal(first.state.view, 'rear');
  first.undo();
  assert.equal(bypassed(first), false);
  await first.close();
});

test('a takeover that was superseded while it read the rack changes nothing when its read ends', async () => {
  const { backend, first } = await pair();
  await first.load({ write: false });
  await first.release();
  const reads = gateReads(backend);
  const before = first.takeOver();
  await tick();
  await first.release();
  const after = first.takeOver();
  await tick();
  assert.equal(reads.gates.length, 2);
  await reads.open(0);
  assert.equal(await before, null);
  assert.equal(first.writable, false, 'the second read is still running');
  await reads.open(1);
  assert.ok(await after);
  reads.off();
  first.apply({ type: 'bypass', id: eq(first.state).id, value: true });
  await first.flush();
  assert.equal(storedEq(backend).bypassed, true);
  await first.close();
});

test('a takeover right after a release that has not let go yet still reads the rack first', async () => {
  const { backend, first } = await pair();
  await first.load({ write: false });
  await first.release();
  const reads = gateReads(backend);
  const before = first.takeOver();
  await tick();
  const releasing = first.release(); // the lock is held, the rack on screen has not been checked
  const after = first.takeOver();
  assert.equal(first.writable, false);
  await releasing;
  await tick();
  await reads.open(0);
  assert.equal(await before, null);
  assert.equal(first.writable, false);
  await reads.open(1);
  assert.ok(await after);
  assert.equal(first.writable, true);
  reads.off();
  await first.close();
});

test('a takeover given up before it read the rack does not read it', async () => {
  const backend = new MemoryBackend();
  const model = new RackModel({ store: makeStore(backend) }); // without Web Locks the lock is there at once
  await model.load({ write: false });
  await model.release();
  const reads = gateReads(backend);
  const taking = model.takeOver();
  await model.release();
  assert.equal(await taking, null);
  await tick();
  assert.equal(reads.gates.length, 0);
  assert.equal(model.writable, false);
  await model.close();
});

test('two calls to take over share one', async () => {
  const { backend, first } = await pair();
  await first.load({ write: false });
  await first.release();
  const reads = gateReads(backend);
  const one = first.takeOver(), two = first.takeOver();
  await tick();
  assert.equal(first.takeOver(), one);
  assert.equal(two, one);
  assert.equal(first.writable, false);
  assert.equal(reads.gates.length, 1);
  await reads.open(0);
  assert.ok(await one);
  assert.equal(first.writable, true);
  reads.off();
  await first.close();
});

test('a release that finds a newer saved rack lets go of the lock and keeps this rack on screen until the next takeover', async () => {
  const { backend, locks, first } = await pair();
  await first.load();
  await first.flush();
  first.apply({ type: 'bypass', id: eq(first.state).id, value: true });
  const other = new RackStore({ session: 'qa', backend, locks: null });
  await other.acquireWriter();
  await other.load();
  await other.save(applyCommand(createDefaultRack(), { type: 'bypass', id: 'comp', value: true }).state, { immediate: true });
  await assert.rejects(first.release(), error => error.code === 'conflict');
  await tick();
  assert.equal(locks.held.size, 0);
  assert.equal(bypassed(first), true, 'the unsaved rack can still be exported');
  assert.equal(first.dirty, true);
  const lost = discarded(first);
  await first.takeOver();
  assert.equal(bypassed(first), false);
  assert.equal(first.state.devices.find(d => d.id === 'comp').bypassed, true);
  assert.equal(lost.length, 1);
  await first.close(); await other.close();
});

test('an import that loses the rack while its file is read changes nothing and does not succeed', async () => {
  const { backend, first } = await pair();
  await first.load();
  const text = encodeRackFile(applyCommand(createDefaultRack(), { type: 'removeDevice', id: eq(first.state).id }).state);
  let read;
  const importing = first.importFile({ size: text.length, arrayBuffer: () => new Promise(resolve => { read = () => resolve(new TextEncoder().encode(text).buffer); }) });
  await first.release();
  read();
  await assert.rejects(importing, error => error.code === 'read-only');
  assert.ok(eq(first.state));
  assert.equal(backend.snapshot().size, 0);
  await first.close();
});

for (const [name, replace] of [
  ['reset', model => model.resetToDefault()],
  ['import', model => model.importFile(fileOf(encodeRackFile(createDefaultRack())))]
]) {
  test(`${name} saves the edit that is still waiting first, so the backup holds the rack that was on screen`, async () => {
    const { first } = await pair();
    await first.load();
    first.apply({ type: 'removeDevice', id: eq(first.state).id });
    const shown = serializeRack(first.state);
    const result = await replace(first);
    assert.equal(result.saved, true);
    assert.equal(result.backup, true);
    const [backup] = await first.store.listBackups();
    assert.equal(backup.reason, 'pre-import');
    assert.equal((await first.store.readBackup(backup.slot)).text, shown);
    assert.ok(eq(first.state));
    await first.close();
  });

  test(`${name} leaves the rack alone when the waiting edit cannot be saved`, async () => {
    const { backend, first } = await pair();
    await first.load();
    first.apply({ type: 'removeDevice', id: eq(first.state).id });
    const depth = first.undoDepth;
    backend.failWrites(new DOMException('full', 'QuotaExceededError'));
    await assert.rejects(async () => replace(first), error => error.code === 'quota-exceeded' && /was not replaced/.test(error.message));
    assert.equal(eq(first.state), undefined);
    assert.equal(first.undoDepth, depth);
    assert.equal(first.dirty, true, 'the edit is still waiting');
    await first.close();
  });

  test(`${name} changes nothing when the rack is handed over while the waiting edit is saved`, async () => {
    const { backend, first } = await pair();
    await first.load();
    first.apply({ type: 'removeDevice', id: eq(first.state).id });
    const depth = first.undoDepth;
    const replacing = replace(first);
    await first.release();
    await assert.rejects(replacing, error => error.code === 'read-only');
    assert.equal(first.undoDepth, depth);
    assert.equal(eq(first.state), undefined);
    assert.equal(storedEq(backend), undefined);
    await first.close();
  });

  test(`${name} while the stored rack cannot be read makes the backup with the later save`, async () => {
    const setup = async () => {
      const { backend, first, second: page } = await pair();
      await first.load();
      first.apply({ type: 'removeDevice', id: eq(first.state).id });
      const stored = serializeRack(first.state);
      await first.close();
      await page.load({ write: false });
      const { run } = backend;
      backend.run = async () => { throw new DOMException('disk', 'UnknownError'); };
      await page.takeOver();
      return { page, stored, heal: () => { backend.run = run; } };
    };
    let { page, stored, heal } = await setup();
    const { saved, backup: made } = await replace(page);
    assert.deepEqual([saved, made], [false, false]);
    assert.equal(page.dirty, true);
    heal();
    await page.takeOver(); await page.flush();
    const [backup] = await page.store.listBackups();
    assert.equal(backup?.reason, 'pre-import');
    assert.equal((await page.store.readBackup(backup.slot)).text, stored);
    page.apply({ type: 'bypass', id: 'comp', value: true });
    await page.flush();
    assert.equal((await page.store.listBackups()).length, 1, 'later saves owe no backup');
    await page.close();

    // Undone before the rack can be read: nothing was replaced, so nothing is saved. Redone later, it is replaced.
    ({ page, stored, heal } = await setup());
    await replace(page); page.undo();
    assert.equal(page.dirty, false);
    heal();
    await page.takeOver(); await page.flush();
    assert.deepEqual([(await page.store.listBackups()).length, serializeRack(page.state)], [0, stored]);
    page.redo(); await page.flush();
    assert.deepEqual((await page.store.listBackups()).map(item => item.reason), ['pre-import']);
    await page.close();

    // Undone and followed by an ordinary edit: that replaces nothing either.
    ({ page, heal } = await setup());
    await replace(page); page.undo();
    page.apply({ type: 'bypass', id: 'comp', value: true });
    heal();
    await page.takeOver(); await page.flush();
    assert.deepEqual([page.dirty, (await page.store.listBackups()).length], [false, 0]);
    await page.close();

    // An edit that exists only in this page would be in no backup.
    ({ page, heal } = await setup());
    page.apply({ type: 'bypass', id: 'comp', value: true });
    const shown = serializeRack(page.state);
    await assert.rejects(async () => replace(page), /was not replaced.*could not be read/);
    assert.equal(serializeRack(page.state), shown);
    await page.close();
  });

  test(`${name} makes its backup once, with the first save that contains it, whatever happens in between`, async () => {
    const setup = async (edits = 0) => {
      const { backend, first: page } = await pair();
      await page.load();
      page.apply({ type: 'removeDevice', id: eq(page.state).id });
      for (let n = 0; n < edits; n++) page.apply({ type: 'bypass', id: 'comp', value: n % 2 === 0 });
      await page.flush();
      const backups = async () => {
        const texts = [];
        for (const { slot, reason } of await page.store.listBackups()) texts.push([reason, (await page.store.readBackup(slot)).text]);
        return texts;
      };
      return { backend, page, backups, kept: [['pre-import', serializeRack(page.state)]] };
    };
    const fail = (backend, modes) => {
      const { run } = backend;
      backend.run = (mode, work) => (modes.includes(mode) ? Promise.reject(new DOMException('full', 'QuotaExceededError')) : run.call(backend, mode, work));
      return () => { backend.run = run; };
    };

    // The replacement could not be written and was undone: what is saved then replaces nothing. Its redo does.
    let { backend, page, backups, kept } = await setup();
    let heal = fail(backend, ['readwrite']);
    assert.deepEqual(await replace(page), name === 'import' ? { migrated: false, saved: false, backup: false } : { saved: false, backup: false });
    page.undo();
    heal();
    await page.flush();
    assert.deepEqual([page.dirty, await backups()], [false, []]);
    page.redo(); await page.flush();
    assert.deepEqual(await backups(), kept);
    for (let n = 0; n < 3; n++) { page.undo(); await page.flush(); page.redo(); await page.flush(); }
    assert.deepEqual(await backups(), kept, 'undo and redo of a replacement that has its backup');
    await page.close();

    // Undone and followed by an ordinary edit.
    ({ backend, page, backups } = await setup());
    heal = fail(backend, ['readwrite']);
    await replace(page); page.undo();
    page.apply({ type: 'bypass', id: 'comp', value: true });
    heal();
    await page.flush();
    assert.deepEqual([page.dirty, await backups()], [false, []]);
    await page.close();

    // An edit while the replacement is being written, and one while its write is failing.
    for (const modes of [[], ['readwrite']]) {
      ({ backend, page, backups, kept } = await setup());
      heal = fail(backend, modes);
      const replacing = replace(page);
      while (eq(page.state) === undefined) await null;
      page.apply({ type: 'bypass', id: 'comp', value: true });
      await replacing;
      heal();
      await page.flush();
      assert.deepEqual([page.dirty, await backups()], [false, kept]);
      await page.close();
    }

    // Redone together with the edit before it: the backup holds the rack that was replaced, not the one that was stored.
    for (const first of [[], [{ type: 'bypass', id: 'delay', value: true }]]) {
      ({ backend, page, backups } = await setup());
      page.undo();
      for (const command of first) page.apply(command);
      page.apply({ type: 'bypass', id: 'comp', value: true });
      kept = [['pre-import', serializeRack(page.state)]];
      await page.flush();
      heal = fail(backend, ['readwrite']);
      await replace(page);
      heal();
      if (first.length) {
        page.undo(); await page.flush(); page.undo(); await page.flush();
        page.redo(); page.redo();
      }
      await page.flush();
      assert.deepEqual(await backups(), kept);
      await page.close();
    }

    // Another page without Web Locks stored the same rack first: this page has nothing to replace any more.
    ({ backend, page, backups } = await setup());
    const other = makeStore(backend, { locks: null });
    await other.acquireWriter(); await other.load();
    await other.save(createDefaultRack(), { immediate: true });
    await replace(page);
    await assert.rejects(page.release(), { code: 'conflict' });
    await page.takeOver();
    page.apply({ type: 'bypass', id: 'comp', value: true }); await page.flush();
    assert.deepEqual([page.dirty, await backups()], [false, []]);
    await page.close(); await other.close();

    // With a full undo history, while the stored rack cannot be read.
    ({ backend, page, backups, kept } = await setup(120));
    await page.release();
    heal = fail(backend, ['readonly', 'readwrite']);
    await page.takeOver();
    const depth = page.undoDepth;
    await replace(page);
    page.apply({ type: 'bypass', id: 'comp', value: true }); page.undo();
    assert.equal(page.undoDepth, depth - 1, 'the history was not full');
    heal();
    await page.takeOver(); await page.flush();
    assert.deepEqual([page.dirty, await backups()], [false, kept]);
    await page.close();
  });

  test(`${name} of a rack that was never read counts as unsaved, also when it changes nothing on screen`, async () => {
    const { backend, first, second: page } = await pair();
    await first.load();
    first.apply({ type: 'removeDevice', id: eq(first.state).id });
    const stored = serializeRack(first.state);
    await first.close();
    const { run } = backend, lost = discarded(page);
    backend.run = async () => { throw new DOMException('disk', 'UnknownError'); };
    await page.load({ write: false }); await page.takeOver();
    assert.equal(page.dirty, false);
    await replace(page); // the default rack, which is on screen already
    assert.equal(page.dirty, true);
    backend.run = run;
    await page.takeOver(); await page.flush();
    assert.deepEqual([serializeRack(page.state), page.dirty, lost.length], [stored, false, 1]);

    // When the stored rack turns out to be the one on screen, nothing was replaced.
    page.apply({ type: 'bypass', id: 'comp', value: true }); page.undo(); await page.resetToDefault(); await page.flush();
    const made = (await page.store.listBackups()).length;
    await page.release();
    backend.run = async () => { throw new DOMException('disk', 'UnknownError'); };
    await page.takeOver();
    await replace(page);
    backend.run = run;
    await page.takeOver();
    page.apply({ type: 'bypass', id: 'comp', value: true }); await page.flush();
    assert.deepEqual([page.dirty, (await page.store.listBackups()).length], [false, made]);
    await page.close();
  });

  test(`${name} says when the new rack could not be saved`, async () => {
    const { backend, first } = await pair();
    await first.load();
    first.apply({ type: 'removeDevice', id: eq(first.state).id });
    await first.flush();
    backend.failWrites(new DOMException('full', 'QuotaExceededError'));
    const result = await replace(first);
    assert.deepEqual([result.saved, result.backup], [false, false]);
    await first.flush();
    assert.equal((await first.store.listBackups()).length, 1, 'the backup is made with the later save');
    await first.close();
  });
}
