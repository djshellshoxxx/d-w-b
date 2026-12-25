// Undo/redo history: bounds, transactions, coalescing, session-state preservation. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultRack, RackHistory, RackError, setView, select, addDevice } from '../src/rack/core/rack-state.js';
import { History } from '../src/rack/core/history.js';

const eq = (h, id = 'eq') => h.state.devices.find(d => d.id === id);
const param = (id, value) => ({ type: 'setParam', id, param: 'low', value });

test('undo and redo walk the history; new work clears redo', () => {
  const h = new RackHistory(createDefaultRack());
  const start = h.state;
  assert.deepEqual([h.canUndo, h.canRedo, h.undo(), h.redo()], [false, false, null, null]);
  h.apply({ type: 'bypass', id: 'eq' });
  h.apply({ type: 'rename', id: 'eq', name: 'Air' });
  assert.deepEqual([h.undoDepth, h.canUndo], [2, true]);
  const undone = h.undo();
  assert.equal(eq(h).name, 'Contour');
  assert.deepEqual(undone.changes, [{ op: 'device-changed', id: 'eq', fields: ['name'] }]);
  assert.equal(undone.label, 'rename');
  assert.equal(h.canRedo, true);
  h.redo();
  assert.equal(eq(h).name, 'Air');
  h.undo();
  h.apply({ type: 'bypass', id: 'comp' });
  assert.equal(h.canRedo, false, 'a new command clears redo');
  while (h.undo());
  assert.equal(h.state, start, 'same object identity after undo-all');
});

test('a failing command leaves state and history untouched', () => {
  const h = new RackHistory(createDefaultRack());
  h.apply({ type: 'bypass', id: 'eq' });
  const before = h.state;
  assert.throws(() => h.apply({ type: 'bypass', id: 'ghost' }), RackError);
  assert.throws(() => h.apply({ type: 'nope' }), RackError);
  assert.equal(h.state, before);
  assert.equal(h.undoDepth, 1);
  assert.equal(h.apply({ type: 'bypass', id: 'eq', value: true }).state, before);
  assert.equal(h.undoDepth, 1, 'a no-op is not recorded');
});

test('history is bounded to 100 steps (and the limit option cannot exceed it)', () => {
  const h = new RackHistory(createDefaultRack());
  for (let i = 0; i < 130; i++) h.apply(param('eq', i % 2 ? 3 : 4));
  assert.equal(h.undoDepth, 100);
  let n = 0;
  while (h.undo()) n++;
  assert.equal(n, 100);
  assert.equal(h.redoDepth, 100);
  assert.equal(new RackHistory(createDefaultRack(), { limit: 5000 }).undoDepth, 0);
  const small = new RackHistory(createDefaultRack(), { limit: 3 });
  for (let i = 0; i < 6; i++) small.apply({ type: 'bypass', id: 'eq' });
  assert.equal(small.undoDepth, 3);
  assert.throws(() => new History({}, { apply: () => ({}), limit: 0 }), RangeError);
  assert.throws(() => new History({}, { apply: () => ({}), limit: 1001 }), RangeError);
  assert.throws(() => new History({}, {}), TypeError);
});

test('transactions group commands into one undo step; cancel and errors roll back', () => {
  const h = new RackHistory(createDefaultRack());
  const start = h.state;
  h.begin('tweak');
  h.apply({ type: 'bypass', id: 'eq' });
  h.apply({ type: 'rename', id: 'comp', name: 'Squeeze' });
  assert.equal(h.undoDepth, 0);
  assert.equal(h.inTransaction, true);
  assert.equal(h.canUndo, false);
  assert.throws(() => h.undo(), /transaction/);
  assert.throws(() => h.redo(), /transaction/);
  assert.throws(() => h.clear(), /transaction/);
  h.begin();
  h.apply({ type: 'bypass', id: 'delay' });
  h.end();
  assert.equal(h.inTransaction, true, 'nested end keeps the outer open');
  h.end();
  assert.deepEqual([h.undoDepth, h.labels], [1, ['tweak']]);
  h.undo();
  assert.equal(h.state, start, 'one undo reverts the whole transaction');
  h.redo();
  assert.equal(eq(h, 'comp').name, 'Squeeze');
  assert.throws(() => h.end(), /No transaction/);

  const h2 = new RackHistory(createDefaultRack());
  const s2 = h2.state;
  assert.throws(() => h2.transaction(() => { h2.apply({ type: 'bypass', id: 'eq' }); h2.apply({ type: 'bypass', id: 'ghost' }); }), RackError);
  assert.equal(h2.state, s2, 'rolled back');
  assert.deepEqual([h2.undoDepth, h2.inTransaction], [0, false]);
  h2.begin();
  h2.apply({ type: 'bypass', id: 'eq' });
  h2.cancel();
  assert.equal(h2.state, s2);
  h2.cancel();
  assert.equal(h2.transaction(() => 42), 42);
  assert.equal(h2.undoDepth, 0, 'empty transaction records nothing');
  assert.equal(h2.transaction(h3 => { h3.apply({ type: 'bypass', id: 'eq' }); return 'x'; }, 'one'), 'x');
  assert.deepEqual(h2.labels, ['one']);
});

