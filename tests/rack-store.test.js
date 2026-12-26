// Tests for src/rack/store.js: round trip, CAS conflict, debounce, corruption backups, quota and blocked
// storage, legacy migration, session scoping, portable file, IndexedDB backend over a fake. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RackStore, MemoryBackend, IdbBackend, RackStoreError, inspectRecord, backupText, pickBackupSlot, rackBackupDownload,
  encodeRackFile, decodeRackFile, readRackFile, rackFileName, downloadRackFile,
  RACK_STORE_DB, RACK_STORE_OBJECT_STORE, RACK_RECORD_FORMAT, RACK_FILE_MAGIC, RACK_FILE_MAX_BYTES, MAX_BACKUPS, MAX_BACKUP_CHARS, LEGACY_EFFECTS_KEY
} from '../src/rack/store.js';
import { createDefaultRack, setParam, bypass, RackError, serializeRack, validateRack } from '../src/rack/core/rack-state.js';
import { FakeIndexedDB, queueLocks } from './rack-store-fake.js';

const T0 = Date.UTC(2026, 11, 16, 10, 0, 0);

function manualTimers() {
  let next = 0;
  const jobs = new Map();
  return {
    set: (fn, ms) => { jobs.set(++next, { fn, ms }); return next; },
    clear: id => { jobs.delete(id); },
    fire() { const all = [...jobs.values()]; jobs.clear(); for (const job of all) job.fn(); },
    get size() { return jobs.size; },
    delays: () => [...jobs.values()].map(job => job.ms)
  };
}

function fakeLocks() {
  const held = new Set();
  return {
    held,
    request(name, options, callback) {
      if (held.has(name)) return Promise.resolve(callback(null));
      held.add(name);
      return Promise.resolve(callback({ name })).finally(() => held.delete(name));
    }
  };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function counterTokens() {
  let n = 0;
  return () => (++n).toString(16).padStart(32, '0');
}

function env(extra = {}) {
  const clock = { t: T0 };
  const timers = manualTimers();
  const backend = extra.backend ?? new MemoryBackend();
  const store = new RackStore({
    session: 'main', backend, locks: null, timers, now: () => clock.t, newToken: counterTokens(), ...extra
  });
  return { store, backend, timers, clock };
}

const variant = (rack, n) => setParam(rack, { id: 'eq', param: 'low', value: (n % 20) - 10 }).state;
const primary = backend => backend.snapshot().get('rack:main');
const quota = () => new DOMException('full', 'QuotaExceededError');

async function ready(extra) {
  const e = env(extra);
  assert.equal(await e.store.acquireWriter(), true);
  const loaded = await e.store.load();
  return { ...e, loaded };
}

// ---------------------------------------------------------------- round trip and generations

test('empty storage loads the default rack without writing anything', async () => {
  const { store, backend, loaded } = await ready();
  assert.equal(loaded.source, 'default');
  assert.equal(loaded.needsSave, false);
  assert.equal(loaded.token, null);
  assert.equal(loaded.revision, 0);
  assert.deepEqual(loaded.warnings, []);
  assert.deepEqual(loaded.persistence, { available: true, writer: true });
  assert.equal(serializeRack(loaded.rack), serializeRack(createDefaultRack()));
  assert.equal(backend.snapshot().size, 0);
  assert.equal(store.status.state, 'ready');
});

test('save then load round-trips through a fresh store and keeps one previous generation', async () => {
  const { store, backend, timers, clock } = await ready();
  const first = variant(createDefaultRack(), 1);
  const pending = store.save(first);
  assert.equal(store.dirty, true);
  assert.equal(store.status.state, 'dirty');
  timers.fire();
  const commit = await pending;
  assert.equal(commit.revision, 1);
  assert.equal(commit.unchanged, false);
  assert.match(commit.token, /^[0-9a-f]{32}$/);
  assert.equal(store.dirty, false);
  clock.t += 5000;
  const second = variant(first, 2);
  const again = store.save(second, { immediate: true });
  assert.equal((await again).revision, 2);
  const record = primary(backend);
  assert.equal(record.format, RACK_RECORD_FORMAT);
  assert.equal(record.latest.json, serializeRack(second));
  assert.equal(record.previous.json, serializeRack(first));
  assert.equal(record.latest.savedAt, new Date(T0 + 5000).toISOString());
  const reader = env({ backend });
  const loaded = await reader.store.load();
  assert.equal(loaded.source, 'saved');
  assert.equal(loaded.revision, 2);
  assert.equal(loaded.savedAt, record.latest.savedAt);
  assert.equal(serializeRack(loaded.rack), serializeRack(second));
  assert.equal(reader.store.status.state, 'readonly');
});

test('saving an identical rack is a no-op that keeps both generations', async () => {
  const { store, backend } = await ready();
  const rack = variant(createDefaultRack(), 3);
  await store.save(rack, { immediate: true });
  await store.save(variant(rack, 4), { immediate: true });
  const before = primary(backend);
  const result = await store.save(variant(rack, 4), { immediate: true });
  assert.equal(result.unchanged, true);
  assert.deepEqual(primary(backend), before);
});

test('save copies and validates immediately: later mutation of the input cannot change the write', async () => {
  const { store, backend } = await ready();
  const plain = JSON.parse(serializeRack(createDefaultRack()));
  const promise = store.save(plain, { immediate: true });
  plain.devices[0].name = 'MUTATED';
  plain.cables.length = 0;
  await promise;
  assert.equal(JSON.parse(primary(backend).latest.json).devices[0].name, 'Lightning');
  await assert.rejects(store.save({ version: 1 }), RackError);
  await assert.rejects(store.save({ ...plain, version: 2 }), RackError);
  assert.equal(store.dirty, false);
});

// ---------------------------------------------------------------- debounce, latest wins, ownership

test('saves are debounced and latest wins: one write for a burst, waiters all settle', async () => {
  let writes = 0;
  const inner = new MemoryBackend();
  const backend = { run: (mode, work) => { if (mode === 'readwrite') writes++; return inner.run(mode, work); }, close: () => inner.close(), snapshot: () => inner.snapshot() };
  const { store, timers } = await ready({ backend });
  const rack = createDefaultRack();
  const waiting = [1, 2, 3].map(n => store.save(variant(rack, n)));
  assert.equal(timers.size, 1);
  assert.ok(timers.delays()[0] <= 400);
  timers.fire();
  const results = await Promise.all(waiting);
  assert.equal(writes, 1);
  assert.equal(new Set(results.map(r => r.token)).size, 1);
  assert.equal(JSON.parse(backend.snapshot().get('rack:main').latest.json).devices.find(d => d.id === 'eq').params.low, -7);
});

test('maxWait bounds postponement under continuous edits', async () => {
  const { store, timers, clock } = await ready({ debounceMs: 400, maxWaitMs: 1000 });
  store.save(variant(createDefaultRack(), 1));
  assert.equal(timers.delays()[0], 400);
  clock.t += 700;
  store.save(variant(createDefaultRack(), 2));
  assert.equal(timers.delays()[0], 300);
  clock.t += 900;
  store.save(variant(createDefaultRack(), 3));
  assert.equal(timers.delays()[0], 0);
  timers.fire();
  await store.flush();
});

test('a save during an in-flight write is coalesced into one follow-up write', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const inner = new MemoryBackend();
  let writes = 0;
  const backend = {
    run: async (mode, work) => { if (mode === 'readwrite') { writes++; if (writes === 1) await gate; } return inner.run(mode, work); },
    close: () => inner.close(), snapshot: () => inner.snapshot()
  };
  const { store } = await ready({ backend });
  const rack = createDefaultRack();
  const a = store.save(variant(rack, 1), { immediate: true });
  const b = store.save(variant(rack, 2));
  const c = store.save(variant(rack, 3));
  release();
  await Promise.all([a, b, c]);
  await store.flush();
  assert.equal(writes, 2);
  assert.equal(JSON.parse(backend.snapshot().get('rack:main').latest.json).devices.find(d => d.id === 'eq').params.low, -7);
  assert.equal(store.dirty, false);
});

