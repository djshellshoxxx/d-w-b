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
import { bridgeMediaFixture } from './bridge-media-fixture.js';
// The recovery modules of commit 542e3f7, the last ones that only know version 1, copied unchanged with
// `git show 542e3f7:src/core/<name>` because a checkout in CI has no history. Never edit them.
import { BridgeCombinedStore as OlderCombinedStore } from './bridge-recovery-542e3f7/bridge-combined-store.js';
import { BridgeProjectRecoveryStore as OlderProjectStore, BridgeWholeStateRecoveryStore as OlderWholeStore }
  from './bridge-recovery-542e3f7/bridge-project-recovery.js';
import { queueLocks } from './rack-store-fake.js';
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
      storage.onOperation = (name, key) => seen.push([name, key === session ? 'record' : key ? 'mix' : 'keys']);
      try { await action(); } finally { storage.onOperation = null; }
      return seen;
    },
  };
}
async function setup(t, { latest, previous = undefined }) {
  const storage = useFakeStorage(t), seed = new BridgeCombinedStore(session);
  await seed.initializePair(latest, previous);
  const data = () => storage.data(BRIDGE_COMBINED_DB);
  return { storage, data, record: () => data().get(session), mixes: () => [...data().keys()].filter(key => key.startsWith(session + '/')),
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
    assert.deepEqual(requests, [['get', 'record'], ['getAllKeys', 'keys'], ['put', 'record']]);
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
  assert.deepEqual([h.mixes().length, h.record().latest.version, h.record().previous.version], [1, 2, 2]);
  const first = h.mixes()[0];
  page.attach(quiet); await page.save();
  assert.equal(h.mixes().length, 2);
  // Undo returns to the mix of the previous generation, which is still stored.
  page.history.prepareUndo().commit();
  assert.deepEqual(await page.watch(() => page.save()), [['get', 'record'], ['getAllKeys', 'keys'], ['put', 'record']]);
  assert.deepEqual([state((await fresh()).latest), state((await fresh()).previous)], [['Start', media], ['Start', quiet]]);
  const { combined } = page.store, [mix, other] = [page.snapshots.latest.mediaBytes, page.snapshots.previous.mediaBytes];
  assert.deepEqual([combined.keeps(mix), combined.keeps(other)], [true, true]);
  page.attach(null); await page.save();
  assert.deepEqual(h.mixes(), [first]);
  assert.deepEqual([combined.keeps(mix), combined.keeps(other)], [true, false]);
  page.rename('No audio'); await page.save();
  assert.deepEqual(h.mixes(), []);
  assert.equal(combined.keeps(mix), false); // Nor does the page keep a copy of a mix that recovery no longer has.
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
    assert.deepEqual((await new BridgeCombinedStore(session).readPair()).previous.snapshot, latest);
    page.rename('D'); await page.save();
    const kept = decodeBridgeBundle(latest.bytes).mediaBytes;
    assert.deepEqual([state((await fresh()).latest), state((await fresh()).previous)], [['D', kept], ['C', kept]]);
    assert.equal(h.mixes().length, kept ? 1 : 0);
  }
});

const older = { whole: () => new OlderWholeStore(session), project: () => new OlderProjectStore(session), combined: () => new OlderCombinedStore(session) };
/** Everything the older page can do with a record: it must refuse all of it and leave every stored byte alone. */
async function olderRefuses(h, codes, label) {
  const before = h.freeze(), token = h.record().token, edit = named('Older edit');
  const expected = { token, latest: { project: base, mediaBytes: null, savedAt: null }, previous: null };
  const refused = async (action, name) => {
    await assert.rejects(action, error => codes.includes(error.code), `${label}: ${name}`);
    assert.deepEqual(h.data(), before, `${label}: ${name}`);
  };
  await refused(older.whole().read(), 'open');
  await refused(older.whole().saveIfCurrent({ project: edit, mediaBytes: null }, expected), 'save');
  await refused(older.project().read(), 'project-only open');
  await refused(older.project().saveIfCurrent(edit, expected), 'project-only save');
  await assert.rejects(older.combined().initializePair(bundle(edit, null)), { code: 'conflict' }, label);
  assert.deepEqual(h.data(), before, label);
}
const generations = async store => {
  const { latest, previous } = await store.read();
  return [state(latest), state(previous)];
};

