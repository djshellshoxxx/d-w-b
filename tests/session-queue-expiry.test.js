import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionHost, SessionClient } from '../src/core/session.js';
import { createProject, applyCommand } from '../src/core/project.js';

async function until(predicate) {
  const start = performance.now();
  while (!predicate()) {
    if (performance.now() - start > 3000) throw new Error('Queue fixture timed out');
    await delay(5);
  }
}
const rename = name => ({ type: 'project.rename', name });
const outcome = promise => promise.then(() => null, error => error);

test('expired owner-queued edit cannot mutate project; fresh and already-started edits retain semantics', { timeout: 20000 }, async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { request: async (_name, _options, callback) => callback({ name: 'test lock' }) },
  } });
  const session = `expiry-${crypto.randomUUID()}`;
  let project = createProject(), revision = 7, entered = false, started = false, receivedAt;
  let releaseBlock, releaseEdit;
  const block = new Promise(resolve => { releaseBlock = resolve; });
  const edit = new Promise(resolve => { releaseEdit = resolve; });
  const host = new SessionHost({ session,
    getSnapshot: () => ({ project, revision, stats: {}, mediaAttached: false }),
    onAction: async () => { entered = true; await block; },
    onCommand: async command => {
      if (command.name === 'Started edit') { started = true; await edit; }
      project = applyCommand(project, command); revision++;
    },
  });
  const receive = host.receive.bind(host);
  host.receive = message => {
    if (message.type === 'request' && message.payload?.name === 'Expired edit') receivedAt = performance.now();
    receive(message);
  };
  const blocker = new SessionClient('mixer', session), editor = new SessionClient('mixer', session);
  try {
    assert.equal(await host.start(), true);
    await Promise.all([blocker.connect(), editor.connect()]);
    await until(() => [...host.peers.values()].every(peer => peer.state === 'connected'));
    const originalName = project.name;
    const blocked = outcome(blocker.request('preview', {}));
    await until(() => entered);
    const expired = outcome(editor.request('command', rename('Expired edit')));
    await until(() => receivedAt !== undefined);
    assert.match((await expired)?.message ?? '', /did not acknowledge/);
    await delay(Math.max(0, 5100 - (performance.now() - receivedAt)));
    releaseBlock();
    await host.queue;
    await blocked;
    assert.equal(revision, 7);
    assert.equal(project.name, originalName);
    assert.ok([...host.responses.values()].some(response => !response.ok && /Queued edit expired/.test(response.error)));
    await editor.request('command', rename('Fresh edit'));
    assert.equal(project.name, 'Fresh edit');
    assert.equal(revision, 8);
    const inFlight = outcome(editor.request('command', rename('Started edit')));
    await until(() => started);
    assert.match((await inFlight)?.message ?? '', /did not acknowledge/);
    assert.equal(revision, 8);
    releaseEdit();
    await host.queue;
    assert.equal(project.name, 'Started edit');
    assert.equal(revision, 9);
    await until(() => editor.revision === 9);
  } finally {
    releaseBlock(); releaseEdit();
    blocker.close(); editor.close(); host.close();
    await host.queue;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
  }
});
