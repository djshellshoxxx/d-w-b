import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionHost, SessionClient } from '../src/core/session.js';
import { BridgeController } from '../src/core/bridge-controller.js';
import { ToolController } from '../src/core/tool-controller.js';
import { createProject, applyCommand } from '../src/core/project.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';

// Real BroadcastChannel messages in Node, with only the browser lock and
// recovery boundaries substituted. Native Web Locks/IndexedDB remain browser tests.
test('standalone checkpoint, Bridge edit, disconnect, and stopped detach over BroadcastChannel', async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const oldDocument = globalThis.document;
  const oldLocation = globalThis.location;
  const session = `test-${crypto.randomUUID()}`;
  globalThis.document = new EventTarget();
  globalThis.location = { search: `?session=${session}` };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { request: async (_name, _options, callback) => callback({ name: 'test lock' }) },
  } });
  const tool = new ToolController('mixer');
  let remote = { ...createProject(), name: 'Bridge fixture' };
  let revision = 0;
  let mediaAttached = false;
  let recovery;
  tool.checkpoint = async () => { recovery = structuredClone(tool.project); };
  const host = new SessionHost({
    session,
    getSnapshot: () => ({ project: remote, revision, stats: { playing: false, state: 'idle', beat: 0 }, mediaAttached }),
    onCommand: async command => { remote = applyCommand(remote, command); revision++; },
    onAction: async () => { throw new Error('No playback in this fixture.'); },
  });
  try {
    await tool.dispatch({ type: 'project.rename', name: 'Local fixture' });
    assert.equal(await host.start(), true);
    await tool.connect();
    assert.equal(tool.mode, 'connected');
    assert.equal(recovery.name, 'Local fixture');
    assert.equal(tool.project.name, 'Bridge fixture');
    assert.equal(tool.engine._closed, true);
    await tool.dispatch({ type: 'project.rename', name: 'Connected edit' });
    assert.equal(remote.name, 'Connected edit');
    assert.equal(tool.project.name, 'Connected edit');
    assert.equal(tool.revision, 1);
    // Exercise the actual wire, not a direct call to SessionClient.accept.
    async function publishAndReceive(attached, advance) {
      const received = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          tool.client.removeEventListener('snapshot', listener);
          reject(new Error('No media completeness snapshot received'));
        }, 2000);
        function listener(event) {
          clearTimeout(timer);
          resolve(event.detail);
        }
        tool.client.addEventListener('snapshot', listener, {once:true});
      });
      mediaAttached = attached;
      if (advance) revision++;
      host.publish();
      return received;
    }
    assert.equal((await publishAndReceive(true,true)).mediaAttached,true);
    await assert.rejects(tool.save(),/attached audio/);
    await assert.rejects(tool.detach(),/attached audio/);
    assert.equal((await publishAndReceive(false,false)).mediaAttached,true);
    await assert.rejects(tool.detach(),/attached audio/);
    assert.equal((await publishAndReceive(false,true)).mediaAttached,false);
    assert.deepEqual(tool.captureExportProject(),remote);
    const disconnected = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { tool.removeEventListener('change', listener); reject(new Error('No disconnect received')); }, 2000);
      function listener() {
        if (tool.mode !== 'disconnected') return;
        clearTimeout(timer);
        tool.removeEventListener('change', listener);
        resolve();
      }
      tool.addEventListener('change', listener);
    });
    host.close();
    await disconnected;
    assert.equal(tool.project.name, 'Connected edit');
    await assert.rejects(tool.dispatch({ type: 'project.rename', name: 'Rejected edit' }), /reconnect|detach/i);
    await tool.detach();
    assert.equal(tool.mode, 'standalone');
    assert.equal(tool.project.name, 'Connected edit');
    assert.equal(tool.engine.getStats().playing, false);
    assert.equal(tool.engine._closed, false);
    assert.equal(recovery.name, 'Local fixture');
  } finally {
    host.close();
    tool.close();
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator); else delete globalThis.navigator;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
  }
});


