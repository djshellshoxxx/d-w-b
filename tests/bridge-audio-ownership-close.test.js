import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeController } from '../src/core/bridge-controller.js';
import { SessionHost } from '../src/core/session.js';

function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(t) {
  const previous = globalThis.document;
  globalThis.document = new EventTarget();
  const bridge = new BridgeController('audio-ownership-close-test');
  const host = new SessionHost({ getSnapshot: () => ({}) });
  const audio = deferred(), write = deferred();
  let releases = 0, closures = 0, reentered;
  host.active = true;
  host.channel = new BroadcastChannel(`bridge-close-${crypto.randomUUID()}`);
  host.release = () => { releases++; };
  bridge.host = host;
  bridge.writable = true;
  bridge._saveQueue = write.promise;
  bridge.engine.close = () => {
    closures++;
    bridge.dispatchEvent(new Event('closing-test'));
    return audio.promise;
  };
  bridge.addEventListener('closing-test', () => { reentered = bridge.close(); });
  t.after(async () => {
    audio.resolve(); write.resolve();
    await tick();
    host.close();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  return { bridge, host, audio, write, releases: () => releases, closures: () => closures, reentered: () => reentered };
}

test('Bridge fences peers immediately and retains ownership until audio closes after writes', async t => {
  const h = setup(t);
  const closing = h.bridge.close();
  assert.equal(h.host.active, false);
  assert.equal(h.bridge.writable, false);
  h.write.resolve(); await tick();
  assert.equal(h.releases(), 0);
  h.audio.resolve(); await closing; await tick();
  assert.equal(h.releases(), 1);
});

test('Bridge keeps ownership until pending writes settle even after successful audio closure', async t => {
  const h = setup(t);
  const closing = h.bridge.close();
  h.audio.resolve(); await tick();
  assert.equal(h.releases(), 0);
  h.write.reject(new Error('injected checkpoint failure'));
  await closing; await tick();
  assert.equal(h.releases(), 1);
});

test('Bridge does not release ownership on unconfirmed audio closure', async t => {
  const h = setup(t);
  const closing = h.bridge.close();
  const rejected = closing instanceof Promise ? assert.rejects(closing, /injected audio close failure/) : Promise.resolve();
  h.write.resolve(); h.audio.reject(new Error('injected audio close failure'));
  await rejected; await tick();
  assert.equal(h.releases(), 0);
  assert.ok(closing instanceof Promise);
  assert.equal(h.host.active, false);
  assert.match(h.bridge.statusText, /Close this Bridge page/);
  assert.equal(h.bridge.close(), closing);
});

test('Bridge shutdown returns one observable promise during synchronous reentry', async t => {
  const h = setup(t);
  const closing = h.bridge.close();
  assert.ok(closing instanceof Promise);
  assert.equal(h.reentered(), closing);
  assert.equal(h.bridge.close(), closing);
  assert.equal(h.closures(), 1);
  h.audio.resolve(); h.write.resolve(); await closing; await tick();
  assert.equal(h.releases(), 1);
});

test('Bridge keeps ownership through a pending claim even when audio and writes finish', async t => {
  const h = setup(t), claim = deferred();
  h.bridge._claimPromise = claim.promise;
  t.after(() => claim.resolve());
  const closing = h.bridge.close();
  h.audio.resolve(); h.write.resolve(); await tick();
  assert.equal(h.releases(), 0);
  claim.resolve(); await closing; await tick();
  assert.equal(h.releases(), 1);
});