test('a page that only knows version 1 refuses every record with a mix in either generation and shares every other one', async t => {
  const media = await bridgeMediaFixture(), other = louder(media, 0.2);
  const forms = { 'mix': media, 'no mix': null, 'none': undefined };
  for (const [first, latest] of Object.entries(forms)) for (const [second, previous] of Object.entries(forms)) {
    if (latest === undefined) continue; // No save leaves a record without a latest generation; damage is tested below.
    for (const how of ['created', 'saved']) {
      const label = `latest ${first}, previous ${second}, ${how}`, own = previous && other;
      if (how === 'saved' && previous === undefined) continue;
      const h = await setup(t, how === 'created'
        ? { latest: bundle(named('B'), latest), previous: previous === undefined ? undefined : bundle(named('A'), own) }
        : { latest: bundle(named('Seed'), louder(media, 0.9)) }), { page } = h;
      if (how === 'saved') for (const [name, mix] of [['A', own], ['B', latest]]) {
        page.history.prepareReplace(named(name), mix).commit();
        await page.save();
      }
      const want = [['B', latest], previous === undefined ? null : ['A', own]];
      assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), want, label);
      assert.equal(h.mixes().length, want.filter(item => item?.[1]).length, label);
      if (h.mixes().length) {
        await olderRefuses(h, ['invalid-record'], label);
        // It reads neither generation, so it cannot take one of them for the whole record either.
        await assert.rejects(older.combined().readPair(), { code: 'invalid-record' }, label);
        assert.deepEqual([h.record().latest.version, h.record().previous?.version ?? 2], [2, 2], label);
      } else {
        const tab = older.whole(), read = await tab.read();
        assert.deepEqual([state(read.latest), state(read.previous)], want, label);
        assert.deepEqual(await generations(older.project()), want.map(item => item && [item[0], undefined]), label);
        await tab.saveIfCurrent({ project: named('Older edit'), mediaBytes: null }, read);
        assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['Older edit', null], want[0]], label);
      }
    }
  }
  useFakeStorage(t);
  assert.deepEqual(await older.whole().read(), await fresh(), 'no record');
});

test('after Detach mix an older page can use the record again as soon as no generation has a mix, with both of them', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('Start'), null) }), { page } = h;
  assert.deepEqual(await generations(older.whole()), [['Start', null], null]);
  for (const step of [() => page.attach(media), () => page.rename('With mix'), () => page.attach(null)]) {
    step(); await page.save();
    await olderRefuses(h, ['invalid-record'], String(step));
  }
  assert.deepEqual(await generations(page.store), [['With mix', null], ['With mix', media]]);
  page.rename('Without mix'); await page.save();
  assert.deepEqual(await generations(older.whole()), [['Without mix', null], ['With mix', null]]);
  assert.deepEqual([h.record().latest.version, h.record().previous.version, h.mixes()], [1, 1, []]);
});

test('an older page never writes over a record of which it can read only the previous generation', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('B'), null), previous: bundle(named('A'), null) });
  const plain = h.record().previous;
  await h.page.store.close();
  for (const [name, previous, codes] of [['no mix', plain, ['review-required']], ['mix inside', v1(named('A'), media), ['review-required']], ['none', null, ['invalid-record']]]) {
    h.data().set(session, { token, latest: null, previous });
    await olderRefuses(h, codes, `latest none, previous ${name}`);
  }
});

// What the first version of this layout wrote: each generation in the form its own mix asked for.
const id = 'd'.repeat(32), v2 = (project, media = id) => ({ version: 2, session, bytes: bundle(project, null), media });

