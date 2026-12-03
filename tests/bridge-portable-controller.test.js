import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeController } from '../src/core/bridge-controller.js';
import { encodeBridgeBundle, decodeBridgeBundle } from '../src/core/bridge-bundle.js';
import { encodeMediaMix, decodeMediaMix } from '../src/core/media-mix.js';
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

test('Legacy Bridge refuses media-bearing and malformed bundles without changing project or recovery', async () => {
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


test('live combined checkpoints capture explicit whole state at enqueue and advance reviewed pair in order', async () => {
  const previous = globalThis.document;
  globalThis.document = new EventTarget();
  const bridge = new BridgeController('whole-checkpoint-unit');
  bridge.writable = true;
  bridge.queueSave = () => {};
  bridge.recoveryBaselineKnown = true;
  bridge.store = bridge.combinedStore;
  const token = 'a'.repeat(32), next = 'b'.repeat(32), last = 'c'.repeat(32);
  const original = structuredClone(bridge.project);
  bridge.snapshots = {token,latest:{project:original,mediaBytes:null,savedAt:null},previous:null};
  const seen = [];
  let release;
  bridge._saveQueue = new Promise(resolve => {release = resolve;});
  bridge.combinedStore.combined.save = async (bytes, expected) => {
    const state = decodeBridgeBundle(bytes);
    seen.push({name:state.project.name,media:state.mediaBytes,expected});
    return seen.length === 1 ? next : last;
  };
  try {
    await bridge.dispatch({type:'project.rename',name:'First queued state'});
    const first = bridge.checkpoint();
    await bridge.dispatch({type:'project.rename',name:'Second queued state'});
    const second = bridge.checkpoint();
    await bridge.dispatch({type:'project.rename',name:'Unsaved later state'});
    release();
    await Promise.all([first,second]);
    assert.deepEqual(seen,[{name:'First queued state',media:null,expected:token},
      {name:'Second queued state',media:null,expected:next}]);
    assert.equal(bridge.snapshots.latest.project.name,'Second queued state');
    assert.equal(bridge.snapshots.latest.mediaBytes,null);
    assert.equal(bridge.snapshots.previous.project.name,'First queued state');
    assert.equal(bridge.snapshots.previous.mediaBytes,null);
    assert.equal(bridge.project.name,'Unsaved later state');
    assert.equal(bridge.dirty,true);
    bridge.project = {...bridge.project,name:'Out of band'};
    await assert.rejects(bridge.checkpoint(),/outside history/);
    assert.equal(seen.length,2);
  } finally {
    release?.();
    bridge.close();
    await bridge._recoveryClose;
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});


test('Legacy Bridge whole-state replacement requires explicit null and rejects media before any checkpoint', async () => {
  const h = setup(), {bridge} = h;
  try {
    const original = structuredClone(bridge.project);
    const target = {...original, name:'Whole state'};
    await assert.rejects(bridge.replaceWholeState({project:target},'Loaded'), /explicit media/);
    await assert.rejects(bridge.replaceWholeState({project:target,mediaBytes:undefined},'Loaded'), /explicit media/);
    await assert.rejects(bridge.replaceWholeState({project:target,mediaBytes:await bridgeMediaFixture()},'Loaded'), /migrate recovery/);
    assert.equal(h.writes(),0);
    assert.equal(bridge.undoDepth,0);
    assert.deepEqual(bridge.project,original);
    await bridge.replaceWholeState({project:target,mediaBytes:null},'Loaded');
    assert.equal(h.writes(),2);
    assert.deepEqual(bridge.project,target);
    await bridge.undo();
    assert.deepEqual(bridge.project,original);
  } finally { h.close(); }
});

test('Bridge restore requires explicit combined state but accepts legacy project-only snapshots', async () => {
  const h = setup(), {bridge} = h;
  try {
    const original = structuredClone(bridge.project);
    const target = {...original,name:'Recovered'};
    bridge.store = bridge.combinedStore;
    bridge.store.read = async () => ({previous:{project:target}});
    await assert.rejects(bridge.restore(),/explicit media/);
    const media = await bridgeMediaFixture();
    bridge.store.read = async () => ({previous:{project:target,mediaBytes:media}});
    await assert.rejects(bridge.restore(),/Loop enabled/);
    await assert.rejects(bridge.restore('token'),/Invalid recovery generation/);
    assert.equal(h.writes(),0);
    assert.deepEqual(bridge.project,original);
    bridge.store.read = async () => ({previous:{project:target,mediaBytes:null}});
    await bridge.restore();
    assert.deepEqual(bridge.project,target);
    assert.equal(h.writes(),2);
    await bridge.undo();
    assert.deepEqual(bridge.project,original);
    bridge.store = bridge.legacyStore;
    bridge.store.read = async () => ({previous:{project:target}});
    await bridge.restore();
    assert.deepEqual(bridge.project,target);
    assert.equal(h.writes(),4);
  } finally { h.close(); }
});

test('Bridge delayed combined restore cannot overwrite an edit or change recovery destination', async () => {
  const h = setup(), {bridge} = h;
  try {
    const target = {...bridge.project,name:'Old recovery'};
    bridge.store = bridge.combinedStore;
    let finish;
    bridge.store.read = () => new Promise(resolve => {finish = resolve;});
    const pending = bridge.restore();
    const rejected = assert.rejects(pending,/changed.*try again/i);
    await bridge.dispatch({type:'project.rename',name:'New edit'});
    finish({previous:{project:target,mediaBytes:null}});
    await rejected;
    assert.equal(bridge.project.name,'New edit');
    assert.equal(h.writes(),0);
    const second = bridge.restore();
    const secondRejected = assert.rejects(second,/connection changed/);
    bridge.store = bridge.legacyStore;
    finish({previous:{project:target,mediaBytes:null}});
    await secondRejected;
    assert.equal(bridge.project.name,'New edit');
    assert.equal(h.writes(),0);
  } finally { h.close(); }
});

test('Bridge project-only exports reject viewers, divergent history and attached engine audio before download or rendering', async () => {
  const h = setup(), {bridge} = h;
  try {
    const original = structuredClone(bridge.project);
    assert.deepEqual(bridge.captureExportProject(),original);
    assert.equal(bridge.capturePeerSnapshot().mediaAttached,false);
    bridge.writable = false;
    await assert.rejects(bridge.save(),/viewer/);
    await assert.rejects(bridge.exportWav(),/viewer/);
    bridge.writable = true;
    bridge.project = {...original,name:'Divergent'};
    await assert.rejects(bridge.save(),/outside history/);
    await assert.rejects(bridge.exportWav(),/outside history/);
    assert.deepEqual(bridge.capturePeerSnapshot().project,original);
    bridge.project = original;
    bridge.engine.setProject({...original,transport:{...original.transport,loop:false}},await bridgeMediaFixture());
    assert.equal(bridge.capturePeerSnapshot().mediaAttached,true);
    assert.equal(Object.hasOwn(bridge.capturePeerSnapshot(),'mediaBytes'),false);
    await assert.rejects(bridge.save(),/attached audio/);
    await assert.rejects(bridge.exportWav(),/attached audio/);
    assert.equal(h.writes(),0);
    bridge.engine.setProject(original,null);
    assert.deepEqual(bridge.captureExportProject(),original);
  } finally { h.close(); }
});


test('combined Bridge preserves the original mix through edits, peer snapshots, detach, undo and recovery', async () => {
  const h = setup(), {bridge} = h;
  try {
    const mix = await bridgeMediaFixture();
    await assert.rejects(bridge.attachMix(new Blob([mix])), /migrate recovery/);
    bridge.store = bridge.combinedStore;
    await bridge.dispatch({type:'transport.set', values:{loop:false}});
    const project = structuredClone(bridge.project);
    await bridge.attachMix(new Blob([mix]));
    assert.equal(bridge.engine.hasMedia, true);
    assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore).mediaBytes, mix);
    assert.throws(() => bridge.captureExportProject(), /attached audio/);
    assert.throws(() => bridge.captureCheckpoint(bridge.legacyStore), /attached audio/);
    const peer = bridge.capturePeerSnapshot();
    assert.deepEqual(peer.project, project);
    assert.equal(peer.mediaAttached, true);
    assert.equal(Object.hasOwn(peer, 'mediaBytes'), false);
    await assert.rejects(bridge.dispatch({type:'transport.set', values:{loop:true}}), /Disable loop/);
    await bridge.dispatch({type:'project.rename', name:'With audio'});
    assert.equal(bridge.engine.hasMedia, true);
    await bridge.detachMix();
    assert.equal(bridge.engine.hasMedia, false);
    await bridge.undo();
    assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore).mediaBytes, mix);
    await bridge.redo();
    assert.equal(bridge.hasAttachedMix, false);
    bridge.store.read = async () => ({previous:{project,mediaBytes:mix}});
    await bridge.restore();
    assert.equal(bridge.hasAttachedMix, true);
    assert.deepEqual(bridge.project, project);
    assert.equal(bridge.engine.hasMedia, true);
    await bridge.loadBundle(new Blob([encodeBridgeBundle({...project, name:'Reopened'}, mix)]));
    assert.equal(bridge.project.name, 'Reopened');
    assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore).mediaBytes, mix);
  } finally { h.close(); }
});

