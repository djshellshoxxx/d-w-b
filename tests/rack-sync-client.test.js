// Rack sync client (src/rack/sync-client.js) against the real RackSyncHost, rack core and history over a fake
// BroadcastChannel bus and a fake clock. No DOM, no browser. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultRack, RackHistory } from '../src/rack/core/rack-state.js';
import { RackSyncHost, channelName, envelope } from '../src/rack/app/rack-sync.js';
import { RackSyncClient, CLIENT_LIMITS, EFFECT_KINDS, readEffectDevices, effectChain, layoutFromRack } from '../src/rack/sync-client.js';
import { TYPES, MAX_DEVICES, validateLayout } from '../src/core/effects-layout.js';

class Clock {
  now = 0;
  #timers = [];
  #next = 1;
  set = (fn, ms) => { const id = this.#next++; this.#timers.push({ id, at: this.now + ms, fn }); return id; };
  clear = id => { this.#timers = this.#timers.filter(t => t.id !== id); };
  /** Advance time, firing due timers in order. */
  advance(ms) {
    const end = this.now + ms;
    for (;;) {
      const due = this.#timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.#timers = this.#timers.filter(t => t !== due);
      this.now = Math.max(this.now, due.at);
      due.fn();
    }
    this.now = end;
  }
}

class Bus {
  channels = new Set();
  log = [];
  create(name) {
    const bus = this;
    const channel = { name, onmessage: null, closed: false,
      postMessage(data) { bus.log.push(data); for (const other of bus.channels) if (other !== channel && other.name === name && !other.closed) other.onmessage?.({ data: structuredClone(data) }); },
      close() { channel.closed = true; bus.channels.delete(channel); } };
    this.channels.add(channel);
    return channel;
  }
}

function setup({ owner = true, host = true, limits } = {}) {
  const clock = new Clock();
  const bus = new Bus();
  const history = new RackHistory(createDefaultRack());
  const flags = { owner };
  const timers = { set: clock.set, clear: clock.clear };
  const sync = new RackSyncHost({
    session: 'qa', getState: () => history.state, isOwner: () => flags.owner, createChannel: name => bus.create(name), now: () => clock.now, id: 'host-1', timers,
    apply: command => { history.apply(command, { label: 'Remote edit' }); return { changed: true }; }
  });
  if (host) sync.start();
  const make = (id = 'client-1', extra = {}) => new RackSyncClient({
    session: 'qa', kind: 'effects', id, createChannel: name => bus.create(name), now: () => clock.now, timers, limits, ...extra
  });
  const settle = (ms = 150) => clock.advance(ms);
  return { clock, bus, history, flags, sync, make, settle };
}
const effect = (history, kind) => history.state.devices.find(d => d.kind === kind);
const statuses = client => { const seen = []; client.addEventListener('status', e => seen.push(e.detail.status)); return seen; };
/** A host stand-in that answers hello with the default rack and then swallows every command (no result ever comes). */
function deafHost(bus) {
  const channel = bus.create(channelName('qa'));
  const rack = createDefaultRack();
  channel.onmessage = ({ data }) => { if (data.type === 'rack-hello') channel.postMessage(envelope('qa', 'host-9', 'rack-state', { to: data.sender, revision: 0, state: rack })); };
  return channel;
}

test('constructor and options are validated; the client never throws on use', async () => {
  assert.throws(() => new RackSyncClient({}), /session/);
  assert.throws(() => new RackSyncClient({ session: 'bad id' }), /session/);
  assert.throws(() => new RackSyncClient({ session: 'qa', kind: 'Effects' }), /kind/);
  assert.throws(() => new RackSyncClient({ session: 'qa', id: 'a b' }), /sender id/);
  const lone = new RackSyncClient({ session: 'qa', createChannel: () => { throw new Error('no BroadcastChannel'); } });
  assert.equal(lone.status, 'idle');
  assert.equal(lone.start(), false);
  assert.equal(lone.status, 'unavailable');
  assert.deepEqual(await lone.setParam('eq', 'mid', 1), { ok: false, code: 'not-connected', error: 'No rack is answering for this session.' });
});

test('hello gets the rack: connected, revision and frozen state from the owner', () => {
  const { make, history, settle } = setup();
  const client = make();
  const seen = statuses(client);
  const states = [];
  client.addEventListener('state', e => states.push(e.detail));
  assert.equal(client.start(), true);
  assert.equal(client.status, 'connected');
  assert.deepEqual(seen, ['connecting', 'connected']);
  assert.equal(client.hostId, 'host-1');
  assert.equal(states.length, 1);
  assert.equal(client.revision, 0);
  assert.equal(client.state.devices.length, history.state.devices.length);
  assert.ok(Object.isFrozen(client.state) && Object.isFrozen(client.state.devices[0]));
  settle(10000); // the probe hello keeps it connected
  assert.equal(client.status, 'connected');
  client.stop();
});

test('no owner answers: unavailable, hello retried, connects when an owner appears', () => {
  const { make, sync, clock } = setup({ host: false });
  const client = make();
  const seen = statuses(client);
  client.start();
  assert.equal(client.status, 'connecting');
  clock.advance(CLIENT_LIMITS.helloMs);
  assert.equal(client.status, 'unavailable');
  assert.equal(client.state, null);
  clock.advance(CLIENT_LIMITS.retryMs);
  assert.equal(client.status, 'unavailable'); // still nobody
  sync.start();
  clock.advance(CLIENT_LIMITS.helloMs + CLIENT_LIMITS.retryMs);
  assert.equal(client.status, 'connected');
  assert.deepEqual(seen, ['connecting', 'unavailable', 'connected']);
  client.stop();
});

test('a page that does not own the session never answers: no state, no write; works once it owns', async () => {
  const { make, history, clock, flags } = setup({ owner: false });
  const client = make();
  client.start();
  clock.advance(CLIENT_LIMITS.helloMs);
  assert.equal(client.status, 'unavailable');
  const before = history.state;
  const result = await client.setParam('eq', 'mid', 5);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'not-connected');
  assert.equal(history.state, before);
  flags.owner = true; // claim control: the owner page now answers the next hello
  clock.advance(CLIENT_LIMITS.retryMs + CLIENT_LIMITS.helloMs);
  assert.equal(client.status, 'connected');
  assert.equal((await client.setParam('eq', 'mid', 5)).ok, true);
  assert.equal(effect(history, 'contour-eq').params.mid, 5);
  client.stop();
});

test('setParam goes through the owner: undoable rack edit, echoed back as live state', async () => {
  const { make, history, settle, sync } = setup();
  const client = make();
  client.start();
  const eq = effect(history, 'contour-eq');
  const before = eq.params.mid;
  const pending = client.setParam(eq.id, 'mid', 9);
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(effect(history, 'contour-eq').params.mid, 9);
  assert.equal(history.undoDepth, 1);
  assert.deepEqual(history.labels, ['Remote edit']);
  // the host coalesces its broadcast; the client then shows the new value
  sync.publish(history.state);
  settle(120);
  assert.equal(client.state.devices.find(d => d.id === eq.id).params.mid, 9);
  assert.ok(client.revision >= 1);
  history.undo();
  sync.publish(history.state);
  settle(120);
  assert.equal(client.state.devices.find(d => d.id === eq.id).params.mid, before, 'undo in the rack reaches the client');
  client.stop();
});

test('bypass sends an explicit value', async () => {
  const { make, history } = setup();
  const client = make();
  client.start();
  const comp = effect(history, 'press-compressor');
  assert.equal((await client.bypass(comp.id, true)).ok, true);
  assert.equal(effect(history, 'press-compressor').bypassed, true);
  assert.equal((await client.bypass(comp.id, true)).ok, true, 'repeating it is harmless');
  assert.equal(effect(history, 'press-compressor').bypassed, true);
  assert.equal((await client.bypass(comp.id, 'yes')).code, 'invalid');
  client.stop();
});

test('commands the rack refuses come back as ok:false with its message and change nothing', async () => {
  const { make, history } = setup();
  const client = make();
  client.start();
  const eq = effect(history, 'contour-eq');
  const before = history.state;
  const range = await client.setParam(eq.id, 'mid', 99);
  assert.equal(range.ok, false);
  assert.equal(range.code, 'refused');
  assert.match(range.error, /mid|range|-12/i);
  const unknown = await client.setParam(eq.id, 'nope', 1);
  assert.equal(unknown.ok, false);
  const ghost = await client.setParam('ghost', 'mid', 1);
  assert.equal(ghost.ok, false);
  assert.equal(history.state, before);
  assert.equal(history.undoDepth, 0);
  client.stop();
});

test('local validation: malformed commands never reach the channel', async () => {
  const { make, bus, history } = setup();
  const client = make();
  client.start();
  const sent = () => bus.log.filter(m => m.type === 'rack-command').length;
  assert.equal((await client.setParam('eq', 'mid', NaN)).code, 'invalid');
  assert.equal((await client.setParam('eq', 'mid', '3')).code, 'invalid');
  assert.equal((await client.setParam('bad id', 'mid', 3)).code, 'invalid');
  assert.equal((await client.send({ type: 'restore', state: {} })).code, 'invalid');
  assert.equal((await client.send('setParam')).code, 'invalid');
  let nested = { type: 'bypass', id: 'eq' };
  for (let i = 0; i < 5; i++) nested = { type: 'batch', commands: [nested] };
  assert.equal((await client.send(nested)).code, 'invalid');
  assert.equal(sent(), 0);
  assert.equal(history.undoDepth, 0);
  client.stop();
});

test('structural commands carry the last revision seen, a stale one is refused by the owner', async () => {
  const { make, history, sync, settle } = setup();
  const client = make();
  client.start();
  const delay = effect(history, 'drift-delay');
  sync.publish({ ...history.state }); // owner moves on; the client has not seen it yet (no broadcast delivered)
  const stale = await client.send({ type: 'removeDevice', id: delay.id });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /changed/);
  assert.ok(history.state.devices.some(d => d.id === delay.id));
  settle(120); // the broadcast arrives; the revision is current again
  assert.equal(client.revision, sync.revision);
  client.stop();
});

