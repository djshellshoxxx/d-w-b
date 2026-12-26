// Integration guard: a Rack button awaiting audio readiness cannot restart audio after cancellation. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeController } from '../src/core/bridge-controller.js';
import { SessionHost as ProtocolHost } from '../src/core/session.js';
import { SessionHost as RackSessionHost } from '../src/rack/app/session-host.js';
import { createActions } from '../src/rack/app/actions.js';
import { FakeContext } from './rack-audio-fake.js';

async function setup(t) {
  const previous = globalThis.document;
  globalThis.document = new EventTarget();
  const bridge = new BridgeController('integration-rack-start-fence');
  bridge.engine.adoptContext(new FakeContext());
  bridge.engine.setProject(bridge.project);
  const host = new ProtocolHost({ getSnapshot: () => ({}) });
  host.active = true;
  host.channel = new BroadcastChannel(`rack-start-${crypto.randomUUID()}`);
  bridge.host = host;
  bridge.writable = true;
  // Avoid browser persistence/election at startup; production actions, controller,
  // generation fencing and engine playback all run unchanged below.
  bridge.init = async () => bridge;
  const session = new RackSessionHost({ create: () => bridge, session: bridge.session });
  await session.start();
  let ready;
  const gate = new Promise(resolve => { ready = resolve; });
  const notices = [];
  const actions = createActions({
    session,
    audio: { ensure: () => gate },
    ui: {},
    notice: message => notices.push(message),
  });
  t.after(async () => {
    ready(true);
    await bridge.close().catch(() => {});
    host.close();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  return { bridge, actions, ready, notices };
}

for (const action of ['stop', 'pause', 'panic']) {
  for (const [kind, start] of [['bridge', 'play'], ['synth', 'audition']]) {
    test(`Rack ${kind} ${start} waiting for audio is fenced by ${action}`, async t => {
      const h = await setup(t);
      const pending = h.actions.run({ id: kind, kind }, start);
      // ensure() is still unresolved: the actual start has not reached the engine.
      assert.equal(h.bridge.engine.playing, false);
      await h.actions.run({ id: 'bridge', kind: 'bridge' }, action);
      h.ready(true);
      await pending;
      assert.equal(h.bridge.engine.playing, false, `${action} must supersede delayed ${start}`);
      assert.equal(h.bridge.engine._voices.size, 0, `${action} must prevent delayed audition voices`);
      // Cancellation must not disable subsequent explicit visitor intent.
      await h.actions.run({ id: kind, kind }, start);
      assert.ok(h.bridge.engine.playing || h.bridge.engine._voices.size > 0, 'a fresh explicit start still works');
    });
  }
}

for (const [kind, start] of [['bridge', 'play'], ['synth', 'audition']]) {
  test(`Rack ${kind} ${start} cannot bypass an unavailable rack audio runtime`, async t => {
    const h = await setup(t);
    const pending = h.actions.run({ id: kind, kind }, start);
    h.ready(false);
    await pending;
    assert.equal(h.bridge.engine.playing, false, 'runtime refusal must not fall back to the default engine graph');
    assert.equal(h.bridge.engine._voices.size, 0, 'runtime refusal must not emit audition voices');
  });
}
