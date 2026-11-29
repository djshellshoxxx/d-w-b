import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeMediaMix, decodeMediaMix, readMediaMix, MEDIA_MIX_LIMITS } from '../src/core/media-mix.js';
import { mixPcmTracks } from '../src/core/media.js';

function wav(samples, rate = 8000) {
  const b = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(b);
  const tag = (i, s) => new Uint8Array(b).set(new TextEncoder().encode(s), i);
  tag(0, 'RIFF'); v.setUint32(4, b.byteLength - 8, true); tag(8, 'WAVE');
  tag(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  tag(36, 'data'); v.setUint32(40, samples.length * 2, true);
  samples.forEach((x, i) => v.setInt16(44 + i * 2, x, true));
  return b;
}
const track = (id, bytes, overrides = {}) => ({ id, name: 'Part ' + id, gain: 1, pan: 0, mute: false, solo: false, bytes, ...overrides });
const fixture = () => ({ name: 'Mix α', masterGain: 0.5, tracks: [
  track('a', wav([16384, -8192]), { pan: -1 }),
  track('b', wav([8192]), { pan: 1 }),
] });
function rewrite(bytes, edit) {
  const count = new DataView(bytes).getUint32(8, true);
  const manifest = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 12, count)));
  edit(manifest);
  const meta = new TextEncoder().encode(JSON.stringify(manifest));
  const result = new ArrayBuffer(12 + meta.length + bytes.byteLength - 12 - count);
  const out = new Uint8Array(result);
  out.set(new Uint8Array(bytes, 0, 8));
  new DataView(result).setUint32(8, meta.length, true);
  out.set(meta, 12);
  out.set(new Uint8Array(bytes, 12 + count), 12 + meta.length);
  return result;
}
test('portable media mix preserves ordered IDs, controls, exact assets and stereo render', () => {
  const input = fixture();
  const encoded = encodeMediaMix(input);
  const reopened = decodeMediaMix(encoded);
  assert.equal(reopened.name, input.name);
  assert.equal(reopened.masterGain, 0.5);
  for (let i = 0; i < 2; i++) {
    const { audio, ...rest } = reopened.tracks[i];
    assert.deepEqual(rest, input.tracks[i]);
    assert.equal(audio.sampleRate, 8000);
  }
  assert.deepEqual(encodeMediaMix(reopened), encoded);
  const mixed = mixPcmTracks(reopened.tracks, reopened.masterGain);
  assert.equal(mixed.length, 2);
  assert.ok(Math.abs(mixed.getChannelData(0)[0] - 0.25) < 1e-6);
  assert.ok(Math.abs(mixed.getChannelData(1)[0] - 0.125) < 1e-6);
});
test('encoded and reopened media do not alias caller buffers', () => {
  const input = fixture();
  const encoded = encodeMediaMix(input);
  new Uint8Array(input.tracks[0].bytes).fill(0);
  const reopened = decodeMediaMix(encoded);
  new Uint8Array(encoded).fill(0);
  assert.equal(reopened.tracks[0].audio.channels[0][0], 0.5);
  assert.equal(new Uint8Array(reopened.tracks[0].bytes)[0], 82);
});
test('portable media rejects version, unknown fields, duplicate IDs and malformed controls', () => {
  const bytes = encodeMediaMix(fixture());
  for (const edit of [
    m => { m.version = 2; }, m => { m.external = 'file.wav'; },
    m => { m.tracks[1].id = m.tracks[0].id; }, m => { m.tracks[0].gain = null; },
    m => { m.tracks[0].mute = 1; }, m => { m.tracks[0].byteLength = -1; },
    m => { m.tracks[0].path = '../outside.wav'; },
  ]) assert.throws(() => decodeMediaMix(rewrite(bytes, edit)), TypeError);
  const input = fixture(); input.tracks[0].pan = Infinity;
  assert.throws(() => encodeMediaMix(input), TypeError);
});
test('portable media rejects truncation, trailing bytes, bad header, malformed manifest and damaged WAV', () => {
  const bytes = encodeMediaMix(fixture());
  assert.throws(() => decodeMediaMix(bytes.slice(0, -1)), TypeError);
  const extra = new Uint8Array(bytes.byteLength + 1); extra.set(new Uint8Array(bytes));
  assert.throws(() => decodeMediaMix(extra.buffer), TypeError);
  const invalidHeader = bytes.slice(0); new Uint8Array(invalidHeader)[0] = 0;
  assert.throws(() => decodeMediaMix(invalidHeader), TypeError);
  const invalidLength = bytes.slice(0); new DataView(invalidLength).setUint32(8, 0xffffffff, true);
  assert.throws(() => decodeMediaMix(invalidLength), TypeError);
  const invalidJson = bytes.slice(0); new Uint8Array(invalidJson)[12] = 0xff;
  assert.throws(() => decodeMediaMix(invalidJson), TypeError);
  const corrupt = bytes.slice(0); new Uint8Array(corrupt)[12 + new DataView(corrupt).getUint32(8, true)] = 0;
  assert.throws(() => decodeMediaMix(corrupt), TypeError);
});
test('mixed sample rates and aggregate byte overflow reject before publication', () => {
  const input = fixture(); input.tracks[1].bytes = wav([1], 16000);
  assert.throws(() => encodeMediaMix(input), /same sample rate/);
  input.tracks[0].bytes = new ArrayBuffer(MEDIA_MIX_LIMITS.maxAssetBytes);
  assert.throws(() => encodeMediaMix(input), /Combined media byte limit/);
});
test('file read checks size before allocation and accepts valid local Blob', async () => {
  let read = false;
  await assert.rejects(readMediaMix({ size: MEDIA_MIX_LIMITS.maxPackageBytes + 1, async arrayBuffer() { read = true; } }), TypeError);
  assert.equal(read, false);
  const bytes = encodeMediaMix(fixture());
  await assert.rejects(readMediaMix({ size: bytes.byteLength + 1, async arrayBuffer() { return bytes; } }), TypeError);
  assert.equal((await readMediaMix(new Blob([bytes]))).tracks.length, 2);
});
