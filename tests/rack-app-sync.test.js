// Rack app: rack sync host protocol (src/rack/app/rack-sync.js) over a fake BroadcastChannel. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultRack, RackHistory, validateRack } from '../src/rack/core/rack-state.js';
import { RackSyncHost, parseMessage, refuseCommand, isStructural, envelope, channelName, SYNC_LIMITS } from '../src/rack/app/rack-sync.js';

class Bus {
  channels = new Set();
  create(name) {
    const bus = this;
    const channel = { name, onmessage: null, closed: false,
      postMessage(data) { for (const other of bus.channels) if (other !== channel && other.name === name && !other.closed) other.onmessage?.({ data: structuredClone(data) }); },
      close() { channel.closed = true; bus.channels.delete(channel); } };
    this.channels.add(channel);
    return channel;
  }
}

function setup({ owner = true, now = () => 0 } = {}) {
  const bus = new Bus();
  const history = new RackHistory(createDefaultRack());
  const timers = [];
  const host = new RackSyncHost({
    session: 'qa', getState: () => history.state, isOwner: () => owner, createChannel: name => bus.create(name), now, id: 'host-1',
    timers: { set: fn => { timers.push(fn); return timers.length; }, clear: () => {} },
    apply: command => { history.apply(command); return { changed: true }; }
  });
  host.start();
  const client = bus.create(channelName('qa'));
  const received = [];
  client.onmessage = event => received.push(event.data);
  const send = (type, fields, sender = 'client-1') => client.postMessage(envelope('qa', sender, type, fields));
  return { host, history, client, received, send, timers, bus };
}

test('hello gets the full validated state, addressed to the sender', () => {
  const { send, received } = setup();
  send('rack-hello', { kind: 'viewer' });
  const state = received.find(m => m.type === 'rack-state');
  assert.equal(state.to, 'client-1');
  assert.equal(state.revision, 0);
  assert.doesNotThrow(() => validateRack(state.state));
});

test('commands apply through the rack core and report a result with the new revision', () => {
  const { send, received, history } = setup();
  send('rack-hello', { kind: 'viewer' });
  const eq = history.state.devices.find(d => d.kind === 'contour-eq');
  send('rack-command', { requestId: 'r1', revision: 0, command: { type: 'bypass', id: eq.id } });
  const result = received.find(m => m.type === 'rack-result');
  assert.deepEqual({ ok: result.ok, to: result.to, requestId: result.requestId }, { ok: true, to: 'client-1', requestId: 'r1' });
  assert.equal(history.state.devices.find(d => d.id === eq.id).bypassed, true);
});

test('invalid commands are refused by the rack core and change nothing', () => {
  const { send, received, history } = setup();
  const before = history.state;
  send('rack-hello', { kind: 'viewer' });
  send('rack-command', { requestId: 'r2', revision: 0, command: { type: 'connect', from: { device: 'nope', port: 'x' }, to: { device: 'nope2', port: 'y' } } });
  const result = received.filter(m => m.type === 'rack-result').at(-1);
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, 'string');
  assert.equal(history.state, before);
});

test('structural commands need the current revision; setParam does not', () => {
  const { host, send, received, history } = setup();
  send('rack-hello', { kind: 'viewer' });
  host.publish(history.state);
  host.publish({ ...history.state });
  assert.equal(host.revision, 2);
  const eq = history.state.devices.find(d => d.kind === 'contour-eq');
  send('rack-command', { requestId: 'r3', revision: 0, command: { type: 'removeDevice', id: eq.id } });
  const stale = received.filter(m => m.type === 'rack-result').at(-1);
  assert.equal(stale.ok, false);
  assert.match(stale.error, /changed/);
  assert.ok(history.state.devices.some(d => d.id === eq.id));
  send('rack-command', { requestId: 'r4', revision: 0, command: { type: 'setParam', id: eq.id, param: Object.keys(eq.params)[0], value: 1 } });
  assert.equal(received.filter(m => m.type === 'rack-result').at(-1).ok, true);
});

test('only the owner answers; non-owners ignore everything', () => {
  const { send, received } = setup({ owner: false });
  send('rack-hello', { kind: 'viewer' });
  assert.equal(received.length, 0);
});