// Control the recovery boundary explicitly: no sleeps or fake success signals.
test('looped combined recovery claims stopped ownership and accepts peer loop edits without transferring audio', async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const oldDocument = globalThis.document, oldLocation = globalThis.location;
  globalThis.document = new EventTarget();
  globalThis.location = {search:''};
  Object.defineProperty(globalThis, 'navigator', {configurable:true, value:{
    locks:{request:async (_name, _options, callback) => callback({name:'test lock'})},
  }});
  const bridge = new BridgeController('loop-recovery-' + crypto.randomUUID());
  const tool = new ToolController('mixer');
  const project = createProject(), mediaBytes = await bridgeMediaFixture();
  const previous = {...project,transport:{...project.transport,loop:false}};
  const pair = {token:'a'.repeat(32),latest:{project,mediaBytes,savedAt:null},
    previous:{project:previous,mediaBytes:mediaBytes.slice(0),savedAt:null}};
  bridge.combinedStore.read = async () => structuredClone(pair);
  bridge.legacyStore.read = async () => assert.fail('Existing combined media must not consult legacy recovery');
  bridge.queueSave = () => {};
  tool.checkpoint = async () => {};
  try {
    assert.equal(await bridge.claim(), true);
    assert.equal(bridge.store, bridge.combinedStore);
    assert.equal(bridge.recoveryBaselineKnown, true);
    assert.equal(bridge.getStats().playing, false);
    assert.equal(bridge.engine.context, null);
    assert.equal(bridge.hasAttachedMix, true);
    assert.equal(bridge.undoDepth, 0);
    assert.deepEqual(bridge.snapshots, pair);
    assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore), {project,mediaBytes});
    await tool.connect(bridge.session);
    assert.equal(tool.mode, 'connected');
    assert.equal(tool.project.transport.loop, true);
    assert.equal(tool.hasAttachedMix, true);
    assert.equal(tool.engine._closed, true);
    await tool.dispatch({type:'transport.set',values:{loop:false}});
    assert.equal(bridge.project.transport.loop, false);
    assert.equal(tool.project.transport.loop, false);
    await tool.dispatch({type:'transport.set',values:{loop:true,loopStart:1,loopEnd:3}});
    assert.equal(bridge.project.transport.loop, true);
    assert.deepEqual(tool.project, bridge.project);
    assert.equal(bridge.undoDepth, 2);
    assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore).mediaBytes, mediaBytes);
    const snapshot = bridge.capturePeerSnapshot();
    assert.equal(snapshot.mediaAttached, true);
    assert.equal(Object.hasOwn(snapshot, 'mediaBytes'), false);
    assert.equal(Object.hasOwn(tool.project, 'mediaBytes'), false);
    await assert.rejects(tool.save(), /attached audio/);
    await assert.rejects(tool.detach(), /attached audio/);
    await bridge.undo();
    assert.equal(bridge.project.transport.loop, false);
    assert.deepEqual(bridge.captureCheckpoint(bridge.combinedStore).mediaBytes, mediaBytes);
    assert.equal(bridge.getStats().playing, false);
  } finally {
    tool.close();
    bridge.close();
    await bridge._recoveryClose;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator); else delete globalThis.navigator;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
  }
});

