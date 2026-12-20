import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {ToolController} from '../src/core/tool-controller.js';

// Evaluate the actual UI guard functions, not a second implementation of the
// predicate. The DOM and beforeunload dispatch below are synthetic.
const source = readFileSync(new URL('../src/tools.js', import.meta.url), 'utf8');
const start = source.indexOf('function needsUnloadWarning()');
const end = source.indexOf('try { mixerLayout', start);
assert.ok(start >= 0 && end > start, 'UI guard source boundaries missing');
const guardCode = source.slice(start, end);
function bindGuard(controller) {
  const window = new EventTarget();
  const context = {controller, window, pendingActions: 0, pendingRanges: new Map(), textDrafts: new Set(), unloadGuardActive: false};
  const sync = runInNewContext(guardCode + '\nsyncUnloadGuard;', context);
  controller.addEventListener('status', sync);
  controller.addEventListener('change', sync);
  sync();
  return {sync, context, warns() {
    const event = new Event('beforeunload', {cancelable: true});
    // Node Event.returnValue is readonly; browser BeforeUnloadEvent is writable.
    Object.defineProperty(event, 'returnValue', {writable: true, value: undefined});
    window.dispatchEvent(event);
    return event.defaultPrevented;
  }};
}
for (const kind of ['mixer', 'piano-roll']) {
  test(`${kind}: connecting retains unload protection until unsaved recovery is acknowledged`, {timeout: 5000}, async t => {
    globalThis.document = new EventTarget();
    globalThis.location = {search: ''};
    const tool = new ToolController(kind);
    let release, entered;
    const hold = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    t.after(async () => { release(); await tool.close(); delete globalThis.document; delete globalThis.location; });
    // Use the production checkpoint queue and controller; only storage is
    // replaced. Hold the write before acknowledgement, then fail it.
    tool.recoveryBaselineKnown = true;
    tool.store.saveIfCurrent = async () => { entered(); await hold; throw new Error('fixture storage failure'); };
    await tool.dispatch({type: 'settings.set', values: {autosave: false, autosaveMs: 5000}});
    await tool.dispatch({type: 'project.rename', name: 'Unsaved local edit'});
    const guard = bindGuard(tool);
    assert.equal(guard.warns(), true, 'dirty standalone project needs warning');
    const pending = tool.connect('r228-guard');
    pending.catch(() => {});
    await started;
    assert.equal(tool.mode, 'connecting');
    assert.equal(tool.dirty, true);
    const warned = guard.warns();
    release();
    await assert.rejects(pending, /fixture storage failure/);
    assert.equal(tool.mode, 'standalone');
    assert.equal(tool.dirty, true);
    assert.equal(guard.warns(), true, 'failed checkpoint restores standalone warning');
    assert.equal(warned, true, 'connecting must protect the still-unsaved local project');
  });
}
test('unload guard respects ownership and removes warning after acknowledgement', () => {
  const controller = new EventTarget();
  Object.assign(controller, {mode: 'standalone', dirty: false});
  const guard = bindGuard(controller);
  assert.equal(guard.warns(), false);
  controller.mode = 'connecting'; controller.dirty = true; guard.sync();
  assert.equal(guard.warns(), true);
  controller.dirty = false; guard.sync();
  assert.equal(guard.warns(), false, 'durable local backup does not require a warning');
  for (const mode of ['connected', 'disconnected']) {
    controller.mode = mode; controller.dirty = true; guard.sync();
    assert.equal(guard.warns(), false, 'remote-owned project is not a local draft');
  }
  controller.mode = 'standalone'; controller.dirty = false; guard.context.pendingActions = 1; guard.sync();
  assert.equal(guard.warns(), true, 'pending standalone edits remain protected');
  guard.context.pendingActions = 0; guard.sync(); assert.equal(guard.warns(), false);
  for (const mode of ['standalone', 'connecting']) {
    controller.mode = mode;
    guard.context.pendingRanges.set('gain', {}); guard.sync(); assert.equal(guard.warns(), true);
    guard.context.pendingRanges.clear(); guard.sync(); assert.equal(guard.warns(), false);
    guard.context.textDrafts.add('name'); guard.sync(); assert.equal(guard.warns(), true);
    guard.context.textDrafts.clear(); guard.sync(); assert.equal(guard.warns(), false);
  }
});
