import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeStateHistory } from '../src/core/bridge-state-history.js';
import { createProject } from '../src/core/project.js';
import { decodeMediaMix, encodeMediaMix, inspectMediaMix } from '../src/core/media-mix.js';
import { encodeWav } from '../src/core/synthesis.js';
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
  // Was b.byteLength: the packages differ only in their name, so the history now holds the names of the second one
  // and shares the stems with the active package instead of storing them again.
  assert.equal(h.historyMediaBytes, inspectMediaMix(b).tracks[0].byteOffset);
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

// One mono track of its own audio per call; `bytes` is the size of its WAV.
const recorded = async (seed, bytes) => {
  const pcm = Float32Array.from({length:(bytes - 44) / 2}, (_, i) => ((i * 31 + seed * 977) % 200 - 100) / 128);
  const wav = await encodeWav({numberOfChannels:1, sampleRate:8000, length:pcm.length, getChannelData:() => pcm}).arrayBuffer();
  assert.equal(wav.byteLength, bytes);
  return {id:'t' + seed, name:'Take ' + seed, gain:0.5, pan:0, mute:false, solo:false, bytes:wav};
};
const packed = (tracks, name = 'Mix') => encodeMediaMix({name, masterGain:1, tracks});

test('stem moves share the audio, keep every earlier note step and restore byte-identical packages', async () => {
  const p = project(), stems = [await recorded(1, 4044), await recorded(2, 2044)], original = packed(stems);
  // Room for the controls of the moves below, not for one more copy of either stem.
  const h = new BridgeStateHistory(p, original, {byteLimit:2000});
  for (let i = 0; i < 20; i++) h.prepareReplace(renamed(p, 'Note edit ' + i)).commit();
  const moves = [['t1',{gain:0.4}],['t1',{gain:0.3}],['t2',{pan:-0.5}],['t2',{mute:true}],['t1',{gain:0.4}]];
  const packages = [original];
  for (const [id, values] of moves) {
    h.prepareMediaCommand({type:'media.track.set', id, values, expectedRevision:0}).commit();
    packages.push(h.readMedia());
  }
  assert.equal(h.undoDepth, 20 + moves.length);
  assert.ok(h.historyMediaBytes > 0 && h.historyMediaBytes < 2000, `${h.historyMediaBytes} bytes`);
  // What a stem move writes is what the encoder would have written.
  assert.deepEqual(packages[2], packed([{...stems[0], gain:0.3}, stems[1]]));
  for (let i = packages.length - 1; i >= 0; i--) {
    assert.deepEqual(h.readMedia(), packages[i], `package ${i} on the way back`);
    h.prepareUndo().commit();
  }
  while (h.canUndo) h.prepareUndo().commit();
  assert.deepEqual([h.project, h.readMedia()], [p, original]);
  while (h.canRedo) h.prepareRedo().commit();
  assert.deepEqual(h.readMedia(), packages.at(-1));
  assert.equal(h.project.name, 'Note edit 19');
  assert.equal(h.undoDepth, 20 + moves.length);
});

test('every distinct stem counts once, also across packages and inside one', async () => {
  const p = project(), a = await recorded(1, 1044), b = await recorded(2, 2044), c = await recorded(3, 3044);
  const h = new BridgeStateHistory(p, packed([a, b]));
  const header = bytes => inspectMediaMix(bytes).tracks[0].byteOffset;
  const bc = packed([b, c]), twice = packed([c, {...c, id:'again'}]);
  h.prepareReplace(renamed(p, 'Second'), bc).commit();
  assert.equal(h.historyMediaBytes, header(packed([a, b])) + a.bytes.byteLength);
  h.prepareReplace(renamed(p, 'Third'), twice).commit();
  assert.equal(h.historyMediaBytes, header(packed([a, b])) + header(bc) + a.bytes.byteLength + b.bytes.byteLength);
  assert.deepEqual(h.readMedia(), twice);
  h.prepareReplace(renamed(p, 'None'), null).commit();
  assert.equal(h.historyMediaBytes, [packed([a, b]), bc, twice].reduce((sum, bytes) => sum + header(bytes), 0) +
    a.bytes.byteLength + b.bytes.byteLength + c.bytes.byteLength);
});

test('a commit tells how many steps the size of the audio cost, and only those', async () => {
  const p = project(), mixes = [];
  for (let i = 0; i < 4; i++) mixes.push(packed([await recorded(i, 4044)]));
  const h = new BridgeStateHistory(p, mixes[0], {entryLimit:4, byteLimit:9000});
  assert.deepEqual(h.prepareReplace(renamed(p, 'One')).commit(), {undo:0, redo:0});
  assert.deepEqual(h.prepareReplace(renamed(p, 'Two')).commit(), {undo:0, redo:0});
  assert.deepEqual(h.prepareReplace(p, mixes[1]).commit(), {undo:0, redo:0});
  assert.deepEqual(h.prepareReplace(p, mixes[2]).commit(), {undo:0, redo:0});
  // The oldest mix is held by three steps; the first of them already goes because five steps are one too many.
  assert.deepEqual(h.prepareReplace(p, mixes[3]).commit(), {undo:2, redo:0});
  assert.equal(h.undoDepth, 2);
  assert.ok(h.historyMediaBytes <= 9000);
  h.prepareUndo().commit();
  assert.deepEqual(h.readMedia(), mixes[2]);
  h.prepareUndo().commit();
  assert.deepEqual(h.readMedia(), mixes[1]);
  assert.equal(h.canUndo, false);
  // On the way back the redo steps hold the audio, and the one furthest away goes first.
  const back = new BridgeStateHistory(p, null, {byteLimit:9000});
  for (const mix of mixes.slice(1)) assert.deepEqual(back.prepareReplace(p, mix).commit(), {undo:0, redo:0});
  for (const redo of [0, 0, 1]) assert.deepEqual(back.prepareUndo().commit(), {undo:0, redo});
  assert.deepEqual([back.undoDepth, back.redoDepth, back.hasMedia], [0, 2, false]);
  for (const mix of [mixes[1], mixes[2]]) {
    back.prepareRedo().commit();
    assert.deepEqual(back.readMedia(), mix);
  }
});

test('a checkpoint capture keeps its own package and a key that never stands for other bytes', async () => {
  const p = project(), first = packed([await recorded(1, 1044)]), h = new BridgeStateHistory(p, first);
  const captured = h.captureMedia();
  h.prepareReplace(renamed(p, 'Note edit')).commit();
  assert.equal(h.captureMedia().key, captured.key);
  h.prepareMediaCommand({type:'media.master.set', values:{gain:0.5}, expectedRevision:0}).commit();
  const moved = h.captureMedia();
  assert.notEqual(moved.key, captured.key);
  assert.deepEqual(captured.read(), first);
  new Uint8Array(captured.read()).fill(0);
  new Uint8Array(h.readMedia()).fill(0);
  h.prepareUndo().commit();
  assert.equal(h.captureMedia().key, captured.key);
  assert.deepEqual(captured.read(), first);
  h.prepareReplace(p, null).commit();
  assert.deepEqual([h.captureMedia().key, h.captureMedia().read()], [null, null]);
});