test('Bridge claim withholds peer handshake and writes until locked recovery completes', async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const oldDocument = globalThis.document;
  globalThis.document = new EventTarget();
  let locks = 0;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { request: async (_name, _options, callback) => { locks++; return callback({ name: 'test lock' }); } },
  } });
  const bridge = new BridgeController(`test-${crypto.randomUUID()}`);
  bridge.combinedStore.read = async () => ({token:null,latest:null,previous:null});
  const recovered = { ...createProject(), name: 'Authoritative recovered project' };
  const recoveryObservations = [];
  bridge.addEventListener('status', () => {
    if (bridge.engine.project?.name === recovered.name) recoveryObservations.push({
      project:bridge.project.name, undo:bridge.undoDepth, redo:bridge.redoDepth, baseline:bridge.recoveryBaselineKnown
    });
  });
  let releaseRead, enteredRead;
  const entered = new Promise(resolve => { enteredRead = resolve; });
  bridge.store.read = () => new Promise(resolve => { releaseRead = resolve; enteredRead(); });
  const client = new SessionClient('mixer', bridge.session);
  try {
    const first = bridge.claim();
    await entered;
    const second = bridge.claim();
    assert.equal(bridge.writable, false);
    assert.equal(bridge.host.active, false);
    assert.equal(bridge.host.channel, undefined);
    assert.equal(locks, 1);
    await assert.rejects(bridge.dispatch({type:'project.rename', name:'Premature edit'}), /viewer/);
    releaseRead({latest:{project:recovered,savedAt:'2026-11-29T00:00:00.000Z'},previous:null});
    assert.equal(await first, true);
    assert.equal(await second, true);
    assert.equal(locks, 1);
    const received = new Promise(resolve => client.addEventListener('snapshot', e => resolve(e.detail), {once:true}));
    await client.connect();
    assert.deepEqual((await received).project, recovered);
    assert.equal(bridge.getStats().playing, false);
    assert.ok(recoveryObservations.length > 0);
    for (const state of recoveryObservations) assert.deepEqual(state,{project:recovered.name,undo:0,redo:0,baseline:true});
  } finally {
    releaseRead?.({latest:null,previous:null});
    client.close();
    bridge.close();
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator); else delete globalThis.navigator;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
  }
});

test('closing Bridge during locked recovery cannot publish or adopt the delayed snapshot', async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const oldDocument = globalThis.document;
  globalThis.document = new EventTarget();
  let released = false;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { request: async (_name, _options, callback) => { await callback({name:'test lock'}); released = true; } },
  } });
  const bridge = new BridgeController(`test-${crypto.randomUUID()}`);
  bridge.combinedStore.read = async () => ({token:null,latest:null,previous:null});
  const original = structuredClone(bridge.project);
  let releaseRead, enteredRead;
  const entered = new Promise(resolve => { enteredRead = resolve; });
  bridge.store.read = () => new Promise(resolve => { releaseRead = resolve; enteredRead(); });
  try {
    const pending = bridge.claim();
    await entered;
    bridge.close();
    releaseRead({latest:{project:{...original,name:'Late recovery'},savedAt:'2026-11-29T00:00:00.000Z'},previous:null});
    assert.equal(await pending, false);
    assert.equal(bridge.writable, false);
    assert.equal(bridge.host.active, false);
    assert.equal(bridge.host.channel, null);
    assert.equal(released, true);
    assert.deepEqual(bridge.project, original);
  } finally {
    releaseRead?.({latest:null,previous:null});
    bridge.close();
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator); else delete globalThis.navigator;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
  }
});