test('a page that does not hold the writer lock is read-only; the lock is exclusive and released on close', async () => {
  const locks = fakeLocks();
  const backend = new MemoryBackend();
  const owner = new RackStore({ backend, locks, timers: manualTimers() });
  const viewer = new RackStore({ backend, locks, timers: manualTimers() });
  assert.equal(await owner.acquireWriter(), true);
  assert.equal(await viewer.acquireWriter(), false);
  assert.equal(viewer.writer, false);
  const loaded = await viewer.load();
  assert.equal(loaded.persistence.writer, false);
  await assert.rejects(viewer.save(createDefaultRack()), error => error instanceof RackStoreError && error.code === 'read-only');
  assert.ok(locks.held.has('daewaeb:rack:main'));
  await owner.close();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(locks.held.size, 0);
  assert.equal(await viewer.acquireWriter(), true);
  await viewer.close();
});

test('without Web Locks the writer is granted with an explicit warning (CAS still guards)', async () => {
  const store = new RackStore({ backend: new MemoryBackend(), locks: null, timers: manualTimers() });
  assert.equal(await store.acquireWriter(), true);
  assert.equal(store.status.warnings[0].code, 'no-web-locks');
});

test('saving before load is refused so unreviewed data is never overwritten', async () => {
  const { store } = env();
  await store.acquireWriter();
  await assert.rejects(store.save(createDefaultRack()), error => error.code === 'not-loaded');
});

// ---------------------------------------------------------------- CAS

test('compare-and-swap: a stale writer gets a conflict, keeps its pending state, and recovers by reloading', async () => {
  const backend = new MemoryBackend();
  const a = env({ backend });
  const b = env({ backend });
  await a.store.acquireWriter(); await b.store.acquireWriter();
  await a.store.load(); await b.store.load();
  await a.store.save(variant(createDefaultRack(), 1), { immediate: true });
  const mine = variant(createDefaultRack(), 2);
  await assert.rejects(b.store.save(mine, { immediate: true }), error => error.code === 'conflict');
  assert.equal(b.store.status.state, 'conflict');
  assert.equal(b.store.dirty, true);
  assert.equal(serializeRack(b.store.pending), serializeRack(mine));
  assert.equal(JSON.parse(primary(backend).latest.json).devices.find(d => d.id === 'eq').params.low, -9);
  await assert.rejects(b.store.save(mine), error => error.code === 'conflict');
  await assert.rejects(b.store.load(), error => error.code === 'dirty');
  const reloaded = await b.store.load({ discardPending: true });
  assert.equal(reloaded.revision, 1);
  assert.equal(b.store.dirty, false);
  await b.store.save(mine, { immediate: true });
  assert.equal(JSON.parse(primary(backend).latest.json).devices.find(d => d.id === 'eq').params.low, -8);
});

test('a writer that loaded an empty store conflicts if another page created the record meanwhile', async () => {
  const backend = new MemoryBackend();
  const a = env({ backend });
  const b = env({ backend });
  await a.store.acquireWriter(); await b.store.acquireWriter();
  await a.store.load(); await b.store.load();
  await a.store.save(variant(createDefaultRack(), 1), { immediate: true });
  await assert.rejects(b.store.save(variant(createDefaultRack(), 2), { immediate: true }), error => error.code === 'conflict');
});

// ---------------------------------------------------------------- corruption, foreign, oversize, future

const GOOD = serializeRack(createDefaultRack());
const goodRecord = (extra = {}) => ({
  format: RACK_RECORD_FORMAT, version: 1, token: 'a'.repeat(32), revision: 4,
  latest: { json: GOOD, savedAt: new Date(T0).toISOString() }, previous: null, ...extra
});

test('inspectRecord classifies absent, ok, recovered and the invalid reasons', () => {
  assert.equal(inspectRecord(undefined).state, 'absent');
  assert.equal(inspectRecord(goodRecord()).state, 'ok');
  const savedAt = new Date(T0).toISOString();
  const broken = { json: '{"not":"a rack"', savedAt };
  const recovered = inspectRecord(goodRecord({ latest: broken, previous: { json: GOOD, savedAt } }));
  assert.equal(recovered.state, 'recovered');
  assert.equal(recovered.bad[0].source, 'latest');
  const cases = [
    ['hello', 'foreign'], [42, 'foreign'], [null, 'foreign'], [[1, 2], 'foreign'], [{ format: 'other.app', version: 1 }, 'foreign'],
    [{ ...goodRecord(), version: 2 }, 'future-version'], [{ ...goodRecord(), extra: 1 }, 'corrupt'], [goodRecord({ token: 'xyz' }), 'corrupt'],
    [goodRecord({ revision: 0 }), 'corrupt'], [goodRecord({ revision: 1.5 }), 'corrupt'],
    [goodRecord({ latest: { json: 'not json', savedAt } }), 'corrupt'],
    [goodRecord({ latest: { json: 'x'.repeat(300 * 1024), savedAt } }), 'oversize'],
    [goodRecord({ latest: { json: JSON.stringify({ version: 2 }), savedAt } }), 'future-version'],
    [goodRecord({ latest: { json: JSON.stringify({ version: 1, cabinets: [], devices: [], cables: [] }), savedAt } }), 'invalid'],
    [goodRecord({ latest: null }), 'corrupt'], [goodRecord({ latest: { json: GOOD, savedAt: 'yesterday' } }), 'corrupt']
  ];
  for (const [raw, reason] of cases) {
    const result = inspectRecord(raw);
    assert.equal(result.state, 'invalid', JSON.stringify(raw)?.slice(0, 80));
    assert.equal(result.reason, reason, JSON.stringify(raw)?.slice(0, 80));
    assert.equal(result.bad.length, 1);
  }
});

test('an unreadable record loads as the default rack with a visible warning, and a load never writes', async () => {
  const backend = new MemoryBackend();
  const planted = { lamp: 'someone else', nested: { list: [1, 2, 3] } };
  backend.plant('rack:main', planted);
  const before = backend.snapshot();
  const { store, loaded } = await ready({ backend });
  assert.equal(loaded.source, 'default');
  assert.equal(loaded.needsSave, true);
  assert.equal(loaded.warnings[0].code, 'corrupt-fallback');
  assert.equal(loaded.warnings[0].severity, 'error');
  assert.equal(loaded.warnings[0].detail.reason, 'foreign');
  assert.deepEqual(backend.snapshot(), before);
  assert.deepEqual(store.status.warnings.map(w => w.code).filter(code => code !== 'no-web-locks'), ['corrupt-fallback']);
});

