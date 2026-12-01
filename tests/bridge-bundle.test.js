import test from 'node:test';
import assert from 'node:assert/strict';
import { createProject, validateProject } from '../src/core/project.js';
import { decodeMediaMix } from '../src/core/media-mix.js';
import { mixPcmTracks } from '../src/core/media.js';
import { encodeWav } from '../src/core/synthesis.js';
import { encodeBridgeBundle, decodeBridgeBundle, readBridgeBundle, BRIDGE_BUNDLE_LIMITS } from '../src/core/bridge-bundle.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';

test('Bridge bundle preserves project, original package and standalone mix rendering', async () => {
  const project = createProject();
  project.name = 'Portable α';
  const expectedProject = validateProject(project);
  const media = await bridgeMediaFixture();
  const expectedMedia = media.slice(0);
  const encoded = encodeBridgeBundle(project, media);
  project.name = 'Changed';
  new Uint8Array(media).fill(0);
  const restored = decodeBridgeBundle(encoded);
  assert.deepEqual(restored.project, expectedProject);
  assert.deepEqual(restored.mediaBytes, expectedMedia);
  assert.deepEqual(encodeBridgeBundle(restored.project, restored.mediaBytes), encoded);
  new Uint8Array(encoded).fill(0);
  assert.deepEqual(restored.mediaBytes, expectedMedia);
  const original = decodeMediaMix(expectedMedia);
  const render = mix => encodeWav(mixPcmTracks(mix.tracks, mix.masterGain)).arrayBuffer();
  assert.deepEqual(await render(restored.mix), await render(original));
});

test('Bridge bundle explicit absence is not an invalid or empty media package', () => {
  const project = createProject();
  assert.deepEqual(decodeBridgeBundle(encodeBridgeBundle(project, null)), { project, mediaBytes: null, mix: null });
  assert.throws(() => encodeBridgeBundle(project, undefined), TypeError);
  assert.throws(() => encodeBridgeBundle(project, new ArrayBuffer(0)), TypeError);
  assert.throws(() => encodeBridgeBundle({ ...project, version: 2 }, null), TypeError);
});

test('Bridge bundle rejects corrupt headers, lengths, JSON, project and nested media', async () => {
  const project = createProject();
  const encoded = encodeBridgeBundle(project, await bridgeMediaFixture());
  const alter = change => { const copy = encoded.slice(0); change(new DataView(copy), new Uint8Array(copy)); return copy; };
  for (const bad of [
    encoded.slice(0, -1), new Uint8Array([...new Uint8Array(encoded), 0]).buffer,
    alter((v,b) => { b[0] = 0; }), alter(v => v.setUint32(8, 0, true)),
    alter(v => v.setUint32(8, 0xffffffff, true)), alter(v => v.setUint32(12, 0, true)),
    alter((v,b) => { b[16] = 0xff; }),
    alter((v,b) => { b[16 + v.getUint32(8,true)] = 0; }),
  ]) assert.throws(() => decodeBridgeBundle(bad), TypeError);
  // Keep the framing valid but change the embedded project version.
  const noMedia = encodeBridgeBundle(project, null);
  const text = new TextDecoder().decode(new Uint8Array(noMedia, 16));
  const invalid = new TextEncoder().encode(text.replace('"version":1', '"version":2'));
  assert.equal(invalid.length, noMedia.byteLength - 16);
  new Uint8Array(noMedia).set(invalid, 16);
  assert.throws(() => decodeBridgeBundle(noMedia), TypeError);
});

test('Bridge bundle file reads bound allocation and verify exact Blob size', async () => {
  const bytes = encodeBridgeBundle(createProject(), await bridgeMediaFixture());
  let read = false;
  await assert.rejects(readBridgeBundle({ size: BRIDGE_BUNDLE_LIMITS.maxBundleBytes + 1, async arrayBuffer() { read = true; } }), TypeError);
  assert.equal(read, false);
  await assert.rejects(readBridgeBundle({ size: bytes.byteLength + 1, async arrayBuffer() { return bytes; } }), TypeError);
  assert.deepEqual((await readBridgeBundle(new Blob([bytes]))).mediaBytes, decodeBridgeBundle(bytes).mediaBytes);
});
