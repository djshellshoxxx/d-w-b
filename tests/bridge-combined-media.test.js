// Combined recovery stores an attached mix once, under a key of its own. The real stores, codec and history run here
// on the fake IndexedDB; scripts/media_autosave_checks.py repeats the page-level part on native IndexedDB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeCombinedStore, BRIDGE_COMBINED_DB } from '../src/core/bridge-combined-store.js';
import { BridgeController } from '../src/core/bridge-controller.js';
import { BridgeProjectRecoveryStore, BridgeWholeStateRecoveryStore } from '../src/core/bridge-project-recovery.js';
import { BridgeRecoveryAuthority } from '../src/core/bridge-recovery-authority.js';
import { BridgeStateHistory } from '../src/core/bridge-state-history.js';
import { decodeBridgeBundle, encodeBridgeBundle } from '../src/core/bridge-bundle.js';
import { decodeMediaMix, encodeMediaMix } from '../src/core/media-mix.js';
import { createProject } from '../src/core/project.js';
import { SessionHost } from '../src/core/session.js';
import { MediaRecoveryError, SnapshotRecoveryStore, isToken } from '../src/core/snapshot-recovery.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';
import { quota, useFakeStorage } from './recovery-page-rig.js';

const session = 'media-recovery', token = 'a'.repeat(32);
const base = createProject();
const named = name => ({ ...base, name });
const louder = (media, gain) => encodeMediaMix({ ...decodeMediaMix(media), masterGain: gain });
const bundle = (project, media) => encodeBridgeBundle(project, media);
// What the versions before this layout wrote: the whole bundle inside the record.
const v1 = (project, media) => ({ version: 1, session, bytes: bundle(project, media) });

/** One page: a history as the edit authority and the recovery store the Bridge uses, saving like its checkpoint. */
async function openPage(storage) {
  const store = new BridgeWholeStateRecoveryStore(session);
  let snapshots = await store.read(), history = new BridgeStateHistory(snapshots.latest.project, snapshots.latest.mediaBytes);
  const capture = () => {
    const media = history.captureMedia(), state = { project: history.project, get mediaBytes() { return media.read(); } };
    return Object.defineProperty(state, 'mediaKey', { value: media.key });
  };
  return {
    store, capture,
    get history() { return history; },
    get snapshots() { return snapshots; },
    set snapshots(value) { snapshots = value; },
    rename(name) { history.prepareReplace({ ...history.project, name }).commit(); },
    attach(media) { history.prepareReplace(history.project, media).commit(); },
    async save(state = capture()) { return snapshots = await store.saveIfCurrent(state, snapshots); },
    /** Requests of one save, as [name, key]. */
    async watch(action) {
      const seen = [];
      storage.onOperation = (name, key) => seen.push([name, key === session ? 'record' : 'mix']);
      try { await action(); } finally { storage.onOperation = null; }
      return seen;
    },
  };
}
async function setup(t, { latest, previous = undefined }) {
  const storage = useFakeStorage(t), seed = new BridgeCombinedStore(session);
  await seed.initializePair(latest, previous);
  const data = () => storage.data(BRIDGE_COMBINED_DB);
  return { storage, data, record: () => data().get(session), mixes: () => [...data().keys()].filter(key => key !== session),
    page: await openPage(storage), freeze: () => structuredClone(data()) };
}
const samples = async action => {
  const { getInt16 } = DataView.prototype;
  let count = 0;
  DataView.prototype.getInt16 = function(...args) { count++; return getInt16.apply(this, args); };
  try { await action(); } finally { DataView.prototype.getInt16 = getInt16; }
  return count;
};
const state = entry => entry && [entry.project.name, entry.mediaBytes];
const fresh = async () => {
  const store = new BridgeWholeStateRecoveryStore(session);
  try { return await store.read(); } finally { await store.close(); }
};

test('saving a project edit reads, copies, decodes and writes no audio, and both generations stay exact', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('Start'), media) }), { page } = h;
  assert.equal(h.mixes().length, 1);
  assert.deepEqual(h.data().get(h.mixes()[0]), media);
  page.rename('First');
  await page.save();
  for (const name of ['Second', 'Third', 'Fourth']) {
    page.rename(name);
    let copied = 0;
    const captured = page.capture();
    const watched = Object.defineProperty({ project: captured.project, get mediaBytes() { copied++; return captured.mediaBytes; } },
      'mediaKey', { value: captured.mediaKey });
    let requests;
    assert.equal(await samples(async () => { requests = await page.watch(() => page.save(watched)); }), 0);
    assert.equal(copied, 0);
    assert.deepEqual(requests, [['get', 'record'], ['getKey', 'mix'], ['put', 'record']]);
  }
  assert.deepEqual([state(page.snapshots.latest), state(page.snapshots.previous)], [['Fourth', media], ['Third', media]]);
  const reopened = await fresh();
  assert.deepEqual(reopened, page.snapshots);
  assert.equal(h.mixes().length, 1);
  assert.ok([h.record().latest, h.record().previous].every(item => item.bytes.byteLength < media.byteLength + 5000 && item.version === 2));
});

