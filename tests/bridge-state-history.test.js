import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeStateHistory } from '../src/core/bridge-state-history.js';
import { createProject } from '../src/core/project.js';
import { decodeMediaMix, encodeMediaMix } from '../src/core/media-mix.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';

const project = () => {
  const p = createProject();
  p.transport.loop = false;
  return p;
};
const renamed = (p, name) => ({...p, name});
const different = (bytes, name) => encodeMediaMix({...decodeMediaMix(bytes), name});

test('whole-state staging preserves private media, project edits and exact undo/redo', async () => {
  const p = project(), bytes = await bridgeMediaFixture(), expected = bytes.slice(0);
  const h = new BridgeStateHistory(p);
  const pending = h.prepareReplace(p, bytes);
  assert.equal(h.hasMedia, false);
  new Uint8Array(bytes).fill(0);
  new Uint8Array(pending.readMedia()).fill(0);
  pending.project.name = 'Caller mutation';
  pending.commit();
  assert.deepEqual(h.readMedia(), expected);
  assert.equal(h.project.name, p.name);
  for (let i=0; i<5; i++) {
    const edit = h.prepareReplace(renamed(p, 'Edit '+i));
    assert.equal(edit.mediaChanged, false);
    edit.commit();
  }
  assert.equal(h.historyMediaBytes, 0);
  assert.equal(h.prepareReplace(h.project, expected.slice(0)), null);
  h.prepareReplace(h.project, null).commit();
  assert.equal(h.hasMedia, false);
  assert.equal(h.historyMediaBytes, expected.byteLength);
  const undo = h.prepareUndo();
  assert.equal(undo.mediaChanged, true);
  undo.commit();
  assert.deepEqual(h.readMedia(), expected);
  h.prepareRedo().commit();
  assert.equal(h.hasMedia, false);
  assert.equal(h.project.name, 'Edit 4');
});

test('invalid and stale preparations cannot discard current state or redo', async () => {
  const p = project(), bytes = await bridgeMediaFixture();
  const h = new BridgeStateHistory(p, bytes);
  const stale = h.prepareReplace(renamed(p, 'Stale'));
  h.prepareReplace(renamed(p, 'Current')).commit();
  assert.throws(() => stale.commit(), /changed before commit/);
  h.prepareUndo().commit();
  assert.equal(h.canRedo, true);
  assert.throws(() => h.prepareReplace({...p,transport:{...p.transport,loopStart:4,loopEnd:4}}), /Loop end must be after/);
  assert.throws(() => h.prepareReplace(p, new ArrayBuffer(16)), /media mix/);
  assert.equal(h.prepareReplace(p, bytes), null);
  assert.equal(h.canRedo, true);
  assert.deepEqual(h.readMedia(), bytes);
  h.prepareRedo().commit();
  assert.equal(h.project.name, 'Current');
});

test('loop edits and undo retain the original media without extra history copies', async () => {
  const p = createProject(), bytes = await bridgeMediaFixture();
  const h = new BridgeStateHistory(p, bytes);
  const region = {...p,transport:{...p.transport,loopStart:1,loopEnd:3}};
  const moved = h.prepareReplace(region);
  assert.equal(moved.mediaChanged, false);
  moved.commit();
  const onePass = {...region,transport:{...region.transport,loop:false}};
  h.prepareReplace(onePass).commit();
  assert.equal(h.historyMediaBytes, 0);
  assert.deepEqual(h.readMedia(), bytes);
  h.prepareUndo().commit();
  assert.deepEqual(h.project, region);
  h.prepareUndo().commit();
  assert.deepEqual(h.project, p);
  h.prepareRedo().commit();
  assert.deepEqual(h.project, region);
  assert.throws(() => h.prepareReplace({...region,transport:{...region.transport,loopEnd:1}}), /Loop end must be after/);
  assert.equal(h.canRedo, true);
  h.prepareRedo().commit();
  assert.deepEqual(h.project, onePass);
  assert.deepEqual(h.readMedia(), bytes);
  assert.equal(h.historyMediaBytes, 0);
});

test('history budgets evict farthest states and deduplicate equal packages', async () => {
  const p = project(), a = await bridgeMediaFixture();
  const b = different(a, 'Second'), c = different(a, 'Third');
  const h = new BridgeStateHistory(p, a, {entryLimit:3, byteLimit:Math.max(a.byteLength,b.byteLength)});
  h.prepareReplace(renamed(p,'B'), b).commit();
  h.prepareReplace(renamed(p,'A'), a.slice(0)).commit();
  assert.equal(h.historyMediaBytes, b.byteLength);
  h.prepareReplace(renamed(p,'C'), c).commit();
  assert.ok(h.historyMediaBytes <= Math.max(a.byteLength,b.byteLength));
  h.prepareUndo().commit();
  assert.deepEqual(h.readMedia(), a);
  h.prepareRedo().commit();
  assert.deepEqual(h.readMedia(), c);
  for (let i=0;i<6;i++) h.prepareReplace(renamed(p,'Edit '+i)).commit();
  let count=0;
  while(h.canUndo) { h.prepareUndo().commit(); count++; }
  assert.equal(count,3);
  assert.deepEqual(h.readMedia(),c);
  assert.throws(()=>new BridgeStateHistory(p,null,{entryLimit:51}),/history limits/);
});
