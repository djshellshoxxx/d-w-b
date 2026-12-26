import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeController } from '../src/core/bridge-controller.js';
import { BridgeStateHistory } from '../src/core/bridge-state-history.js';
import { encodeBridgeBundle, decodeBridgeBundle } from '../src/core/bridge-bundle.js';
import { decodeMediaMix } from '../src/core/media-mix.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';

// Real controllers/history/codecs/engine; substitute only browser persistence
// and native buffer allocation. Browser journeys qualify the audible result.
async function setup() {
  const oldDocument = globalThis.document;
  globalThis.document = new EventTarget();
  const bridge = new BridgeController('stem-controls');
  bridge.writable = true;
  bridge.store = bridge.combinedStore;
  bridge.checkpoint = async () => {};
  let saves = 0, published = 0;
  bridge.queueSave = () => { saves++; };
  const project = structuredClone(bridge.project);
  project.notes = []; project.drums = [];
  const bytes = await bridgeMediaFixture();
  await bridge.replaceWholeState({project, mediaBytes: bytes}, 'Fixture attached');
  bridge.host = {publish() { published++; }, close() {}};
  const command = (id, values, expectedRevision = bridge.revision) =>
    ({type:'media.track.set', id, values, expectedRevision});
  return {bridge, bytes, project, command, saves: () => saves, published: () => published,
    async close() {
      bridge.close();
      await bridge._recoveryClose;
      if (oldDocument === undefined) delete globalThis.document;
      else globalThis.document = oldDocument;
    }};
}

function playingMedia(bridge) {
  const engine = bridge.engine;
  let canceled = 0, allocated = 0;
  engine.context = {
    currentTime: 1, state: 'running', sampleRate: 8000,
    createBuffer(channels, length, sampleRate) {
      allocated++;
      const data = Array.from({length:channels}, () => new Float32Array(length));
      return {length, sampleRate, getChannelData: channel => data[channel]};
    },
    async close() { this.state = 'closed'; },
  };
  engine._mediaBuffer = engine._makeMediaBuffer(engine.context, engine._media);
  engine._anchorBeat = engine._position = 0.5;
  engine._anchorTime = 1;
  engine.playing = true;
  engine._voices.add({start:0, end:Infinity, cancel() { canceled++; }});
  return {canceled: () => canceled, allocated: () => allocated};
}

function summary(bytes) {
  const mix = decodeMediaMix(bytes);
  return {name:mix.name, masterGain:mix.masterGain,
    tracks:mix.tracks.map(({id,name,gain,pan,mute,solo}) => ({id,name,gain,pan,mute,solo}))};
}

function assertSources(actual, original) {
  const left = decodeMediaMix(actual), right = decodeMediaMix(original);
  assert.deepEqual(left.tracks.map(track => [track.id, track.name, track.bytes]),
    right.tracks.map(track => [track.id, track.name, track.bytes]));
}

test('Bridge media metadata is copied and heartbeat snapshots never read or decode source buffers', async () => {
  const h = await setup(), {bridge, bytes} = h;
  try {
    const expected = summary(bytes);
    assert.deepEqual(bridge.mediaControls, expected);
    const exposed = bridge.mediaControls;
    exposed.tracks[0].gain = 0;
    exposed.tracks.push({id:'injected'});
    assert.deepEqual(bridge.mediaControls, expected);
    const slice = ArrayBuffer.prototype.slice;
    ArrayBuffer.prototype.slice = () => assert.fail('Metadata access must not copy or decode audio');
    try {
      for (let i = 0; i < 100; i++) {
        const peer = bridge.capturePeerSnapshot();
        assert.deepEqual(peer.mediaControls, expected);
        assert.equal(peer.mediaAttached, true);
        assert.equal(Object.hasOwn(peer, 'mediaBytes'), false);
        peer.mediaControls.tracks[0].name = 'Caller mutation';
      }
    } finally { ArrayBuffer.prototype.slice = slice; }
    assert.deepEqual(bridge.mediaControls, expected);
    await bridge.detachMix();
    assert.equal(bridge.mediaControls, null);
    await assert.rejects(bridge.dispatch(h.command('a', {mute:true})), /No attached media/);
    await bridge.undo();
    assert.deepEqual(bridge.mediaControls, expected);
    await bridge.redo();
    assert.equal(bridge.mediaControls, null);
  } finally { await h.close(); }
});

