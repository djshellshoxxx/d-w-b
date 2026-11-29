import test from 'node:test';
import assert from 'node:assert/strict';
import { resumePreviewContext } from '../src/core/media-preview.js';

test('running context does not need resume', async () => {
  await resumePreviewContext({ state: 'running', resume() { assert.fail('unexpected resume'); } });
});
test('resume must actually reach running state', async () => {
  const context = { state: 'suspended', async resume() { this.state = 'running'; } };
  await resumePreviewContext(context, 100);
  assert.equal(context.state, 'running');
  await assert.rejects(resumePreviewContext({ state: 'suspended', async resume() {} }, 100), /interrupted/);
});
test('pending or rejected audio startup fails without hanging', async () => {
  await assert.rejects(resumePreviewContext({ state: 'suspended', resume: () => new Promise(() => {}) }, 10), /could not start/);
  await assert.rejects(resumePreviewContext({ state: 'suspended', async resume() { throw new Error('device unavailable'); } }, 100), /device unavailable/);
});