test('a command nobody answers times out and is not left pending', async () => {
  const { make, clock, bus } = setup({ host: false });
  deafHost(bus);
  const client = make();
  client.start();
  assert.equal(client.status, 'connected');
  const result = client.setParam('eq', 'mid', 2);
  assert.equal(client.stats.pending, 1);
  clock.advance(CLIENT_LIMITS.requestMs);
  assert.deepEqual(await result, { ok: false, code: 'timeout', error: 'The rack did not answer.' });
  assert.equal(client.stats.pending, 0);
  assert.equal(client.stats.timeouts, 1);
  client.stop();
});

test('losing the owner: probe goes unanswered, status lost, state kept, edits refused; recovers', async () => {
  const { make, flags, clock, history } = setup();
  const client = make();
  client.start();
  const eq = effect(history, 'contour-eq');
  const seen = statuses(client);
  flags.owner = false;
  clock.advance(CLIENT_LIMITS.probeMs + CLIENT_LIMITS.helloMs);
  assert.equal(client.status, 'lost');
  assert.ok(client.state, 'last known state stays readable');
  const refused = await client.setParam(eq.id, 'mid', 3);
  assert.equal(refused.code, 'not-connected');
  assert.match(refused.error, /stopped answering/);
  assert.equal(history.undoDepth, 0);
  flags.owner = true;
  clock.advance(CLIENT_LIMITS.retryMs + 50);
  assert.equal(client.status, 'connected');
  assert.deepEqual(seen, ['lost', 'connected']);
  client.stop();
});

