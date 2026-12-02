import test from 'node:test';
import assert from 'node:assert/strict';
import { ProjectController } from '../src/core/project-controller.js';

// Exercise the actual controller dispatch/undo/redo logic without a browser or
// IndexedDB. The production constructor only needs a document event target here.
function controllerForTest() {
  const previous = globalThis.document;
  globalThis.document = new EventTarget();
  const controller = new ProjectController('test:history');
  let saves = 0, changes = 0, publications = 0;
  controller.queueSave = () => { saves++; };
  controller.addEventListener('change', () => { changes++; });
  controller.host = { publish() { publications++; } };
  return { controller, counts: () => ({ saves, changes, publications }), close() {
    controller.close();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  } };
}

test('validated no-op edits preserve revision, history, redo and save state', async () => {
  const harness = controllerForTest();
  const { controller, counts } = harness;
  try {
    const original = structuredClone(controller.project);
    await controller.dispatch({ type: 'project.rename', name: original.name });
    assert.equal(controller.revision, 0);
    assert.equal(controller.dirty, false);
    assert.equal(controller.history.length, 0);
    assert.deepEqual(counts(), { saves: 0, changes: 0, publications: 0 });
    await controller.dispatch({ type: 'project.rename', name: 'Edited project' });
    assert.equal(controller.revision, 1);
    await controller.undo();
    assert.deepEqual(controller.project, original);
    const before = counts();
    const revision = controller.revision;
    await controller.dispatch({ type: 'project.rename', name: ` ${original.name} ` });
    assert.equal(controller.revision, revision);
    assert.equal(controller.history.length, 0);
    assert.equal(controller.future.length, 1);
    assert.deepEqual(counts(), before);
    await controller.redo();
    assert.equal(controller.project.name, 'Edited project');
    assert.equal(controller.future.length, 0);
  } finally { harness.close(); }
});

test('no-op detection does not bypass command validation or write permissions', async () => {
  const harness = controllerForTest();
  const { controller } = harness;
  try {
    await assert.rejects(controller.dispatch({ type: 'project.rename', name: controller.project.name, extra: true }));
    controller.writable = false;
    await assert.rejects(controller.dispatch({ type: 'project.rename', name: controller.project.name }), /viewer/);
    assert.equal(controller.revision, 0);
    assert.equal(controller.history.length, 0);
  } finally { harness.close(); }
});

test('project replacement shares the same fifty-entry undo limit as ordinary edits', async () => {
  const harness = controllerForTest();
  const { controller } = harness;
  try {
    // Isolate the history policy from browser persistence, which has its own suite.
    controller.checkpoint = async () => {};
    for (let i = 1; i <= 55; i++) {
      const replacement = { ...structuredClone(controller.project), name: `Replacement ${i}` };
      await controller.replaceProject(replacement, 'Loaded');
    }
    assert.equal(controller.history.length, 50);
    for (let i = 0; i < 50; i++) await controller.undo();
    assert.equal(controller.project.name, 'Replacement 5');
    await controller.undo();
    assert.equal(controller.project.name, 'Replacement 5');
    assert.equal(controller.future.length, 50);
  } finally { harness.close(); }
});

test('portable project opens when recovery storage is unavailable and current project is clean', async () => {
  const harness = controllerForTest();
  const { controller } = harness;
  try {
    controller.checkpoint = async () => { throw new Error('storage denied'); };
    const original = structuredClone(controller.project);
    const replacement = { ...original, name: 'Portable backup' };
    await controller.replaceProject(replacement, 'Project loaded.');
    assert.equal(controller.project.name, 'Portable backup');
    assert.equal(controller.dirty, true);
    assert.match(controller.statusText, /Project loaded.*recovery.*unavailable/i);
    await controller.undo();
    assert.deepEqual(controller.project, original);
  } finally { harness.close(); }
});

