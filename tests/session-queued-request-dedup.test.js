import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionHost } from '../src/core/session.js';
import { createProject } from '../src/core/project.js';

async function until(predicate) {
  const deadline = performance.now() + 2500;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Queued request fixture timed out');
    await delay(5);
  }
}

async function fixture(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { request: async (name, _options, callback) => callback({name}) },
  } });
  const session = `queued-dedup-${crypto.randomUUID()}`, project = createProject();
  const calls = [], received = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const host = new SessionHost({ session,
    getSnapshot: () => ({project, revision: 7, mediaAttached: false, stats: {}}),
    onCommand: async payload => { calls.push(payload.name); if (payload.name === 'block') await gate; },
    onAction: action => { calls.push(action); },
  });
  const wire = new BroadcastChannel(`daewaeb:session:${session}`), sender = crypto.randomUUID();
  wire.onmessage = ({data}) => { received.push(data); };
  t.after(async () => {
    release(); await host.queue; host.close(); wire.close();
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete globalThis.navigator;
  });
  assert.equal(await host.start(), true);
  const send = (type, extra = {}) => wire.postMessage({app:'daewaeb', version:3, session,
    sender, epoch:host.epoch, to:host.id, type, ...extra});
  send('hello', {kind:'mixer'}); await until(() => host.peers.has(sender));
  send('ready'); await until(() => host.peers.get(sender).state === 'connected');
  const command = (requestId, name) => send('request', {requestId, action:'command', revision:7, payload:{name}});
  const action = (requestId, value) => send('request', {requestId, action:value});
  const responses = id => received.filter(m => m.type === 'response' && m.requestId === id);
  const barrier = async () => {
    const count = received.filter(m => m.type === 'snapshot').length;
    send('sync'); await until(() => received.filter(m => m.type === 'snapshot').length > count);
  };
  command('block', 'block'); await until(() => calls.includes('block'));
  return {host, calls, command, action, responses, barrier, release};
}

test('queued edit owns its request ID before a conflicting urgent packet arrives', async t => {
  const {host, calls, command, action, responses, barrier, release} = await fixture(t);
  command('reserved', 'edit'); action('reserved', 'panic'); await barrier();
  assert.deepEqual(calls, ['block'], 'Conflicting urgent packet must not steal the earlier queued ID');
  assert.equal(host.transportGeneration, 0);
  assert.equal(responses('reserved').length, 0);
  action('fresh-stop', 'stop'); await until(() => responses('fresh-stop').length === 1);
  assert.equal(responses('fresh-stop')[0].ok, true);
  assert.deepEqual(calls, ['block', 'stop'], 'Distinct urgent request must still bypass the queue');
  release(); await host.queue; await until(() => responses('reserved').length === 1);
  assert.equal(responses('reserved')[0].ok, true);
  assert.deepEqual(calls, ['block', 'stop', 'edit']);
  assert.equal(host.transportGeneration, 1);
  assert.equal(host.inFlight.size, 0);
  action('reserved', 'panic'); await until(() => responses('reserved').length === 2);
  assert.equal(responses('reserved')[1].ok, false);
  assert.match(responses('reserved')[1].error, /identifier already used/i);
  assert.equal(host.transportGeneration, 1);
});

test('duplicate queued edit receives one outcome while reserved, then cached replay', async t => {
  const {host, calls, command, responses, barrier, release} = await fixture(t);
  command('reserved', 'edit'); command('reserved', 'edit'); command('reserved', 'edit'); await barrier();
  release(); await host.queue; await until(() => responses('reserved').length >= 1); await barrier();
  assert.deepEqual(calls, ['block', 'edit']);
  assert.equal(responses('reserved').length, 1, 'Pending duplicates must not enqueue extra acknowledgements');
  assert.equal(responses('reserved')[0].ok, true);
  assert.equal(host.inFlight.size, 0);
  command('reserved', 'edit'); await until(() => responses('reserved').length === 2);
  assert.equal(responses('reserved')[1].ok, true);
  assert.deepEqual(calls, ['block', 'edit']);
});
