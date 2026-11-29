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