test('replacement preserves dirty work if the preceding recovery checkpoint fails', async () => {
  const harness = controllerForTest();
  const { controller } = harness;
  try {
    await controller.dispatch({ type: 'project.rename', name: 'Unsaved edits' });
    const before = structuredClone(controller.project);
    controller.checkpoint = async () => { throw new Error('storage denied'); };
    await assert.rejects(controller.replaceProject({ ...before, name: 'Other project' }, 'Loaded'), /storage denied/);
    assert.deepEqual(controller.project, before);
    assert.equal(controller.dirty, true);
  } finally { harness.close(); }
});

test('replacement reports the adopted project when its final checkpoint fails', async () => {
  const harness = controllerForTest();
  const { controller } = harness;
  try {
    let writes = 0;
    controller.checkpoint = async () => { if (++writes === 2) throw new Error('quota exceeded'); };
    await controller.replaceProject({ ...controller.project, name: 'Loaded project' }, 'Loaded.');
    assert.equal(controller.project.name, 'Loaded project');
    assert.equal(controller.dirty, true);
    assert.match(controller.statusText, /Loaded.*recovery.*quota exceeded/i);
  } finally { harness.close(); }
});

test('replacement does not overwrite a concurrent edit during the preceding checkpoint', async () => {
  const harness = controllerForTest();
  const { controller } = harness;
  try {
    let release;
    let calls = 0;
    controller.checkpoint = () => ++calls === 1 ? new Promise(resolve => { release = resolve; }) : Promise.resolve();
    const replacement = controller.replaceProject({ ...controller.project, name: 'Other project' }, 'Loaded.');
    await controller.dispatch({ type: 'project.rename', name: 'New concurrent edit' });
    release();
    await assert.rejects(replacement, /changed.*try again/i);
    assert.equal(controller.project.name, 'New concurrent edit');
    assert.equal(controller.dirty, true);
  } finally { harness.close(); }
});

test('replacement rechecks write permission after asynchronous checkpoint', async () => {
  const harness = controllerForTest();
  const { controller } = harness;
  try {
    const original = structuredClone(controller.project);
    controller.checkpoint = async () => { controller.writable = false; };
    await assert.rejects(controller.replaceProject({ ...original, name: 'Other project' }, 'Loaded.'), /viewer/);
    assert.deepEqual(controller.project, original);
    assert.equal(controller.history.length, 0);
  } finally { harness.close(); }
});

test('a successful final checkpoint does not conceal an earlier backup failure', async () => {
  const harness = controllerForTest();
  const { controller } = harness;
  try {
    let calls = 0;
    controller.checkpoint = async () => {
      if (++calls === 1) throw new Error('storage temporarily denied');
      controller.dirty = false;
    };
    await controller.replaceProject({ ...controller.project, name: 'Other project' }, 'Loaded.');
    assert.equal(controller.dirty, false);
    assert.match(controller.statusText, /Previous recovery checkpoint unavailable/);
    assert.equal(controller.history.length, 1);
  } finally { harness.close(); }
});

// A store adapter is used here to prove the controller's conflict and queue
// behavior; native IndexedDB atomicity is covered in the browser journey.
test('standalone checkpoint preserves local edits and original baseline on conflict', async () => {
  const h = controllerForTest();
  const {controller} = h;
  try {
    controller.guardRecovery = true;
    const baseline = {latest:null, previous:null};
    controller.store.read = async () => baseline;
    await controller.init();
    let calls = 0;
    controller.store.saveIfCurrent = async (project, expected) => {
      calls++;
      assert.deepEqual(expected, baseline);
      assert.equal(project.name, 'Local edit');
      throw new Error('Another page changed local recovery');
    };
    await controller.dispatch({type:'project.rename', name:'Local edit'});
    await assert.rejects(controller.checkpoint(), /Another page/);
    await assert.rejects(controller.checkpoint(), /Another page/);
    assert.equal(calls, 2);
    assert.equal(controller.project.name, 'Local edit');
    assert.deepEqual(controller.snapshots, baseline);
    assert.equal(controller.dirty, true);
    assert.equal(controller.saveStatus, 'Save failed');
  } finally { h.close(); }
});

