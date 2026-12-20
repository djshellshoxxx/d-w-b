import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionHost, SessionClient } from '../src/core/session.js';
import { createProject } from '../src/core/project.js';

Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
  locks: { request: async (name, options, callback) => callback({ name }) }
} });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const outcome = promise => promise.then(() => ({ ok: true }), error => ({ ok: false, error: error.message }));
async function until(predicate) {
  const end = performance.now() + 2000;
  while (!predicate()) {
    if (performance.now() >= end) throw new Error('Fixture did not reach expected state');
    await delay(5);
  }
}
async function fixture(run) {
  const session = `expiry-${crypto.randomUUID()}`;
  const project = createProject(), gate = deferred(), localGate = deferred();
  const calls = [], packets = [];
  let entered = false;
  const host = new SessionHost({ session, getSnapshot: () => ({ project, revision: 1, mediaAttached: false, stats: {} }),
    onCommand: async () => { entered = true; await gate.promise; },
    onAction: async action => { calls.push(action); }
  });
  const tap = new BroadcastChannel(`daewaeb:session:${session}`);
  tap.onmessage = ({ data }) => { if (data.type === 'request') packets.push(data); };
  const clients = [new SessionClient('mixer', session), new SessionClient('piano-roll', session), new SessionClient('mixer', session)];
  try {
    assert.equal(await host.start(), true);
    await Promise.all(clients.map(client => client.connect()));
    await until(() => [...host.peers.values()].filter(peer => peer.state === 'connected').length === 3);
    await run({ host, clients, calls, packets, gate, localGate, entered: () => entered });
  } finally {
    gate.resolve(); localGate.resolve();
    for (const client of clients) client.close();
    await host.queue; host.close(); tap.close();
  }
}

test('expired remote Play and Preview do not start after a blocked host queue', () => fixture(async ({ host, clients: [a, b, c], calls, packets, gate, entered }) => {
  const edit = outcome(a.request('command', { type: 'project.rename', name: 'Blocked' }));
  await until(entered);
  const play = outcome(b.request('play'));
  const preview = outcome(c.request('preview', { pitch: 60, velocity: 0.5, duration: 0.2 }));
  await until(() => packets.filter(packet => ['play', 'preview'].includes(packet.action)).length === 2);
  await delay(5200);
  assert.equal((await edit).ok, false);
  assert.equal((await play).ok, false);
  assert.equal((await preview).ok, false);
  gate.resolve(); await host.queue;
  assert.deepEqual(calls, [], 'Expired playback intentions must never reach the engine callback');
  await b.request('play'); await c.request('preview', { pitch: 60, velocity: 0.5, duration: 0.2 });
  assert.deepEqual(calls, ['play', 'preview']);
}));

test('expired unsent Play and Preview are rejected without transmitting; ordinary controls remain usable', () => fixture(async ({ clients: [a, b], calls, packets, localGate }) => {
  a.queue = localGate.promise; b.queue = localGate.promise;
  const play = outcome(a.request('play'));
  const preview = outcome(b.request('preview', { pitch: 60, velocity: 0.5, duration: 0.2 }));
  const stop = outcome(a.request('stop'));
  await delay(5200); localGate.resolve();
  assert.match((await play).error ?? '', /expired/i);
  assert.match((await preview).error ?? '', /expired/i);
  assert.equal((await stop).ok, true);
  await until(() => packets.some(packet => packet.action === 'stop'));
  assert.deepEqual(packets.map(packet => packet.action), ['stop']);
  assert.deepEqual(calls, ['stop']);
  await a.request('play'); await b.request('preview', { pitch: 60, velocity: 0.5, duration: 0.2 });
  assert.deepEqual(calls, ['stop', 'play', 'preview']);
}));