for (const fail of [false, true]) {
  test('Bridge close drains active checkpoint and cancels queued write (' + (fail ? 'failure' : 'success') + ')', async () => {
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const oldDocument = globalThis.document;
    globalThis.document = new EventTarget();
    let held = false, released;
    const lockDone = new Promise(resolve => { released = resolve; });
    Object.defineProperty(globalThis, 'navigator', { configurable:true, value:{
      locks:{request:async (_name, _options, callback) => {
        held = true;
        try { return await callback({name:'test lock'}); }
        finally { held = false; released(); }
      }},
    }});
    const bridge = new BridgeController('checkpoint-' + crypto.randomUUID());
    bridge.combinedStore.read = async () => ({token:null,latest:null,previous:null});
    bridge.store.read = async () => ({latest:null,previous:null});
    let finishWrite, enterWrite, writes = 0;
    const entered = new Promise(resolve => { enterWrite = resolve; });
    bridge.store.saveIfCurrent = project => new Promise((resolve,reject) => {
      writes++;
      finishWrite = () => fail ? reject(new Error('Injected transaction failure')) :
        resolve({latest:{project,savedAt:'2026-11-29T00:00:00.000Z'},previous:null});
      enterWrite();
    });
    try {
      assert.equal(await bridge.claim(), true);
      const first = bridge.checkpoint().then(() => null, error => error);
      await entered;
      const queued = bridge.checkpoint().then(() => null, error => error);
      bridge.close();
      bridge.close();
      assert.equal(bridge.host.active, false);
      assert.equal(bridge.writable, false);
      assert.equal(held, true);
      assert.equal(writes, 1);
      finishWrite();
      const result = await first;
      if (fail) assert.match(result.message, /Injected transaction failure/);
      else assert.equal(result, null);
      assert.match((await queued).message, /viewer/);
      await lockDone;
      assert.equal(held, false);
      assert.equal(writes, 1);
    } finally {
      finishWrite?.();
      bridge.close();
      if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator); else delete globalThis.navigator;
      if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    }
  });
}


// Real BroadcastChannel: a connecting tool can miss its first hello while the
// owner channel is not yet active, or its first welcome. The existing deadline
// and recovery gating must remain intact; a host pulse can prompt a new hello.
for (const missed of ['hello', 'welcome']) {
  test('Bridge handshake recovers after missed initial ' + missed, async () => {
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
      locks: { request: async (_name, _options, callback) => callback({ name: 'test lock' }) },
    } });
    const session = 'handshake-' + crypto.randomUUID();
    const project = { ...createProject(), name: 'Recovered owner' };
    const host = new SessionHost({
      session,
      getSnapshot: () => ({ project, revision: 7, stats: { playing: false }, mediaAttached: false }),
      onCommand: async () => assert.fail('Unexpected edit during handshake'),
      onAction: async () => assert.fail('Unexpected action during handshake'),
    });
    const client = new SessionClient('mixer', session);
    const observer = new BroadcastChannel('daewaeb:session:' + session);
    let connection, timer, helloCount = 0, dropped = false;
    const sendHello = client.send.bind(client);
    client.send = (type, ...args) => {
      if (type === 'hello') helloCount++;
      return sendHello(type, ...args);
    };
    try {
      const firstHello = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Initial hello not observed')), 2000);
        observer.onmessage = ({ data }) => {
          if (data.sender === client.id && data.type === 'hello') {
            clearTimeout(timer);
            resolve();
          }
        };
      });
      // Attach a rejection handler immediately, even if host startup fails.
      firstHello.catch(() => {});
      if (missed === 'welcome') {
        const send = host.send.bind(host);
        host.send = (type, ...args) => {
          if (type === 'welcome' && !dropped) { dropped = true; return; }
          return send(type, ...args);
        };
        assert.equal(await host.start(), true);
      }
      let received;
      client.addEventListener('snapshot', event => { received = event.detail; });
      connection = client.connect();
      connection.catch(() => {});
      await firstHello;
      if (missed === 'hello') {
        assert.equal(host.active, false);
        assert.equal(received, undefined);
        assert.equal(await host.start(), true);
      }
      await connection;
      assert.equal(client.mode, 'connected');
      assert.equal(client.host, host.id);
      assert.equal(client.epoch, host.epoch);
      assert.equal(client.revision, 7);
      assert.deepEqual(received.project, project);
      assert.equal(received.mediaAttached, false);
      if (missed === 'welcome') assert.equal(dropped, true);
      assert.equal(host.peers.size, 1);
      // The successful handshake must have been prompted by a second hello.
      assert.ok(helloCount >= 2, 'A missed handshake must send a second hello');
      assert.equal(client.resolveConnect, null);
    } finally {
      clearTimeout(timer);
      observer.close();
      client.close();
      host.close();
      await connection?.catch(() => {});
      if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
      else delete globalThis.navigator;
    }
  });
}

