import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePcm16Wav } from '../src/core/media.js';

const encoder = new TextEncoder();
function chunk(tag, data) {
  const b = new Uint8Array(8 + data.length + (data.length % 2));
  b.set(encoder.encode(tag)); new DataView(b.buffer).setUint32(4, data.length, true); b.set(data, 8);
  return b;
}
function fmt(channels, rate) {
  const b = new Uint8Array(16), v = new DataView(b.buffer);
  v.setUint16(0, 1, true); v.setUint16(2, channels, true); v.setUint32(4, rate, true);
  v.setUint32(8, rate * channels * 2, true); v.setUint16(12, channels * 2, true); v.setUint16(14, 16, true);
  return chunk('fmt ', b);
}
function wave(chunks) {
  const b = new Uint8Array(12 + chunks.reduce((n, c) => n + c.length, 0));
  b.set(encoder.encode('RIFF')); b.set(encoder.encode('WAVE'), 8);
  new DataView(b.buffer).setUint32(4, b.length - 8, true);
  let offset = 12; for (const c of chunks) { b.set(c, offset); offset += c.length; }
  return b.buffer;
}
const pcm = chunk('data', Uint8Array.of(0, 32, 0, 224));

test('near-16 MiB WAV with over two million tiny metadata chunks remains readable', () => {
  const count = 2_097_145;
  const metadata = new Uint8Array(count * 8), v = new DataView(metadata.buffer);
  for (let i = 0; i < metadata.length; i += 8) v.setUint32(i, 0x4a554e4b);
  const bytes = wave([fmt(2, 48000), metadata, pcm]);
  const result = decodePcm16Wav(bytes);
  assert.equal(result.sampleRate, 48000);
  assert.deepEqual(result.channels.map(x => [...x]), [[0.25], [-0.25]]);
  const invalid = bytes.slice(0); new DataView(invalid).setUint32(invalid.byteLength - 8, 0xffffffff, true);
  assert.throws(() => decodePcm16Wav(invalid), /Truncated WAV chunk/);
});

test('FourCC classification is case-sensitive and exact; unknown near-matches stay metadata', () => {
  const metadata = ['FMT ', 'fmt!', 'DATA', 'datA', 'RIFf', 'WAVe'].map(tag => chunk(tag, Uint8Array.of(42)));
  const result = decodePcm16Wav(wave([metadata[0], fmt(1, 8000), ...metadata.slice(1), pcm]));
  assert.deepEqual([...result.channels[0]], [0.25, -0.25]);
  assert.throws(() => decodePcm16Wav(wave([fmt(1, 8000), pcm, pcm])), /Duplicate WAV data/);
  assert.throws(() => decodePcm16Wav(wave([fmt(1, 8000), fmt(1, 8000), pcm])), /duplicate WAV format/);
  for (const offset of [0, 8]) {
    const bytes = wave([fmt(1, 8000), pcm]); new Uint8Array(bytes)[offset] ^= 32;
    assert.throws(() => decodePcm16Wav(bytes), /RIFF\/WAVE/);
  }
});
