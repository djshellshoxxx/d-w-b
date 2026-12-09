import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeController } from '../src/core/bridge-controller.js';
import { ToolController } from '../src/core/tool-controller.js';
import { SessionClient, SessionHost } from '../src/core/session.js';
import { createProject, applyCommand } from '../src/core/project.js';
import { decodeMediaMix, encodeMediaMix } from '../src/core/media-mix.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';

const controls = () => ({name:'Peer mix', masterGain:0.5,
  tracks:[{id:'a',name:'a.wav',gain:0.75,pan:-1,mute:false,solo:false}]});
const snapshot = (revision = 5, mediaControls = controls()) =>
  ({project:createProject(),revision,stats:null,mediaAttached:true,mediaControls});

test('peer media controls are validated, copied and ordered without weakening completeness', () => {
  const client = new SessionClient('mixer');
  const accepted = snapshot();
  const expected = structuredClone(accepted.mediaControls);
  let delivered;
  client.addEventListener('snapshot', event => { delivered = event.detail.mediaControls; });
  client.accept(accepted);
  assert.deepEqual(client.mediaControls, expected);
  accepted.mediaControls.tracks[0].gain = 0;
  delivered.tracks[0].gain = 0;
  const copy = client.mediaControls;
  copy.tracks[0].gain = 0;
  assert.deepEqual(client.mediaControls, expected);
  const replay = snapshot(5);
  replay.mediaControls.tracks[0].gain = 0.2;
  client.accept(replay);
  assert.deepEqual(client.mediaControls, expected, 'equal revisions cannot replace accepted control values');
  client.accept({...snapshot(5),mediaAttached:false,mediaControls:null});
  assert.equal(client.mediaAttached, true);
  assert.deepEqual(client.mediaControls, expected);
  client.accept({...snapshot(4),mediaControls:null});
  assert.deepEqual(client.mediaControls, expected);
  client.accept({...snapshot(6),mediaAttached:false,mediaControls:null});
  assert.equal(client.mediaAttached, false);
  assert.equal(client.mediaControls, null);
  const oldHost = snapshot(7);
  delete oldHost.mediaControls;
  client.accept(oldHost);
  assert.equal(client.mediaAttached, true);
  assert.equal(client.mediaControls, null, 'cached v2 hosts remain usable without stem controls');
});

test('malformed media metadata rejects before client state changes or accessors run', () => {
  const client = new SessionClient('mixer');
  const prior = snapshot(5);
  client.accept(prior);
  const invalid = [
    undefined, {}, {...controls(),extra:true}, {...controls(),name:''},
    {...controls(),name:'x'.repeat(81)}, {...controls(),name:'Bad\u0000name'},
    {...controls(),masterGain:NaN}, {...controls(),masterGain:Infinity},
    {...controls(),masterGain:'0.5'}, {...controls(),masterGain:1.1},
    {...controls(),tracks:[]}, {...controls(),tracks:new Array(2)},
    {...controls(),tracks:Array.from({length:9},(_,i) => ({...controls().tracks[0],id:String(i)}))},
    {...controls(),tracks:[controls().tracks[0],controls().tracks[0]]},
  ];
  for (const [field,value] of [['bytes',new ArrayBuffer(1)],['audio',{}],['gain',NaN],
    ['pan',2],['mute',0],['solo','false'],['id','bad id'],['name','\u0001']]) {
    const mix = controls(); mix.tracks[0][field] = value; invalid.push(mix);
  }
  const extraArray = controls(); extraArray.tracks.extra = true; invalid.push(extraArray);
  let getters = 0;
  const accessor = controls();
  Object.defineProperty(accessor.tracks[0],'gain',{enumerable:true,get() { getters++; return 0; }});
  invalid.push(accessor);
  const arrayAccessor = controls();
  Object.defineProperty(arrayAccessor.tracks,'0',{enumerable:true,get() { getters++; return controls().tracks[0]; }});
  invalid.push(arrayAccessor);
  for (const mediaControls of invalid) {
    assert.throws(() => client.accept({...snapshot(6),mediaControls}), TypeError);
    assert.equal(client.revision, 5);
    assert.deepEqual(client.mediaControls, prior.mediaControls);
    assert.equal(client.mediaAttached, true);
  }
  const fieldAccessor = snapshot(6);
  Object.defineProperty(fieldAccessor,'mediaControls',{enumerable:true,get() { getters++; return controls(); }});
  assert.throws(() => client.accept(fieldAccessor), TypeError);
  assert.equal(getters, 0);
  assert.throws(() => client.accept({...snapshot(6),mediaAttached:false}), /media/i);
  assert.equal(client.revision, 5);
  const eight = controls();
  eight.tracks = Array.from({length:8},(_,i) => ({...eight.tracks[0],id:'stem-'+i}));
  client.accept({...snapshot(6),mediaControls:eight});
  assert.equal(client.mediaControls.tracks.length, 8);
});

