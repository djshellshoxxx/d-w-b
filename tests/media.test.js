import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePcm16Wav, readPcm16Wav, mixPcmTracks, MEDIA_LIMITS } from '../src/core/media.js';
import { encodeWav } from '../src/core/synthesis.js';

function wav(channels, rate = 8000, metadata = false) {
  const frames = channels[0].length;
  const count = channels.length;
  const extra = metadata ? 10 : 0;
  const bytes = new ArrayBuffer(44 + extra + frames * count * 2);
  const view = new DataView(bytes);
  const text = (at, value) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, bytes.byteLength - 8, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, count, true); view.setUint32(24, rate, true);
  view.setUint32(28, rate * count * 2, true); view.setUint16(32, count * 2, true); view.setUint16(34, 16, true);
  if (metadata) { text(36, 'JUNK'); view.setUint32(40, 1, true); view.setUint8(44, 42); }
  const start = 36 + extra;
  text(start, 'data'); view.setUint32(start + 4, frames * count * 2, true);
  for (let f = 0; f < frames; f++) for (let c = 0; c < count; c++) view.setInt16(start + 8 + (f * count + c) * 2, channels[c][f], true);
  return bytes;
}
const track = (audio, values = {}) => ({ audio, gain: 1, pan: 0, mute: false, solo: false, ...values });
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, String(actual) + ' != ' + expected);

test('PCM16 import preserves stereo order, sign and odd metadata padding', () => {
  const audio = decodePcm16Wav(wav([[-32768, 16384], [32767, -16384]], 8000, true));
  assert.equal(audio.sampleRate, 8000);
  assert.deepEqual([...audio.channels[0]], [-1, 0.5]);
  assert.deepEqual([...audio.channels[1]], [32767 / 32768, -0.5]);
});
test('malformed WAV sizes, unsupported formats and incomplete frames are rejected', () => {
  const original = wav([[1, 2], [3, 4]]);
  for (const [offset, value, wide] of [[4, 0, true], [20, 3, false], [22, 3, false], [24, 96000, true], [28, 0, true], [32, 2, false], [34, 24, false], [40, 3, true], [40, 0xffffffff, true]]) {
    const copy = original.slice(0);
    const view = new DataView(copy);
    if (wide) view.setUint32(offset, value, true); else view.setUint16(offset, value, true);
    assert.throws(() => decodePcm16Wav(copy), TypeError);
  }
  assert.throws(() => decodePcm16Wav(original.slice(0, -1)), TypeError);
});
test('file reads enforce bounds before allocation and actual size after read', async () => {
  let read = false;
  await assert.rejects(readPcm16Wav({ size: MEDIA_LIMITS.maxFileBytes + 1, async arrayBuffer() { read = true; } }), TypeError);
  assert.equal(read, false);
  const bytes = wav([[1]]);
  await assert.rejects(readPcm16Wav({ size: bytes.byteLength + 1, async arrayBuffer() { return bytes; } }), TypeError);
  assert.equal((await readPcm16Wav(new Blob([bytes]))).channels[0][0], 1 / 32768);
});
test('two imported mono parts mix at frame zero, pad shorter part, and honor pan and master', () => {
  const a = decodePcm16Wav(wav([[16384, 8192]]));
  const b = decodePcm16Wav(wav([[8192]]));
  const result = mixPcmTracks([track(a, { pan: -1 }), track(b, { pan: 1 })], 0.5);
  assert.equal(result.length, 2);
  near(result.getChannelData(0)[0], 0.25);
  near(result.getChannelData(0)[1], 0.125);
  near(result.getChannelData(1)[0], 0.125);
  near(result.getChannelData(1)[1], 0);
  assert.equal(a.channels[0][0], 0.5);
});
test('stereo pan crossfeeds and mute overrides solo', () => {
  const a = decodePcm16Wav(wav([[8192], [16384]]));
  const b = decodePcm16Wav(wav([[16384]]));
  const left = mixPcmTracks([track(a, { pan: -1, solo: true }), track(b)]);
  near(left.getChannelData(0)[0], 0.75);
  near(left.getChannelData(1)[0], 0);
  const silence = mixPcmTracks([track(a, { solo: true, mute: true }), track(b)]);
  near(silence.getChannelData(0)[0], 0);
  near(silence.getChannelData(1)[0], 0);
});
test('mixed-rate, invalid sample, and malformed controls fail explicitly', () => {
  const a = decodePcm16Wav(wav([[1]]));
  const b = decodePcm16Wav(wav([[1]], 16000));
  assert.throws(() => mixPcmTracks([track(a), track(b)]), /same sample rate/);
  assert.throws(() => mixPcmTracks([track(a, { gain: NaN })]), TypeError);
  a.channels[0][0] = NaN;
  assert.throws(() => mixPcmTracks([track(a, { mute: true })]), TypeError);
});
test('existing PCM16 exporter accepts the stereo mix and clips only at encoding', async () => {
  const a = decodePcm16Wav(wav([[24576], [24576]]));
  const result = mixPcmTracks([track(a), track(a)]);
  near(result.getChannelData(0)[0], 1.5);
  const roundtrip = decodePcm16Wav(await encodeWav(result).arrayBuffer());
  assert.equal(roundtrip.channels[0][0], 32767 / 32768);
  assert.equal(roundtrip.channels[1][0], 32767 / 32768);
});
test('deterministic malformed-chunk fuzz rejects truncated and oversized chunk lengths', () => {
  let seed = 4123;
  for (let i = 0; i < 128; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const bytes = wav([[1, 2, 3]]);
    new DataView(bytes).setUint32(40, 7 + seed % 1000000, true);
    assert.throws(() => decodePcm16Wav(bytes), TypeError);
  }
});