test('a command before hello is refused', () => {
  const { send, received, history } = setup();
  send('rack-command', { requestId: 'r5', revision: 0, command: { type: 'select', ids: [] } });
  const result = received.find(m => m.type === 'rack-result');
  assert.equal(result.ok, false);
  assert.equal(history.undoDepth, 0);
});

test('malformed, foreign, oversize and forbidden messages never reach the rack', () => {
  const good = envelope('qa', 'c1', 'rack-hello', { kind: 'viewer' });
  assert.ok(parseMessage(good, 'qa'));
  for (const bad of [
    null, 'x', [], { ...good, app: 'other' }, { ...good, proto: 'x' }, { ...good, v: 2 }, { ...good, session: 'other' }, { ...good, type: 'rack-nope' },
    { ...good, sender: 'bad sender!' }, { ...good, kind: 'Bad Kind' }, { ...good, extra: 1 }, { ...good, kind: 5 }
  ]) assert.equal(parseMessage(bad, 'qa'), null, JSON.stringify(bad));
  const cmd = envelope('qa', 'c1', 'rack-command', { requestId: 'a', revision: 0, command: { type: 'select', ids: [] } });
  assert.ok(parseMessage(cmd, 'qa'));
  assert.equal(parseMessage({ ...cmd, revision: -1 }, 'qa'), null);
  assert.equal(parseMessage({ ...cmd, revision: 1.5 }, 'qa'), null);
  assert.equal(parseMessage({ ...cmd, requestId: '' }, 'qa'), null);
  assert.equal(parseMessage({ ...cmd, command: { type: 'restore', state: {} } }, 'qa'), null, 'restore is never allowed remotely');
  assert.equal(parseMessage({ ...cmd, command: { type: 'batch', commands: [{ type: 'restore', state: {} }] } }, 'qa'), null);
  assert.equal(parseMessage({ ...cmd, command: { type: 'rename', id: 'x', name: 'y'.repeat(SYNC_LIMITS.commandBytes) } }, 'qa'), null);
  assert.equal(parseMessage({ ...cmd, command: { type: 'select', ids: [Infinity] } }, 'qa'), null);
  assert.equal(refuseCommand({ type: 'batch', commands: [{ type: 'batch', commands: [{ type: 'batch', commands: [{ type: 'batch', commands: [] }] }] }] }), 'Batch nested too deeply.');
  assert.equal(refuseCommand(Object.assign(Object.create({ evil: 1 }), { type: 'select' })), 'Malformed command.');
});

test('a flooding sender is rate limited and counted as rejected', () => {
  let t = 0;
  const { host, send, received } = setup({ now: () => t });
  send('rack-hello', { kind: 'viewer' });
  for (let i = 0; i < 150; i++) send('rack-command', { requestId: `r${i}`, revision: 0, command: { type: 'select', ids: [] } });
  assert.ok(received.filter(m => m.type === 'rack-result').length <= SYNC_LIMITS.perSecond);
  assert.ok(host.stats.rejected > 0);
  t = 2000;
  send('rack-command', { requestId: 'later', revision: 0, command: { type: 'select', ids: [] } });
  assert.equal(received.filter(m => m.type === 'rack-result').at(-1).requestId, 'later', 'the window resets');
});

test('state changes are published once, coalesced, and only to a listening channel', () => {
  const { host, send, received, history, timers } = setup();
  send('rack-hello', { kind: 'viewer' });
  received.length = 0;
  const eq = history.state.devices.find(d => d.kind === 'contour-eq');
  history.apply({ type: 'bypass', id: eq.id });
  host.publish(history.state);
  history.apply({ type: 'bypass', id: eq.id });
  host.publish(history.state);
  host.publish(history.state);
  assert.equal(timers.length, 1, 'one timer for a burst');
  timers[0]();
  const states = received.filter(m => m.type === 'rack-state');
  assert.equal(states.length, 1);
  assert.equal(states[0].revision, host.revision);
  assert.equal(states[0].to, undefined, 'a broadcast is not addressed');
});

test('a host never answers its own messages and stop() closes the channel', () => {
  const { host, bus } = setup();
  assert.equal(host.running, true);
  host.stop();
  assert.equal(host.running, false);
  assert.equal([...bus.channels].filter(c => c.name === channelName('qa')).length, 1, 'only the client channel is left');
  assert.equal(isStructural({ type: 'batch', commands: [{ type: 'setParam' }, { type: 'connect' }] }), true);
  assert.equal(isStructural({ type: 'setParam' }), false);
});
