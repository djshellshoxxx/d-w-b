import test from 'node:test';
import assert from 'node:assert/strict';
import { appendMediaFiles } from '../src/core/media-import.js';
import { encodeWav } from '../src/core/synthesis.js';

const empty = () => ({ name: 'Mix', masterGain: 1, tracks: [] });
async function fixture(name, rate = 8000) {
  const samples = new Float32Array([0.5, -0.25, 0.125]);
  const blob = encodeWav({ numberOfChannels: 1, sampleRate: rate, length: samples.length, getChannelData: () => samples });
  return new File([blob], name);
}
test('multi-file import preserves original bytes and unique IDs without mutating prior mix', async () => {
  const a = await fixture('First.wav'), b = await fixture('Second.wav');
  const original = empty();
  const first = await appendMediaFiles(original, [a, b]);
  assert.equal(original.tracks.length, 0);
  assert.deepEqual(first.tracks.map(t => t.id), ['part-1', 'part-2']);
  assert.deepEqual(first.tracks[0].bytes, await a.arrayBuffer());
  const next = await appendMediaFiles(first, [a]);
  assert.equal(first.tracks.length, 2);
  assert.equal(next.tracks[2].id, 'part-3');
  assert.deepEqual(next.tracks[1].bytes, await b.arrayBuffer());
});
test('malformed and mismatched imports cannot partially replace a working mix', async () => {
  const a = await fixture('A.wav');
  const mix = await appendMediaFiles(empty(), [a]);
  const before = mix.tracks[0].bytes.slice(0);
  await assert.rejects(appendMediaFiles(mix, [a, new File([new Uint8Array(44)], 'bad.wav')]));
  await assert.rejects(appendMediaFiles(mix, [await fixture('other.wav', 16000)]), /same sample rate/);
  assert.equal(mix.tracks.length, 1);
  assert.deepEqual(mix.tracks[0].bytes, before);
});
test('aggregate limits reject oversized batches before reading any file', async () => {
  let reads = 0;
  const file = { size: 9 * 1024 * 1024, async arrayBuffer() { reads++; } };
  await assert.rejects(appendMediaFiles(empty(), [file, file]), /Combined media byte limit/);
  await assert.rejects(appendMediaFiles(empty(), Array(9).fill(file)), /Maximum eight tracks/);
  assert.equal(reads, 0);
});
