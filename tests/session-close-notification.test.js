import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionHost, SessionClient } from '../src/core/session.js';

function closedChannel() {
  const channel = new BroadcastChannel(`close-test-${crypto.randomUUID()}`);
  channel.close();
  return channel;
}

test('client disconnects and rejects pending requests even if the bye broadcast fails', async () => {
  const client = new SessionClient('mixer');
  client.mode = 'connected';
  client.channel = closedChannel();
  let timerFired = false;
  const timer = setTimeout(() => { timerFired = true; }, 10);
  const pending = new Promise((resolve, reject) => client.pending.set('pending', { resolve, reject, timer }));
  const rejected = assert.rejects(pending, /Detached/);
  try {
    client.close();
    await rejected;
    assert.equal(client.mode, 'disconnected');
    assert.equal(client.channel, null);
    assert.equal(client.pending.size, 0);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(timerFired, false);
  } finally {
    clearTimeout(timer);
    // Settle pending promises even when testing the original implementation.
    if (client.pending.size) client.lose('Detached');
    await rejected;
  }
});

test('host stops accepting work despite a failed closed broadcast and drains before releasing its lock', async () => {
  const host = new SessionHost({ getSnapshot: () => ({}) });
  host.active = true;
  host.channel = closedChannel();
  host.peers.set('peer', { state: 'connected' });
  let releases = 0;
  host.release = () => { releases++; };
  let finish;
  const drain = new Promise(resolve => { finish = resolve; });
  try {
    host.close(drain);
    assert.equal(host.closed, true);
    assert.equal(host.active, false);
    assert.equal(host.channel, null);
    assert.equal(host.peers.get('peer').state, 'disconnected');
    host.close();
    assert.equal(releases, 0);
    finish();
    await drain;
    await Promise.resolve();
    assert.equal(releases, 1);
  } finally { finish(); }
});
