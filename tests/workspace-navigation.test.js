import test from 'node:test';
import assert from 'node:assert/strict';
import { openWorkspace, workspaceTarget } from '../src/workspace-navigation.js';

const href = 'https://studio.example/bridge/?session=studio-a';
const target = workspaceTarget('bridge', 'studio-a');
const location = new URL('https://studio.example/effects/?session=studio-a');

test('returning to an existing Bridge focuses it without reloading the project', () => {
  let focused = false;
  const bridge = { closed: false, location: { href, replace() { assert.fail('Live Bridge must not be navigated'); } }, focus() { focused = true; } };
  const host = { location, name: '', open(url, name) { assert.equal(url, ''); assert.equal(name, target); return bridge; } };
  assert.equal(openWorkspace(href, target, host), true);
  assert.equal(focused, true);
});

test('a newly opened workspace receives the requested project session', () => {
  let navigated, focused = false;
  const page = { location: { href: 'about:blank', replace(url) { navigated = url; } }, focus() { focused = true; } };
  assert.equal(openWorkspace(href, target, { location, name: '', open() { return page; } }), true);
  assert.equal(navigated, href);
  assert.equal(focused, true);
});

test('a blocked window or mismatched session never navigates the current tool', () => {
  assert.equal(openWorkspace(href, target, { location, name: '', open() { return null; } }), false);
  const other = { location: { href: 'https://studio.example/bridge/?session=another', replace() { assert.fail('Do not replace another session'); } }, focus() { assert.fail('Do not focus another session'); } };
  assert.equal(openWorkspace(href, target, { location, name: '', open() { return other; } }), false);
});
