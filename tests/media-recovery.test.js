import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaRecoverySnapshot, inspectMediaRecoveryRecord } from '../src/core/media-recovery.js';
import { appendMediaFiles } from '../src/core/media-import.js';
import { encodeWav } from '../src/core/synthesis.js';
const empty = (name = 'Empty') => ({ name, masterGain: 0.6, tracks: [] });
const token = 'a'.repeat(32);
test('empty mix snapshot is explicit and validated; absence is distinct', () => {
  assert.equal(inspectMediaRecoveryRecord(undefined).mix, null);
  const latest = createMediaRecoverySnapshot(empty());
  assert.deepEqual(inspectMediaRecoveryRecord({ token, latest, previous: null }).mix, empty());
  assert.throws(() => createMediaRecoverySnapshot({ ...empty(), masterGain: NaN }), /Invalid empty/);
  assert.throws(() => createMediaRecoverySnapshot(empty(' ')), /Invalid empty/);
});
test('media snapshot retains original bytes and independent controls', async () => {
  const samples = new Float32Array([0.5, -0.25]);
  const wav = encodeWav({ numberOfChannels: 1, sampleRate: 8000, length: samples.length, getChannelData: () => samples });
  const mix = await appendMediaFiles(empty('Media'), [new File([wav], 'source.wav')]);
  mix.tracks[0].pan = -0.5;
  const latest = createMediaRecoverySnapshot(mix);
  mix.tracks[0].pan = 1;
  new Uint8Array(mix.tracks[0].bytes).fill(0);
  const loaded = inspectMediaRecoveryRecord({ token, latest, previous: null });
  assert.equal(loaded.mix.tracks[0].pan, -0.5);
  assert.deepEqual(loaded.mix.tracks[0].bytes, await wav.arrayBuffer());
});
test('structural corruption falls back without trusting invalid tokens or both-invalid records', () => {
  const previous = createMediaRecoverySnapshot(empty('Previous'));
  const latest = { kind: 'mix', bytes: new ArrayBuffer(1), savedAt: previous.savedAt };
  const recovered = inspectMediaRecoveryRecord({ token, latest, previous });
  assert.equal(recovered.mix.name, 'Previous');
  assert.equal(recovered.recoveredPrevious, true);
  assert.equal(recovered.token, token);
  assert.throws(() => inspectMediaRecoveryRecord({ token, latest, previous: latest }), /Both/);
  assert.throws(() => inspectMediaRecoveryRecord({ token: 'invalid', latest, previous }), /invalid/);
});
