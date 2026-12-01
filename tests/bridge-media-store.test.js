import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeMediaKey, createBridgeMediaSnapshot, inspectBridgeMediaRecord } from '../src/core/bridge-media-store.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';
import { decodeMediaMix } from '../src/core/media-mix.js';
import { mixPcmTracks } from '../src/core/media.js';
import { encodeWav } from '../src/core/synthesis.js';

const session = 'main', project = 'project:1', token = 'a'.repeat(32);
const inspect = record => inspectBridgeMediaRecord(record, session, project);
const snapshot = bytes => createBridgeMediaSnapshot(session, project, bytes);

test('Bridge attachment scope is explicit, bounded and collision-free', () => {
  assert.notEqual(bridgeMediaKey('main', 'project:1'), bridgeMediaKey('main', 'project:2'));
  assert.notEqual(bridgeMediaKey('main', 'project:1'), bridgeMediaKey('other', 'project:1'));
  for (const [s,p] of [['',project],['bad/session',project],[session,'../other'],[session,''],[null,project],['a'.repeat(65),project],[session,'a'.repeat(81)]]) {
    assert.throws(() => bridgeMediaKey(s,p), TypeError);
  }
});
test('Bridge snapshot captures exact two-track package and WAV render independently of caller', async () => {
  const bytes = await bridgeMediaFixture();
  const expected = bytes.slice(0);
  const latest = snapshot(bytes);
  new Uint8Array(bytes).fill(0);
  const actual = inspect({ token, latest, previous: null });
  assert.deepEqual(actual.snapshot.bytes, expected);
  assert.equal(actual.mix.tracks.length, 2);
  const original = decodeMediaMix(expected);
  assert.deepEqual(actual.mix.tracks.map(t => t.bytes), original.tracks.map(t => t.bytes));
  const render = mix => encodeWav(mixPcmTracks(mix.tracks, mix.masterGain)).arrayBuffer();
  assert.deepEqual(await render(actual.mix), await render(original));
});
test('Bridge attachment rejects malformed packages and scope substitution; detached is explicit', async () => {
  const bytes = await bridgeMediaFixture();
  assert.throws(() => snapshot(bytes.slice(0,-1)), TypeError);
  const previous = snapshot(bytes);
  const latest = snapshot(null);
  assert.equal(inspect(undefined).token, null);
  const detached = inspect({ token, latest, previous });
  assert.equal(detached.token, token);
  assert.equal(detached.mix, null);
  assert.equal(detached.recoveredPrevious, false);
  const wrong = createBridgeMediaSnapshot('other', project, bytes);
  assert.throws(() => inspect({ token, latest: wrong, previous: null }), /No valid/);
  assert.throws(() => inspect({ token: 'invalid', latest, previous }), /Invalid Bridge/);
  const recovered = inspect({ token, latest: { ...previous, bytes: new ArrayBuffer(1) }, previous });
  assert.equal(recovered.recoveredPrevious, true);
  assert.deepEqual(recovered.snapshot.bytes, bytes);
});
