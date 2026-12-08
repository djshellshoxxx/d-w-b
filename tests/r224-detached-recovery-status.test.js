import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolController } from '../src/core/tool-controller.js';
import { SessionClient } from '../src/core/session.js';
import { applyCommand } from '../src/core/project.js';

async function setup(t, changed, autosave = true) {
  globalThis.document = new EventTarget();
  globalThis.location = {search:''};
  const original = SessionClient.prototype.connect;
  let remote;
  SessionClient.prototype.connect = async function () {
    this.mode = 'connected';
    this.dispatchEvent(new CustomEvent('snapshot', {detail: {project:remote, mediaAttached:false, revision:17}}));
  };
  const c = new ToolController('piano-roll');
  c.engine.setProject(c.project);
  await c.dispatch({type:'settings.set',values:{autosave}});
  await c.dispatch({type:'project.rename',name:'Local work'});
  clearTimeout(c.saveTimer); c.saveTimer=null;
  let writes=0;
  c.checkpoint = async () => {
    writes++;
    c.snapshots={latest:{project:structuredClone(c.project),savedAt:1},previous:null};
    c.recoveryBaselineKnown=true;
    c.dirty=false; c.saveStatus='Saved checkpoint';
  };
  remote = changed ? applyCommand(c.project,{type:'project.rename',name:'Bridge work'}) : structuredClone(c.project);
  t.after(async()=>{SessionClient.prototype.connect=original;await c.close();delete globalThis.document;delete globalThis.location;});
  await c.connect();
  assert.equal(writes,1);
  assert.equal(c.project.name,remote.name);
  const status=[];
  c.addEventListener('status',()=>{if(c.mode==='standalone')status.push({dirty:c.dirty,saveStatus:c.saveStatus,project:c.project.name});});
  await c.detach();
  return {c,status,writes:()=>writes};
}
// src/tools.js needsUnloadWarning checks standalone && dirty when no UI edits pending.
for(const autosave of [true,false]) test(`different detached copy is unsaved before status notification (autosave ${autosave})`,async t=>{
  const {c,status,writes}=await setup(t,true,autosave);
  assert.equal(c.project.name,'Bridge work');
  assert.equal(c.snapshots.latest.project.name,'Local work');
  assert.equal(c.dirty,true,'unload guard would otherwise omit warning');
  assert.match(c.saveStatus,/unsaved|not yet saved/i);
  assert.ok(status.length && status.every(s=>s.dirty && /unsaved|not yet saved/i.test(s.saveStatus)),JSON.stringify(status));
  assert.equal(writes(),1,'detach must not immediately overwrite previous local recovery');
  assert.equal(c.saveTimer,null,'detach must not enqueue automatic save');
});
test('identical detached copy retains acknowledged recovery status',async t=>{
  const {c,status,writes}=await setup(t,false);
  assert.equal(c.dirty,false);
  assert.equal(c.saveStatus,'Saved checkpoint');
  assert.ok(status.every(s=>!s.dirty));
  assert.equal(writes(),1);
});