test('stem and submix controls stop once, preserve original WAVs and commit one coherent whole-state revision', async () => {
  const h = await setup(), {bridge, bytes, project} = h;
  try {
    const revision = bridge.revision, undo = bridge.undoDepth;
    const live = playingMedia(bridge);
    const observed = [];
    bridge.addEventListener('status', () => observed.push({revision:bridge.revision,
      controls:bridge.mediaControls, peer:bridge.capturePeerSnapshot().mediaControls,
      playing:bridge.getStats().playing, undo:bridge.undoDepth}));
    await bridge.dispatch(h.command('a', {gain:0.25, pan:1, mute:false, solo:true}));
    assert.equal(bridge.getStats().playing, false);
    assert.equal(bridge.getStats().beat, 0);
    assert.equal(bridge.engine._voices.size, 0);
    assert.equal(live.canceled(), 1);
    assert.equal(bridge.revision, revision + 1);
    assert.equal(bridge.undoDepth, undo + 1);
    assert.equal(h.published(), 1);
    assert.ok(observed.length > 0);
    for (const state of observed) {
      assert.equal(state.revision, revision + 1);
      assert.equal(state.undo, undo + 1);
      assert.equal(state.playing, false);
      assert.equal(state.controls.tracks[0].gain, 0.25);
      assert.deepEqual(state.peer, state.controls);
    }
    assert.deepEqual(bridge.project, project);
    assert.equal(bridge.project.tracks.length, 2);
    assert.ok(Math.abs(bridge.engine._media.getChannelData(0)[0]) < 1e-15);
    const sourceSample = decodeMediaMix(bytes).tracks[0].audio.channels[0][0];
    assert.equal(bridge.engine._media.getChannelData(1)[0], sourceSample * 0.25 * 0.5);
    await bridge.dispatch({type:'media.master.set', values:{gain:0.8}, expectedRevision:bridge.revision});
    assert.equal(bridge.engine._media.getChannelData(1)[0], Math.fround(sourceSample * 0.25 * 0.8));
    const current = bridge.captureCheckpoint(bridge.combinedStore);
    assertSources(current.mediaBytes, bytes);
    const portable = decodeBridgeBundle(encodeBridgeBundle(current.project, current.mediaBytes));
    assert.deepEqual(portable.project, project);
    assert.equal(portable.mix.masterGain, 0.8);
    assert.equal(portable.mix.tracks[0].solo, true);
    await bridge.undo();
    assert.equal(bridge.mediaControls.masterGain, 0.5);
    await bridge.undo();
    assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore).mediaBytes, bytes);
    await bridge.redo(); await bridge.redo();
    assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore), current);
    await assert.rejects(bridge.save(), /attached audio/);
  } finally { await h.close(); }
});

test('invalid, stale and unchanged media edits preserve running audio, exact state and redo', async () => {
  const h = await setup(), {bridge} = h;
  try {
    await bridge.dispatch(h.command('a', {mute:true}));
    await bridge.undo();
    const live = playingMedia(bridge);
    const before = bridge.captureCheckpoint(bridge.combinedStore);
    const revision = bridge.revision, undo = bridge.undoDepth, redo = bridge.redoDepth;
    const saved = h.saves(), published = h.published(), buffer = bridge.engine._mediaBuffer;
    const slice = ArrayBuffer.prototype.slice;
    ArrayBuffer.prototype.slice = () => assert.fail('Unchanged or stale controls must not copy/decode audio');
    try {
      await bridge.dispatch(h.command('a', {gain:0.75, pan:-1, mute:false, solo:false}));
      await bridge.dispatch({type:'media.master.set', values:{gain:0.5}, expectedRevision:revision});
      await assert.rejects(bridge.dispatch(h.command('a', {gain:0.2}, revision - 1)), /changed before this media edit/i);
    } finally { ArrayBuffer.prototype.slice = slice; }
    let getters = 0;
    const accessor = Object.defineProperty({}, 'gain', {enumerable:true, get() { getters++; return 0; }});
    const invalid = [
      h.command('a', {gain:0.2}, revision - 1),
      {...h.command('a', {gain:0.2}), expectedRevision:undefined},
      {...h.command('a', {gain:0.2}), expectedRevision:NaN},
      {...h.command('a', {gain:0.2}), expectedRevision:-1},
      {...h.command('a', {gain:0.2}), expectedRevision:Number.MAX_SAFE_INTEGER + 1},
      {type:'media.track.set', id:'a', values:{gain:0.2}},
      h.command('missing', {gain:0.2}), h.command('a', {}),
      h.command('a', {gain:NaN}), h.command('a', {gain:Infinity}),
      h.command('a', {gain:1.1}), h.command('a', {gain:'0.2'}),
      h.command('a', {pan:-1.1}), h.command('a', {mute:1}),
      h.command('a', {solo:'true'}), h.command('a', {name:'Renamed'}),
      h.command('a', {bytes:new ArrayBuffer(1)}), h.command('a', accessor),
      {...h.command('a', {mute:true}), extra:0},
      {type:'media.master.set', values:{gain:0.5, pan:0}, expectedRevision:revision},
      Object.defineProperty({}, 'type', {enumerable:true, get() { getters++; return 'media.track.set'; }}),
    ];
    for (const command of invalid) await assert.rejects(bridge.dispatch(command));
    assert.equal(getters, 0);
    assert.equal(bridge.revision, revision);
    assert.equal(bridge.undoDepth, undo); assert.equal(bridge.redoDepth, redo);
    assert.equal(h.saves(), saved); assert.equal(h.published(), published);
    assert.equal(bridge.getStats().playing, true);
    assert.equal(bridge.getStats().beat, 0.5);
    assert.equal(bridge.engine._mediaBuffer, buffer);
    assert.equal(live.canceled(), 0); assert.equal(live.allocated(), 1);
    assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore), before);
    bridge.writable = false;
    await assert.rejects(bridge.dispatch(h.command('a', {mute:true})), /viewer/);
    bridge.writable = true;
    await bridge.redo();
    assert.equal(bridge.mediaControls.tracks[0].mute, true);
  } finally { await h.close(); }
});