test('rate budget: a burst stays under the host limit and the rest is refused locally', async () => {
  const { make, sync, history } = setup();
  const client = make();
  client.start();
  const eq = effect(history, 'contour-eq');
  const results = [];
  for (let i = 0; i < 150; i++) results.push(await client.setParam(eq.id, 'mid', (i % 20) - 10));
  const accepted = results.filter(r => r.ok).length;
  const limited = results.filter(r => r.code === 'rate-limited').length;
  assert.equal(accepted + limited, 150);
  assert.ok(accepted >= 70 && accepted <= CLIENT_LIMITS.perSecond, `accepted ${accepted}`);
  assert.equal(sync.stats.rejected, 0, 'the owner never had to drop one of our messages');
  client.stop();
});

test('messages for other clients, from itself, or malformed are ignored', async () => {
  const { make, bus, clock } = setup({ host: false });
  const client = make();
  client.start();
  const intruder = bus.create(channelName('qa'));
  const post = (type, fields, sender = 'host-9') => intruder.postMessage(envelope('qa', sender, type, fields));
  const rack = createDefaultRack();
  post('rack-state', { to: 'someone-else', revision: 1, state: rack });
  assert.equal(client.status, 'connecting');
  post('rack-state', { revision: 1, state: { devices: 'x', cables: [] } });
  post('rack-state', { revision: -1, state: rack });
  post('rack-state', { revision: 1.5, state: rack });
  post('rack-state', { revision: 1, state: [] });
  assert.equal(client.status, 'connecting');
  assert.equal(client.state, null);
  intruder.postMessage({ app: 'daewaeb', proto: 'rack', v: 2, session: 'qa', sender: 'host-9', type: 'rack-state', revision: 1, state: rack });
  intruder.postMessage({ app: 'daewaeb', proto: 'rack', v: 1, session: 'other', sender: 'host-9', type: 'rack-state', revision: 1, state: rack });
  assert.equal(client.status, 'connecting');
  post('rack-state', { to: client.id, revision: 3, state: rack });
  assert.equal(client.status, 'connected');
  assert.equal(client.revision, 3);
  // results: wrong addressee, unknown id, wrong shape
  const pending = client.setParam('eq', 'mid', 1);
  const requestId = bus.log.filter(m => m.type === 'rack-command').at(-1).requestId;
  post('rack-result', { to: 'someone-else', requestId, ok: true, revision: 3 });
  post('rack-result', { to: client.id, requestId: 'unknown', ok: true, revision: 3 });
  post('rack-result', { to: client.id, requestId, ok: 'yes', revision: 3 });
  assert.equal(client.stats.pending, 1);
  post('rack-result', { to: client.id, requestId, ok: false, error: 'x'.repeat(500), revision: 3 });
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.length, 200);
  clock.advance(1);
  client.stop();
});

