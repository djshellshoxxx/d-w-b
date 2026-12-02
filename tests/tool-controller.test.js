import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolController } from '../src/core/tool-controller.js';
import { SessionClient } from '../src/core/session.js';
import { createProject } from '../src/core/project.js';

function harness() {
  const oldDocument = globalThis.document;
  const oldLocation = globalThis.location;
  const oldConnect = SessionClient.prototype.connect;
  globalThis.document = new EventTarget();
  globalThis.location = { search: '' };
  const controller = new ToolController('mixer');
  const remote = createProject();
  remote.name = 'Bridge project';
  let clients = 0;
  SessionClient.prototype.connect = async function () {
    clients++;
    this.accept({ project: remote, revision: 4, stats: null, mediaAttached: false });
    this.mode = 'connected';
  };
  return { controller, clients: () => clients, close() {
    controller.close();
    SessionClient.prototype.connect = oldConnect;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
  } };
}

test('connection serializes duplicate requests before saving standalone work', async () => {
  const h = harness();
  try {
    let release;
    const checkpoint = new Promise(resolve => { release = resolve; });
    let saves = 0;
    h.controller.checkpoint = () => { saves++; return checkpoint; };
    const first = h.controller.connect();
    const second = h.controller.connect();
    assert.equal(first, second);
    await Promise.resolve();
    release();
    await Promise.all([first, second]);
    assert.equal(saves, 1);
    assert.equal(h.clients(), 1);
    assert.equal(h.controller.mode, 'connected');
  } finally { h.close(); }
});

test('standalone edits cannot slip between attachment checkpoint and remote snapshot', async () => {
  const h = harness();
  try {
    let release;
    h.controller.checkpoint = () => new Promise(resolve => { release = resolve; });
    const original = structuredClone(h.controller.project);
    const connecting = h.controller.connect();
    await Promise.resolve();
    try {
      await assert.rejects(h.controller.dispatch({ type: 'project.rename', name: 'Late edit' }), /connect|attach/i);
      assert.deepEqual(h.controller.project, original);
    } finally {
      release();
      await connecting;
    }
    assert.deepEqual(h.controller.standaloneProject, original);
    assert.equal(h.controller.project.name, 'Bridge project');
  } finally { h.close(); }
});

test('failed pre-attachment checkpoint leaves the original standalone engine and project intact', async () => {
  const h = harness();
  try {
    const engine = h.controller.engine;
    const original = structuredClone(h.controller.project);
    h.controller.checkpoint = async () => { throw new Error('storage denied'); };
    await assert.rejects(h.controller.connect(), /storage denied/);
    assert.equal(h.controller.mode, 'standalone');
    assert.equal(h.controller.engine, engine);
    assert.equal(engine._closed, false);
    assert.deepEqual(h.controller.project, original);
    assert.equal(h.clients(), 0);
  } finally { h.close(); }
});

test('a pending replacement cannot overwrite the project during attachment', async () => {
  const h = harness();
  try {
    let release, releaseConnect;
    let calls = 0;
    h.controller.checkpoint = () => new Promise(resolve => {
      if (++calls === 1) release = resolve; else releaseConnect = resolve;
    });
    const original = structuredClone(h.controller.project);
    const replacement = h.controller.replaceProject({ ...original, name: 'Concurrent load' }, 'Loaded');
    const connecting = h.controller.connect();
    await Promise.resolve();
    release();
    try {
      await assert.rejects(replacement, /connection changed/);
      assert.deepEqual(h.controller.project, original);
    } finally {
      releaseConnect();
      await connecting;
    }
    assert.equal(h.controller.project.name, 'Bridge project');
  } finally { h.close(); }
});

test('closing while saving standalone work prevents a later Bridge client from opening', async () => {
  const h = harness();
  try {
    let release;
    h.controller.checkpoint = () => new Promise(resolve => { release = resolve; });
    const connecting = h.controller.connect();
    await Promise.resolve();
    h.controller.close();
    release();
    await assert.rejects(connecting, /closed/);
    assert.equal(h.clients(), 0);
    assert.equal(h.controller.client, null);
  } finally { h.close(); }
});

test('detached tool ignores late snapshots and status from its former client', async () => {
  const h = harness();
  try {
    h.controller.checkpoint = async () => {};
    await h.controller.connect();
    const old = h.controller.client;
    await h.controller.detach();
    const local = structuredClone(h.controller.project);
    old.dispatchEvent(new CustomEvent('snapshot', { detail: { project: { ...local, name: 'Late remote snapshot' }, revision: 5 } }));
    old.dispatchEvent(new CustomEvent('status', { detail: 'Late remote status' }));
    assert.equal(h.controller.mode, 'standalone');
    assert.deepEqual(h.controller.project, local);
    assert.equal(h.controller.getStats().playing, false);
  } finally { h.close(); }
});

test('connected media metadata blocks incomplete export, recovery and detach even after disconnect', async () => {
  const h = harness(), {controller} = h;
  try {
    controller.checkpoint = async () => {};
    await controller.connect();
    const client = controller.client;
    const project = structuredClone(controller.project);
    assert.deepEqual(controller.captureExportProject(),project);
    assert.throws(() => client.accept({project,revision:5,stats:null}),/completeness flag/);
    assert.equal(client.revision,4);
    client.accept({project,revision:5,stats:null,mediaAttached:true});
    await assert.rejects(controller.save(),/attached audio/);
    await assert.rejects(controller.exportWav(),/attached audio/);
    assert.throws(() => controller.captureCheckpoint(controller.store),/attached audio/);
    await assert.rejects(controller.detach(),/attached audio/);
    client.accept({project,revision:4,stats:null,mediaAttached:false});
    await assert.rejects(controller.detach(),/attached audio/);
    client.lose('Disconnected');
    assert.equal(controller.mode,'disconnected');
    await assert.rejects(controller.save(),/attached audio/);
    await assert.rejects(controller.detach(),/attached audio/);
    assert.equal(controller.client,client);
    // Reconnect to a fresh complete snapshot before normal stopped detach.
    await controller.connect();
    assert.notEqual(controller.client,client);
    await controller.detach();
    assert.equal(controller.mode,'standalone');
    assert.deepEqual(controller.captureExportProject(),project);
  } finally { h.close(); }
});

test('same-revision peer replay cannot downgrade an incomplete project and newer complete state can recover', async () => {
  const h = harness(), {controller} = h;
  try {
    controller.checkpoint = async () => {};
    await controller.connect();
    const client = controller.client;
    const project = structuredClone(controller.project);
    const observations = [];
    client.addEventListener('snapshot', event => observations.push({
      revision: client.revision, mediaAttached: client.mediaAttached,
      delivered: event.detail.mediaAttached,
    }));
    client.accept({project,revision:5,stats:null,mediaAttached:true});
    client.accept({project,revision:5,stats:null,mediaAttached:false});
    client.accept({project,revision:4,stats:null,mediaAttached:false});
    assert.deepEqual(observations, [
      {revision:5,mediaAttached:true,delivered:true},
      {revision:5,mediaAttached:true,delivered:true},
    ]);
    await assert.rejects(controller.save(),/attached audio/);
    await assert.rejects(controller.exportWav(),/attached audio/);
    assert.throws(() => controller.captureCheckpoint(controller.store),/attached audio/);
    await assert.rejects(controller.detach(),/attached audio/);
    client.accept({project,revision:6,stats:null,mediaAttached:false});
    assert.deepEqual(controller.captureExportProject(),project);
    await controller.detach();
    assert.equal(controller.mode,'standalone');
  } finally { h.close(); }
});
