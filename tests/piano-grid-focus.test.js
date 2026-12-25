import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

// tools.js boots a page on import, so evaluate only the pure navigation function.
const source = readFileSync(new URL('../src/tools.js', import.meta.url), 'utf8');
const start = source.indexOf('function pianoGridMove(');
const end = source.indexOf('function pianoGridTarget(');
assert.ok(start >= 0 && end > start, 'piano grid navigation is missing');
const move = runInNewContext(`${source.slice(start, end)}\npianoGridMove;`);
// Plain array: values from another realm have a different Array prototype.
const go = (key, pitch, step, {ctrl = false, low = 48} = {}) => {
  const next = move(key, ctrl, pitch, step, low);
  return next && Array.from(next);
};

test('Left from the first step reaches the audition column and Right returns', () => {
  assert.deepEqual(go('ArrowLeft', 60, 0), [60, -1]);
  assert.deepEqual(go('ArrowLeft', 60, -1), [60, -1]);
  assert.deepEqual(go('ArrowRight', 60, -1), [60, 0]);
  assert.deepEqual(go('ArrowRight', 60, 31), [60, 31]);
});

test('Up and Down are bounded by the visible range in every column', () => {
  for (const low of [48, 60]) {
    for (const step of [-1, 0, 31]) {
      assert.deepEqual(go('ArrowUp', low + 24, step, {low}), [low + 24, step]);
      assert.deepEqual(go('ArrowDown', low, step, {low}), [low, step]);
      assert.deepEqual(go('ArrowUp', low, step, {low}), [low + 1, step]);
      assert.deepEqual(go('ArrowDown', low + 24, step, {low}), [low + 23, step]);
    }
  }
});

test('Home and End reach the row ends; with Control they reach the grid corners', () => {
  assert.deepEqual(go('Home', 55, -1), [55, 0]);
  assert.deepEqual(go('End', 55, -1), [55, 31]);
  assert.deepEqual(go('Home', 55, 9, {ctrl: true}), [72, -1]);
  assert.deepEqual(go('End', 55, 9, {ctrl: true}), [48, 31]);
  assert.deepEqual(go('Home', 70, 9, {ctrl: true, low: 60}), [84, -1]);
  assert.deepEqual(go('End', 70, 9, {ctrl: true, low: 60}), [60, 31]);
});

test('other keys and Control with arrows are left to the browser', () => {
  for (const key of ['Enter', ' ', 'Tab', 'PageDown', 'a']) assert.equal(go(key, 60, 0), null);
  assert.equal(go('ArrowRight', 60, 0, {ctrl: true}), null);
});