test('first save after corruption keeps the bad blob in a labelled backup in the same transaction', async () => {
  const backend = new MemoryBackend();
  const planted = { lamp: 'someone else', nested: { list: [1, 2, 3] } };
  backend.plant('rack:main', planted);
  const { store, clock } = await ready({ backend });
  const events = [];
  store.addEventListener('warning', event => events.push(event.detail.code));
  clock.t += 1000;
  const commit = await store.save(variant(createDefaultRack(), 5), { immediate: true });
  assert.equal(commit.backups.length, 1);
  const meta = commit.backups[0];
  assert.equal(meta.reason, 'foreign');
  assert.match(meta.label, /^foreign-\d{8}T\d{9}Z$/);
  assert.equal(meta.kind, 'json');
  assert.equal(meta.truncated, false);
  const backup = await store.readBackup(meta.slot);
  assert.deepEqual(JSON.parse(backup.text), planted);
  assert.equal(inspectRecord(primary(backend)).state, 'ok');
  assert.deepEqual(events, ['backup-created']);
  const fresh = await env({ backend }).store.load();
  assert.equal(fresh.source, 'saved');
  assert.deepEqual(fresh.warnings, []);
  assert.equal(fresh.backups.length, 1);
  assert.equal(fresh.backups[0].label, meta.label);
});

test('unreadable latest with a valid previous recovers the previous and backs the bad latest up on save', async () => {
  const backend = new MemoryBackend();
  const savedAt = new Date(T0).toISOString();
  const older = serializeRack(variant(createDefaultRack(), 9));
  backend.plant('rack:main', goodRecord({ latest: { json: '{"cut off', savedAt }, previous: { json: older, savedAt } }));
  const { store, loaded } = await ready({ backend });
  assert.equal(loaded.source, 'previous');
  assert.equal(loaded.needsSave, true);
  assert.equal(serializeRack(loaded.rack), older);
  assert.deepEqual(loaded.warnings.map(w => w.code), ['recovered-previous']);
  const commit = await store.save(loaded.rack, { immediate: true });
  assert.equal(commit.backups[0].reason, 'corrupt');
  assert.equal(commit.backups[0].source, 'latest');
  assert.deepEqual(JSON.parse((await store.readBackup(commit.backups[0].slot)).text), { json: '{"cut off', savedAt });
  const record = primary(backend);
  assert.equal(record.latest.json, older);
  assert.equal(record.previous, null);
  assert.equal(record.revision, 5);
});

test('newer-version and oversize records are preserved, not destroyed', async () => {
  for (const [value, reason] of [
    [{ ...goodRecord(), version: 7, payload: 'from the future' }, 'future-version'],
    ['y'.repeat(2 * MAX_BACKUP_CHARS), 'foreign']
  ]) {
    const backend = new MemoryBackend();
    backend.plant('rack:main', value);
    const { store, loaded } = await ready({ backend });
    assert.equal(loaded.warnings[0].detail.reason, reason);
    const commit = await store.save(createDefaultRack(), { immediate: true });
    const backup = await store.readBackup(commit.backups[0].slot);
    assert.equal(backup.meta.reason, reason);
    if (typeof value === 'string') {
      assert.equal(backup.meta.truncated, true);
      assert.equal(backup.meta.length, value.length);
      assert.equal(backup.text.length, MAX_BACKUP_CHARS);
      assert.equal(backup.text, value.slice(0, MAX_BACKUP_CHARS));
    } else assert.deepEqual(JSON.parse(backup.text), value);
  }
});

test('a conflicting write while a corrupt record is shown is refused (the blob is pinned by fingerprint)', async () => {
  const backend = new MemoryBackend();
  backend.plant('rack:main', { a: 1 });
  const { store } = await ready({ backend });
  backend.plant('rack:main', { a: 2 });
  await assert.rejects(store.save(createDefaultRack(), { immediate: true }), error => error.code === 'conflict');
  assert.deepEqual(backend.snapshot().get('rack:main'), { a: 2 });
  assert.equal(backend.snapshot().size, 1);
});

test('backup ring: oldest backup is replaced with an explicit warning; pre-import never evicts corruption backups', async () => {
  const backend = new MemoryBackend();
  const { store, clock } = await ready({ backend });
  const codes = [];
  store.addEventListener('warning', event => codes.push(event.detail.code));
  let rack = createDefaultRack();
  for (let n = 0; n < MAX_BACKUPS + 1; n++) {
    backend.plant('rack:main', { junk: n });
    await store.load({ discardPending: true });
    clock.t += 1000;
    rack = variant(rack, n + 1);
    await store.save(rack, { immediate: true });
  }
  const labels = (await store.listBackups()).map(meta => meta.savedAt);
  assert.equal(labels.length, MAX_BACKUPS);
  assert.deepEqual(codes.filter(code => code === 'backup-evicted'), ['backup-evicted']);
  const junks = [];
  for (let slot = 0; slot < MAX_BACKUPS; slot++) junks.push(JSON.parse((await store.readBackup(slot)).text).junk);
  assert.deepEqual(junks.sort(), [1, 2, 3]);
  const skippedBefore = codes.filter(code => code === 'backup-skipped').length;
  clock.t += 1000;
  await store.save(variant(rack, 17), { immediate: true, backup: 'pre-import' });
  assert.equal(codes.filter(code => code === 'backup-skipped').length, skippedBefore + 1);
  assert.equal((await store.listBackups()).filter(meta => meta.reason === 'pre-import').length, 0);
});

test('a replacement that failed and was dropped leaves no backup to a later save', async () => {
  const { store, backend } = await ready();
  const rack = createDefaultRack();
  await store.save(variant(rack, 1), { immediate: true });
  backend.failWrites(quota());
  await assert.rejects(store.save(variant(rack, 2), { immediate: true, backup: 'pre-import' }), { code: 'quota-exceeded' });
  await store.load({ discardPending: true });
  const { backups } = await store.save(variant(rack, 3), { immediate: true });
  assert.deepEqual(backups, []);
});

test('a replacement while only the previous generation can be read keeps that one as the replaced rack', async () => {
  const { store, backend } = await ready();
  const rack = createDefaultRack();
  for (const n of [1, 2]) await store.save(variant(rack, n), { immediate: true });
  backend.plant('rack:main', { ...primary(backend), latest: { json: '{', savedAt: 'x' } });
  await store.load({ discardPending: true });
  const { backups } = await store.save(rack, { immediate: true, backup: 'pre-import' });
  const kept = backups.find(item => item.reason === 'pre-import');
  assert.equal(backups.length, 2);
  assert.equal((await store.readBackup(kept.slot)).text, JSON.stringify(variant(rack, 1)));
});