test('invalid or stale mixer attachments preserve the current state and do not checkpoint', async () => {
  const h = setup(), {bridge} = h;
  try {
    bridge.store = bridge.combinedStore;
    await bridge.dispatch({type:'transport.set',values:{loop:false}});
    const bytes = await bridgeMediaFixture();
    let resolveRead;
    const reading = new Promise(resolve => { resolveRead = resolve; });
    const pending = bridge.attachMix({size:bytes.byteLength, arrayBuffer:()=>reading});
    const rejected = assert.rejects(pending,/changed/);
    await bridge.dispatch({type:'project.rename',name:'New edit'});
    resolveRead(bytes);
    await rejected;
    await assert.rejects(bridge.attachMix(new Blob([bytes.slice(0,-1)])));
    assert.equal(h.writes(),0);
    assert.equal(bridge.hasAttachedMix,false);
    assert.equal(bridge.project.name,'New edit');
  } finally { h.close(); }
});

test('concurrent whole-state replacements preserve only the winning media and one history entry', async () => {
  // Exercise both backup completion orders with two distinct, valid packages.
  // The controller, engine, history and codecs are real; checkpoint is deferred.
  for (const winner of [0, 1]) {
    const h = setup(), {bridge} = h;
    const writes = [], releases = [];
    let pending = [];
    try {
      bridge.store = bridge.combinedStore;
      bridge.requireRecoveryBackup = true;
      const original = structuredClone(bridge.project);
      const first = await bridgeMediaFixture();
      const second = encodeMediaMix({...decodeMediaMix(first), name:'Other fixture', masterGain:0.25});
      assert.notDeepEqual(first, second);
      const media = [first, second];
      const targets = media.map((mediaBytes, i) => ({
        project: {...original, name:`Concurrent mix ${i}`, transport:{...original.transport, loop:false}},
        mediaBytes,
      }));
      bridge.checkpoint = async () => {
        writes.push(bridge.captureCheckpoint(bridge.combinedStore));
        if (writes.length <= 2) await new Promise(resolve => releases.push(resolve));
      };
      pending = targets.map(target => bridge.replaceWholeState(target, 'Loaded').then(() => null, error => error));
      assert.equal(writes.length, 2);
      assert.equal(bridge.revision, 0);
      releases[winner]();
      assert.equal(await pending[winner], null);
      releases[1 - winner]();
      const rejected = await pending[1 - winner];
      assert.match(rejected?.message ?? '', /changed.*try again/i);
      assert.equal(bridge.revision, 1);
      assert.equal(bridge.undoDepth, 1);
      assert.equal(bridge.redoDepth, 0);
      assert.deepEqual(bridge.project, targets[winner].project);
      assert.equal(bridge.engine.hasMedia, true);
      assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore).mediaBytes, media[winner]);
      assert.equal(writes.length, 3);
      assert.deepEqual(writes[0], {project:original, mediaBytes:null});
      assert.deepEqual(writes[1], {project:original, mediaBytes:null});
      assert.deepEqual(writes[2], targets[winner]);
      await bridge.undo();
      assert.equal(bridge.hasAttachedMix, false);
      assert.deepEqual(bridge.project, original);
      await bridge.redo();
      assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore), targets[winner]);
    } finally {
      for (const release of releases) release();
      await Promise.allSettled(pending);
      h.close();
      await bridge._recoveryClose;
    }
  }
});