test('coalesce merges consecutive drags into one step but not across other edits', () => {
  const h = new RackHistory(createDefaultRack());
  for (let v = 1; v <= 5; v++) h.apply(param('eq', v), { coalesce: 'eq.low' });
  assert.equal(h.undoDepth, 1);
  h.apply({ type: 'bypass', id: 'comp' });
  h.apply(param('eq', 7), { coalesce: 'eq.low' });
  assert.equal(h.undoDepth, 3);
  h.undo();
  assert.equal(eq(h).params.low, 5, 'drag undone back to the end of the first drag');
  h.undo(); h.undo();
  assert.equal(eq(h).params.low, 2, 'and back to the original value');
});

test('selection, view and flip survive undo/redo and are not recorded', () => {
  const h = new RackHistory(createDefaultRack());
  h.apply({ type: 'bypass', id: 'eq' });
  h.apply({ type: 'select', ids: ['eq', 'comp'] });
  h.apply({ type: 'setView', view: 'rear' });
  h.apply({ type: 'flip', id: 'mixer', side: 'rear' });
  assert.equal(h.undoDepth, 1);
  h.undo();
  assert.equal(eq(h).bypassed, false);
  assert.deepEqual(h.state.selection, ['eq', 'comp']);
  assert.equal(h.state.view, 'rear');
  assert.equal(h.state.devices.find(d => d.id === 'mixer').side, 'rear');
  h.apply({ type: 'removeDevice', id: 'comp' });
  assert.deepEqual(h.state.selection, ['eq'], 'removal drops the device from the selection');
  h.undo();
  assert.deepEqual(h.state.selection, ['eq'], 'undo restores the device but keeps the current selection');
});

test('selection of a removed device is dropped when undo/redo cross it', () => {
  const h = new RackHistory(createDefaultRack());
  h.apply({ type: 'addDevice', kind: 'synth', id: 'extra' });
  h.apply({ type: 'select', ids: ['extra'] });
  h.undo();
  assert.deepEqual(h.state.selection, [], 'the device no longer exists');
  h.redo();
  assert.equal(h.state.devices.some(d => d.id === 'extra'), true);
  assert.deepEqual(h.state.selection, []);
});

test('a transaction containing only session changes records nothing', () => {
  const h = new RackHistory(createDefaultRack());
  h.transaction(() => { h.apply({ type: 'select', ids: ['eq'] }); h.apply({ type: 'setView', view: 'rear' }); });
  assert.equal(h.undoDepth, 0);
  assert.equal(h.state.view, 'rear');
});

test('history validates its initial state and clear() resets', () => {
  assert.throws(() => new RackHistory({ version: 1 }), RackError);
  const h = new RackHistory(createDefaultRack());
  h.apply({ type: 'bypass', id: 'eq' });
  h.undo();
  h.clear();
  assert.deepEqual([h.undoDepth, h.redoDepth], [0, 0]);
  const next = setView(select(addDevice(h.state, { kind: 'power' }).state, { ids: [] }).state, { view: 'rear' }).state;
  h.clear(next);
  assert.equal(h.state, next);
});

test('generic History works with plain values', () => {
  const h = new History(0, { apply: (s, c) => ({ state: s + c.add }), diff: (a, b) => [b - a] });
  h.apply({ add: 2 });
  h.apply({ add: 3 });
  assert.equal(h.state, 5);
  assert.deepEqual(h.undo(), { state: 2, changes: [-3], label: '' });
  assert.equal(h.redo().state, 5);
  assert.equal(h.apply({ add: 0 }).state, 5);
});

test('a coalescing time window splits separate gestures; without one the key alone merges', t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const h = new RackHistory(createDefaultRack());
  const meta = { coalesce: 'param:eq:low', coalesceMs: 600 };
  h.apply(param('eq', 1), meta);
  now += 500; h.apply(param('eq', 2), meta);
  now += 500; h.apply(param('eq', 3), meta);
  assert.equal(h.undoDepth, 1, 'the window restarts on every merge, so a long drag stays one step');
  now += 2500; h.apply(param('eq', 4), meta);
  assert.equal(h.undoDepth, 2);
  h.undo();
  assert.equal(eq(h).params.low, 3, 'the first adjustment is recoverable');

  const open = new RackHistory(createDefaultRack());
  open.apply(param('eq', 1), { coalesce: 'plugin-state:eq' });
  now += 60_000; open.apply(param('eq', 2), { coalesce: 'plugin-state:eq' });
  assert.equal(open.undoDepth, 1, 'callers that give no window keep merging');
});

test('an edit never merges into the step left on top by undo or redo', () => {
  const h = new RackHistory(createDefaultRack());
  const meta = { coalesce: 'param:eq:low', coalesceMs: 600 };
  h.apply(param('eq', 1), meta);
  h.apply({ type: 'collapse', id: 'eq', value: true });
  h.undo();
  h.apply(param('eq', 2), meta);
  assert.equal(h.undoDepth, 2);
  h.undo();
  assert.equal(eq(h).params.low, 1);
  h.redo();
  h.apply(param('eq', 3), meta);
  assert.equal(h.undoDepth, 3, 'a redone step is sealed too');
});

test('the mark of a step comes back from its undo and redo, not from those of other steps', () => {
  const h = new History(0, { apply: (state, command) => ({ state: state + command }), limit: 2 }), mark = {};
  h.apply(1); h.apply(2, { mark }); h.apply(3);
  assert.deepEqual([h.undo().mark, h.undo().mark === mark, h.redo().mark === mark, h.redo().mark], [undefined, true, true, undefined]);
});