test('a replacement by the rack that is stored already keeps the generation before it', async () => {
  const { store, backend } = await ready();
  const rack = createDefaultRack();
  await store.save(variant(rack, 1), { immediate: true });
  const { revision } = await store.save(rack, { immediate: true });
  const result = await store.save(rack, { immediate: true, backup: 'pre-import' });
  assert.deepEqual([result.unchanged, result.revision, result.backups.length], [true, revision, 0]);
  assert.equal(primary(backend).previous.json, JSON.stringify(variant(rack, 1)));
});

test('pickBackupSlot prefers empty slots, then lowest rank, then oldest', () => {
  const meta = (slot, reason, savedAt) => ({ slot, reason, savedAt });
  assert.deepEqual(pickBackupSlot([meta(0, 'corrupt', 'b'), null, null], 'corrupt'), { slot: 1, evicted: null });
  const full = [meta(0, 'corrupt', '2026-01-02'), meta(1, 'pre-import', '2026-01-03'), meta(2, 'corrupt', '2026-01-01')];
  assert.equal(pickBackupSlot(full, 'corrupt').slot, 1);
  assert.equal(pickBackupSlot(full, 'pre-import').slot, 1);
  const allCorrupt = [meta(0, 'corrupt', '2026-01-02'), meta(1, 'foreign', '2026-01-03'), meta(2, 'corrupt', '2026-01-01')];
  assert.equal(pickBackupSlot(allCorrupt, 'corrupt').slot, 2);
  assert.equal(pickBackupSlot(allCorrupt, 'pre-import'), null);
});

test('backupText bounds and flags everything it cannot keep', () => {
  assert.deepEqual(backupText('abc'), { kind: 'text', text: 'abc', truncated: false, length: 3 });
  assert.deepEqual(backupText({ a: [1] }), { kind: 'json', text: '{"a":[1]}', truncated: false, length: 9 });
  const cyclic = {}; cyclic.self = cyclic;
  assert.equal(backupText(cyclic).kind, 'unknown');
  assert.equal(backupText(undefined).kind, 'unknown');
  assert.equal(backupText(10n).kind, 'unknown');
  assert.equal(backupText('z'.repeat(MAX_BACKUP_CHARS + 5)).text.length, MAX_BACKUP_CHARS);
});

test('backups can be read and deleted by the owner only', async () => {
  const backend = new MemoryBackend();
  backend.plant('rack:main', 'garbage text');
  const { store } = await ready({ backend });
  const { backups } = await store.save(createDefaultRack(), { immediate: true });
  const slot = backups[0].slot;
  assert.equal((await store.readBackup(slot)).text, 'garbage text');
  assert.equal(await store.readBackup((slot + 1) % MAX_BACKUPS), null);
  await assert.rejects(() => store.readBackup(MAX_BACKUPS), RangeError);
  assert.equal(await store.deleteBackup(slot), true);
  assert.equal(await store.deleteBackup(slot), false);
  assert.deepEqual(await store.listBackups(), []);
  store.releaseWriter();
  await assert.rejects(store.deleteBackup(0), error => error.code === 'read-only');
});

// ---------------------------------------------------------------- failures: quota, blocked, unavailable

test('quota error: explicit warning and status, the pending rack is kept, explicit retry succeeds', async () => {
  const { store, backend } = await ready();
  const rack = variant(createDefaultRack(), 6);
  backend.failWrites(quota());
  await assert.rejects(store.save(rack, { immediate: true }), error => error.code === 'quota-exceeded');
  assert.equal(store.status.state, 'error');
  assert.equal(store.status.error.code, 'quota-exceeded');
  assert.equal(store.dirty, true);
  assert.equal(serializeRack(store.pending), serializeRack(rack));
  assert.ok(store.status.warnings.some(w => w.code === 'save-failed' && w.severity === 'error'));
  assert.equal(backend.snapshot().size, 0);
  assert.equal(JSON.parse(store.exportFile()).magic, RACK_FILE_MAGIC);
  await store.flush();
  assert.equal(store.dirty, false);
  assert.equal(store.status.state, 'ready');
  assert.equal(inspectRecord(primary(backend)).state, 'ok');
});

test('a failed backup write is atomic: the corrupt record stays untouched', async () => {
  const backend = new MemoryBackend();
  backend.plant('rack:main', { precious: true });
  const { store } = await ready({ backend });
  backend.failWrites(quota());
  await assert.rejects(store.save(createDefaultRack(), { immediate: true }), error => error.code === 'quota-exceeded');
  assert.deepEqual([...backend.snapshot().keys()], ['rack:main']);
  assert.deepEqual(backend.snapshot().get('rack:main'), { precious: true });
});

test('fire-and-forget saves that fail do not raise unhandled rejections and stay visible through status', async () => {
  const { store, backend } = await ready();
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  try {
    backend.failWrites(quota());
    store.save(variant(createDefaultRack(), 1), { immediate: true });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(store.status.state, 'error');
  } finally { process.off('unhandledRejection', onUnhandled); }
  assert.equal(unhandled, 0);
});

test('blocked or denied storage on load returns a warning, the fallback rack, and refuses to save', async () => {
  for (const [error, code] of [
    [new RackStoreError('blocked', 'storage-blocked'), 'storage-blocked'],
    [new DOMException('no', 'SecurityError'), 'storage-denied'],
    [new Error('boom'), 'storage-failed']
  ]) {
    const backend = { run: async () => { throw error; }, close: async () => {} };
    const { store, loaded } = await ready({ backend });
    assert.equal(loaded.persistence.available, false);
    assert.equal(loaded.persistence.code, code);
    assert.equal(loaded.warnings[0].code, 'storage-unavailable');
    assert.equal(loaded.warnings[0].severity, 'error');
    assert.equal(serializeRack(loaded.rack), serializeRack(createDefaultRack()));
    assert.equal(store.status.state, 'error');
    await assert.rejects(store.save(createDefaultRack()), e => e.code === 'not-loaded');
  }
});

test('a later successful load clears the unavailable state and exposes what was really stored', async () => {
  let failing = true;
  const inner = new MemoryBackend();
  const stored = variant(createDefaultRack(), 11);
  const seed = env({ backend: inner });
  await seed.store.acquireWriter(); await seed.store.load();
  await seed.store.save(stored, { immediate: true });
  const backend = { run: (mode, work) => failing ? Promise.reject(new RackStoreError('blocked', 'storage-blocked')) : inner.run(mode, work), close: () => inner.close() };
  const { store, loaded } = await ready({ backend });
  assert.equal(loaded.persistence.available, false);
  failing = false;
  const retry = await store.load();
  assert.equal(retry.persistence.available, true);
  assert.equal(serializeRack(retry.rack), serializeRack(stored));
});

// ---------------------------------------------------------------- legacy migration

function legacyStorage(map, hooks = {}) {
  return {
    calls: [],
    getItem(key) { this.calls.push(['getItem', key]); if (hooks.throws) throw new DOMException('denied', 'SecurityError'); return Object.hasOwn(map, key) ? map[key] : null; },
    setItem() { throw new Error('legacy storage must never be written'); },
    removeItem() { throw new Error('legacy storage must never be deleted'); }
  };
}

