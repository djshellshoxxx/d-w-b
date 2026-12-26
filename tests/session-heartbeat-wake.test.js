// Browsers stop the timers of hidden, silent pages. A late client tick says nothing about the Bridge. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionClient } from '../src/core/session.js';
import { createProject } from '../src/core/project.js';

// Manual clock and interval: a throttled page is a clock that moves while no tick runs.
function connected(t) {
  let time = 1000, tick = null, cleared = false;
  const previous = Object.getOwnPropertyDescriptor(performance, 'now');
  Object.defineProperty(performance, 'now', { configurable: true, value: () => time });
  t.after(() => { if (previous) Object.defineProperty(performance, 'now', previous); else delete performance.now; });
  t.mock.method(globalThis, 'setInterval', (callback, ms) => { assert.equal(ms, 1000); tick = callback; return 'heartbeat'; });
  t.mock.method(globalThis, 'clearInterval', timer => { cleared ||= timer === 'heartbeat'; });
  const client = new SessionClient('piano-roll', 'wake');
  const sent = [], statuses = [];
  client.send = type => { sent.push(type); };
  client.addEventListener('status', event => statuses.push(event.detail));
  const project = createProject();
  const receive = (type, values = {}) => client.receive({ app: 'daewaeb', version: 3, session: 'wake', sender: 'bridge', epoch: 'epoch',
    to: client.id, type, transportGeneration: 0, ...values });
  receive('welcome', { snapshot: { project, revision: 0, mediaAttached: false, stats: {} } });
  assert.equal(client.mode, 'connected');
  const pass = (ms, { ticks = true, pulses = true } = {}) => {
    for (const end = time + ms; time < end;) {
      time = ticks ? Math.min(end, time + 1000) : end;
      if (ticks) { if (pulses) receive('pulse', { stats: {}, revision: 0 }); tick(); }
    }
  };
  return { client, sent, statuses, tick: () => tick(), pass, timeout: project.settings.heartbeatTimeoutMs, cleared: () => cleared };
}

test('a tool that sat in the background stays connected when its own timer wakes late', t => {
  const { client, sent, statuses, tick, pass } = connected(t);
  pass(5000);
  sent.length = 0;
  pass(85000, { ticks: false });
  tick();
  assert.equal(client.mode, 'connected', 'a late tick is not a lost Bridge');
  assert.deepEqual(sent, ['ping'], 'it asks the Bridge at once');
  pass(20000);
  assert.equal(client.mode, 'connected');
  // Intensive throttling runs the timer about once a minute; every such tick is late.
  for (let minute = 0; minute < 3; minute++) { pass(60000, { ticks: false }); tick(); }
  assert.equal(client.mode, 'connected');
  assert.deepEqual(statuses, ['Connected to Bridge']);
});

test('a Bridge that died while the tool was hidden is reported within the timeout after it wakes', t => {
  const { client, statuses, tick, pass, timeout, cleared } = connected(t);
  pass(85000, { ticks: false });
  tick();
  pass(timeout, { pulses: false });
  assert.equal(client.mode, 'connected', 'the Bridge gets one full window to answer');
  pass(1000, { pulses: false });
  assert.equal(client.mode, 'disconnected');
  assert.match(statuses.at(-1), /Bridge heartbeat lost/);
  assert.equal(cleared(), true);
});

test('a silent Bridge is still reported at the usual time while ticks are punctual', t => {
  const { client, statuses, pass, timeout } = connected(t);
  pass(5000);
  pass(timeout, { pulses: false });
  assert.equal(client.mode, 'connected');
  pass(1000, { pulses: false });
  assert.equal(client.mode, 'disconnected');
  assert.match(statuses.at(-1), /Bridge heartbeat lost/);
});
