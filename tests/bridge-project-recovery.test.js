import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeProjectRecoveryStore, BridgeWholeStateRecoveryStore } from '../src/core/bridge-project-recovery.js';
import { createProject } from '../src/core/project.js';
import { decodeBridgeBundle, encodeBridgeBundle } from '../src/core/bridge-bundle.js';
import { createCombinedSnapshot } from '../src/core/bridge-combined-store.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';

const a = createProject(), b = {...a,name:'Second project'}, c = {...a,name:'Third project'};
const token = 'a'.repeat(32), next = 'b'.repeat(32), session = 'live-recovery-test';
const store = () => new BridgeProjectRecoveryStore(session);
const raw = project => createCombinedSnapshot(session, encodeBridgeBundle(project,null));
test('combined project-only recovery projects both generations without fabricated times', async () => {
  const recovery = store();
  const pair = recovery.combined.inspect({token,latest:raw(b),previous:raw(a)});
  recovery.combined.readPair = async () => pair;
  assert.deepEqual(await recovery.read(), {token,latest:{project:b,savedAt:null},previous:{project:a,savedAt:null}});
});
test('combined project-only inspection blocks fallback and media in either generation', async () => {
  const recovery = store();
  const media = createCombinedSnapshot(session, encodeBridgeBundle(a,await bridgeMediaFixture()));
  assert.throws(() => recovery.combined.inspect({token,latest:media,previous:raw(b)}), /contains audio media/);
  assert.throws(() => recovery.combined.inspect({token,latest:raw(b),previous:media}), /contains audio media/);
  assert.throws(() => recovery.combined.inspect({token,latest:{...raw(b),bytes:new ArrayBuffer(1)},previous:raw(a)}), /explicit review/);
});
test('combined adapter uses the reviewed token and preserves the committed generation on no-op', async () => {
  const recovery = store();
  const expected = {token,latest:{project:b,savedAt:null},previous:{project:a,savedAt:null}};
  recovery.combined.save = async (bytes, supplied) => {
    assert.equal(supplied,token);
    const project = decodeBridgeBundle(bytes).project;
    return project.name===b.name ? token : next;
  };
  const unchanged = await recovery.saveIfCurrent(b,expected);
  assert.deepEqual(unchanged,expected);
  assert.notEqual(unchanged,expected);
  assert.notEqual(unchanged.previous,expected.previous);
  assert.deepEqual(await recovery.saveIfCurrent(c,expected),{token:next,latest:{project:c,savedAt:null},previous:expected.latest});
  await assert.rejects(recovery.saveIfCurrent(c,{token:null,latest:null,previous:null}),/explicitly initialized/);
  recovery.combined.save = async () => { throw new Error('CAS conflict'); };
  await assert.rejects(recovery.saveIfCurrent(c,expected),/CAS conflict/);
  assert.equal(expected.token,token);
});
test('project-only store compares exact bytes and never treats a changed bundle as identical', () => {
  const recovery = store();
  assert.equal(recovery.combined.sameSnapshot(raw(a),raw(a)),true);
  assert.equal(recovery.combined.sameSnapshot(raw(a),raw(b)),false);
});


test('whole-state recovery retains exact media in both generations and blocks fallback', async () => {
  const recovery = new BridgeWholeStateRecoveryStore(session);
  const media = await bridgeMediaFixture();
  const attached = createCombinedSnapshot(session, encodeBridgeBundle(a, media));
  const pair = recovery.combined.inspect({token,latest:raw(b),previous:attached});
  recovery.combined.readPair = async () => pair;
  assert.deepEqual(await recovery.read(), {token,latest:{project:b,mediaBytes:null,savedAt:null},
    previous:{project:a,mediaBytes:media,savedAt:null}});
  assert.throws(() => recovery.combined.inspect({token,latest:{...raw(b),bytes:new ArrayBuffer(1)},previous:attached}), error => error.code === 'review-required');
  assert.throws(() => recovery.combined.inspect({token,latest:{...raw(b),bytes:new ArrayBuffer(1)},previous:null}), error => error.code === 'invalid-record');
});

test('whole-state CAS snapshots media and reviewed prior before await; no-op preserves prior', async () => {
  const recovery = new BridgeWholeStateRecoveryStore(session);
  const original = await bridgeMediaFixture();
  const media = original.slice(0);
  const expected = {token,latest:{project:structuredClone(b),mediaBytes:original.slice(0),savedAt:null},
    previous:{project:structuredClone(a),mediaBytes:null,savedAt:null}};
  const incoming = {project:structuredClone(c),mediaBytes:media};
  let finish;
  recovery.combined.save = (bytes,supplied) => {
    assert.equal(supplied,token);
    assert.deepEqual(decodeBridgeBundle(bytes).mediaBytes,original);
    return new Promise(resolve => { finish = resolve; });
  };
  const pending = recovery.saveIfCurrent(incoming,expected);
  incoming.project.name = 'Late edit';
  new Uint8Array(media).fill(0);
  expected.latest.project.name = 'Late baseline edit';
  new Uint8Array(expected.latest.mediaBytes).fill(0);
  finish(next);
  assert.deepEqual(await pending,{token:next,latest:{project:c,mediaBytes:original,savedAt:null},
    previous:{project:b,mediaBytes:original,savedAt:null}});

  const baseline = {token,latest:{project:b,mediaBytes:null,savedAt:null},
    previous:{project:a,mediaBytes:original,savedAt:null}};
  recovery.combined.save = async (bytes,supplied) => {
    assert.equal(supplied,token);
    assert.equal(decodeBridgeBundle(bytes).mediaBytes,null);
    return token;
  };
  assert.deepEqual(await recovery.saveIfCurrent({project:b,mediaBytes:null},baseline),baseline);
  await assert.rejects(recovery.saveIfCurrent({project:b},baseline),/explicit media bytes/);
  await assert.rejects(recovery.saveIfCurrent({project:b,mediaBytes:null},{token,latest:{project:b,savedAt:null},previous:null}),/initialized and reviewed/);
  await assert.rejects(recovery.saveIfCurrent({project:b,mediaBytes:null},{token:null,latest:null,previous:null}),/initialized and reviewed/);
  recovery.combined.save = async () => { throw new Error('CAS conflict'); };
  await assert.rejects(recovery.saveIfCurrent({project:c,mediaBytes:null},baseline),/CAS conflict/);
  assert.equal(baseline.token,token);
  assert.deepEqual(baseline.previous.mediaBytes,original);
});


