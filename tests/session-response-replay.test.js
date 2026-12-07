import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionHost } from '../src/core/session.js';
import { createProject } from '../src/core/project.js';

async function until(predicate) {
  const start = performance.now();
  while (!predicate()) {
    if (performance.now() - start > 2500) throw new Error('Timed out waiting for replay fixture');
    await delay(5);
  }
}

async function fixture(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { request: async (_name, _options, callback) => callback({ name: 'test lock' }) },
  } });
  const session = `replay-${crypto.randomUUID()}`;
  const project = createProject();
  let playing = false;
  const calls = [];
  const host = new SessionHost({ session,
    getSnapshot: () => ({ project, revision: 7, mediaAttached: false, stats: { playing } }),
    onCommand: async () => { throw new Error('Unexpected edit'); },
    onAction: async action => { calls.push(action); playing = action === 'play'; },
  });
  const wire = new BroadcastChannel(`daewaeb:session:${session}`);
  const responses = [];
  wire.onmessage = ({ data }) => { if (data.type === 'response') responses.push(data); };
  t.after(() => {
    host.close(); wire.close();
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete globalThis.navigator;
  });
  assert.equal(await host.start(), true);
  const send = (sender, type, extra = {}) => wire.postMessage({
    app: 'daewaeb', version: 3, session, sender, type, epoch: host.epoch, to: host.id, ...extra,
  });
  const connect = async sender => {
    const previous = host.peers.get(sender);
    send(sender, 'hello', { kind: 'mixer' });
    await until(() => host.peers.has(sender) && host.peers.get(sender) !== previous);
    send(sender, 'ready');
    await until(() => host.peers.get(sender).state === 'connected');
  };
  const request = async (sender, requestId, action) => {
    const before = responses.length;
    send(sender, 'request', { requestId, action, transportGeneration: host.transportGeneration, deadline: performance.timeOrigin + performance.now() + 5000 });
    await until(() => responses.length > before);
    return responses[before];
  };
  return { host, calls, connect, request };
}

test('duplicate Play returns current stopped transport snapshot without executing again', async t => {
  const { calls, connect, request } = await fixture(t);
  const peer = crypto.randomUUID();
  await connect(peer);
  const first = await request(peer, 'start', 'play');
  assert.equal(first.ok, true);
  assert.equal(first.snapshot.stats.playing, true);
  assert.equal((await request(peer, 'stop', 'stop')).snapshot.stats.playing, false);
  const replay = await request(peer, 'start', 'play');
  assert.equal(replay.ok, true);
  assert.equal(replay.snapshot.revision, 7);
  assert.deepEqual(calls, ['play', 'stop']);
  assert.equal(replay.snapshot.stats.playing, false, 'Replay must not restore stale playing status at an equal project revision');
});

test('cached success from a replaced handshake cannot acknowledge a new request', async t => {
  const { calls, connect, request } = await fixture(t);
  const peer = crypto.randomUUID();
  await connect(peer);
  assert.equal((await request(peer, 'old-start', 'play')).ok, true);
  await connect(peer);
  const replay = await request(peer, 'old-start', 'play');
  assert.deepEqual(calls, ['play']);
  assert.equal(replay.ok, false, 'Old success must not be attributed to the replacement handshake');
  assert.match(replay.error, /Connection ended/);
  assert.equal((await request(peer, 'fresh-stop', 'stop')).ok, true);
  assert.deepEqual(calls, ['play', 'stop']);
});

test('distinct peer/request tuples cannot alias in the replay cache', async t => {
  const { calls, connect, request } = await fixture(t);
  await connect('peer:a'); await connect('peer');
  assert.equal((await request('peer:a', 'b', 'play')).ok, true);
  assert.equal((await request('peer', 'a:b', 'stop')).ok, true);
  assert.deepEqual(calls, ['play', 'stop']);
});
