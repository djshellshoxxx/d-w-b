import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeProjectRecoveryStore } from '../src/core/bridge-project-recovery.js';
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
  assert.equal(await recovery.saveIfCurrent(b,expected),expected);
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