test('whole-state CAS rejects same-token changes to either reviewed generation', async () => {
  const recovery = new BridgeWholeStateRecoveryStore(session);
  const media = await bridgeMediaFixture();
  const prior = createCombinedSnapshot(session, encodeBridgeBundle(a, media));
  const record = {token,latest:raw(b),previous:prior};
  const baseline = {token,latest:{project:b,mediaBytes:null,savedAt:null},
    previous:{project:a,mediaBytes:media,savedAt:null}};
  let current = record;
  recovery.combined.save = async (bytes, supplied, assertReviewed) => {
    assert.equal(supplied, token);
    assertReviewed(recovery.combined.inspect(current));
    return decodeBridgeBundle(bytes).project.name === b.name ? token : next;
  };
  assert.deepEqual(await recovery.saveIfCurrent({project:b,mediaBytes:null}, baseline), baseline);
  current = {...record,previous:{...prior,bytes:new ArrayBuffer(1)}};
  await assert.rejects(recovery.saveIfCurrent({project:b,mediaBytes:null}, baseline), error => error.code === 'conflict');
  await assert.rejects(recovery.saveIfCurrent({project:c,mediaBytes:null}, baseline), error => error.code === 'conflict');
  current = {...record,latest:raw(c)};
  await assert.rejects(recovery.saveIfCurrent({project:b,mediaBytes:null}, baseline), error => error.code === 'conflict');
  current = record;
  assert.deepEqual(await recovery.saveIfCurrent({project:c,mediaBytes:null}, baseline),
    {token:next,latest:{project:c,mediaBytes:null,savedAt:null},previous:baseline.latest});
});

test('live project-only CAS rejects same-token changes and snapshots reviewed input before await', async () => {
  const recovery = store();
  const record = {token,latest:raw(b),previous:raw(a)};
  const expected = {token,latest:{project:structuredClone(b),savedAt:null},
    previous:{project:structuredClone(a),savedAt:null}};
  let current = record;
  recovery.combined.save = async (bytes, supplied, assertReviewed) => {
    assert.equal(supplied, token);
    assertReviewed(recovery.combined.inspect(current));
    return decodeBridgeBundle(bytes).project.name === b.name ? token : next;
  };
  assert.deepEqual(await recovery.saveIfCurrent(b,expected),expected);
  current = {...record,previous:{...raw(a),bytes:new ArrayBuffer(1)}};
  await assert.rejects(recovery.saveIfCurrent(b,expected), error => error.code === 'conflict');
  await assert.rejects(recovery.saveIfCurrent(c,expected), error => error.code === 'conflict');
  current = {...record,latest:raw(c)};
  await assert.rejects(recovery.saveIfCurrent(b,expected), error => error.code === 'conflict');
  current = record;
  let finish;
  recovery.combined.save = async (bytes,supplied,assertReviewed) => {
    await new Promise(resolve => { finish = resolve; });
    assert.equal(supplied,token);
    assertReviewed(recovery.combined.inspect(current));
    assert.deepEqual(decodeBridgeBundle(bytes).project,c);
    return next;
  };
  const incoming = structuredClone(c);
  const pending = recovery.saveIfCurrent(incoming,expected);
  incoming.name = 'Late input change';
  expected.latest.project.name = 'Late review change';
  expected.previous.project.name = 'Late prior change';
  finish();
  assert.deepEqual(await pending,{token:next,latest:{project:c,savedAt:null},previous:{project:b,savedAt:null}});
});


test('whole-state contract with live project-only policy still blocks media and fallback', async () => {
  const recovery = new BridgeWholeStateRecoveryStore(session,{projectOnly:true});
  const media = await bridgeMediaFixture();
  const attached = createCombinedSnapshot(session,encodeBridgeBundle(a,media));
  const record = {token,latest:raw(b),previous:raw(a)};
  recovery.combined.readPair = async () => recovery.combined.inspect(record);
  const reviewed = await recovery.read();
  assert.deepEqual(reviewed,{token,latest:{project:b,mediaBytes:null,savedAt:null},
    previous:{project:a,mediaBytes:null,savedAt:null}});
  assert.throws(() => recovery.combined.inspect({...record,latest:attached}),error=>error.code==='media-unsupported');
  assert.throws(() => recovery.combined.inspect({...record,previous:attached}),error=>error.code==='media-unsupported');
  assert.throws(() => recovery.combined.inspect({...record,latest:{...raw(b),bytes:new ArrayBuffer(1)}}),error=>error.code==='review-required');
  assert.throws(() => recovery.combined.snapshot(encodeBridgeBundle(c,media)),error=>error.code==='media-unsupported');
});
