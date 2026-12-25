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

// ---- hostile traffic (I4): the limiter must bound the owner's CPU, not only a message count -------------------------------

/** A host whose commands cost `cost` ms of a fake clock each, like a real dispatch + paint does. */
function costly({ cost = 10 } = {}) {
  const clock = { t: 0 };
  const ctx = setup({ now: () => clock.t });
  const applied = [];
  // Rebuild the host so `apply` can advance the clock.
  ctx.host.stop();
  const history = ctx.history;
  const host = new RackSyncHost({
    session: 'qa', getState: () => history.state, isOwner: () => true, createChannel: name => ctx.bus.create(name), now: () => clock.t, id: 'host-2',
    timers: { set: () => 1, clear: () => {} },
    apply: command => { clock.t += cost; applied.push(command); history.apply(command); return { changed: true }; }
  });
  host.start();
  return { ...ctx, host, clock, applied };
}

const bypass = (id, requestId) => ({ requestId, revision: 0, command: { type: 'bypass', id, value: true } });

test('a burst of expensive commands is cut off by handling time, with a busy answer, even though the count stays under the limit', () => {
  const { host, send, received, clock, history } = costly({ cost: 10 });
  const eq = history.state.devices.find(d => d.kind === 'contour-eq').id;
  send('rack-hello', { kind: 'viewer' });
  // 90 commands at 10 ms is 900 ms of handling inside one second: the count (100/s) would let all of them through.
  for (let i = 0; i < 90; i++) send('rack-command', bypass(eq, `r${i}`));
  const results = received.filter(m => m.type === 'rack-result');
  const ok = results.filter(m => m.ok).length;
  const busy = results.filter(m => !m.ok && /busy/.test(m.error)).length;
  assert.equal(results.length, 90, 'every command is answered');
  assert.ok(ok <= SYNC_LIMITS.senderBudgetMs / 10 + 1, `${ok} commands ran, budget allows about ${SYNC_LIMITS.senderBudgetMs / 10}`);
  assert.equal(ok + busy, 90);
  assert.equal(host.stats.throttled, busy);
  clock.t += 1500;
  send('rack-command', bypass(eq, 'later'));
  assert.equal(received.filter(m => m.type === 'rack-result').at(-1).ok, true, 'the budget comes back with the next second');
});

test('the budget is shared: many senders together cannot exceed the owner\'s total handling time', () => {
  const { host, send, received, history, applied } = costly({ cost: 10 });
  const eq = history.state.devices.find(d => d.kind === 'contour-eq').id;
  for (let s = 0; s < 8; s++) send('rack-hello', { kind: 'viewer' }, `c${s}`);
  for (let i = 0; i < 20; i++) for (let s = 0; s < 8; s++) send('rack-command', bypass(eq, `r${s}-${i}`), `c${s}`);
  assert.ok(applied.length <= SYNC_LIMITS.totalBudgetMs / 10 + 8, `${applied.length} commands ran`);
  assert.ok(host.stats.throttled >= 160 - applied.length - 8);
  assert.equal(received.filter(m => m.type === 'rack-result').length, 160);
});

test('garbage from a valid sender id is charged to that sender before it is parsed', () => {
  let t = 0;
  const { host, send, received } = setup({ now: () => t });
  for (let i = 0; i < 300; i++) send('rack-nope', { junk: i }, 'noisy');
  assert.ok(host.stats.rejected >= 300 - SYNC_LIMITS.perSecond - 1);
  send('rack-hello', { kind: 'viewer' }, 'noisy');
  assert.equal(received.filter(m => m.type === 'rack-state').length, 0, 'the noisy sender is over its second\'s count');
  t = 1500;
  send('rack-hello', { kind: 'viewer' }, 'noisy');
  assert.equal(received.filter(m => m.type === 'rack-state').length, 1);
});

test('junk senders cannot keep a real client out: the table evicts senders that never said hello', () => {
  const { host, send, received } = setup({ now: () => 1000 });
  const stranger = (name, i) => send('rack-command', { requestId: `q${i}`, revision: 0, command: { type: 'select', ids: [] } }, name);
  for (let i = 0; i < SYNC_LIMITS.senders * 3; i++) stranger(`junk${i}`, i);
  send('rack-hello', { kind: 'viewer' }, 'real');
  assert.equal(received.filter(m => m.type === 'rack-state' && m.to === 'real').length, 1);
  assert.equal(host.stats.peers, 1);
  // A registered peer is not evicted by later junk.
  for (let i = 0; i < SYNC_LIMITS.senders * 3; i++) stranger(`more${i}`, i);
  assert.equal(host.stats.peers, 1);
});

test('a forged sender id equal to the host\'s own is dropped; replayed requestIds re-run (the protocol has no replay guard)', () => {
  const { host, send, received, history } = setup();
  send('rack-hello', { kind: 'viewer' });
  const eq = history.state.devices.find(d => d.kind === 'contour-eq').id;
  const before = history.state;
  send('rack-command', { requestId: 'f1', revision: 0, command: { type: 'bypass', id: eq, value: true } }, host.id);
  assert.equal(history.state, before, 'a message claiming to come from the host is ignored');
  assert.equal(received.filter(m => m.type === 'rack-result').length, 0);
  // Documented limit: an idempotent command replays harmlessly; a toggle does not.
  for (let i = 0; i < 3; i++) send('rack-command', { requestId: 'same', revision: 0, command: { type: 'bypass', id: eq } });
  assert.equal(history.state.devices.find(d => d.id === eq).bypassed, true, 'three replays of a toggle flip it three times');
});