test('records in which only one generation is separated still load, and the next save gives both one form', async t => {
  const media = await bridgeMediaFixture(), quiet = louder(media, 0.1);
  for (const [latest, previous, want] of [
    [v1(named('B'), null), v2(named('A')), [['B', null], ['A', media]]],
    [v2(named('B')), v1(named('A'), null), [['B', media], ['A', null]]],
    [v2(named('B')), v1(named('A'), media), [['B', media], ['A', media]]],
    [v2(named('B')), v1(named('A'), quiet), [['B', media], ['A', quiet]]],
    [v2(named('B')), null, [['B', media], null]],
  ]) {
    const h = await setup(t, { latest: bundle(named('Seed'), null) });
    h.data().set(session, { token, latest, previous }).set(session + '/' + id, media);
    const page = await openPage(h.storage);
    assert.deepEqual([state(page.snapshots.latest), state(page.snapshots.previous)], want);
    page.attach(quiet); page.rename('C'); await page.save();
    assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['C', quiet], want[0]]);
    assert.deepEqual([h.record().latest.version, h.record().previous.version], [2, 2]);
    await olderRefuses(h, ['invalid-record'], 'after one save');
  }
});

test('one stored mix serves both generations, also when an older version kept a copy inside each', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('Seed'), null) });
  h.data().set(session, { token, latest: v1(named('B'), media), previous: v1(named('A'), media) });
  const page = await openPage(h.storage);
  page.rename('C'); await page.save();
  assert.equal(h.mixes().length, 1);
  assert.equal(h.record().latest.media, h.record().previous.media);
  assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['C', media], ['B', media]]);
});

test('a save removes the mixes of its own session that no generation names, by key alone', async t => {
  const media = await bridgeMediaFixture(), other = louder(media, 0.2);
  const h = await setup(t, { latest: bundle(named('Seed'), null) });
  // An older page has just overwritten a record of which it could read only the latest generation.
  h.data().set(session, { token, latest: v1(named('Detached'), null), previous: v2(named('Attached')) }).set(session + '/' + id, media);
  const waiting = await openPage(h.storage); // A page that still holds the record as it was before.
  assert.deepEqual(state(waiting.snapshots.previous), ['Attached', media]);
  const tab = older.whole();
  await tab.saveIfCurrent({ project: named('Older edit'), mediaBytes: null }, await tab.read());
  assert.deepEqual(h.mixes(), [session + '/' + id]);
  h.data().set(session + '/' + 'e'.repeat(32), other);
  const neighbours = [`${session}-2/${id}`, `${session}0/${id}`, `${session.slice(1)}/${id}`, `x${session}/${id}`];
  for (const key of neighbours) h.data().set(key, other);
  const page = await openPage(h.storage);
  page.rename('Newer edit');
  assert.deepEqual(await page.watch(() => page.save()),
    [['get', 'record'], ['getAllKeys', 'keys'], ['delete', 'mix'], ['delete', 'mix'], ['put', 'record']]);
  assert.deepEqual([...h.data().keys()].sort(), [session, ...neighbours].sort());
  // The page with the older record is told so, writes nothing, and still has its audio once it has read the record again.
  waiting.rename('Late');
  const before = h.freeze();
  await assert.rejects(waiting.save(), { code: 'conflict' });
  assert.deepEqual(h.data(), before);
  const { mediaBytes } = waiting.snapshots.previous;
  waiting.snapshots = await waiting.store.read();
  waiting.attach(mediaBytes); await waiting.save();
  assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['Late', media], ['Newer edit', null]]);
  assert.equal(h.mixes().length, 1);
});

test('of two saves that overlap one wins, and the other leaves neither a change nor a mix behind', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('Start'), media) }), { page } = h;
  const rival = await openPage(h.storage);
  page.attach(louder(media, 0.2)); rival.attach(louder(media, 0.3));
  const results = await Promise.allSettled([page.save(), rival.save()]);
  assert.deepEqual(results.map(({ status, reason }) => reason?.code ?? status), ['fulfilled', 'conflict']);
  assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['Start', louder(media, 0.2)], ['Start', media]]);
  assert.equal(h.mixes().length, 2);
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
  await change('conflict', data => { data.get(session).previous.media = 'b'.repeat(32); });
  await change('conflict', data => { // The same project with another mix, both intact.
    data.get(session).previous.media = 'b'.repeat(32);
    data.set(session + '/' + 'b'.repeat(32), louder(media, 0.7));
  });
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
    assert.deepEqual(h.mixes().sort(), [h.record().latest, h.record().previous].map(item => session + '/' + item.media).sort(), name);
  }
});