const legacyLayout = JSON.stringify({
  version: 1, view: 'connections',
  devices: [
    { id: 'delay-1', kind: 'delay', bypassed: true, collapsed: false, expanded: false, params: { time: 300, feedback: 0.4, width: 1, mix: 0.25 } },
    { id: 'eq-1', kind: 'eq', bypassed: false, collapsed: true, expanded: false, params: { low: 4, mid: -2, high: 3 } }
  ],
  chain: ['delay-1', 'eq-1']
});

test('legacy Effects layout migrates once, is flagged for saving, and the legacy key is never touched', async () => {
  const legacy = legacyStorage({ [LEGACY_EFFECTS_KEY]: legacyLayout });
  const { store, backend, loaded } = await ready({ legacyStorage: legacy });
  assert.equal(loaded.source, 'legacy-effects');
  assert.equal(loaded.needsSave, true);
  assert.deepEqual(loaded.warnings.map(w => w.code), ['legacy-migrated']);
  assert.equal(loaded.rack.view, 'rear');
  const delay = loaded.rack.devices.find(d => d.id === 'delay-1');
  assert.equal(delay.kind, 'drift-delay');
  assert.equal(delay.bypassed, true);
  assert.equal(delay.params.time, 300);
  assert.equal(loaded.rack.devices.find(d => d.id === 'eq-1').collapsed, true);
  assert.equal(backend.snapshot().size, 0);
  await store.save(loaded.rack, { immediate: true });
  const second = await env({ backend, legacyStorage: legacy }).store.load();
  assert.equal(second.source, 'saved');
  assert.deepEqual(second.warnings, []);
  assert.equal(legacy.calls.filter(([name]) => name === 'getItem').length, 1);
});

test('reading the rack again without success does not report the legacy layout again', async () => {
  for (const [text, code] of [[legacyLayout, 'legacy-migrated'], ['{', 'legacy-invalid']]) {
    const { store, backend } = env({ legacyStorage: legacyStorage({ [LEGACY_EFFECTS_KEY]: text }) }), { run } = backend, seen = [];
    await store.acquireWriter();
    store.addEventListener('warning', event => seen.push(event.detail.code));
    backend.run = async () => { throw new DOMException('disk', 'UnknownError'); };
    for (let i = 0; i < 40; i++) await store.load();
    assert.deepEqual(seen, ['storage-unavailable', code]);
    backend.run = run;
    // Nor does a page that has read its rack once turn to the old layout.
    await store.save((await store.load()).rack, { immediate: true });
    seen.length = 0;
    backend.run = async () => { throw new DOMException('disk', 'UnknownError'); };
    for (let i = 0; i < 3; i++) await store.load();
    assert.deepEqual(seen, ['storage-unavailable']);
  }
});

test('invalid, oversize or unreadable legacy data falls back to the default rack with a warning', async () => {
  const cases = [
    [{ [LEGACY_EFFECTS_KEY]: '{"version":1,"devices":"x"' }, 'legacy-invalid'],
    [{ [LEGACY_EFFECTS_KEY]: JSON.stringify({ version: 1, devices: [{ id: 'a', kind: 'nope' }], chain: ['a'] }) }, 'legacy-invalid'],
    [{ [LEGACY_EFFECTS_KEY]: ' '.repeat(70 * 1024) }, 'legacy-invalid']
  ];
  for (const [map, code] of cases) {
    const { loaded } = await ready({ legacyStorage: legacyStorage(map) });
    assert.equal(loaded.source, 'default');
    assert.deepEqual(loaded.warnings.map(w => w.code), [code]);
  }
  const { loaded } = await ready({ legacyStorage: legacyStorage({}, { throws: true }) });
  assert.deepEqual(loaded.warnings.map(w => w.code), ['legacy-unreadable']);
  const none = await ready({ legacyStorage: legacyStorage({}) });
  assert.deepEqual(none.loaded.warnings, []);
});

test('legacy data is ignored when a corrupt rack record exists (no surprise mixing)', async () => {
  const backend = new MemoryBackend();
  backend.plant('rack:main', 'junk');
  const { loaded } = await ready({ backend, legacyStorage: legacyStorage({ [LEGACY_EFFECTS_KEY]: legacyLayout }) });
  assert.equal(loaded.source, 'default');
  assert.deepEqual(loaded.warnings.map(w => w.code), ['corrupt-fallback']);
});

// ---------------------------------------------------------------- scoping

test('records are scoped per session through safeSession', async () => {
  const backend = new MemoryBackend();
  const one = env({ backend, session: 'alpha' });
  const two = env({ backend, session: 'beta-2' });
  const bad = env({ backend, session: '../evil session' });
  assert.equal(one.store.session, 'alpha');
  assert.equal(bad.store.session, 'main');
  for (const e of [one, two, bad]) { await e.store.acquireWriter(); await e.store.load(); }
  await one.store.save(variant(createDefaultRack(), 1), { immediate: true });
  await two.store.save(variant(createDefaultRack(), 2), { immediate: true });
  await bad.store.save(variant(createDefaultRack(), 3), { immediate: true });
  assert.deepEqual([...backend.snapshot().keys()].sort(), ['rack:alpha', 'rack:beta-2', 'rack:main']);
  const lows = [];
  for (const key of ['rack:alpha', 'rack:beta-2', 'rack:main']) lows.push(JSON.parse(backend.snapshot().get(key).latest.json).devices.find(d => d.id === 'eq').params.low);
  assert.deepEqual(lows, [-9, -8, -7]);
});

// ---------------------------------------------------------------- portable file

test('portable file round-trips and is minimal, versioned JSON with magic', () => {
  const rack = variant(createDefaultRack(), 8);
  const text = encodeRackFile(rack, { now: () => T0 });
  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed), ['magic', 'version', 'exportedAt', 'rack']);
  assert.equal(parsed.magic, 'DAEWAEB-RACK');
  assert.equal(parsed.version, 1);
  assert.equal(parsed.exportedAt, new Date(T0).toISOString());
  assert.ok(new TextEncoder().encode(text).length <= RACK_FILE_MAX_BYTES);
  for (const input of [text, new TextEncoder().encode(text), new TextEncoder().encode(text).buffer, `﻿${text}`]) {
    const decoded = decodeRackFile(input);
    assert.equal(serializeRack(decoded.rack), serializeRack(rack));
    assert.equal(decoded.migrated, false);
    assert.equal(decoded.exportedAt, new Date(T0).toISOString());
  }
  assert.match(rackFileName(new Date(T0)), /^daewaeb-rack-20261216\.daewaeb-rack$/);
});

test('a legacy Effects preset file imports through migrateRack', () => {
  const preset = JSON.stringify({ format: 'daewaeb.effects', version: 1, layout: JSON.parse(legacyLayout) });
  const decoded = decodeRackFile(preset);
  assert.equal(decoded.migrated, true);
  assert.equal(decoded.exportedAt, null);
  assert.equal(decoded.rack.devices.find(d => d.id === 'delay-1').kind, 'drift-delay');
});