test('mixes come and go with the generations that use them', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('Start'), null) }), { page } = h;
  assert.equal(h.record().latest.version, 1);
  const quiet = louder(media, 0.1);
  page.attach(media); await page.save();
  assert.deepEqual([h.mixes().length, h.record().latest.version, h.record().previous.version], [1, 2, 1]);
  const first = h.mixes()[0];
  page.attach(quiet); await page.save();
  assert.equal(h.mixes().length, 2);
  // Undo returns to the mix of the previous generation, which is still stored.
  page.history.prepareUndo().commit();
  assert.deepEqual(await page.watch(() => page.save()), [['get', 'record'], ['getKey', 'mix'], ['getKey', 'mix'], ['put', 'record']]);
  assert.deepEqual([state((await fresh()).latest), state((await fresh()).previous)], [['Start', media], ['Start', quiet]]);
  page.attach(null); await page.save();
  assert.deepEqual(h.mixes(), [first]);
  page.rename('No audio'); await page.save();
  assert.deepEqual(h.mixes(), []);
  assert.deepEqual([h.record().latest.version, h.record().previous.version], [1, 1]);
  // Undo of the detach needs the audio again after recovery has let go of it.
  page.history.prepareUndo().commit(); page.history.prepareUndo().commit(); await page.save();
  assert.deepEqual(state((await fresh()).latest), ['Start', media]);
  assert.equal(h.mixes().length, 1);
});

test('an identical checkpoint keeps both generations and writes nothing', async t => {
  const media = await bridgeMediaFixture();
  const h = await setup(t, { latest: bundle(named('B'), media), previous: bundle(named('A'), media) }), { page } = h;
  const before = h.freeze(), old = page.snapshots.token;
  for (const round of [1, 2]) assert.deepEqual((await page.watch(() => page.save())).filter(([name]) => name === 'put' || name === 'delete'), [], round);
  assert.equal(page.snapshots.token, old);
  assert.deepEqual(h.data(), before);
});

test('records written before mixes had their own key still load, save, rotate and back up exactly', async t => {
  const media = await bridgeMediaFixture(), quiet = louder(media, 0.1);
  for (const [latest, previous] of [[v1(named('B'), media), v1(named('A'), quiet)], [v1(named('B'), null), v1(named('A'), media)], [v1(named('B'), media), null]]) {
    const h = await setup(t, { latest: bundle(named('Seed'), null) });
    h.data().set(session, { token, latest, previous });
    const page = await openPage(h.storage), own = name => (name === 'latest' ? latest : previous);
    assert.equal(page.snapshots.token, token);
    const pair = await new BridgeCombinedStore(session).readPair();
    for (const name of ['latest', 'previous']) if (own(name)) {
      assert.deepEqual(pair[name].snapshot.bytes, own(name).bytes);
      const { project, mediaBytes } = decodeBridgeBundle(own(name).bytes);
      assert.deepEqual(state(page.snapshots[name]), [project.name, mediaBytes]);
    }
    // The same state again is not a new generation, although it would be stored in another form now.
    await page.save();
    assert.equal(page.snapshots.token, token);
    assert.deepEqual(h.record(), { token, latest, previous });
    page.rename('C'); await page.save();
    assert.deepEqual(h.record().previous, latest);
    page.rename('D'); await page.save();
    const kept = decodeBridgeBundle(latest.bytes).mediaBytes;
    assert.deepEqual([state((await fresh()).latest), state((await fresh()).previous)], [['D', kept], ['C', kept]]);
    assert.equal(h.mixes().length, kept ? 1 : 0);
  }
});

// The inspection every published version before this layout used, for the page that is still open in an older tab.
function olderInspect(record) {
  const exact = (value, keys) => value && typeof value === 'object' && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
  const decode = snapshot => {
    if (!exact(snapshot, ['version', 'session', 'bytes']) || snapshot.version !== 1 || snapshot.session !== session) return null;
    try { return { snapshot, bundle: decodeBridgeBundle(snapshot.bytes) }; } catch { return null; }
  };
  if (record === undefined) return { token: null, snapshot: null, recoveredPrevious: false };
  if (!exact(record, ['token', 'latest', 'previous']) || !isToken(record.token)) throw new MediaRecoveryError('Invalid record.', 'invalid-record');
  const latest = decode(record.latest), previous = decode(record.previous);
  if (latest) return { token: record.token, ...latest, recoveredPrevious: false };
  if (previous) throw new MediaRecoveryError('Review the previous bundle.', 'review-required');
  throw new MediaRecoveryError('No valid snapshot.', 'invalid-record');
}