test('stop closes the channel, resolves pending commands as closed and cannot restart', async () => {
  const { make, bus, clock } = setup({ host: false });
  deafHost(bus);
  const client = make();
  client.start();
  const pending = client.setParam('eq', 'mid', 1);
  assert.equal(client.stats.pending, 1);
  client.stop();
  assert.equal(client.status, 'closed');
  assert.deepEqual(await pending, { ok: false, code: 'closed', error: 'The rack link was closed.' });
  assert.equal(client.stats.pending, 0);
  assert.equal(client.start(), false);
  assert.equal((await client.setParam('eq', 'mid', 2)).code, 'not-connected');
  clock.advance(60000); // no timer of a stopped client may fire or throw
  assert.equal(client.status, 'closed');
});

test('two clients see each other\'s change through the owner', async () => {
  const { make, history, sync, settle } = setup();
  const a = make('client-a');
  const b = make('client-b');
  a.start();
  b.start();
  const comp = effect(history, 'press-compressor');
  assert.equal((await a.setParam(comp.id, 'ratio', 8)).ok, true);
  sync.publish(history.state);
  settle(120);
  assert.equal(b.state.devices.find(d => d.id === comp.id).params.ratio, 8);
  assert.equal(a.state.devices.find(d => d.id === comp.id).params.ratio, 8);
  a.stop();
  b.stop();
});

// ---------------------------------------------------------------------- effect device helpers

test('the default rack reads as three effect devices in cable order, valid as an Effects layout', () => {
  const rack = createDefaultRack();
  assert.deepEqual(EFFECT_KINDS, { 'contour-eq': 'eq', 'press-compressor': 'compressor', 'drift-delay': 'delay' });
  const devices = readEffectDevices(rack);
  assert.deepEqual(devices.map(d => [d.id, d.effect]), [['eq', 'eq'], ['comp', 'compressor'], ['delay', 'delay']]);
  for (const device of devices) assert.deepEqual(Object.keys(device.params), Object.keys(TYPES[device.effect].parameters));
  assert.deepEqual(effectChain(rack), ['eq', 'comp', 'delay']);
  const layout = layoutFromRack(rack);
  assert.doesNotThrow(() => validateLayout(layout));
  assert.deepEqual(layout.chain, ['eq', 'comp', 'delay']);
  assert.deepEqual(layout.devices.map(d => d.kind), ['eq', 'compressor', 'delay']);
  assert.deepEqual(layout.devices[0].params, { low: 2, mid: -3, high: 1.5 });
});