test('hostile rack files are rejected with RackError codes', () => {
  const good = JSON.parse(encodeRackFile(createDefaultRack(), { now: () => T0 }));
  const text = value => JSON.stringify(value);
  const cases = [
    ['', 'parse'], ['not json', 'parse'], ['[]', 'invalid-shape'], ['null', 'invalid-shape'], ['"DAEWAEB-RACK"', 'invalid-shape'],
    [text({ ...good, magic: 'NOPE' }), 'bad-magic'], [text({ ...good, version: 2 }), 'unsupported-version'], [text({ ...good, version: 0 }), 'unsupported-version'],
    [text({ ...good, version: '1' }), 'invalid-shape'], [text({ ...good, extra: 1 }), 'unknown-key'],
    [text({ magic: good.magic, version: 1 }), 'missing-key'], [text({ ...good, exportedAt: 'soon' }), 'invalid-value'],
    [text({ ...good, rack: { ...good.rack, version: 2 } }), 'unsupported-version'], [text({ ...good, rack: [] }), 'invalid-shape'],
    [text({ ...good, rack: { ...good.rack, devices: [] } }), 'invalid-slot'],
    [`{"magic":"DAEWAEB-RACK","version":1,"rack":${text(good.rack)},"__proto__":{"x":1}}`, 'forbidden-key'],
    [text(good).replace('"devices":[', '"devices":[{"id":"x","kind":"nope"},'), 'unknown-kind'],
    [new Uint8Array([0xff, 0xfe, 0x00]), 'encoding'], [new Uint8Array([0x7b, 0xc3, 0x28]), 'encoding'],
    [42, 'invalid-shape'], [{ magic: 'DAEWAEB-RACK' }, 'invalid-shape'], [undefined, 'invalid-shape'],
    ['x'.repeat(RACK_FILE_MAX_BYTES + 1), 'too-large'], [new Uint8Array(RACK_FILE_MAX_BYTES + 1), 'too-large'],
    ['[' .repeat(100000), 'parse'], [`${'['.repeat(100)}${']'.repeat(100)}`, 'too-deep']
  ];
  for (const [input, code] of cases) {
    assert.throws(() => decodeRackFile(input), error => error instanceof RackError && error.code === code, `${String(input).slice(0, 40)} -> ${code}`);
  }
  assert.equal(Object.prototype.polluted, undefined);
});

function rackNearFileCap(extra) {
  const base = JSON.parse(serializeRack(createDefaultRack()));
  const wclap = base.devices.find(d => d.kind === 'plugin-wclap');
  const wam = base.devices.find(d => d.kind === 'plugin-wam');
  const make = length => {
    wclap.plugin = { adapter: 'wclap', pluginId: 'x.y', version: '1.0.0', assetSha256: 'ab'.repeat(32), state: 'QUJD'.repeat(32768) };
    wam.plugin = { adapter: 'wam', pluginId: 'x.z', version: '1.0.0', assetSha256: 'cd'.repeat(32), state: 'QUJD'.repeat(length / 4) };
    return validateRack(base);
  };
  const fileBytes = rack => new TextEncoder().encode(JSON.stringify({ magic: RACK_FILE_MAGIC, version: 1, exportedAt: new Date(T0).toISOString(), rack })).length;
  // The file size grows by exactly one byte per base64 character: solve for the length instead of searching.
  const probe = 4;
  const slack = RACK_FILE_MAX_BYTES - fileBytes(make(probe));
  const length = probe + Math.floor((slack - extra) / 4) * 4;
  return { rack: make(length), bytes: fileBytes(make(length)), over: make(length + 4) };
}

test('a rack at exactly the file cap exports and re-imports; one step more is refused with too-large', () => {
  const { rack, bytes } = rackNearFileCap(0);
  assert.ok(bytes <= RACK_FILE_MAX_BYTES && bytes > RACK_FILE_MAX_BYTES - 4, `file is ${bytes} bytes`);
  const text = encodeRackFile(rack, { now: () => T0 });
  assert.equal(new TextEncoder().encode(text).length, bytes);
  assert.equal(serializeRack(decodeRackFile(text).rack), serializeRack(rack));
  const { over } = rackNearFileCap(0);
  assert.ok(new TextEncoder().encode(JSON.stringify({ magic: RACK_FILE_MAGIC, version: 1, exportedAt: new Date(T0).toISOString(), rack: over })).length > RACK_FILE_MAX_BYTES);
  assert.throws(() => encodeRackFile(over, { now: () => T0 }), error => error instanceof RackError && error.code === 'too-large');
  assert.throws(() => decodeRackFile(`${text} `.padEnd(RACK_FILE_MAX_BYTES + 1, ' ')), error => error.code === 'too-large');
});

test('readRackFile checks the size before reading and verifies the byte count', async () => {
  let read = false;
  const huge = { size: RACK_FILE_MAX_BYTES + 1, arrayBuffer: async () => { read = true; return new ArrayBuffer(0); } };
  await assert.rejects(readRackFile(huge), error => error instanceof RackError && error.code === 'too-large');
  assert.equal(read, false);
  const text = encodeRackFile(createDefaultRack());
  const bytes = new TextEncoder().encode(text);
  const file = { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(0) };
  assert.equal((await readRackFile(file)).migrated, false);
  await assert.rejects(readRackFile({ size: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(1) }), error => error.code === 'read-failed');
  await assert.rejects(readRackFile({ size: 10, arrayBuffer: async () => { throw new Error('disk'); } }), error => error.code === 'read-failed');
  await assert.rejects(readRackFile(null), error => error instanceof RackError);
  await assert.rejects(readRackFile({ get size() { throw new Error('getter'); }, arrayBuffer() {} }), error => error instanceof RackError);
  await assert.rejects(readRackFile({ size: 1, arrayBuffer: async () => new ArrayBuffer(1) }), error => error.code === 'invalid-shape');
});

test('importFile saves with a pre-import backup and a failed import changes nothing', async () => {
  const { store, backend } = await ready();
  const original = variant(createDefaultRack(), 12);
  await store.save(original, { immediate: true });
  const incoming = variant(createDefaultRack(), 13);
  const bytes = new TextEncoder().encode(encodeRackFile(incoming));
  const result = await store.importFile({ size: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(0) });
  assert.equal(serializeRack(result.rack), serializeRack(incoming));
  assert.equal(result.commit.backups[0].reason, 'pre-import');
  assert.equal((await store.readBackup(result.commit.backups[0].slot)).text, serializeRack(original));
  const afterGood = backend.snapshot();
  const hostile = new TextEncoder().encode('{"magic":"DAEWAEB-RACK","version":1,"rack":{"version":1}}');
  await assert.rejects(store.importFile({ size: hostile.byteLength, arrayBuffer: async () => hostile.buffer.slice(0) }), RackError);
  assert.deepEqual(backend.snapshot(), afterGood);
  assert.equal(store.dirty, false);
  const preview = await store.importFile({ size: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(0) }, { save: false });
  assert.equal(preview.commit, null);
  assert.deepEqual(backend.snapshot(), afterGood);
});

test('importFile saves the edit that is still waiting first, so the backup holds it', async () => {
  const { store } = await ready();
  await store.save(variant(createDefaultRack(), 12), { immediate: true });
  const edited = variant(createDefaultRack(), 14);
  store.save(edited);
  const bytes = new TextEncoder().encode(encodeRackFile(variant(createDefaultRack(), 13)));
  const { commit } = await store.importFile({ size: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(0) });
  assert.equal((await store.readBackup(commit.backups[0].slot)).text, serializeRack(edited));
});

