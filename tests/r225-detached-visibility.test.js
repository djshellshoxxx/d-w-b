import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolController } from '../src/core/tool-controller.js';
import { SessionClient } from '../src/core/session.js';
import { SnapshotStore } from '../src/core/persistence.js';
import { applyCommand } from '../src/core/project.js';

// Deliberately synthetic transaction boundary: actual SnapshotStore validation,
// comparison and rotation run unchanged. Not native IndexedDB qualification.
function transactionFixture() {
  const records = new Map();
  let failNext = false, writes = 0;
  const db = { transaction(_name, mode) {
    let aborted = false, staged = null;
    const tx = { abort() { aborted = true; queueMicrotask(() => tx.onabort()); },
      objectStore() { return {
        get(key) {
          const req = {};
          queueMicrotask(() => {
            if (aborted) return;
            req.result = structuredClone(records.get(key));
            req.onsuccess();
            if (aborted) return;
            if (staged && failNext) {
              failNext = false;
              tx.error = new DOMException('fixture quota','QuotaExceededError');
              tx.abort(); return;
            }
            if (staged) { records.set(staged.key, staged.value); writes++; }
            tx.oncomplete();
          });
          return req;
        },
        put(value,key) { assert.equal(mode,'readwrite'); staged = {key,value:structuredClone(value)}; }
      }; }
    };
    return tx;
  }};
  return { db, fail:()=>{failNext=true;}, writes:()=>writes };
}
const rename = name => ({type:'project.rename',name});
async function setup(t) {
  globalThis.document = new EventTarget();
  globalThis.document.hidden = true;
  globalThis.location = {search:''};
  const fixture = transactionFixture();
  const original = SessionClient.prototype.connect;
  let remote;
  SessionClient.prototype.connect = async function() {
    this.mode = 'connected';
    this.dispatchEvent(new CustomEvent('snapshot',{detail:{project:remote,mediaAttached:false,revision:17}}));
  };
  const c = new ToolController('piano-roll');
  c.store.database = async()=>fixture.db;
  t.after(async()=>{SessionClient.prototype.connect=original;await c.close();delete globalThis.document;delete globalThis.location;});
  await c.init();
  await c.dispatch(rename('Standalone A'));
  remote = applyCommand(c.project,rename('Bridge B'));
  await c.connect();
  await c.detach();
  const visibility = async()=>{
    document.dispatchEvent(new Event('visibilitychange'));
    await c._saveQueue;
  };
  return {c,fixture,visibility};
}
test('untouched detached B is dirty but visibility does not replace pre-attach A',async t=>{
  const {c,fixture,visibility}=await setup(t);
  assert.equal(fixture.writes(),1);
  const before=await c.store.read();
  assert.equal(before.latest.project.name,'Standalone A');
  assert.equal(c.dirty,true,'detached B must warn before unload');
  assert.match(c.saveStatus,/unsaved/i);
  await visibility();
  await visibility();
  assert.deepEqual(await c.store.read(),before);
  assert.equal(c.dirty,true);
  assert.equal(fixture.writes(),1);
  await c.dispatch(rename('Bridge B')); // validated no-op is not an edit
  await visibility();
  assert.deepEqual(await c.store.read(),before);
});
test('first real edit resumes visibility autosave and retains A as previous',async t=>{
  const {c,fixture,visibility}=await setup(t);
  const before=await c.store.read();
  await visibility();
  await c.dispatch(rename('Bridge B edited'));
  await visibility();
  const saved=await c.store.read();
  assert.equal(saved.latest.project.name,'Bridge B edited');
  assert.deepEqual(saved.previous,before.latest);
  assert.equal(c.dirty,false);
  await c.checkpoint();
  assert.deepEqual(await c.store.read(),saved);
  assert.equal(fixture.writes(),2);
});
test('failed visibility save after real edit preserves A and dirty B for retry',async t=>{
  const {c,fixture,visibility}=await setup(t);
  const before=await c.store.read();
  await visibility();
  await c.dispatch(rename('Bridge B edited'));
  fixture.fail();
  await assert.rejects(visibility(),e=>e.code==='quota-exceeded');
  assert.deepEqual(await c.store.read(),before);
  assert.equal(c.dirty,true);
  assert.equal(c.project.name,'Bridge B edited');
  await visibility();
  assert.equal((await c.store.read()).previous.project.name,'Standalone A');
});
test('external checkpoint after detach rejects stale autosave without modifying external pair',async t=>{
  const {c,fixture,visibility}=await setup(t);
  const other=new SnapshotStore(c.store.key);
  other.database=async()=>fixture.db;
  const first=await other.read();
  const external=await other.saveIfCurrent(applyCommand(first.latest.project,rename('Other tab C')),first);
  await visibility();
  assert.deepEqual(await other.read(),external);
  await c.dispatch(rename('Bridge B edited'));
  await assert.rejects(visibility(),e=>e.code==='conflict');
  assert.deepEqual(await other.read(),external);
  assert.equal(c.dirty,true);
  assert.equal(c.project.name,'Bridge B edited');
});
test('explicit checkpoint of detached copy rotates only once; subsequent distinct edit obeys two-version retention',async t=>{
  const {c,visibility}=await setup(t);
  await visibility();
  assert.equal((await c.store.read()).latest.project.name,'Standalone A');
  await c.checkpoint();
  const first=await c.store.read();
  assert.equal(first.latest.project.name,'Bridge B');
  assert.equal(first.previous.project.name,'Standalone A');
  await c.checkpoint();
  assert.deepEqual(await c.store.read(),first);
  await c.dispatch(rename('Bridge B edited'));
  await visibility();
  const saved=await c.store.read();
  assert.equal(saved.latest.project.name,'Bridge B edited');
  assert.equal(saved.previous.project.name,'Bridge B');
});
