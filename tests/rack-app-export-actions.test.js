// The Export unit's RENDER/CANCEL and the Bridge EXPORT key route to the export host when the page has one, and keep the
// project-only WAV when it has none (src/rack/app/actions.js). MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createActions } from '../src/rack/app/actions.js';

function make(exportHost) {
  const log = [];
  const notices = [];
  const controller = { project: { transport: { loop: false } }, exportWav: async () => log.push('project-export') };
  const session = { controller, writable: true, perform: async (fn, options) => { log.push(['perform', options?.name]); await fn(); return true; }, edit: async () => true };
  const actions = createActions({
    session, audio: {}, ui: { get: () => ({}), patch() {} }, notice: (message, severity) => notices.push([message, severity]), plugins: () => null,
    openTool() {}, openStudio() {}, pickFile() {}, undoRedo() {}, triggerDrum: () => true, popOutRequested: () => false, exportHost
  });
  return { actions, log, notices };
}
const exportUnit = { id: 'export', kind: 'export' };

test('with an export host: RENDER and the Bridge EXPORT key render the rack, not the project alone', async () => {
  const calls = [];
  const { actions, log } = make({ render: async () => { calls.push('render'); return { ok: true }; }, cancel: () => { calls.push('cancel'); return true; } });
  assert.equal(await actions.run(exportUnit, 'render'), true);
  assert.equal(await actions.run({ id: 'bridge', kind: 'bridge' }, 'export'), true);
  assert.deepEqual(calls, ['render', 'render']);
  assert.deepEqual(log, [], 'the project-only export did not run and the session was not locked');
});

test('with an export host: a failed or cancelled render reports false; CANCEL reaches the host and returns its answer', async () => {
  let running = false;
  const { actions } = make({ render: async () => ({ ok: false, state: 'cancelled' }), cancel: () => running });
  assert.equal(await actions.run(exportUnit, 'render'), false);
  assert.equal(await actions.run(exportUnit, 'cancel'), false);
  running = true;
  assert.equal(await actions.run(exportUnit, 'cancel'), true);
});

test('a host that throws is reported as an error notice, never as an exception', async () => {
  const { actions, notices } = make({ render: async () => { throw new Error('boom'); }, cancel: () => false });
  assert.equal(await actions.run(exportUnit, 'render'), false);
  assert.deepEqual(notices.at(-1), ['boom', 'error']);
});

test('without an export host the older behaviour stays: project-only WAV through the session, CANCEL explains itself', async () => {
  const { actions, log, notices } = make(undefined);
  assert.equal(await actions.run(exportUnit, 'render'), true);
  assert.deepEqual(log, [['perform', 'exportWav'], 'project-export']);
  assert.equal(await actions.run(exportUnit, 'cancel'), false);
  assert.match(notices.at(-1)[0], /cannot be cancelled/);
});