test('a project whose mix cannot be read is offered without it, is not opened and is not written over', async t => {
  const media = await bridgeMediaFixture(), other = louder(media, 0.2);
  const lose = {
    missing: (data, key) => data.delete(key),
    cut: (data, key) => data.set(key, data.get(key).slice(0, -1)),
    'of another type': (data, key) => data.set(key, 'text'),
    // Chromium, when the file it keeps the mix in has gone: the request fails and takes its transaction with it.
    unreadable: (data, key, storage) => {
      storage.onOperation = (name, asked) => {
        if (asked !== key) return;
        if (name === 'put') storage.onOperation = null; // written anew
        if (name === 'get') throw new DOMException('Data lost due to missing file.', 'NotReadableError');
      };
    },
  };
  const offered = async () => {
    const pair = await new BridgeCombinedStore(session).readPair(), of = entry => entry && decodeBridgeBundle(entry.snapshot.bytes);
    return [pair.latest, pair.previous, pair.withoutMix.latest, pair.withoutMix.previous].map(entry => state(of(entry)));
  };
  for (const [name, damage] of Object.entries(lose)) {
    // The usual state: a project edit, so both generations name the one stored mix.
    let h = await setup(t, { latest: bundle(named('A'), media) }), { page } = h;
    page.rename('B'); await page.save();
    assert.equal(h.mixes().length, 1);
    damage(h.data(), h.mixes()[0], h.storage);
    let before = h.freeze();
    await assert.rejects(fresh(), { code: 'review-required', message: /mix.*could not be read.*project.*intact/i }, name);
    for (const store of [new BridgeCombinedStore(session), new BridgeProjectRecoveryStore(session)])
      await assert.rejects(store.read(), { code: 'review-required' }, name);
    // Only a read looks further when the browser itself fails to deliver the mix.
    await assert.rejects(new BridgeCombinedStore(session).save(bundle(named('Repair'), null), h.record().token),
      { code: name === 'unreadable' ? 'storage-failed' : 'review-required' }, name);
    await assert.rejects(new BridgeRecoveryAuthority(session).inspect(() => {}), { code: 'review-required' }, name);
    assert.deepEqual(await offered(), [null, null, ['B', null], ['A', null]], name);
    assert.deepEqual(h.data(), before, name);
    // The page that wrote it still has the mix. A read uses that copy, and the next save, also an identical one, stores it.
    const { token } = h.record();
    assert.deepEqual(await generations(page.store), [['B', media], ['A', media]], name);
    assert.equal(page.store.needsRewrite, true, name);
    assert.deepEqual(h.data(), before, name);
    if (name === 'cut') {
      h.storage.failPut = new DOMException('Quota exceeded.', 'QuotaExceededError');
      await assert.rejects(page.save(), name);
      assert.equal(page.store.needsRewrite, true, 'a write that failed puts nothing back');
      assert.deepEqual(h.data(), before, name);
    }
    await page.save();
    assert.deepEqual([h.record().token === token, page.store.needsRewrite], [true, false], name);
    assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['B', media], ['A', media]], name);
    // A mix that has gone altogether is noticed by a save as well.
    if (name === 'missing') {
      damage(h.data(), h.mixes()[0]);
      page.rename('C'); await page.save();
      assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['C', media], ['B', media]], name);
    }

    // With another mix in the previous generation both are offered: that one complete, the latest without its mix.
    h = await setup(t, { latest: bundle(named('B'), media), previous: bundle(named('A'), other) });
    damage(h.data(), session + '/' + h.record().latest.media, h.storage);
    before = h.freeze();
    await assert.rejects(fresh(), { code: 'review-required', message: /mix.*could not be read/i }, name);
    assert.deepEqual(await offered(), [null, ['A', other], ['B', null], null], name);
    assert.deepEqual(h.data(), before, name);

    // Only the previous generation lost its mix: the latest opens, and its next save works.
    h = await setup(t, { latest: bundle(named('B'), null), previous: bundle(named('A'), media) });
    damage(h.data(), h.mixes()[0], h.storage);
    const opened = await openPage(h.storage);
    assert.deepEqual([state(opened.snapshots.latest), state(opened.snapshots.previous)], [['B', null], null], name);
    assert.equal(opened.snapshots.damagedPrevious.project.name, 'A', name);
    await opened.save();
    assert.equal(opened.snapshots.damagedPrevious.project.name, 'A', 'an identical checkpoint replaces nothing');
    opened.rename('C'); await opened.save();
    assert.equal(opened.snapshots.damagedPrevious, undefined, name);
    assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['C', null], ['B', null]], name);
    assert.deepEqual(h.mixes(), [], name);

    // The latest project itself is damaged too: the message must not call it intact.
    h = await setup(t, { latest: bundle(named('B'), null), previous: bundle(named('A'), media) });
    h.record().latest.bytes = new ArrayBuffer(1);
    damage(h.data(), h.mixes()[0], h.storage);
    await assert.rejects(fresh(), { code: 'review-required', message: /saved project and.*previous.*previous project itself is intact/i }, name);
    assert.deepEqual(await offered(), [null, null, null, ['A', null]], name);
  }
  // Without an intact project there is nothing to offer, and a lost mix is still no reason to open a record for projects only.
  const h = await setup(t, { latest: bundle(named('B'), null), previous: bundle(named('A'), media) });
  h.data().delete(h.mixes()[0]);
  await assert.rejects(new BridgeProjectRecoveryStore(session).read(), { code: 'media-unsupported' });
  assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['B', null], null]);
  for (const item of [h.record().latest, h.record().previous]) item.bytes = new ArrayBuffer(1);
  await assert.rejects(fresh(), { code: 'invalid-record' });
  await assert.rejects(new BridgeCombinedStore(session).readPair(), { code: 'invalid-record' });
});