test('downloadRackFile drives an anchor through the injected DOM seam', () => {
  const log = [];
  const link = { hidden: false, remove: () => log.push('remove'), click: () => log.push('click') };
  const doc = { createElement: tag => { log.push(tag); return link; }, body: { append: item => log.push(item === link ? 'append' : '?') } };
  const urls = { createObjectURL: () => 'blob:rack', revokeObjectURL: () => log.push('revoke') };
  class FakeBlob { constructor(parts, options) { this.parts = parts; this.options = options; } }
  const name = downloadRackFile(createDefaultRack(), { document: doc, URL: urls, Blob: FakeBlob, now: () => T0 });
  assert.equal(name, 'daewaeb-rack-20261216.daewaeb-rack');
  assert.equal(link.download, name);
  assert.equal(link.href, 'blob:rack');
  assert.deepEqual(log.slice(0, 4), ['a', 'append', 'click', 'remove']);
  assert.throws(() => downloadRackFile(createDefaultRack(), { document: null }), /browser/);
  assert.throws(() => downloadRackFile({ version: 1 }, { document: doc, URL: urls, Blob: FakeBlob }), RackError);
});

// ---------------------------------------------------------------- close

test('close flushes pending work, releases the lock and rejects later use', async () => {
  const locks = fakeLocks();
  const backend = new MemoryBackend();
  const store = new RackStore({ backend, locks, timers: manualTimers(), newToken: counterTokens() });
  await store.acquireWriter();
  await store.load();
  const pending = store.save(variant(createDefaultRack(), 14));
  await store.close();
  assert.equal((await pending).revision, 1);
  assert.equal(inspectRecord(primary(backend)).state, 'ok');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(locks.held.size, 0);
  await assert.rejects(store.load(), error => error.code === 'closed');
  await assert.rejects(store.save(createDefaultRack()), error => error.code === 'closed');
  await store.close();
});

test('close still releases everything and reports the failure when the final flush cannot succeed', async () => {
  const locks = fakeLocks();
  const backend = new MemoryBackend();
  const store = new RackStore({ backend, locks, timers: manualTimers() });
  await store.acquireWriter();
  await store.load();
  store.save(variant(createDefaultRack(), 15)).catch(() => {});
  backend.failWrites(quota());
  await assert.rejects(store.close(), error => error.code === 'quota-exceeded');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(locks.held.size, 0);
});

// ---------------------------------------------------------------- downloaded backups

test('a downloaded backup is a rack file that imports back; data that is no rack is downloaded as it is', async () => {
  const { store } = await ready();
  const original = variant(createDefaultRack(), 7);
  await store.save(original, { immediate: true });
  const { backups } = await store.save(createDefaultRack(), { immediate: true, backup: 'pre-import' });
  const { text } = await store.readBackup(backups[0].slot);
  const file = rackBackupDownload(backups[0].slot, text, { now: () => T0 });
  assert.equal(file.filename, `daewaeb-rack-backup-${backups[0].slot + 1}.daewaeb-rack`);
  assert.equal(file.type, 'application/json');
  assert.equal(serializeRack(decodeRackFile(file.text).rack), serializeRack(original));
  // Backups downloaded before this build are the bare text.
  const bare = decodeRackFile(text);
  assert.equal(serializeRack(bare.rack), serializeRack(original));
  assert.equal(bare.exportedAt, null);

  for (const unreadable of ['{not json', '{"format":"daewaeb.rack-store","version":1}', text.slice(0, -1), '', '{"version":2,"cabinets":[]}']) {
    assert.deepEqual(rackBackupDownload(0, unreadable), { filename: 'daewaeb-rack-backup-1.txt', text: unreadable, type: 'text/plain' });
  }
});

test('a backup too large for the file envelope downloads as raw text, which still imports', () => {
  const { over } = rackNearFileCap(0);
  const text = serializeRack(over);
  const file = rackBackupDownload(1, text, { now: () => T0 });
  assert.deepEqual(file, { filename: 'daewaeb-rack-backup-2.txt', text, type: 'text/plain' });
  assert.equal(serializeRack(decodeRackFile(text).rack), text);
});

test('the bare rack form is checked as strictly as a rack file', () => {
  const rack = JSON.parse(serializeRack(createDefaultRack()));
  const text = value => JSON.stringify(value);
  const cases = [
    [text({ ...rack, extra: 1 }), 'unknown-key'], [text({ ...rack, devices: rack.devices.map((d, i) => (i ? d : { ...d, extra: 1 })) }), 'unknown-key'],
    [`${text(rack).slice(0, -1)},"__proto__":{"x":1}}`, 'forbidden-key'], [text({ ...rack, version: 2 }), 'unsupported-version'],
    [text({ ...rack, version: 0 }), 'unsupported-version'], [text({ ...rack, devices: [] }), 'invalid-slot'],
    [text({ ...rack, magic: 'NOPE' }), 'unknown-key'], [text({ ...rack, cabinets: 'x' }), 'unknown-key'],
    [`${text(rack)} `.padEnd(RACK_FILE_MAX_BYTES + 1, ' '), 'too-large']
  ];
  for (const [input, code] of cases) {
    assert.throws(() => decodeRackFile(input), error => error instanceof RackError && error.code === code, `${input.slice(-60)} -> ${code}`);
  }
  assert.equal(Object.prototype.polluted, undefined);
});

// ---------------------------------------------------------------- waiting for the writer lock

test('a waiting acquireWriter gets the lock when its holder lets go', async () => {
  const locks = queueLocks();
  const holder = new RackStore({ backend: new MemoryBackend(), locks, timers: manualTimers() });
  const next = new RackStore({ backend: new MemoryBackend(), locks, timers: manualTimers() });
  await holder.acquireWriter();
  let got = null;
  const waiting = next.acquireWriter({ wait: true }).then(value => (got = value));
  await tick();
  assert.equal(got, null);
  assert.equal(next.writer, false);
  holder.releaseWriter();
  assert.equal(await waiting, true);
  assert.equal(next.writer, true);
  await next.close();
});

test('close and releaseWriter abort a waiting request, so it never takes the lock later', async () => {
  for (const leave of ['close', 'releaseWriter']) {
    const locks = queueLocks();
    const holder = new RackStore({ backend: new MemoryBackend(), locks, timers: manualTimers() });
    const next = new RackStore({ backend: new MemoryBackend(), locks, timers: manualTimers() });
    await holder.acquireWriter();
    const waiting = next.acquireWriter({ wait: true });
    await next[leave]();
    assert.equal(await waiting, false, leave);
    assert.equal(locks.queued, 0, leave);
    holder.releaseWriter();
    await tick();
    assert.equal(locks.held.size, 0, leave);
    assert.equal(next.writer, false, leave);
  }
});

test('a lock granted just as it is given up is freed, not claimed', async () => {
  const locks = queueLocks();
  const store = new RackStore({ backend: new MemoryBackend(), locks, timers: manualTimers() });
  const asking = store.acquireWriter({ wait: true });
  store.releaseWriter();
  assert.equal(await asking, false);
  await tick();
  assert.equal(store.writer, false);
  assert.equal(locks.held.size, 0);
});

