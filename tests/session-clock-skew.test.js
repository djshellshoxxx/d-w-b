// Playback deadlines cross pages. Each page fixes performance.timeOrigin when it loads, so a wall-clock step between
// two page loads makes their monotonic clocks disagree for good. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionHost, SessionClient } from '../src/core/session.js';
import { createProject } from '../src/core/project.js';

async function until(predicate) {
  const end = performance.now() + 2000;
  while (!predicate()) {
    if (performance.now() >= end) throw new Error('Clock fixture did not reach expected state');
    await delay(5);
  }
}

async function fixture(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: async (name, options, callback) => callback({ name }) } } });
  const session = `clock-${crypto.randomUUID()}`, project = createProject(), calls = [];
  const host = new SessionHost({ session, getSnapshot: () => ({ project, revision: 0, mediaAttached: false, stats: {} }),
    onCommand: () => assert.fail('Unexpected command'), onAction: action => { calls.push(action); } });
  const client = new SessionClient('piano-roll', session);
  t.after(() => {
    client.close(); host.close();
    if (original) Object.defineProperty(globalThis, 'navigator', original); else delete globalThis.navigator;
  });
  await host.start(); await client.connect();
  await until(() => host.peers.get(client.id)?.state === 'connected');
  return { host, client, calls };
}

// Both ends share one JS realm here, so the time origin follows the end that is running: the tool's while it builds
// and sends the request, the Bridge's once the packet is on the wire.
for (const step of [50, 3600000, -3000, -20000]) {
  test(`Play and audition work when the tool page loaded after a ${step} ms clock step`, async t => {
    const { client, calls } = await fixture(t);
    const bridgeOrigin = performance.timeOrigin;
    let origin = bridgeOrigin;
    Object.defineProperty(performance, 'timeOrigin', { configurable: true, get: () => origin });
    t.after(() => { delete performance.timeOrigin; });
    const send = client.send.bind(client);
    client.send = (type, values) => { send(type, values); if (type === 'request') origin = bridgeOrigin; };
    for (const [action, payload] of [['play'], ['preview', { pitch: 60, velocity: 0.5, duration: 0.2 }]]) {
      origin = bridgeOrigin + step;
      await client.request(action, payload);
    }
    assert.deepEqual(calls, ['play', 'preview']);
  });
}

// The other order: the Bridge was loaded before the step and keeps its old origin; the tool page is current.
for (const step of [3600000, -20000]) {
  test(`Play works when the Bridge loaded before a ${step} ms clock step`, async t => {
    const { client, calls } = await fixture(t);
    const toolOrigin = performance.timeOrigin;
    let origin = toolOrigin;
    Object.defineProperty(performance, 'timeOrigin', { configurable: true, get: () => origin });
    t.after(() => { delete performance.timeOrigin; });
    const send = client.send.bind(client);
    client.send = (type, values) => { send(type, values); if (type === 'request') origin = toolOrigin - step; };
    origin = toolOrigin;
    await client.request('play');
    assert.deepEqual(calls, ['play']);
  });
}

test('the host still refuses a start whose deadline has passed or lies beyond the request window', async t => {
  const { host, client, calls } = await fixture(t);
  const answers = [];
  const send = host.send.bind(host);
  host.send = (type, values, to) => { if (type === 'response') answers.push(values); send(type, values, to); };
  for (const [requestId, offset] of [['late', -1], ['far', 6000], ['fresh', 4000]]) {
    client.send('request', { requestId, action: 'play', transportGeneration: 0, deadline: Date.now() + offset });
    await until(() => answers.some(answer => answer.requestId === requestId));
  }
  assert.deepEqual(answers.map(answer => answer.ok), [false, false, true]);
  assert.match(answers[0].error, /expired/);
  assert.match(answers[1].error, /expired/);
  assert.deepEqual(calls, ['play']);
});