/** Run `action` with a Bridge controller, the files it downloads as `{name, blob}`, and what it needs of a page. */
async function withBridge(action) {
  const files = [], blobs = new Map(), { createObjectURL } = URL;
  const own = { document: Object.assign(new EventTarget(), { createElement: () => ({ click() { files.push({ name: this.download, blob: blobs.get(this.href) }); } }) }),
    navigator: { locks: queueLocks() } };
  const saved = Object.keys(own).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  for (const [name, value] of Object.entries(own)) Object.defineProperty(globalThis, name, { configurable: true, value });
  URL.createObjectURL = blob => { const url = createObjectURL.call(URL, blob); blobs.set(url, blob); return url; };
  const bridge = new BridgeController(session);
  try { await action(bridge, files); } finally {
    await bridge.close();
    await bridge._recoveryClose;
    URL.createObjectURL = createObjectURL;
    for (const [name, value] of saved) if (value) Object.defineProperty(globalThis, name, value); else delete globalThis[name];
  }
}

test('the Bridge offers the intact project of a lost mix for download, says so and stays closed', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('A'), media) });
  h.page.rename('B'); await h.page.save();
  h.data().delete(h.mixes()[0]);
  const before = h.freeze();
  await withBridge(async (bridge, files) => {
    assert.equal(await bridge.claim(), false);
    assert.deepEqual([bridge.writable, bridge.recoveryBlocked], [false, true]);
    assert.match(bridge.statusText, /unavailable: .*mix.*could not be read.*project.*intact.*Download it without the mix/i);
    for (const [which, name] of [['latest', 'B'], ['previous', 'A']]) {
      assert.equal(bridge.hasRecoveryBackup(which), true);
      await bridge.downloadRecoveryBackup(which);
      assert.match(bridge.statusText, new RegExp(`${which} project.*without its .*mix.*could not be read`, 'i'));
      assert.equal(files.at(-1).name, `daewaeb-recovery-${which}-without-mix.daewaeb-bridge`);
      assert.deepEqual(state(decodeBridgeBundle(await files.at(-1).blob.arrayBuffer())), [name, null]);
    }
    const again = bridge.claim(); // Asking again changes nothing either.
    assert.equal(bridge.recoveryBlocked, true, 'until the answer is known, the reason is not another page');
    assert.equal(await again, false);
    assert.deepEqual(h.data(), before);
  });
});