test('serialized standalone saves use the previous committed pair, not a later read', async () => {
  const h = controllerForTest();
  const {controller} = h;
  try {
    controller.guardRecovery = true;
    const initial = {latest:null,previous:null};
    let reads = 0;
    controller.store.read = async () => { reads++; return initial; };
    await controller.init();
    const committed = [];
    controller.store.saveIfCurrent = async (project, expected) => {
      assert.deepEqual(expected, committed.at(-1) || initial);
      const next = {latest:{project, savedAt:'2026-11-29T00:00:00.000Z'}, previous:expected.latest};
      committed.push(next);
      return next;
    };
    await controller.dispatch({type:'project.rename',name:'First'});
    const a = controller.checkpoint();
    await controller.dispatch({type:'project.rename',name:'Second'});
    const b = controller.checkpoint();
    await Promise.all([a,b]);
    assert.equal(reads, 1);
    assert.equal(committed[0].latest.project.name, 'First');
    assert.equal(committed[1].latest.project.name, 'Second');
    assert.equal(controller.dirty, false);
  } finally { h.close(); }
});

test('unknown standalone recovery baseline does not permit a blind overwrite', async () => {
  const h = controllerForTest();
  const {controller} = h;
  try {
    controller.guardRecovery = true;
    controller.store.read = async () => { throw new Error('storage denied'); };
    await controller.init();
    controller.store.saveIfCurrent = async () => assert.fail('Unknown baseline must not write');
    await controller.dispatch({type:'project.rename',name:'Local edit'});
    await assert.rejects(controller.checkpoint(), /not read safely/);
    assert.equal(controller.dirty, true);
    assert.equal(controller.project.name, 'Local edit');
  } finally { h.close(); }
});


// Delay the input boundary itself rather than the later backup checkpoint.
for (const operation of ['load', 'restore']) {
  test('stale ' + operation + ' read cannot replace a newer edit', async () => {
    const h = controllerForTest();
    const {controller} = h;
    try {
      const incoming = {...structuredClone(controller.project), name:'Older input'};
      let release, writes = 0;
      const delayed = new Promise(resolve => { release = resolve; });
      controller.checkpoint = async () => { writes++; };
      controller.store.read = () => delayed;
      const pending = operation === 'load'
        ? controller.load({size:JSON.stringify(incoming).length,text:() => delayed})
        : controller.restore();
      const rejected = assert.rejects(pending, /changed.*try again/i);
      await controller.dispatch({type:'project.rename',name:'Newer edit'});
      const before = structuredClone(controller.project);
      const revision = controller.revision;
      const history = structuredClone(controller.history);
      release(operation === 'load' ? JSON.stringify(incoming) : {previous:{project:incoming}});
      await rejected;
      assert.deepEqual(controller.project,before);
      assert.equal(controller.revision,revision);
      assert.deepEqual(controller.history,history);
      assert.equal(controller.dirty,true);
      assert.equal(writes,0);
    } finally { h.close(); }
  });
}

test('closed controller cannot adopt a pending project file', async () => {
  const h = controllerForTest();
  const {controller} = h;
  try {
    const original = structuredClone(controller.project);
    let release;
    const delayed = new Promise(resolve => { release = resolve; });
    controller.checkpoint = async () => assert.fail('Closed controller must not write');
    const pending = controller.load({size:100,text:() => delayed});
    const rejected = assert.rejects(pending,/viewer/);
    controller.close();
    release(JSON.stringify({...original,name:'Late project'}));
    await rejected;
    assert.deepEqual(controller.project,original);
    assert.equal(controller.revision,0);
  } finally { h.close(); }
});

