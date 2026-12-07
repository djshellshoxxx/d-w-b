import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionHost, SessionClient } from '../src/core/session.js';
import { createProject, applyCommand } from '../src/core/project.js';

const envelope = (session, sender, type, extra = {}) => ({
  app: 'daewaeb', version: 3, session, sender, type, ...extra,
});
async function until(predicate) {
  const start = performance.now();
  while (!predicate()) {
    if (performance.now() - start > 2500) throw new Error('Timed out waiting for handshake fixture');
    await delay(5);
  }
}

test('public handshake retries retain the original deadline; targeted and late pulses cannot retry', { timeout: 12000 }, async t => {
  const session = `handshake-${crypto.randomUUID()}`;
  const sender = crypto.randomUUID();
  const client = new SessionClient('mixer', session);
  const wire = new BroadcastChannel(`daewaeb:session:${session}`);
  const send = client.send.bind(client);
  let hellos = 0;
  client.send = (type, ...args) => {
    if (type === 'hello') hellos++;
    return send(type, ...args);
  };
  t.after(() => { client.close(); wire.close(); });
  const connection = client.connect();
  const rejected = assert.rejects(connection, /Bridge did not respond/);
  rejected.catch(() => {});
  const timer = client.connectTimer;
  wire.postMessage(envelope(session, sender, 'pulse', { to: client.id }));
  for (let i = 0; i < 5; i++) {
    wire.postMessage(envelope(session, sender, 'pulse'));
    await until(() => hellos >= i + 2);
    assert.equal(hellos, i + 2, 'Only public pulses retry the hello');
    assert.equal(client.connectTimer, timer, 'A retry must not replace the deadline timer');
  }
  await rejected;
  assert.equal(client.mode, 'disconnected');
  assert.equal(client.channel, null);
  const count = hellos;
  client.receive(envelope(session, sender, 'pulse'));
  assert.equal(hellos, count, 'A late pulse must not reopen a disconnected session');
});

test('a queued command cannot cross a replaced peer handshake, but a fresh command can', { timeout: 12000 }, async t => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { request: async (_name, _options, callback) => callback({ name: 'test lock' }) },
  } });
  const session = `fence-${crypto.randomUUID()}`;
  const peerId = crypto.randomUUID();
  let project = createProject(), revision = 7, entered = false, mutations = 0;
  const originalName = project.name;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const host = new SessionHost({ session,
    getSnapshot: () => ({ project, revision, stats: {}, mediaAttached: false }),
    onCommand: async command => { project = applyCommand(project, command); revision++; mutations++; },
    onAction: async () => { entered = true; await gate; },
  });
  const wire = new BroadcastChannel(`daewaeb:session:${session}`);
  const responses = new Map();
  wire.onmessage = ({ data }) => { if (data.type === 'response') responses.set(data.requestId, data); };
  t.after(() => {
    release(); host.close(); wire.close();
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
  });
  assert.equal(await host.start(), true);
  const send = (type, extra = {}) => wire.postMessage(envelope(session, peerId, type, { epoch: host.epoch, to: host.id, ...extra }));
  send('hello', { kind: 'mixer' });
  await until(() => host.peers.has(peerId));
  send('ready');
  await until(() => host.peers.get(peerId)?.state === 'connected');
  const previous = host.peers.get(peerId);
  send('request', { requestId: 'gate', action: 'preview', payload: {}, transportGeneration: host.transportGeneration, deadline: performance.timeOrigin + performance.now() + 5000 });
  await until(() => entered);
  send('request', { requestId: 'stale', action: 'command', revision: 7, payload: { type: 'project.rename', name: 'Stale edit' } });
  send('hello', { kind: 'mixer' });
  await until(() => host.peers.get(peerId) !== previous);
  assert.equal(previous.state, 'connected');
  send('ready');
  await until(() => host.peers.get(peerId)?.state === 'connected');
  release();
  await until(() => responses.has('stale'));
  assert.equal(mutations, 0, 'A command from the replaced peer record must not edit the project');
  assert.equal(project.name, originalName);
  assert.equal(revision, 7);
  assert.equal(responses.get('stale').ok, false);
  assert.match(responses.get('stale').error, /Connection ended/);
  send('request', { requestId: 'fresh', action: 'command', revision: 7, payload: { type: 'project.rename', name: 'Fresh edit' } });
  await until(() => responses.has('fresh'));
  assert.equal(responses.get('fresh').ok, true);
  assert.equal(mutations, 1);
  assert.equal(project.name, 'Fresh edit');
  assert.equal(revision, 8);
});
