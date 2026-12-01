import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeRecoveryAuthority } from '../src/core/bridge-recovery-authority.js';
import { encodeBridgeBundle, decodeBridgeBundle } from '../src/core/bridge-bundle.js';
import { createProject, applyCommand } from '../src/core/project.js';

const first = createProject();
const second = applyCommand(first, {type:'project.rename',name:'Second project'});
const savedAt = '2026-11-29T00:00:00.000Z';
const pair = () => ({latest:{project:structuredClone(second),savedAt},previous:{project:structuredClone(first),savedAt}});
const empty = {token:null,bytes:null,bundle:null,recoveredPrevious:false};
const owner = () => {};
const token = 'a'.repeat(32);
function harness() {
  const authority = new BridgeRecoveryAuthority('migration-test');
  let legacy = pair(), combined = empty, writes = 0;
  authority.legacy.read = async () => structuredClone(legacy);
  authority.combined.read = async () => structuredClone(combined);
  authority.combined.initializePair = async (bytes,previous) => {
    writes++;
    assert.equal(combined.token,null);
    assert.deepEqual(decodeBridgeBundle(previous).project,first);
    combined = {token,bytes,bundle:decodeBridgeBundle(bytes),recoveredPrevious:false};
    return token;
  };
  return {authority,setLegacy:value=>{legacy=value;},setCombined:value=>{combined=value;},writes:()=>writes};
}

test('combined authority takes precedence including explicit absence of media and fallback', async () => {
  const h = harness();
  const bytes = encodeBridgeBundle(first,null);
  h.authority.legacy.read = async () => assert.fail('Legacy must not be consulted');
  for (const fallback of [false,true]) {
    h.setCombined({token,bytes,bundle:decodeBridgeBundle(bytes),recoveredPrevious:fallback});
    const result = await h.authority.inspect(owner);
    assert.equal(result.kind,'combined');
    assert.equal(result.requiresReview,fallback);
    assert.equal(result.bundle.mediaBytes,null);
    assert.deepEqual(result.bundle.project,first);
  }
});

test('combined storage error does not permit legacy fallback', async () => {
  const h = harness();
  h.authority.combined.read = async () => {throw new Error('corrupt combined');};
  h.authority.legacy.read = async () => assert.fail('Legacy must not be consulted');
  await assert.rejects(h.authority.inspect(owner),/corrupt combined/);
  assert.equal(h.writes(),0);
});

test('legacy and empty are distinct; previous-only legacy requires review', async () => {
  const h = harness();
  assert.equal((await h.authority.inspect(owner)).kind,'legacy');
  h.setLegacy({latest:null,previous:pair().previous});
  const fallback = await h.authority.inspect(owner);
  assert.equal(fallback.requiresReview,true);
  await assert.rejects(h.authority.migrate(fallback,owner),/valid latest/);
  h.setLegacy({latest:null,previous:null});
  assert.equal((await h.authority.inspect(owner)).kind,'empty');
  assert.equal(h.writes(),0);
});

test('explicit migration initializes both generations without staged media and never rewrites legacy', async () => {
  const h = harness();
  const reviewed = await h.authority.inspect(owner);
  const migrated = await h.authority.migrate(reviewed,owner);
  assert.equal(migrated.token,token);
  assert.deepEqual(migrated.bundle.project,second);
  assert.equal(migrated.bundle.mediaBytes,null);
  assert.deepEqual(await h.authority.legacy.read(),pair());
  await assert.rejects(h.authority.migrate(reviewed,owner),/changed/);
  assert.equal(h.writes(),1);
});

test('changed legacy review or lost ownership during asynchronous read prevents initialization', async () => {
  const h = harness();
  const reviewed = await h.authority.inspect(owner);
  h.setLegacy({latest:pair().previous,previous:null});
  await assert.rejects(h.authority.migrate(reviewed,owner),/changed/);
  h.setLegacy(pair());
  let owns = true;
  const guard = () => { if (!owns) throw new Error('owner lost'); };
  h.authority.legacy.read = async () => { owns=false; return pair(); };
  await assert.rejects(h.authority.migrate(reviewed,guard),/owner lost/);
  assert.equal(h.writes(),0);
});

test('ownership guard is mandatory and no read starts when it fails', async () => {
  const h = harness();
  h.authority.combined.read = async () => assert.fail('No read without ownership');
  await assert.rejects(h.authority.inspect(),TypeError);
  await assert.rejects(h.authority.inspect(()=>{throw new Error('owner lost');}),/owner lost/);
});