test('buffer allocation rejection retains the previous media authority and permits a later edit retry', async () => {
  const h = await setup(), {bridge} = h;
  try {
    const live = playingMedia(bridge);
    const before = bridge.captureCheckpoint(bridge.combinedStore), revision = bridge.revision;
    const controls = bridge.mediaControls, buffer = bridge.engine._mediaBuffer;
    const allocate = bridge.engine.context.createBuffer;
    bridge.engine.context.createBuffer = () => { throw new Error('Injected buffer allocation failure'); };
    const command = h.command('b', {mute:true});
    await assert.rejects(bridge.dispatch(command), /Injected buffer allocation failure/);
    assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore), before);
    assert.deepEqual(bridge.mediaControls, controls);
    assert.equal(bridge.revision, revision); assert.equal(h.published(), 0);
    assert.equal(bridge.engine._mediaBuffer, buffer);
    assert.equal(bridge.getStats().playing, true); assert.equal(live.canceled(), 0);
    bridge.engine.context.createBuffer = allocate;
    await bridge.dispatch(command);
    assert.equal(bridge.mediaControls.tracks[1].mute, true);
    assert.equal(bridge.getStats().playing, false); assert.equal(live.canceled(), 1);
  } finally { await h.close(); }
});

test('media-only checkpoints capture the queued control state, preserve sources and retain dirty work on failure', async () => {
  const h = await setup(), {bridge, bytes} = h;
  let release;
  try {
    bridge.checkpoint = BridgeController.prototype.checkpoint;
    bridge.recoveryBaselineKnown = true;
    bridge.snapshots = {token:'a'.repeat(32),latest:{project:bridge.project,mediaBytes:bytes,savedAt:null},previous:null};
    bridge._saveQueue = new Promise(resolve => { release = resolve; });
    const written = [];
    bridge.combinedStore.combined.save = async (data, token) => {
      written.push({state:decodeBridgeBundle(data),token});
      return (written.length === 1 ? 'b' : 'c').repeat(32);
    };
    await bridge.dispatch(h.command('a', {gain:0.2}));
    const first = bridge.checkpoint();
    await bridge.dispatch(h.command('a', {gain:0.3}));
    const second = bridge.checkpoint();
    release();
    await Promise.all([first, second]);
    assert.deepEqual(written.map(item => [item.state.mix.tracks[0].gain, item.token]),
      [[0.2,'a'.repeat(32)],[0.3,'b'.repeat(32)]]);
    for (const item of written) assertSources(item.state.mediaBytes, bytes);
    assert.equal(summary(bridge.snapshots.previous.mediaBytes).tracks[0].gain, 0.2);
    const acknowledged = structuredClone(bridge.snapshots);
    await bridge.dispatch(h.command('a', {gain:0.4}));
    bridge.combinedStore.combined.save = async () => { throw new Error('Injected quota or stale CAS'); };
    await assert.rejects(bridge.checkpoint(), /Injected quota or stale CAS/);
    assert.deepEqual(bridge.snapshots, acknowledged);
    assert.equal(bridge.dirty, true);
    assert.equal(bridge.mediaControls.tracks[0].gain, 0.4);
    assertSources(bridge.captureCheckpoint(bridge.combinedStore).mediaBytes, bytes);
  } finally { release?.(); await h.close(); }
});

test('media-control history keeps exact undo packages within the existing byte and entry budgets', async () => {
  const h = await setup();
  try {
    const history = new BridgeStateHistory(h.project, h.bytes, {entryLimit:3, byteLimit:h.bytes.byteLength * 2});
    for (const gain of [0.2, 0.3, 0.4, 0.5, 0.6]) {
      history.prepareMediaCommand({type:'media.track.set',id:'a',values:{gain},expectedRevision:0}).commit();
      assert.ok(history.historyMediaBytes <= h.bytes.byteLength * 2);
      assert.ok(history.undoDepth + history.redoDepth <= 3);
    }
    const current = history.readMedia();
    history.prepareUndo().commit();
    const controls = history.mediaControls;
    controls.tracks[0].gain = 0;
    assert.notEqual(history.mediaControls.tracks[0].gain, 0);
    assert.equal(history.prepareMediaCommand({type:'media.track.set',id:'a',
      values:{gain:history.mediaControls.tracks[0].gain},expectedRevision:0}), null);
    assert.equal(history.redoDepth, 1);
    history.prepareRedo().commit();
    assert.deepEqual(history.readMedia(), current);
    assertSources(current, h.bytes);
  } finally { await h.close(); }
});