test('real Bridge controller fences connected and owner-local cancellation without granting recovery edits', {timeout:15000}, async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const oldDocument = globalThis.document, oldLocation = globalThis.location;
  globalThis.document = new EventTarget();
  globalThis.location = {search:''};
  Object.defineProperty(globalThis, 'navigator', {configurable:true,value:{
    locks:{request:async (_name,_options,callback)=>callback({name:'test lock'})},
  }});
  const bridge = new BridgeController('transport-' + crypto.randomUUID());
  const first = new ToolController('mixer'), second = new ToolController('piano-roll');
  bridge.combinedStore.read = async () => ({token:null,latest:null,previous:null});
  bridge.legacyStore.read = async () => ({latest:null,previous:null});
  bridge.queueSave = () => {};
  first.checkpoint = second.checkpoint = async () => {};
  let releaseAudio, releaseQueue, enteredAudio, receivedPlay;
  const audioGate = new Promise(resolve => {releaseAudio=resolve;});
  const audioEntered = new Promise(resolve => {enteredAudio=resolve;});
  const queueGate = new Promise(resolve => {releaseQueue=resolve;});
  const playReceived = new Promise(resolve => {receivedPlay=resolve;});
  let reanchors = 0;
  try {
    assert.equal(await bridge.claim(),true);
    await first.connect(bridge.session);
    await second.connect(bridge.session);
    const engine = bridge.engine;
    // Only the browser context/resumption and actual DSP allocation are
    // substituted. start/stop/pause/panic and their operation guards are real.
    engine.context = {state:'running',currentTime:0,close:async function(){this.state='closed';}};
    engine._runningContext = async () => {enteredAudio();await audioGate;return engine.context;};
    engine._reanchor = () => {reanchors++;};
    const revision = bridge.revision, project = structuredClone(bridge.project);
    const pending = first.play();
    const canceled = assert.rejects(pending,/superseded/i);
    canceled.catch(()=>{});
    await audioEntered;
    const old = bridge.host.transportGeneration;
    await second.stop();
    assert.equal(bridge.host.transportGeneration,old+1);
    assert.equal(engine.playing,false);
    releaseAudio();
    await canceled;
    assert.equal(reanchors,0);
    assert.equal(engine.playing,false);
    assert.equal(bridge.revision,revision);
    assert.deepEqual(bridge.project,project);
    const receive = bridge.host.receive.bind(bridge.host);
    bridge.host.receive = message => {
      receive(message);
      if (message.type==='request' && message.action==='play') receivedPlay();
    };
    bridge.host.queue = queueGate;
    const queued = first.play();
    const rejected = assert.rejects(queued,/superseded/i);
    rejected.catch(()=>{});
    await playReceived;
    const localGeneration = bridge.host.transportGeneration;
    bridge.stop();
    assert.equal(bridge.host.transportGeneration,localGeneration+1);
    releaseQueue();
    await rejected;
    assert.equal(reanchors,0);
    bridge.migrating = true;
    try {
      await assert.rejects(bridge.dispatch({type:'project.rename',name:'Forbidden'}),/migration/i);
      const beforePanic = bridge.host.transportGeneration;
      await second.panic();
      assert.equal(bridge.host.transportGeneration,beforePanic+1);
      assert.equal(bridge.revision,revision);
      assert.deepEqual(bridge.project,project);
    } finally { bridge.migrating=false; }
    await second.play();
    assert.equal(reanchors,1);
    assert.equal(engine.playing,true);
    bridge.pause();
    assert.equal(engine.playing,false);
  } finally {
    releaseAudio(); releaseQueue();
    first.close(); second.close(); bridge.close();
    await bridge._recoveryClose;
    if (originalNavigator) Object.defineProperty(globalThis,'navigator',originalNavigator);else delete globalThis.navigator;
    if (oldDocument===undefined) delete globalThis.document;else globalThis.document=oldDocument;
    if (oldLocation===undefined) delete globalThis.location;else globalThis.location=oldLocation;
  }
});
