import test from 'node:test';
import assert from 'node:assert/strict';
import { createProject } from '../src/core/project.js';
import { encodeBridgeBundle } from '../src/core/bridge-bundle.js';
import { BridgeCombinedStore, createCombinedSnapshot, inspectCombinedRecord } from '../src/core/bridge-combined-store.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';

const session = 'test-session', token = 'c'.repeat(32);
const inspect = record => inspectCombinedRecord(record, session);
const snapshot = bytes => createCombinedSnapshot(session, bytes);

test('combined recovery snapshots preserve project and media as one independent bundle', async () => {
  const project = createProject();
  const media = await bridgeMediaFixture();
  const bytes = encodeBridgeBundle(project, media);
  const expected = bytes.slice(0);
  const latest = snapshot(bytes);
  new Uint8Array(bytes).fill(0);
  const result = inspect({ token, latest, previous: null });
  assert.deepEqual(result.snapshot.bytes, expected);
  assert.deepEqual(result.bundle.project, project);
  assert.deepEqual(result.bundle.mediaBytes, media);
  assert.equal(result.bundle.mix.tracks.length, 2);
});

test('combined recovery falls back as a whole and never resurrects detached media', async () => {
  const first = createProject(), second = createProject();
  const media = await bridgeMediaFixture();
  const previous = snapshot(encodeBridgeBundle(first, media));
  const latest = snapshot(encodeBridgeBundle(second, null));
  const detached = inspect({ token, latest, previous });
  assert.deepEqual(detached.bundle.project, second);
  assert.equal(detached.bundle.mediaBytes, null);
  assert.equal(detached.recoveredPrevious, false);
  const recovered = inspect({ token, latest: {...latest, bytes: new ArrayBuffer(1)}, previous });
  assert.equal(recovered.recoveredPrevious, true);
  assert.deepEqual(recovered.bundle.project, first);
  assert.deepEqual(recovered.bundle.mediaBytes, media);
});

test('combined recovery rejects invalid scope, version, token and malformed bundles', () => {
  const bytes = encodeBridgeBundle(createProject(), null);
  const latest = snapshot(bytes);
  for (const invalid of ['', 'bad/session', null, 'a'.repeat(65)])
    assert.throws(() => new BridgeCombinedStore(invalid), TypeError);
  assert.throws(() => snapshot(bytes.slice(0,-1)), TypeError);
  assert.throws(() => inspect({token:'bad', latest, previous:null}), /Invalid combined/);
  assert.throws(() => inspect({token, latest:{...latest,version:2}, previous:null}), /No valid/);
  assert.throws(() => inspect({token, latest:{...latest,session:'other'}, previous:null}), /No valid/);
  assert.deepEqual(inspect(undefined), { token:null, snapshot:null, bundle:null, recoveredPrevious:false });
});


test('combined recovery recognizes identical whole bundles without conflating different media', async () => {
  const project = createProject();
  const media = await bridgeMediaFixture();
  const attached = snapshot(encodeBridgeBundle(project, media));
  const sameAttached = snapshot(attached.bytes.slice(0));
  const detached = snapshot(encodeBridgeBundle(project, null));
  const different = snapshot(encodeBridgeBundle({...project, name: 'Changed'}, media));
  const full = new BridgeCombinedStore(session);
  assert.equal(full.sameSnapshot(attached, sameAttached), true);
  assert.equal(full.sameSnapshot(detached, snapshot(detached.bytes.slice(0))), true);
  assert.equal(full.sameSnapshot(attached, detached), false);
  assert.equal(full.sameSnapshot(attached, different), false);
  const projectOnly = new BridgeCombinedStore(session, {projectOnly: true});
  assert.equal(projectOnly.sameSnapshot(detached, snapshot(detached.bytes.slice(0))), true);
});
