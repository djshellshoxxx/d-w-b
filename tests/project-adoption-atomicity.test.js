import test from 'node:test';
import assert from 'node:assert/strict';
import { ProjectController } from '../src/core/project-controller.js';
// Intended destination: tests/project-adoption-atomicity.test.js in full checkout.
// Exercise production controller with the audio engine's rejection boundary injected.
function harness() {
  globalThis.document = new EventTarget();
  const c = new ProjectController('test:adoption-atomicity');
  c.counts = {save:0, change:0, publish:0};
  c.fail = false;
  const engine = c.engine;
  engine.setProject(c.project);
  const originalSetProject = engine.setProject.bind(engine);
  engine.setProject = next => { if(c.fail) throw new Error('engine refused candidate'); originalSetProject(next); };
  c.queueSave = () => c.counts.save++;
  c.addEventListener('change',()=>c.counts.change++);
  c.host = {publish:()=>c.counts.publish++};
  return c;
}
function snapshot(c) {return structuredClone({project:c.project,engine:c.engine.project,history:c.history,future:c.future,revision:c.revision,dirty:c.dirty,counts:c.counts});}
const rename = (c,name)=>c.dispatch({type:'project.rename',name});
async function rejectedAndUnchanged(c,action) {
  const before=snapshot(c); c.fail=true;
  await assert.rejects(action(),/engine refused candidate/);
  assert.deepEqual(snapshot(c),before);
  c.fail=false;
}
test('failed edit preserves project, redo, revision and save state',async()=>{
  const c=harness();await rename(c,'first');await c.undo();
  await rejectedAndUnchanged(c,()=>rename(c,'failed'));
  await c.redo();assert.equal(c.project.name,'first');
});
test('failed undo preserves both stacks and active project',async()=>{
  const c=harness();await rename(c,'first');await rename(c,'second');
  await rejectedAndUnchanged(c,()=>c.undo());await c.undo();assert.equal(c.project.name,'first');
});
test('failed redo preserves both stacks and active project',async()=>{
  const c=harness();await rename(c,'first');await rename(c,'second');await c.undo();
  await rejectedAndUnchanged(c,()=>c.redo());await c.redo();assert.equal(c.project.name,'second');
});
test('failed edit at fifty-entry history limit cannot evict oldest undo',async()=>{
  const c=harness();for(let i=1;i<=50;i++)await rename(c,`edit ${i}`);
  const earliest=c.history[0].name;assert.equal(c.history.length,50);
  await rejectedAndUnchanged(c,()=>rename(c,'failed'));
  assert.equal(c.history[0].name,earliest);await rename(c,'success');assert.equal(c.history.length,50);
  assert.notEqual(c.history[0].name,earliest);
});
test('invalid direct commit does not consume redo or call engine stop',async()=>{
  const c=harness();await rename(c,'first');await c.undo();const before=snapshot(c);
  let stops=0;c.engine.stop=()=>stops++;
  assert.throws(()=>c.commitEdit({...c.project,transport:{...c.project.transport,bpm:0}},{stop:true}));
  assert.deepEqual(snapshot(c),before);assert.equal(stops,0);
});
test('successful edit, undo, redo and no-op preserve original behavior',async()=>{
  const c=harness(),original=structuredClone(c.project);
  await rename(c,'first');await c.undo();assert.deepEqual(c.project,original);await c.redo();
  assert.equal(c.project.name,'first');assert.equal(c.revision,3);
  assert.deepEqual(c.counts,{save:3,change:3,publish:3});const before=snapshot(c);
  await rename(c,'first');assert.deepEqual(snapshot(c),before);
});