function globals() {
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const previousDocument = globalThis.document, previousLocation = globalThis.location;
  globalThis.document = new EventTarget();
  globalThis.location = {search:''};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{
    locks:{request:async (_name,_options,callback) => callback({name:'substituted lock'})},
  }});
  return () => {
    if (previousNavigator) Object.defineProperty(globalThis,'navigator',previousNavigator);
    else delete globalThis.navigator;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  };
}

function until(target, condition) {
  if (condition()) return Promise.resolve();
  return new Promise((resolve,reject) => {
    const timer = setTimeout(() => { target.removeEventListener('change',listener);
      reject(new Error('Expected connected state did not arrive')); }, 3000);
    function listener() {
      if (!condition()) return;
      clearTimeout(timer); target.removeEventListener('change',listener); resolve();
    }
    target.addEventListener('change',listener);
  });
}

function noBinary(value) {
  assert.equal(value instanceof ArrayBuffer || ArrayBuffer.isView(value), false);
  if (value && typeof value === 'object') for (const child of Object.values(value)) noBinary(child);
}

test('real BroadcastChannel stem commands update one owner and reject queued intent after same-ID media replacement', async () => {
  const restore = globals();
  const bridge = new BridgeController('stems-' + crypto.randomUUID());
  const first = new ToolController('mixer'), second = new ToolController('mixer');
  const messages = [];
  const observer = new BroadcastChannel('daewaeb:session:' + bridge.session);
  observer.onmessage = event => messages.push(event.data);
  let release;
  try {
    const mediaBytes = await bridgeMediaFixture(), project = createProject();
    bridge.combinedStore.read = async () => ({token:'a'.repeat(32),
      latest:{project,mediaBytes,savedAt:null},previous:null});
    bridge.queueSave = () => {};
    bridge.checkpoint = async () => {};
    first.checkpoint = second.checkpoint = async () => {};
    assert.equal(await bridge.claim(), true);
    await first.connect(bridge.session); await second.connect(bridge.session);
    assert.deepEqual(first.mediaControls, bridge.mediaControls);
    assert.equal(first.mediaControls.tracks.length, 2);
    assert.equal(first.engine._closed, true); assert.equal(second.engine._closed, true);
    const copy = first.mediaControls; copy.tracks[0].gain = 0;
    assert.equal(first.mediaControls.tracks[0].gain, 0.75);
    const received = until(second, () => second.revision === 1);
    await first.dispatch({type:'media.track.set',expectedRevision:0,id:'a',values:{gain:0.2}});
    await received;
    assert.equal(bridge.mediaControls.tracks[0].gain, 0.2);
    assert.deepEqual(second.mediaControls, bridge.mediaControls);
    assert.equal(bridge.undoDepth, 1);
    await assert.rejects(first.client.request('command',{
      type:'media.track.set',expectedRevision:0,id:'a',values:{gain:0.1},
    }), /changed before this media edit/i);
    assert.equal(bridge.revision, 1);

    // Hold the actual client queue. Its envelope will use the newer revision
    // after replacement, while the gesture must retain its original revision.
    first.client.queue = new Promise(resolve => { release = resolve; });
    const intent = {type:'media.track.set',expectedRevision:1,id:'a',values:{gain:0.1}};
    const stale = first.dispatch(intent);
    const rejected = assert.rejects(stale, /changed before this media edit/i);
    const replacement = encodeMediaMix({...decodeMediaMix(mediaBytes),name:'Different package, same IDs'});
    const replaced = until(first, () => first.revision === 2);
    await bridge.replaceWholeState({project,mediaBytes:replacement}, 'Replacement attached');
    await replaced;
    intent.expectedRevision = 2;
    intent.values.gain = 0.9;
    let canceled = 0;
    bridge.engine.playing = true;
    bridge.engine._position = 0.5;
    bridge.engine._voices.add({start:0,end:Infinity,cancel() { canceled++; }});
    const before = bridge.captureCheckpoint(bridge.combinedStore);
    release(); await rejected;
    assert.equal(bridge.revision, 2); assert.equal(bridge.undoDepth, 2);
    assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore), before);
    assert.equal(bridge.getStats().playing, true); assert.equal(canceled, 0);
    assert.equal(first.mediaControls.name, 'Different package, same IDs');
    await assert.rejects(first.save(), /attached audio/);
    await assert.rejects(first.detach(), /attached audio/);
    assert.ok(messages.some(message => message.type === 'request' &&
      message.payload?.expectedRevision === 1 && message.revision === 2));
    for (const message of messages) { assert.equal(message.version, 3); noBinary(message); }
    const disconnected = until(first, () => first.mode === 'disconnected');
    bridge.close(); await disconnected;
    assert.equal(first.hasAttachedMix, true);
    await assert.rejects(first.dispatch({type:'media.track.set',expectedRevision:2,id:'a',values:{mute:true}}), /reconnect|detach/i);
    await assert.rejects(first.detach(), /attached audio/);
  } finally {
    release?.(); observer.close(); first.close(); second.close(); bridge.close();
    await bridge._recoveryClose; restore();
  }
});

