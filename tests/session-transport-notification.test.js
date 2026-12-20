import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionHost } from '../src/core/session.js';
import { createProject } from '../src/core/project.js';

function fixture() {
  const project = createProject();
  const calls = [], sent = [];
  const host = new SessionHost({getSnapshot: () => ({project, revision: 1, mediaAttached: false, stats: {}}), onAction: async action => calls.push(action), onCommand: async () => assert.fail('unexpected command')});
  host.active = true;
  const peer = {id:'peer', state:'connected', midiEvents:0};
  host.peers.set(peer.id, peer);
  host.channel = {postMessage: message => { if (message.type === 'transport-fence') throw new Error('injected notification failure'); sent.push(message); }, close() {}};
  const request = (action, generation=0) => host.completeRequest({action, requestId:crypto.randomUUID(), transportGeneration:generation, deadline:performance.timeOrigin+performance.now()+4000}, peer, performance.now(), crypto.randomUUID(), undefined);
  return {host, calls, sent, request};
}

for (const action of ['pause', 'stop', 'panic']) {
  test(`${action} executes even if transport-fence notification throws`, async () => {
    const {host, calls, sent, request} = fixture();
    try {
      await request(action);
      assert.deepEqual(calls, [action]);
      assert.equal(host.transportGeneration, 1);
      assert.equal(sent.at(-1).ok, true);
      await request('play', 0);
      assert.equal(sent.at(-1).ok, false);
      assert.deepEqual(calls, [action]);
      await request('play', 1);
      assert.equal(sent.at(-1).ok, true);
      assert.deepEqual(calls, [action, 'play']);
    } finally { host.close(); }
  });
}

test('owner-local fence does not throw on closed native BroadcastChannel', async () => {
  const {host, calls, request} = fixture();
  const channel = new BroadcastChannel(`r220-${crypto.randomUUID()}`);
  channel.close();
  host.channel = channel;
  try {
    assert.doesNotThrow(() => host.invalidateTransport());
    assert.equal(host.transportGeneration, 1);
    // Delivery is unavailable; the owner still rejects stale playback locally.
    await assert.rejects(request('play', 0));
    assert.deepEqual(calls, []);
  } finally { host.close(); }
});
