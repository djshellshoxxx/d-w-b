import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeController } from '../src/core/bridge-controller.js';
import { SessionHost } from '../src/core/session.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

test('public coalesced Bridge claims do not finish before cancelled ownership drains', async t => {
  const previous = globalThis.document;
  globalThis.document = new EventTarget();
  const bridge = new BridgeController('claim-close-completion');
  const host = new SessionHost({ getSnapshot: () => ({}) });
  host.active = true;
  let releaseCount = 0, claimCount = 0, finishClaim, finishAudio, completed = 0;
  host.release = () => { releaseCount++; };
  bridge.host = host;
  bridge.writable = false;
  bridge.claimOwner = () => {
    claimCount++;
    return new Promise(resolve => { finishClaim = resolve; });
  };
  bridge.engine.close = () => new Promise(resolve => { finishAudio = resolve; });
  const claim = () => bridge.claim().then(result => { completed++; return result; });
  t.after(async () => {
    finishClaim?.(false); finishAudio?.(); await tick();
    host.close();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const first = claim(), second = claim();
  assert.equal(claimCount, 1);
  const closing = bridge.close();
  finishClaim(false); await tick();
  assert.equal(completed, 0);
  assert.equal(releaseCount, 0);
  finishAudio();
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(releaseCount, 1);
  await closing;
});
