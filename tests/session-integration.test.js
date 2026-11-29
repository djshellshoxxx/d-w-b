import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionHost } from '../src/core/session.js';
import { ToolController } from '../src/core/tool-controller.js';
import { createProject, applyCommand } from '../src/core/project.js';

// Real BroadcastChannel messages in Node, with only the browser lock and
// recovery boundaries substituted. Native Web Locks/IndexedDB remain browser tests.
test('standalone checkpoint, Bridge edit, disconnect, and stopped detach over BroadcastChannel', async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const oldDocument = globalThis.document;
  const oldLocation = globalThis.location;
  const session = `test-${crypto.randomUUID()}`;
  globalThis.document = new EventTarget();
  globalThis.location = { search: `?session=${session}` };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { request: async (_name, _options, callback) => callback({ name: 'test lock' }) },
  } });
  const tool = new ToolController('mixer');
  let remote = { ...createProject(), name: 'Bridge fixture' };
  let revision = 0;
  let recovery;
  tool.checkpoint = async () => { recovery = structuredClone(tool.project); };
  const host = new SessionHost({
    session,
    getSnapshot: () => ({ project: remote, revision, stats: { playing: false, state: 'idle', beat: 0 } }),
    onCommand: async command => { remote = applyCommand(remote, command); revision++; },
    onAction: async () => { throw new Error('No playback in this fixture.'); },
  });
  try {
    await tool.dispatch({ type: 'project.rename', name: 'Local fixture' });
    assert.equal(await host.start(), true);
    await tool.connect();
    assert.equal(tool.mode, 'connected');
    assert.equal(recovery.name, 'Local fixture');
    assert.equal(tool.project.name, 'Bridge fixture');
    assert.equal(tool.engine._closed, true);
    await tool.dispatch({ type: 'project.rename', name: 'Connected edit' });
    assert.equal(remote.name, 'Connected edit');
    assert.equal(tool.project.name, 'Connected edit');
    assert.equal(tool.revision, 1);
    const disconnected = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { tool.removeEventListener('change', listener); reject(new Error('No disconnect received')); }, 2000);
      function listener() {
        if (tool.mode !== 'disconnected') return;
        clearTimeout(timer);
        tool.removeEventListener('change', listener);
        resolve();
      }
      tool.addEventListener('change', listener);
    });
    host.close();
    await disconnected;
    assert.equal(tool.project.name, 'Connected edit');
    await assert.rejects(tool.dispatch({ type: 'project.rename', name: 'Rejected edit' }), /reconnect|detach/i);
    await tool.detach();
    assert.equal(tool.mode, 'standalone');
    assert.equal(tool.project.name, 'Connected edit');
    assert.equal(tool.engine.getStats().playing, false);
    assert.equal(tool.engine._closed, false);
    assert.equal(recovery.name, 'Local fixture');
  } finally {
    host.close();
    tool.close();
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator); else delete globalThis.navigator;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
  }
});