test('a page that only knows the older form cannot open, overwrite or replace a newer record', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('Start'), null) }), { page } = h;
  const older = () => new SnapshotRecoveryStore({ dbName: BRIDGE_COMBINED_DB, storeName: 'snapshots', inspect: olderInspect,
    snapshot: bytes => ({ version: 1, session, bytes: bytes.slice(0) }), conflictMessage: 'Changed.' }, session);
  const tab = older(), read = await tab.read();
  assert.equal(read.token, page.snapshots.token);
  page.attach(media);
  for (const code of ['review-required', 'invalid-record']) { // The previous generation is first still in the older form.
    page.rename(code); await page.save();
    const before = h.freeze();
    await assert.rejects(tab.read(), { code });
    for (const expected of [read.token, page.snapshots.token])
      await assert.rejects(tab.save(bundle(named('Older edit'), null), expected), { code });
    await assert.rejects(tab.initializePair(bundle(named('Older edit'), null)), { code: 'conflict' });
    assert.deepEqual(h.data(), before);
  }
  assert.deepEqual(state((await fresh()).latest), ['invalid-record', media]);
});

test('compare-and-swap refuses a stale or changed review and leaves every stored byte alone', async t => {
  const media = await bridgeMediaFixture(), other = louder(media, 0.2);
  const h = await setup(t, { latest: bundle(named('B'), media), previous: bundle(named('A'), other) }), { page } = h;
  const rival = await openPage(h.storage);
  rival.rename('Rival'); await rival.save();
  const after = h.freeze();
  page.attach(louder(media, 0.3));
  await assert.rejects(page.save(), { code: 'conflict' });
  page.rename('Stale');
  await assert.rejects(page.save(), { code: 'conflict' });
  assert.deepEqual(h.data(), after);
  // Same token, another generation: the reviewed project or mix is no longer what is stored.
  page.snapshots = await page.store.read();
  const change = async (code, edit) => {
    const good = h.freeze();
    edit(h.data());
    const bad = h.freeze();
    await assert.rejects(page.save(), { code });
    assert.deepEqual(h.data(), bad);
    h.data().clear();
    for (const [key, value] of good) h.data().set(key, value);
  };
  await change('conflict', data => { data.get(session).previous.bytes = bundle(named('Swapped'), null); });
  await change('conflict', data => { data.get(session).previous = null; });
  await change('review-required', data => { data.get(session).latest.bytes = new ArrayBuffer(1); });
  await change('invalid-record', data => { for (const key of h.mixes()) data.delete(key); });
  await change('conflict', data => { data.get(session).previous.media = 'b'.repeat(32); });
  await page.save();
  assert.equal((await fresh()).latest.project.name, 'Stale');
});

test('damage to the latest generation leaves the previous one whole and waiting for review', async t => {
  const media = await bridgeMediaFixture(), other = louder(media, 0.2);
  const latest = bundle(named('B'), media), previous = bundle(named('A'), other);
  const damage = {
    'cut project': data => { data.get(session).latest.bytes = data.get(session).latest.bytes.slice(0, -1); },
    'lost mix': data => { data.delete(session + '/' + data.get(session).latest.media); },
    'cut mix': data => { const key = session + '/' + data.get(session).latest.media; data.set(key, data.get(key).slice(0, -1)); },
    'mix of another type': data => { data.set(session + '/' + data.get(session).latest.media, 'text'); },
    'mix inside a separated bundle': data => { data.get(session).latest.bytes = latest; },
    'extra field': data => { data.get(session).latest.extra = 1; },
  };
  for (const [name, apply] of Object.entries(damage)) {
    const h = await setup(t, { latest, previous });
    apply(h.data());
    const before = h.freeze();
    await assert.rejects(fresh(), { code: 'review-required' }, name);
    const rescue = await new BridgeCombinedStore(session).readPair();
    assert.equal(rescue.latest, null, name);
    assert.deepEqual(rescue.previous.snapshot.bytes, previous, name);
    assert.deepEqual((await new BridgeCombinedStore(session).read()).bytes, previous, name);
    assert.deepEqual(h.data(), before, name);
    // An explicit repair starts from the previous generation and leaves nothing of the damaged one behind.
    const repair = new BridgeCombinedStore(session);
    await repair.save(bundle(named('C'), media), (await repair.read()).token);
    assert.deepEqual([state((await fresh()).latest), state((await fresh()).previous)], [['C', media], ['A', other]], name);
    assert.equal(h.mixes().filter(key => [h.record().latest, h.record().previous].some(item => key.endsWith(item.media))).length, 2, name);
  }
  const h = await setup(t, { latest: bundle(named('B'), media) });
  h.data().delete(h.mixes()[0]);
  await assert.rejects(fresh(), { code: 'invalid-record' });
});

