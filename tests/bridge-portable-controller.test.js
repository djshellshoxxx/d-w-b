import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeController } from '../src/core/bridge-controller.js';
import { encodeBridgeBundle } from '../src/core/bridge-bundle.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';

// Real Bridge controller and codec; only the browser persistence boundary is
// substituted here. Native file download, IndexedDB and controls are in smoke.
function setup() {
  const previous = globalThis.document;
  globalThis.document = new EventTarget();
  const bridge = new BridgeController('portable-test');
  bridge.writable = true;
  let writes = 0;
  bridge.checkpoint = async () => { writes++; };
  bridge.queueSave = () => {};
  return { bridge, writes: () => writes, close() {
    bridge.close();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  } };
}

test('Bridge project-only portable bundle replaces project with stopped playback and undo', async () => {
  const h = setup(), { bridge } = h;
  try {
    const original = structuredClone(bridge.project);
    const target = { ...original, name: 'Portable project' };
    await bridge.loadBundle(new Blob([encodeBridgeBundle(target, null)]));
    assert.deepEqual(bridge.project, target);
    assert.equal(bridge.getStats().playing, false);
    assert.equal(h.writes(), 2);
    assert.equal(bridge.undoDepth, 1);
    await bridge.undo();
    assert.deepEqual(bridge.project, original);
  } finally { h.close(); }
});

test('Bridge refuses media-bearing and malformed bundles without changing project or recovery', async () => {
  const h = setup(), { bridge } = h;
  try {
    const original = structuredClone(bridge.project);
    const target = { ...original, name: 'Unsupported audio project' };
    const media = encodeBridgeBundle(target, await bridgeMediaFixture());
    await assert.rejects(bridge.loadBundle(new Blob([media])), /contains audio media/);
    await assert.rejects(bridge.loadBundle(new Blob([media.slice(0, -1)])), TypeError);
    assert.deepEqual(bridge.project, original);
    assert.equal(bridge.revision, 0);
    assert.equal(bridge.undoDepth, 0);
    assert.equal(h.writes(), 0);
  } finally { h.close(); }
});

test('Bridge delayed bundle read cannot overwrite a later edit or survive loss of ownership', async () => {
  const h = setup(), { bridge } = h;
  try {
    const bytes = encodeBridgeBundle({ ...bridge.project, name: 'Old portable input' }, null);
    let release;
    const deferred = new Promise(resolve => { release = resolve; });
    const pending = bridge.loadBundle({ size: bytes.byteLength, arrayBuffer: () => deferred });
    await bridge.dispatch({type:'project.rename', name:'Newer edit'});
    release(bytes);
    await assert.rejects(pending, /changed.*try again/i);
    assert.equal(bridge.project.name, 'Newer edit');
    assert.equal(h.writes(), 0);
    let finish;
    const later = new Promise(resolve => { finish = resolve; });
    const closed = bridge.loadBundle({size:bytes.byteLength,arrayBuffer:()=>later});
    bridge.close();
    finish(bytes);
    await assert.rejects(closed, /viewer/);
    assert.equal(bridge.project.name, 'Newer edit');
    assert.equal(h.writes(), 0);
  } finally { h.close(); }
});

test('viewer cannot load or download a project-only bundle', async () => {
  const h = setup(), { bridge } = h;
  try {
    bridge.writable = false;
    const bytes = encodeBridgeBundle(bridge.project, null);
    await assert.rejects(bridge.loadBundle({size:bytes.byteLength,arrayBuffer:()=>assert.fail('Viewer read started')}), /viewer/);
    await assert.rejects(bridge.saveBundle(), /viewer/);
    assert.equal(h.writes(), 0);
  } finally { h.close(); }
});


test('Bridge history commits before synchronous controller notifications and preserves redo on no-op', async () => {
  const h = setup(), { bridge } = h;
  try {
    bridge.engine.setProject(bridge.project);
    const original = structuredClone(bridge.project);
    const observations = [];
    const observe = () => observations.push({name:bridge.project.name, engine:bridge.engine.project.name,
      revision:bridge.revision, undo:bridge.undoDepth, redo:bridge.redoDepth});
    bridge.addEventListener('status', observe);
    bridge.addEventListener('change', observe);
    await bridge.dispatch({type:'project.rename', name:'Committed edit'});
    assert.ok(observations.length >= 2);
    for (const state of observations) assert.deepEqual(state, {name:'Committed edit',engine:'Committed edit',revision:1,undo:1,redo:0});
    observations.length = 0;
    await bridge.undo();
    assert.deepEqual(bridge.project,original);
    assert.ok(observations.length >= 2);
    for (const state of observations) assert.deepEqual(state, {name:original.name,engine:original.name,revision:2,undo:0,redo:1});
    observations.length = 0;
    await bridge.dispatch({type:'project.rename',name:original.name});
    assert.equal(observations.length,0);
    assert.equal(bridge.redoDepth,1);
    await bridge.redo();
    assert.equal(bridge.project.name,'Committed edit');
    assert.equal(bridge.undoDepth,1);
    assert.equal(bridge.redoDepth,0);
  } finally { h.close(); }
});

test('Bridge engine rejection does not consume history or redo', async () => {
  const h = setup(), { bridge } = h;
  try {
    await bridge.dispatch({type:'project.rename',name:'First'});
    await bridge.dispatch({type:'project.rename',name:'Second'});
    await bridge.undo();
    const before = structuredClone(bridge.project), rev = bridge.revision;
    const setProject = bridge.engine.setProject;
    bridge.engine.setProject = () => { throw new Error('Injected engine rejection'); };
    try {
      await assert.rejects(bridge.redo(),/Injected engine rejection/);
      await assert.rejects(bridge.dispatch({type:'project.rename',name:'Rejected'}),/Injected engine rejection/);
      assert.deepEqual(bridge.project,before);
      assert.deepEqual(bridge.engine.project,before);
      assert.equal(bridge.revision,rev);
      assert.equal(bridge.undoDepth,1);
      assert.equal(bridge.redoDepth,1);
    } finally { bridge.engine.setProject = setProject; }
    await bridge.redo();
    assert.equal(bridge.project.name,'Second');
  } finally { h.close(); }
});