test('close waits for a write that is under way before it frees the lock', async () => {
  const locks = fakeLocks(), backend = new MemoryBackend(), run = backend.run.bind(backend);
  const store = new RackStore({ backend, locks, timers: manualTimers() });
  await store.acquireWriter();
  await store.load();
  let write;
  backend.run = async (mode, work) => { await new Promise(resolve => { write = resolve; }); return run(mode, work); };
  store.save(variant(createDefaultRack(), 5), { immediate: true });
  await tick();
  assert.equal(store.dirty, false, 'nothing is waiting any more');
  const closing = store.close();
  await tick();
  assert.equal(locks.held.size, 1);
  write();
  await closing;
  await tick();
  assert.equal(locks.held.size, 0);
  assert.equal(primary(backend).revision, 1);
});

test('a lock given up between its grant and the answer to it is freed, not claimed', async () => {
  const locks = fakeLocks(); // grants at once: the store holds the lock before acquireWriter has reported it
  const store = new RackStore({ backend: new MemoryBackend(), locks, timers: manualTimers() });
  const asking = store.acquireWriter();
  assert.equal(locks.held.size, 1);
  store.releaseWriter();
  assert.equal(await asking, false);
  await tick();
  assert.equal(store.writer, false);
  assert.equal(locks.held.size, 0);
  assert.equal(await store.acquireWriter(), true);
  await store.close();
});

// ---------------------------------------------------------------- IndexedDB backend over the fake

async function idbEnv(extra = {}) {
  const indexedDB = new FakeIndexedDB();
  const backend = new IdbBackend({ indexedDB });
  const e = env({ backend, ...extra });
  await e.store.acquireWriter();
  return { ...e, indexedDB };
}

test('IdbBackend: create database, round trip, previous generation, corrupt backup, all atomic', async () => {
  const { store, indexedDB, backend } = await idbEnv();
  const loaded = await store.load();
  assert.equal(loaded.source, 'default');
  assert.ok(indexedDB.databases.has(RACK_STORE_DB));
  assert.ok(indexedDB.databases.get(RACK_STORE_DB).stores.has(RACK_STORE_OBJECT_STORE));
  const a = variant(createDefaultRack(), 1);
  const b = variant(createDefaultRack(), 2);
  await store.save(a, { immediate: true });
  await store.save(b, { immediate: true });
  const raw = indexedDB.data(RACK_STORE_DB).get('rack:main');
  assert.equal(raw.latest.json, serializeRack(b));
  assert.equal(raw.previous.json, serializeRack(a));
  assert.equal(raw.revision, 2);
  const second = new RackStore({ backend: new IdbBackend({ indexedDB }), locks: null, timers: manualTimers() });
  assert.equal(serializeRack((await second.load()).rack), serializeRack(b));
  indexedDB.data(RACK_STORE_DB).set('rack:main', { corrupt: true });
  const third = new RackStore({ backend: new IdbBackend({ indexedDB }), locks: null, timers: manualTimers(), newToken: counterTokens() });
  await third.acquireWriter();
  const reload = await third.load();
  assert.equal(reload.source, 'default');
  const commit = await third.save(reload.rack, { immediate: true });
  assert.equal(commit.backups.length, 1);
  assert.deepEqual(JSON.parse((await third.readBackup(commit.backups[0].slot)).text), { corrupt: true });
  await third.close(); await second.close(); await backend.close();
});

test('IdbBackend: quota error aborts the whole transaction (corrupt record untouched, no half backup)', async () => {
  const { store, indexedDB } = await idbEnv();
  await store.load();
  indexedDB.data(RACK_STORE_DB).set('rack:main', { precious: 1 });
  await store.load({ discardPending: true });
  indexedDB.failPut = quota();
  await assert.rejects(store.save(createDefaultRack(), { immediate: true }), error => error.code === 'quota-exceeded');
  assert.deepEqual([...indexedDB.data(RACK_STORE_DB).keys()], ['rack:main']);
  assert.deepEqual(indexedDB.data(RACK_STORE_DB).get('rack:main'), { precious: 1 });
  assert.equal(store.status.state, 'error');
  await store.flush();
  assert.equal(store.status.state, 'ready');
  assert.equal(inspectRecord(indexedDB.data(RACK_STORE_DB).get('rack:main')).state, 'ok');
  assert.equal((await store.listBackups()).length, 1);
});

test('IdbBackend: blocked, denied, failing and missing IndexedDB map to explicit store errors', async () => {
  const probe = async configure => {
    const indexedDB = new FakeIndexedDB();
    configure(indexedDB);
    const backend = new IdbBackend({ indexedDB });
    try { await backend.run('readonly', async () => 1); return null; } catch (error) { return error; } finally { await backend.close(); }
  };
  assert.equal((await probe(f => { f.blocked = true; })).code, 'storage-blocked');
  assert.equal((await probe(f => { f.openError = new DOMException('no', 'SecurityError'); })).code, 'storage-denied');
  assert.equal((await probe(f => { f.openError = new Error('weird'); })).code, 'storage-failed');
  assert.equal((await probe(f => { f.throwOnOpen = new DOMException('no', 'SecurityError'); })).code, 'storage-denied');
  assert.equal((await probe(() => {})), null);
  const none = new IdbBackend({ indexedDB: null });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: undefined });
  try { await assert.rejects(none.run('readonly', async () => 1), error => error.code === 'storage-unavailable'); } finally {
    if (previous) Object.defineProperty(globalThis, 'indexedDB', previous); else delete globalThis.indexedDB;
  }
});

test('IdbBackend: a versionchange from another tab closes the handle and the next run reopens', async () => {
  const { store, indexedDB } = await idbEnv();
  await store.load();
  const opened = indexedDB.opened;
  indexedDB.bumpVersion(RACK_STORE_DB);
  await store.save(variant(createDefaultRack(), 1), { immediate: true });
  assert.equal(indexedDB.opened, opened + 1);
});

test('IdbBackend: an incomplete database (store missing) is reported, not repaired silently', async () => {
  const indexedDB = new FakeIndexedDB();
  indexedDB.databases.set(RACK_STORE_DB, { name: RACK_STORE_DB, version: 1, stores: new Set(), data: new Map(), connections: new Set(), fake: indexedDB });
  const backend = new IdbBackend({ indexedDB });
  await assert.rejects(backend.run('readonly', async () => 1), error => error.code === 'invalid-database');
});

test('IdbBackend: an exception inside the work aborts the transaction without writing', async () => {
  const indexedDB = new FakeIndexedDB();
  const backend = new IdbBackend({ indexedDB });
  await assert.rejects(backend.run('readwrite', async kv => { await kv.put('k', { a: 1 }); throw new Error('boom'); }), error => error instanceof RackStoreError);
  assert.equal(indexedDB.data(RACK_STORE_DB).size, 0);
  assert.equal(await backend.run('readwrite', async kv => { await kv.put('k', { a: 1 }); return kv.get('k'); }).then(v => v.a), 1);
  await backend.close();
});
