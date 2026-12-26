import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionHost, SessionClient } from '../src/core/session.js';
import { createProject } from '../src/core/project.js';

function welcome(client) {
  return { app: 'daewaeb', version: 3, session: client.session, sender: 'test-host', epoch: 'test-epoch', type: 'welcome', to: client.id, transportGeneration: 0,
    snapshot: { project: createProject(), revision: 0, mediaAttached: false, stats: {} } };
}
function freshClient() { return new SessionClient('mixer', `test-${crypto.randomUUID()}`); }
function assertDetached(client) {
  assert.equal(client.mode, 'disconnected');
  assert.equal(client.channel, null);
  assert.equal(client.resolveConnect, null);
  assert.equal(client.rejectConnect, null);
  assert.equal(client.pending.size, 0);
}

test('snapshot observer closing a connecting client cannot resurrect it', async () => {
  const client = freshClient();
  let ready = 0;
  const send = client.send.bind(client);
  client.send = (type, ...args) => { if (type === 'ready') ready++; return send(type, ...args); };
  try {
    const rejected = assert.rejects(client.connect(), /Detached/);
    client.addEventListener('snapshot', () => client.close(), { once: true });
    client.receive(welcome(client));
    await rejected;
    assertDetached(client);
    assert.equal(ready, 0);
    assert.equal(client.timer, undefined);
  } finally { client.close(); }
});

test('initial hello transmission failure cleans up the client immediately', async () => {
  const client = freshClient();
  client.send = () => { throw new Error('injected hello failure'); };
  try {
    await assert.rejects(client.connect(), /injected hello failure/);
    assertDetached(client);
  } finally { client.close(); }
});

test('ready transmission failure rejects handshake and closes the channel', async () => {
  const client = freshClient();
  const send = client.send.bind(client);
  client.send = (type, ...args) => { if (type === 'ready') throw new Error('injected ready failure'); return send(type, ...args); };
  const connection = client.connect();
  const rejected = assert.rejects(connection, /injected ready failure/);
  // Capture the old synchronous exception without leaving a promise outstanding.
  try {
    client.receive(welcome(client));
    await rejected;
    assertDetached(client);
    assert.equal(client.timer, undefined);
  } finally { client.close(); await rejected.catch(() => {}); }
});

test('failed detach notification must not retain peer command authority', () => {
  const host = new SessionHost({ session: `test-${crypto.randomUUID()}`, getSnapshot: () => ({}) });
  host.active = true;
  host.peers.set('peer', { state: 'connected' });
  const channel = new BroadcastChannel(host.session);
  channel.close();
  host.channel = channel;
  let updates = 0;
  host.addEventListener('peers', () => updates++);
  try {
    host.disconnect('peer');
    assert.equal(host.peers.get('peer').state, 'disconnected');
    assert.equal(updates, 1);
  } finally { host.close(); }
});