test('a save that runs out of space at any request changes nothing and can be repeated', async t => {
  const media = await bridgeMediaFixture(), other = louder(media, 0.2), third = louder(media, 0.3);
  const steps = [];
  for (let failing = 0; ; failing++) {
    const h = await setup(t, { latest: bundle(named('B'), media), previous: bundle(named('A'), other) }), { page } = h;
    page.attach(third);
    const before = h.freeze(), reviewed = page.snapshots;
    let count = 0, failed = null;
    h.storage.onOperation = (name, key) => { if (count++ === failing) { failed = `${name} ${key === session ? 'record' : 'mix'}`; throw quota(); } };
    const result = await page.save().then(() => null, error => error);
    h.storage.onOperation = null;
    if (!failed) { assert.equal(result, null); break; }
    steps.push(failed);
    assert.equal(result.code, 'quota-exceeded', failed);
    assert.deepEqual(h.data(), before, failed);
    assert.equal(page.snapshots, reviewed);
    assert.deepEqual([state((await fresh()).latest), state((await fresh()).previous)], [['B', media], ['A', other]]);
    await page.save();
    assert.deepEqual([state((await fresh()).latest), state((await fresh()).previous)], [['B', third], ['B', media]], failed);
    assert.equal(h.mixes().length, 2);
    page.rename('Later');
    assert.deepEqual((await page.watch(() => page.save())).filter(([name]) => name === 'put'), [['put', 'record']], failed);
    assert.deepEqual(state((await fresh()).latest), ['Later', third]);
  }
  assert.deepEqual(steps, ['get record', 'getKey mix', 'getKey mix', 'put mix', 'delete mix', 'put record']);
});

test('sessions never share or remove the mix of another one', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('Start'), media) }), { page } = h;
  const neighbour = new BridgeCombinedStore(session + '-2');
  await neighbour.initializePair(bundle(named('Next door'), media));
  page.attach(null); await page.save();
  page.rename('Later'); await page.save();
  const kept = await neighbour.read();
  assert.deepEqual([kept.bundle.project.name, kept.bundle.mediaBytes], ['Next door', media]);
});

test('readers that must not open audio still see that a separated record has some', async t => {
  const media = await bridgeMediaFixture();
  const h = await setup(t, { latest: bundle(named('B'), null), previous: bundle(named('A'), media) }), before = h.freeze();
  const projectOnly = new BridgeProjectRecoveryStore(session);
  await assert.rejects(projectOnly.read(), { code: 'media-unsupported' });
  await assert.rejects(projectOnly.saveIfCurrent(named('C'), { token: h.record().token, latest: { project: named('B'), savedAt: null }, previous: null }),
    { code: 'media-unsupported' });
  const inspected = await new BridgeRecoveryAuthority(session).inspect(() => {});
  assert.deepEqual([inspected.kind, inspected.requiresReview, inspected.bytes], ['combined', false, bundle(named('B'), null)]);
  assert.deepEqual(h.data(), before);
});

test('the session lock is released only after a running save has stored both the mix and its record', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('Start'), null) });
  const document = Object.getOwnPropertyDescriptor(globalThis, 'document');
  globalThis.document = new EventTarget();
  const bridge = new BridgeController(session), host = new SessionHost({ getSnapshot: () => ({}) });
  t.after(() => {
    host.close();
    if (document) Object.defineProperty(globalThis, 'document', document); else delete globalThis.document;
  });
  Object.assign(bridge, { host, writable: true, store: bridge.combinedStore, guardRecovery: true, recoveryBaselineKnown: true });
  bridge.snapshots = await bridge.store.read();
  host.active = true;
  host.channel = new BroadcastChannel(`bridge-media-close-${crypto.randomUUID()}`);
  let released = null;
  host.release = () => { released = h.freeze(); };
  const seen = [];
  h.storage.onOperation = (name, key) => {
    seen.push(`${name} ${key === session ? 'record' : 'mix'}`);
    // The page goes away while the mix is being written.
    if (name === 'put' && key !== session) bridge.close();
  };
  bridge.commitEdit(named('Last edit'));
  await bridge.attachMix(new Blob([media])).catch(() => {}); // Whatever it reports, the page is already closing.
  for (let i = 0; i < 200 && !released; i++) await new Promise(resolve => setTimeout(resolve, 5));
  h.storage.onOperation = null;
  assert.ok(seen.includes('put mix'), seen.join());
  assert.ok(released, 'the lock was never released');
  const stored = released.get(session);
  assert.equal(stored.latest.version, 2);
  assert.deepEqual(released.get(session + '/' + stored.latest.media), media);
  // The next owner opens exactly what the closing page saved.
  assert.deepEqual(state((await fresh()).latest), ['Last edit', media]);
});
