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
    assert.equal(bridge.history.length, 1);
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
    assert.equal(bridge.history.length, 0);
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