test('v3 hosts without controls support ordinary edits and retain incomplete-copy guards', async () => {
  const restore = globals();
  const tool = new ToolController('mixer');
  let project = createProject(), revision = 0, edits = 0;
  const host = new SessionHost({session:'old-host-' + crypto.randomUUID(),
    getSnapshot: () => ({project,revision,stats:{state:'idle',playing:false},mediaAttached:true}),
    onCommand: command => { project = applyCommand(project,command); revision++; edits++; },
    onAction: () => {},
  });
  try {
    tool.checkpoint = async () => {};
    await host.start(); await tool.connect(host.session);
    assert.equal(tool.hasAttachedMix, true);
    assert.equal(tool.mediaControls, null);
    await assert.rejects(tool.dispatch({type:'media.master.set',expectedRevision:0,values:{gain:0.1}}), /controls.*unavailable|support/i);
    assert.equal(edits, 0);
    await tool.dispatch({type:'project.rename',name:'Supported project edit'});
    assert.equal(project.name, 'Supported project edit'); assert.equal(edits, 1);
    assert.equal(tool.mediaControls, null);
    await assert.rejects(tool.save(), /attached audio/);
    await assert.rejects(tool.detach(), /attached audio/);
    const connectedRevision = tool.revision;
    tool.client.receive({app:'daewaeb',version:1,session:host.session,sender:host.id,
      epoch:host.epoch,type:'snapshot',snapshot:{...snapshot(99),mediaAttached:false,mediaControls:null}});
    assert.equal(tool.revision, connectedRevision);
    assert.equal(tool.hasAttachedMix, true);
  } finally { host.close(); tool.close(); restore(); }
});


test('queued host commands and actions cannot outlive a replaced peer handshake', async () => {
  for (const action of ['command', 'preview']) {
    for (const [replace, disconnect] of [[false,false],[false,true],[true,false],[true,true]]) {
      let effects = 0;
      const host = new SessionHost({session:'queued-peer', getSnapshot:() => snapshot(0),
        onCommand:() => { effects++; }, onAction:() => { effects++; }});
      const responses = [];
      host.active = true;
      host.send = (type, values) => { if (type === 'response') responses.push(values); };
      const receive = (type, values = {}) => host.receive({
        app:'daewaeb',version:3,session:host.session,sender:'peer',
        epoch:host.epoch,type,...values,
      });
      let release;
      try {
        receive('hello',{kind:'mixer'});
        receive('ready');
        host.queue = new Promise(resolve => { release = resolve; });
        receive('request',{requestId:'queued',action,revision:0,payload:{},transportGeneration:host.transportGeneration,deadline:performance.timeOrigin+performance.now()+5000});
        if (replace) {
          receive('hello',{kind:'mixer'});
          receive('ready');
        }
        if (disconnect) host.disconnect('peer');
        release();
        await host.queue;
        const accepted = !replace && !disconnect;
        const scenario = `${action}: replace=${replace}, disconnect=${disconnect}`;
        assert.equal(effects, accepted ? 1 : 0, scenario);
        assert.equal(responses.length, 1, scenario);
        assert.equal(responses[0].ok, accepted, scenario);
        if (!accepted) assert.match(responses[0].error, /connection ended/i, scenario);
        if (replace && !disconnect) {
          receive('request',{requestId:'fresh',action,revision:0,payload:{},transportGeneration:host.transportGeneration,deadline:performance.timeOrigin+performance.now()+5000});
          await host.queue;
          assert.equal(effects, 1, 'the current handshake can still act');
          assert.equal(responses[1].ok, true);
        }
      } finally { release?.(); host.close(); }
    }
  }
});
