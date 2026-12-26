import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeController } from '../src/core/bridge-controller.js';
import { SessionHost } from '../src/core/session.js';
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(t) {
  const documentBefore = globalThis.document;
  globalThis.document = new EventTarget();
  const bridge = new BridgeController(`migration-${crypto.randomUUID()}`);
  const host = new SessionHost({getSnapshot: () => ({})});
  host.active = true;
  let releases = 0;
  host.release = () => { releases++; };
  host.publish = () => {};
  bridge.host = host;
  bridge.writable = true;
  bridge.recoveryBaselineKnown = true;
  bridge.snapshots = {latest: {project: structuredClone(bridge.project)}, previous: null};
  const before = structuredClone(bridge.snapshots);
  let resolve, reject;
  const retiring = new Promise((a,b) => {resolve=a; reject=b;});
  t.after(async () => {
    resolve(); await bridge.close().catch(() => {}); await tick(); host.close();
    if (documentBefore === undefined) delete globalThis.document;
    else globalThis.document = documentBefore;
  });
  return {bridge, host, before, resolve, reject, retiring, releases: () => releases};
}
function injectVoiceFailure(h) {
  h.bridge.engine.context = {state:'running', currentTime:0, close:()=>h.retiring};
  h.bridge.engine._voices.add({start:0,end:1,cancel(){throw new Error('injected cancellation failure');}});
}
test('migration cancellation failure keeps ownership until existing retirement settles', async t => {
  const h = setup(t); injectVoiceFailure(h);
  await assert.rejects(h.bridge.migrateRecovery(h.before), /injected cancellation failure/);
  await tick();
  assert.equal(h.host.active,false);
  assert.equal(h.releases(),0);
  assert.equal(h.bridge.bridgeClosed,true);
  assert.equal(await h.bridge.claim(),false);
  assert.deepEqual(h.bridge.snapshots,h.before);
  h.resolve(); await h.bridge.close(); await tick();
  assert.equal(h.releases(),1);
});
test('migration retains ownership when audio retirement rejects', async t => {
  const h = setup(t); injectVoiceFailure(h);
  await assert.rejects(h.bridge.migrateRecovery(h.before), /injected cancellation failure/);
  h.reject(new Error('injected context closure failure'));
  await assert.rejects(h.bridge.close(), /injected context closure failure/); await tick();
  assert.equal(h.releases(),0);
  assert.equal(h.host.active,false);
  assert.match(h.bridge.statusText,/Close this Bridge page/);
});
test('second stop failure fences host and preserves original migration error', async t => {
  const h = setup(t);
  h.host.publish = () => {throw new Error('original publication failure');};
  let calls=0;
  h.bridge.engine.stop = () => { if (++calls === 2) throw new Error('secondary cancellation failure'); };
  await assert.rejects(h.bridge.migrateRecovery(h.before), /original publication failure/);
  await h.bridge.close(); await tick();
  assert.equal(h.host.active,false);
  assert.equal(h.releases(),1);
  assert.equal(h.bridge.bridgeClosed,true);
});
test('non-audio migration failure preserves normal reclaim policy', async t => {
  const h = setup(t);
  h.host.publish = () => {throw new Error('publication failure');};
  await assert.rejects(h.bridge.migrateRecovery(h.before), /publication failure/); await tick();
  assert.equal(h.host.active,false);
  assert.equal(h.releases(),1);
  assert.equal(h.bridge.bridgeClosed,false);
  assert.match(h.bridge.statusText,/Claim control/);
  assert.deepEqual(h.bridge.snapshots,h.before);
});
