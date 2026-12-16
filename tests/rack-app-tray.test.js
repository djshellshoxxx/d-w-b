// Rack app: status tray model (src/rack/app/status-tray.js). MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TrayModel, SEVERITIES } from '../src/rack/app/status-tray.js';

test('same code and message only raises a count; a slot replaces its entry', () => {
  const tray = new TrayModel();
  tray.post({ code: 'recovered-previous', severity: 'warning', message: 'Recovered the previous rack.' });
  tray.post({ code: 'recovered-previous', severity: 'warning', message: 'Recovered the previous rack.' });
  assert.equal(tray.size, 1);
  assert.equal(tray.entries[0].count, 2);
  tray.post({ code: 'notice', slot: 'notice', message: 'one' });
  tray.post({ code: 'notice', slot: 'notice', severity: 'error', message: 'two' });
  assert.equal(tray.size, 2);
  assert.equal(tray.entries.filter(e => e.slot === 'notice').length, 1);
  assert.equal(tray.entries.find(e => e.slot === 'notice').message, 'two');
});

test('the headline is the most severe entry, newest among equals', () => {
  const tray = new TrayModel();
  tray.post({ code: 'a', severity: 'warning', message: 'first warning' });
  tray.post({ code: 'b', severity: 'error', message: 'an error' });
  tray.post({ code: 'c', severity: 'warning', message: 'second warning' });
  assert.equal(tray.headline.message, 'an error');
  assert.equal(tray.worst, 'error');
  tray.clear('b');
  assert.equal(tray.headline.message, 'second warning');
});

test('bounded: unknown severities become info, empty messages are refused, old low-severity entries go first', () => {
  const tray = new TrayModel({ max: 3 });
  assert.equal(tray.post({ code: 'x', message: '   ' }), null);
  assert.equal(tray.post({ code: 'x', severity: 'nonsense', message: 'odd' }).severity, 'info');
  tray.post({ code: 'e', severity: 'error', message: 'keep me' });
  for (let i = 0; i < 20; i++) tray.post({ code: `i${i}`, severity: 'info', message: `note ${i}` });
  assert.ok(tray.size <= 3);
  assert.ok(tray.entries.some(e => e.message === 'keep me'), 'an error is never evicted while a lesser entry exists');
  assert.deepEqual([...SEVERITIES], ['info', 'warning', 'error']);
});

test('dismiss and clear remove entries and emit change', () => {
  const tray = new TrayModel();
  let changes = 0;
  tray.addEventListener('change', () => { changes++; });
  const entry = tray.post({ code: 'a', message: 'one' });
  tray.post({ code: 'b', message: 'two' });
  assert.equal(tray.dismiss(entry.id), true);
  assert.equal(tray.dismiss(entry.id), false);
  assert.equal(tray.clear('b'), 1);
  assert.equal(tray.size, 0);
  assert.equal(changes, 4);
});

test('control characters are stripped and long messages are capped; actions are validated', () => {
  const tray = new TrayModel();
  const entry = tray.post({ code: 'a', message: `bad\u0000text${'x'.repeat(2000)}`, action: { id: 'claim', label: 'Claim control' } });
  assert.ok(!entry.message.includes('\u0000'));
  assert.ok(entry.message.length <= 400);
  assert.deepEqual(entry.action, { id: 'claim', label: 'Claim control' });
  assert.equal(tray.post({ code: 'b', message: 'x', action: { id: 1 } }).action, null);
});