test('the Bridge opens when only the previous project lost its mix, says so before that project is replaced, and restores it once the mix can be read', async t => {
  const media = await bridgeMediaFixture();
  const start = async () => {
    const h = await setup(t, { latest: bundle(named('B'), null), previous: bundle(named('A'), media) }), key = h.mixes()[0];
    h.storage.onOperation = (name, asked) => { if (name === 'get' && asked === key) throw new DOMException('Not now.', 'NotReadableError'); };
    return h;
  };
  let h = await start(), before = h.freeze();
  await withBridge(async (bridge, files) => {
    assert.equal(await bridge.claim(), true);
    assert.match(bridge.statusText, /^Bridge ready, but .*failed to read the audio mix of the previous project "A".*next save replaces that project.*download it/i);
    assert.deepEqual([bridge.hasRecoveryBackup('latest'), bridge.hasRecoveryBackup('previous')], [false, true]);
    await bridge.downloadRecoveryBackup('previous');
    assert.equal(files.at(-1).name, 'daewaeb-recovery-previous-without-mix.daewaeb-bridge');
    assert.deepEqual(state(decodeBridgeBundle(await files.at(-1).blob.arrayBuffer())), ['A', null]);
    await assert.rejects(bridge.restore('previous'), /mix of the previous project could not be read.*nothing was restored.*Try again/i);
    assert.equal(bridge.project.name, 'B');
    assert.deepEqual(h.data(), before);
    h.storage.onOperation = null;
    await bridge.restore('previous');
    assert.deepEqual([bridge.project.name, bridge.hasAttachedMix, bridge.hasRecoveryBackup('previous')], ['A', true, false]);
    assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['A', media], ['B', null]]);
  });

  h = await start();
  await withBridge(async bridge => {
    assert.equal(await bridge.claim(), true);
    await bridge.checkpoint();
    assert.match(bridge.statusText, /next save replaces/, 'an identical checkpoint replaces nothing');
    await bridge.dispatch({ type: 'project.rename', name: 'C' });
    await bridge.checkpoint();
    assert.match(bridge.statusText, /^Saved\. The previous project "A".*has been replaced/);
    assert.equal(bridge.hasRecoveryBackup('previous'), false);
  });

  // The file of an open project goes away. The page still has the mix: restoring works and storage is whole again.
  h = await setup(t, { latest: bundle(named('B'), media), previous: bundle(named('A'), louder(media, 0.2)) });
  await withBridge(async bridge => {
    assert.equal(await bridge.claim(), true);
    for (const key of h.mixes()) h.data().set(key, new ArrayBuffer(3));
    await bridge.restore('previous');
    assert.equal(bridge.project.name, 'A');
    assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['A', louder(media, 0.2)], ['B', media]]);
    // The same when another page finds the damage and this one takes the session back.
    for (const key of h.mixes()) h.data().set(key, new ArrayBuffer(3));
    before = h.record().token;
    bridge.writable = false; bridge.host.close();
    await new Promise(resolve => { setTimeout(resolve, 20); }); // until its lock is free
    assert.equal(await bridge.claim(), true, bridge.statusText);
    await bridge._saveQueue;
    assert.equal(h.record().token, before);
    assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['A', louder(media, 0.2)], ['B', media]]);
  });
});

test('Restore previous that reads the lost mix again leaves a Bridge that still saves, whatever happened meanwhile', async t => {
  const media = await bridgeMediaFixture();
  const h = await setup(t, { latest: bundle(named('B'), null), previous: bundle(named('A'), media) }), key = h.mixes()[0];
  const unreadable = (name, asked) => { if (name === 'get' && asked === key) throw new DOMException('Not now.', 'NotReadableError'); };
  h.storage.onOperation = unreadable;
  await withBridge(async bridge => {
    assert.equal(await bridge.claim(), true);
    // An edit arrives, for example from a tool, while the mix is read.
    h.storage.onOperation = (name, asked) => {
      if (name !== 'get' || asked !== key) return;
      h.storage.onOperation = null;
      bridge.commitEdit(named('Edited meanwhile'));
    };
    await assert.rejects(bridge.restore('previous'), /changed/i);
    assert.equal(bridge.hasRecoveryBackup('previous'), false, 'the previous project is whole again');
    await bridge.checkpoint();
    assert.equal(bridge.dirty, false, bridge.statusText);
    assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['Edited meanwhile', null], ['B', null]]);
  });
});

