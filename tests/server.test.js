import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('local server exposes all standalone tools and isolated browser storage suite', async t => {
  // Let the HTTP server bind a free port itself; no check-then-bind race.
  const child = spawn(process.execPath, ['scripts/serve.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const output = createInterface({ input: child.stdout });
  t.after(() => { output.close(); if (child.exitCode === null) child.kill(); });
  const [line] = await once(output, 'line', { signal: AbortSignal.timeout(5000) });
  const listening = /^dæwæb ready: http:\/\/localhost:(\d+)\/bridge\/$/.exec(line);
  assert.ok(listening, 'local server did not announce its listening port');
  const port = Number(listening[1]);
  assert.ok(port > 0, 'server must report its actual ephemeral port');
  for (const path of ['/bridge/', '/piano-roll/', '/mixer/', '/effects/', '/audio-editor/', '/recorder/', '/export/', '/instruments/', '/src/instruments.js', '/src/export.js', '/src/recorder-worklet.js', '/src/recorder-core.js', '/src/rack/app/recorder-host.js', '/src/rack/app/recorder-attach.js', '/tests/persistence-runner.html', '/tests/persistence.browser.js']) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    assert.equal(response.status, 200, `${path} must be available`);
    assert.match(response.headers.get('content-type'), path.endsWith('.js') ? /text\/javascript/ : /text\/html/);
  }
  // Reject symlinks pointing outside the served project root.
  const outside = await mkdtemp(join(tmpdir(), 'daewaeb-private-'));
  const linkedPath = new URL('../tests/linked-private-source.txt', import.meta.url);
  t.after(async () => {
    await rm(linkedPath, { force: true });
    await rm(outside, { recursive: true, force: true });
  });
  await writeFile(join(outside, 'private.txt'), 'PRIVATE TEST SENTINEL');
  await symlink(join(outside, 'private.txt'), linkedPath);
  assert.equal((await fetch(`http://127.0.0.1:${port}/tests/linked-private-source.txt`)).status, 404,
    'a symlink must not expose files outside the source root');
  const head = await fetch(`http://127.0.0.1:${port}/bridge/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '', 'HEAD response must not send a body');
  assert.equal((await fetch(`http://127.0.0.1:${port}/bridge/`, { method: 'POST' })).status, 405,
    'static server must reject POST requests');
  for (const path of ['/.git/config', '/.editorconfig', '/%2e%2e/.git/config', '/tests/missing.html']) {
    assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 404, `${path} must not be served`);
  }
});