test('chain follows the cables, not the device list; sidechain jacks and non-effect cables do not order', () => {
  const rack = structuredClone(createDefaultRack());
  rack.devices = [rack.devices.find(d => d.id === 'delay'), rack.devices.find(d => d.id === 'comp'), rack.devices.find(d => d.id === 'eq'), ...rack.devices.filter(d => !['delay', 'comp', 'eq'].includes(d.id))];
  assert.deepEqual(readEffectDevices(rack).map(d => d.id), ['delay', 'comp', 'eq']);
  assert.deepEqual(effectChain(rack), ['eq', 'comp', 'delay']);
  // a sidechain cable delay -> comp must not reorder the main chain
  rack.cables.push({ id: 'sc', from: { device: 'delay', port: 'out' }, to: { device: 'comp', port: 'sidechain' } });
  assert.deepEqual(effectChain(rack), ['eq', 'comp', 'delay']);
  // no effect cables at all: device order
  rack.cables = rack.cables.filter(c => !['eq', 'comp', 'delay'].includes(c.from.device) || !['eq', 'comp', 'delay'].includes(c.to.device));
  assert.deepEqual(effectChain(rack), ['delay', 'comp', 'eq']);
  // a cycle falls back to device order for what is left
  rack.cables.push({ id: 'x1', from: { device: 'eq', port: 'out' }, to: { device: 'comp', port: 'in' } }, { id: 'x2', from: { device: 'comp', port: 'out' }, to: { device: 'eq', port: 'in' } });
  assert.deepEqual(new Set(effectChain(rack)), new Set(['delay', 'comp', 'eq']));
  assert.equal(effectChain(rack).length, 3);
});

test('hostile or damaged states are read defensively', () => {
  assert.deepEqual(readEffectDevices(null), []);
  assert.deepEqual(readEffectDevices({ devices: 'x' }), []);
  assert.deepEqual(layoutFromRack({}).devices, []);
  const state = {
    devices: [
      { id: 'eq', kind: 'contour-eq', bypassed: 'yes', params: { low: 99, mid: NaN, high: '3', extra: 1 } },
      { id: 'eq', kind: 'contour-eq', params: {} },
      { id: 'bad id', kind: 'press-compressor', params: {} },
      { id: 'source', kind: 'drift-delay', params: {} },
      { id: 'hasOwnProperty', kind: 'toString', params: {} },
      { id: 'wam', kind: 'plugin-wam', params: {} },
      null, 5, 'x',
      { id: 'press', kind: 'press-compressor', bypassed: true, params: { threshold: -100, ratio: 0.1, attack: 1e9, release: 'x' } }
    ],
    cables: [null, { from: 1, to: 2 }, { from: { device: 'eq', port: 'out' }, to: { device: 'eq', port: 'in' } }]
  };
  const devices = readEffectDevices(state);
  assert.deepEqual(devices.map(d => d.id), ['eq', 'source', 'press']);
  assert.deepEqual(devices[0].params, { low: 12, mid: -3, high: 1.5 }, 'clamped, non-numbers fall back to the initial value');
  assert.equal(devices[0].bypassed, false, 'only a real true bypasses');
  assert.deepEqual(devices[2].params, { threshold: -48, ratio: 1, attack: 100, release: 120 });
  assert.equal(devices[2].bypassed, true);
  const layout = layoutFromRack(state);
  assert.deepEqual(layout.devices.map(d => d.id), ['eq', 'press'], 'the layout reserves the id "source"');
  assert.doesNotThrow(() => validateLayout(layout));
  assert.deepEqual(layout.chain, ['eq', 'press']);
});

test('the layout holds at most MAX_DEVICES effect devices', () => {
  const devices = Array.from({ length: 40 }, (_, i) => ({ id: `d${i}`, kind: ['contour-eq', 'press-compressor', 'drift-delay'][i % 3], params: {} }));
  const layout = layoutFromRack({ devices, cables: [] });
  assert.equal(layout.devices.length, MAX_DEVICES);
  assert.equal(layout.chain.length, MAX_DEVICES);
  assert.doesNotThrow(() => validateLayout(layout));
});

test('layout params use the same ids and ranges as the rack descriptors (one source of truth)', () => {
  const rack = createDefaultRack();
  const layout = layoutFromRack(rack);
  for (const device of layout.devices) {
    const definitions = TYPES[device.kind].parameters;
    assert.deepEqual(Object.keys(device.params), Object.keys(definitions));
    for (const [key, value] of Object.entries(device.params)) assert.ok(value >= definitions[key].min && value <= definitions[key].max, key);
  }
});