test('a mix that can be read again before the next save does not stop that save', async t => {
  const media = await bridgeMediaFixture();
  const h = await setup(t, { latest: bundle(named('B'), null), previous: bundle(named('A'), media) }), key = h.mixes()[0];
  h.storage.onOperation = (name, asked) => { if (name === 'get' && asked === key) throw new DOMException('Not now.', 'NotReadableError'); };
  const page = await openPage(h.storage);
  h.storage.onOperation = null;
  assert.equal((await page.store.read()).previous.project.name, 'A');
  assert.equal(page.snapshots.damagedPrevious.project.name, 'A');
  // Only that project may come back: another one in its place is a change nobody has reviewed.
  const { previous } = h.record();
  h.record().previous = { ...previous, bytes: bundle(named('Unknown'), null) };
  page.rename('C');
  await assert.rejects(page.save(), { code: 'conflict' });
  h.record().previous = previous;
  await page.save();
  assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['C', null], ['B', null]]);
});

test('a save without space for a lost mix keeps the only copy of it, also when the project changed', async t => {
  const media = await bridgeMediaFixture(), other = louder(media, 0.2);
  const changes = [page => page.rename('C'), page => page.attach(other), page => page.attach(louder(media, 0.3))];
  // The lost mix stays in the record with the project that becomes the previous one, or it leaves the record.
  for (const [latest, previous] of [[media, null], [null, media]]) for (const change of changes) for (let failing = 0; ; failing++) {
    const h = await setup(t, { latest: bundle(named('B'), latest), previous: bundle(named('A'), previous) }), { page } = h;
    h.data().delete(h.mixes()[0]);
    assert.deepEqual(await generations(page.store), [['B', latest], ['A', previous]]);
    const before = h.freeze();
    change(page);
    let count = 0, failed = null;
    h.storage.onOperation = name => { if (count++ === failing) { failed = name; throw quota(); } };
    const result = await page.save().then(() => null, error => error);
    h.storage.onOperation = null;
    if (failed) {
      assert.equal(result.code, 'quota-exceeded', failed);
      assert.deepEqual([h.data(), page.store.needsRewrite], [before, true], failed);
      assert.deepEqual(await generations(page.store), [['B', latest], ['A', previous]], failed);
      await page.save();
    }
    assert.equal(page.store.needsRewrite, false);
    assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [state(page.snapshots.latest), ['B', latest]]);
    if (!failed) { assert.equal(result, null); break; }
  }
});

test('a save that finds the mix gone and cannot store it leaves a page that knows it has the only copy', async t => {
  const media = await bridgeMediaFixture();
  for (const change of [() => {}, page => page.rename('C')]) {
    const h = await setup(t, { latest: bundle(named('B'), media) }), { page } = h;
    h.data().delete(h.mixes()[0]);
    change(page);
    h.storage.failPut = quota();
    await assert.rejects(page.save(), { code: 'quota-exceeded' });
    h.storage.failPut = null;
    assert.equal(page.store.needsRewrite, true);
    await page.save();
    assert.equal(page.store.needsRewrite, false);
    assert.deepEqual(state((await fresh()).latest), state(page.snapshots.latest));
  }
});

test('a lost mix that leaves the record with this save is not written once more', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('B'), null), previous: bundle(named('A'), media) }), { page } = h;
  h.data().delete(h.mixes()[0]);
  assert.deepEqual(await generations(page.store), [['B', null], ['A', media]]);
  page.rename('C');
  assert.deepEqual((await page.watch(() => page.save())).filter(([name]) => name === 'put'), [['put', 'record']]);
  assert.deepEqual([h.mixes(), page.store.needsRewrite], [[], false]);
});

test('closing the store while a read is repeated leaves no connection open', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('B'), null), previous: bundle(named('A'), media) }), key = h.mixes()[0];
  const { connections } = h.storage.databases.get(BRIDGE_COMBINED_DB), others = connections.size, store = new BridgeWholeStateRecoveryStore(session);
  let closing;
  h.storage.onOperation = (name, asked) => {
    if (name !== 'get' || asked !== key) return;
    closing ??= store.close();
    throw new DOMException('Not now.', 'NotReadableError');
  };
  await assert.rejects(store.read());
  await closing;
  assert.equal(connections.size, others);
  // Nor does a read that was still waiting for its turn open it again.
  h.storage.onOperation = null;
  const reads = [store.read(), store.read()].map(read => read.catch(() => {}));
  await store.close();
  await Promise.all(reads);
  assert.equal(connections.size, others);
});