test('unchanged project context permits file load and recovery restore', async () => {
  const h = controllerForTest();
  const {controller} = h;
  try {
    let writes = 0;
    controller.checkpoint = async () => { writes++; };
    const original = structuredClone(controller.project);
    const file = new Blob([JSON.stringify({...original,name:'Portable project'})]);
    await controller.load(file);
    assert.equal(controller.project.name,'Portable project');
    controller.store.read = async () => ({previous:{project:original}});
    await controller.restore();
    assert.deepEqual(controller.project,original);
    assert.equal(controller.history.length,2);
    assert.equal(writes,4);
  } finally { h.close(); }
});

test('replacement guard rejects same revision after owner or engine identity changes', async () => {
  const h = controllerForTest();
  const {controller} = h;
  try {
    const assertCurrent = controller.captureReplacementGuard();
    controller.host = {publish() {}};
    assert.throws(assertCurrent,/connection changed/);
    const second = controller.captureReplacementGuard();
    const engine = controller.engine;
    controller.engine = {};
    try { assert.throws(second,/connection changed/); }
    finally { controller.engine = engine; }
  } finally { h.close(); }
});


// Simulated storage boundaries: verify ownership, destination and queue semantics
// without introducing timing sleeps or weakening the native persistence suite.
test('queued checkpoints cannot cross a recovery destination or adopt a late result', async () => {
  const h = controllerForTest();
  const {controller} = h;
  try {
    controller.guardRecovery = true;
    controller.recoveryBaselineKnown = true;
    controller.snapshots = {latest:null, previous:null};
    let enter, finish;
    const started = new Promise(resolve => { enter = resolve; });
    let oldWrites = 0, newWrites = 0;
    controller.store.saveIfCurrent = project => new Promise(resolve => {
      oldWrites++;
      finish = () => resolve({latest:{project,savedAt:null},previous:null});
      enter();
    });
    await controller.dispatch({type:'project.rename',name:'Old authority'});
    const first = controller.checkpoint();
    const firstRejected = assert.rejects(first, error => error.code === 'conflict');
    await started;
    const queued = controller.checkpoint();
    const queuedRejected = assert.rejects(queued, error => error.code === 'conflict');
    const baseline = {latest:{project:{...controller.project,name:'New authority'},savedAt:null},previous:null};
    controller.store = {saveIfCurrent:async (project, expected) => {
      newWrites++;
      assert.deepEqual(expected,baseline);
      return {latest:{project,savedAt:null},previous:expected.latest};
    }};
    controller.snapshots = baseline;
    controller.saveStatus = 'New authority ready';
    finish();
    await Promise.all([firstRejected,queuedRejected]);
    assert.equal(oldWrites,1);
    assert.equal(newWrites,0);
    assert.equal(controller.snapshots,baseline);
    assert.equal(controller.saveStatus,'New authority ready');
    assert.equal(controller.dirty,true);
    await controller.checkpoint();
    assert.equal(newWrites,1);
    assert.equal(controller.dirty,false);
  } finally { h.close(); }
});

test('checkpoint rechecks owner epoch after synchronous saving status notification', async () => {
  const h = controllerForTest();
  const {controller} = h;
  try {
    controller.guardRecovery = true;
    controller.recoveryBaselineKnown = true;
    controller.host.epoch = 'first';
    controller.host.active = true;
    controller.store.saveIfCurrent = async () => assert.fail('Stale owner must not write');
    controller.addEventListener('status', () => {
      if (controller.saveStatus === 'Saving…') controller.host.epoch = 'second';
    });
    await controller.dispatch({type:'project.rename',name:'Pending edit'});
    await assert.rejects(controller.checkpoint(), error => error.code === 'conflict');
    assert.equal(controller.dirty,true);
  } finally { h.close(); }
});

test('replacement guard rejects a changed recovery destination at the same revision', () => {
  const h = controllerForTest();
  const {controller} = h;
  try {
    const assertCurrent = controller.captureReplacementGuard();
    controller.store = {};
    assert.throws(assertCurrent,/connection changed/);
  } finally { h.close(); }
});