test('Restore previous with nothing to restore does not replace the previous project', async t => {
  const media = await bridgeMediaFixture(), other = louder(media, 0.2);
  const h = await setup(t, { latest: bundle(named('B'), media), previous: bundle(named('A'), other) }), gone = session + '/' + h.record().previous.media;
  h.storage.onOperation = (name, asked) => { if (name === 'get' && asked === gone) throw new DOMException('Not now.', 'NotReadableError'); };
  await withBridge(async bridge => {
    assert.equal(await bridge.claim(), true);
    h.data().delete(session + '/' + h.record().latest.media);
    const { token } = h.record();
    bridge.commitEdit(named('Unsaved'));
    clearTimeout(bridge.saveTimer);
    await assert.rejects(bridge.restore('previous'), /could not be read.*nothing was restored/i);
    assert.equal(h.record().token, token);
  });
});

test('a store that has not read the record keeps both generations when it saves the identical bundle', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('B'), media), previous: bundle(named('A'), media) });
  const before = h.freeze(), { token } = h.record();
  assert.equal(await new BridgeCombinedStore(session).save(bundle(named('B'), media), token), token);
  assert.equal((await new BridgeWholeStateRecoveryStore(session).saveIfCurrent({ project: named('B'), mediaBytes: media }, h.page.snapshots)).token, token);
  assert.deepEqual(h.data(), before);
  // Another project with the same mix uses the stored copy of it.
  await new BridgeCombinedStore(session).save(bundle(named('C'), media), token);
  assert.deepEqual(h.mixes(), [...before.keys()].filter(key => key !== session));
  assert.deepEqual(await generations(new BridgeWholeStateRecoveryStore(session)), [['C', media], ['B', media]]);
});

test('a store for projects only refuses a state with a mix every time', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('B'), null) }), before = h.freeze();
  const store = new BridgeWholeStateRecoveryStore(session, { projectOnly: true }), reviewed = await store.read();
  h.page.attach(media);
  for (const round of [1, 2, 3]) {
    await assert.rejects(store.saveIfCurrent(h.page.capture(), reviewed), { code: 'media-unsupported' }, `save ${round}`);
    assert.deepEqual(h.data(), before);
  }
});

test('a save uses the reviewed generations as they were when it was called', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('B'), media), previous: bundle(named('A'), media) }), { page } = h;
  const expected = page.snapshots;
  assert.equal(page.store.combined.keeps(expected.latest.mediaBytes), true);
  page.rename('C');
  const pending = page.save();
  expected.latest.project.name = 'Changed later'; expected.previous.project.name = 'Changed later too';
  await pending;
  assert.deepEqual([state(page.snapshots.latest), state(page.snapshots.previous)], [['C', media], ['B', media]]);
  assert.deepEqual(await fresh(), page.snapshots);
});

test('a save that runs out of space at any request changes nothing and can be repeated', async t => {
  const media = await bridgeMediaFixture(), other = louder(media, 0.2), third = louder(media, 0.3);
  const steps = [];
  for (let failing = 0; ; failing++) {
    const h = await setup(t, { latest: bundle(named('B'), media), previous: bundle(named('A'), other) }), { page } = h;
    page.attach(third);
    const before = h.freeze(), reviewed = page.snapshots;
    let count = 0, failed = null;
    h.storage.onOperation = (name, key) => { if (count++ === failing) { failed = `${name} ${key === session ? 'record' : key ? 'mix' : 'keys'}`; throw quota(); } };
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
  assert.deepEqual(steps, ['get record', 'getAllKeys keys', 'put mix', 'delete mix', 'put record']);
});

test('sessions never share or remove the mix of another one', async t => {
  const media = await bridgeMediaFixture(), h = await setup(t, { latest: bundle(named('Start'), media) }), { page } = h;
  const neighbour = new BridgeCombinedStore(session + '-2');
  await neighbour.initializePair(bundle(named('Next door'), media));
  assert.equal(h.mixes().length, 1);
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
