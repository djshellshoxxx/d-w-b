import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePcm16Wav, inspectPcm16Wav, MEDIA_LIMITS } from '../src/core/media.js';
import { decodeMediaMix, encodeMediaMix, inspectMediaMix, sameBytes } from '../src/core/media-mix.js';
import { decodeBridgeBundle, encodeBridgeBundle } from '../src/core/bridge-bundle.js';
import { createProject } from '../src/core/project.js';

const ascii = text => Uint8Array.from(text, c => c.charCodeAt(0));
const bytesOf = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
const u32 = value => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, value, true); return b; };
const u16 = value => u32(value).slice(0, 2);
// `declared` lets a chunk claim another length than it has.
const chunk = (tag, data, declared = data.length) => bytesOf(ascii(tag), u32(declared), data, new Uint8Array(data.length % 2));
const fmt = ({ encoding = 1, channels = 2, rate = 8000, byteRate = rate * channels * 2, align = channels * 2, bits = 16, extra = 0, length } = {}) =>
  chunk('fmt ', bytesOf(u16(encoding), u16(channels), u32(rate), u32(byteRate), u16(align), u16(bits), new Uint8Array(extra)).slice(0, length));
const data = (length = 8) => chunk('data', Uint8Array.from({ length }, (_, i) => i * 37));
const wav = (chunks, { riff = 'RIFF', wave = 'WAVE', declared } = {}) => {
  const body = bytesOf(ascii(wave), ...chunks);
  return bytesOf(ascii(riff), u32(declared ?? body.length), body).buffer;
};
const sized = frames => wav([fmt({ channels: 1 }), chunk('data', new Uint8Array(frames * 2))]);

const HEADER = /Invalid RIFF\/WAVE size or header/, CHUNK = /Truncated WAV chunk\./, FORMAT = /Invalid or duplicate WAV format chunk/,
  ENCODING = /Only mono\/stereo PCM16 WAV is supported/, SAMPLES = /Invalid or unsupported WAV sample format/,
  EMPTY = /Missing or incomplete PCM audio/, SIZE = /WAV file size is outside supported limits/;
// Each row: what is wrong with it, the bytes, and the reason both functions must give, or [frames, channels, rate].
const table = [
  ['plain stereo', () => wav([fmt(), data()]), [2, 2, 8000]],
  ['plain mono', () => wav([fmt({ channels: 1 }), data()]), [4, 1, 8000]],
  ['highest rate', () => wav([fmt({ rate: 48000 }), data()]), [2, 2, 48000]],
  ['data before the format', () => wav([data(), fmt()]), [2, 2, 8000]],
  ['odd metadata with its padding', () => wav([chunk('JUNK', ascii('odd')), fmt(), chunk('LIST', ascii('x')), data(), chunk('id3 ', ascii('abc'))]), [2, 2, 8000]],
  ['longer format chunk', () => wav([fmt({ extra: 24 }), data()]), [2, 2, 8000]],
  ['empty metadata chunk', () => wav([fmt(), chunk('JUNK', new Uint8Array(0)), data()]), [2, 2, 8000]],
  ['exactly 60 seconds', () => sized(8000 * 60), [480000, 1, 8000]],
  ['not a buffer', () => new Uint8Array(wav([fmt(), data()])), /Select a WAV byte buffer/],
  ['nothing', () => undefined, /Select a WAV byte buffer/],
  ['too short', () => wav([fmt(), data()]).slice(0, 43), SIZE],
  ['too long', () => new ArrayBuffer(MEDIA_LIMITS.maxFileBytes + 1), SIZE],
  ['RIFX', () => wav([fmt(), data()], { riff: 'RIFX' }), HEADER],
  ['not WAVE', () => wav([fmt(), data()], { wave: 'AVI ' }), HEADER],
  ['one byte cut off', () => wav([fmt(), data()]).slice(0, -1), HEADER],
  ['RIFF size too large', () => wav([fmt(), data()], { declared: 53 }), HEADER],
  ['RIFF size zero', () => wav([fmt(), data()], { declared: 0 }), HEADER],
  ['trailing bytes too short for a chunk', () => wav([fmt(), data(), new Uint8Array(6)]), /Truncated WAV chunk header/],
  ['chunk past the end', () => wav([fmt(), chunk('data', new Uint8Array(8), 4000)]), CHUNK],
  ['chunk length 0xffffffff', () => wav([fmt(), chunk('data', new Uint8Array(8), 0xffffffff)]), CHUNK],
  ['missing padding byte', () => wav([fmt(), chunk('data', new Uint8Array(8)), bytesOf(ascii('JUNK'), u32(1), [7])]), CHUNK],
  ['short format chunk', () => wav([fmt({ length: 14 }), data(16)]), FORMAT],
  ['second format chunk', () => wav([fmt(), fmt(), data()]), FORMAT],
  ['float samples', () => wav([fmt({ encoding: 3 }), data()]), ENCODING],
  ['extensible format', () => wav([fmt({ encoding: 0xfffe }), data()]), ENCODING],
  ['24 bit', () => wav([fmt({ bits: 24 }), data()]), ENCODING],
  ['no channels', () => wav([fmt({ channels: 0 }), data()]), ENCODING],
  ['three channels', () => wav([fmt({ channels: 3 }), data(12)]), ENCODING],
  ['rate below the range', () => wav([fmt({ rate: 7999 }), data()]), SAMPLES],
  ['rate above the range', () => wav([fmt({ rate: 48001 }), data()]), SAMPLES],
  ['wrong byte rate', () => wav([fmt({ byteRate: 1 }), data()]), SAMPLES],
  ['wrong alignment', () => wav([fmt({ align: 2, byteRate: 16000 }), data()]), SAMPLES],
  ['second data chunk', () => wav([fmt(), data(), data()]), /Duplicate WAV data chunk/],
  ['no data chunk', () => wav([fmt(), chunk('JUNK', new Uint8Array(8))]), EMPTY],
  ['no format chunk', () => wav([data(32)]), EMPTY],
  ['empty data chunk', () => wav([fmt(), data(0)]), EMPTY],
  ['half a stereo frame', () => wav([fmt(), data(10)]), EMPTY],
  ['odd number of bytes', () => wav([fmt({ channels: 1 }), data(7)]), EMPTY],
  ['one frame over 60 seconds', () => sized(8000 * 60 + 1), /60 second import limit/],
];

test('header-only WAV validation accepts and rejects exactly what the decoder does, for the same reason', () => {
  for (const [name, make, expected] of table) {
    const bytes = make();
    if (expected instanceof RegExp) {
      assert.throws(() => decodePcm16Wav(bytes), { name: 'TypeError', message: expected }, name);
      assert.throws(() => inspectPcm16Wav(bytes), { name: 'TypeError', message: expected }, name);
      continue;
    }
    const [frames, channels, sampleRate] = expected, audio = decodePcm16Wav(bytes), info = inspectPcm16Wav(bytes);
    assert.deepEqual([audio.channels[0].length, audio.channels.length, audio.sampleRate], expected, name);
    assert.deepEqual([info.frames, info.channelCount, info.sampleRate], [frames, channels, sampleRate], name);
  }
});

test('a WAV inside a package is judged as if it stood alone', () => {
  for (const [name, make, expected] of table) {
    const bytes = make();
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > MEDIA_LIMITS.maxFileBytes) continue;
    const outer = bytesOf(ascii('odd'), new Uint8Array(bytes), ascii('RIFF')).buffer;
    const inspect = () => inspectPcm16Wav(outer, 3, bytes.byteLength);
    if (expected instanceof RegExp) assert.throws(inspect, { message: expected }, name);
    else assert.equal(inspect().frames, expected[0], name);
  }
});

const track = (id, bytes, values) => ({ id, name: id + '.wav', gain: 0.5, pan: 0, mute: false, solo: false, bytes, ...values });
const mixOf = (...tracks) => ({ name: 'Mix', masterGain: 1, tracks });
const good = () => wav([fmt(), data()]);

// The decoder reads one Int16 per sample; nothing else on these paths does.
function samplesRead(action) {
  const { getInt16 } = DataView.prototype;
  let count = 0;
  DataView.prototype.getInt16 = function(...args) { count++; return getInt16.apply(this, args); };
  try { action(); } finally { DataView.prototype.getInt16 = getInt16; }
  return count;
}

test('writing and checking a mix or a bundle reads no sample, and a full decode still does', () => {
  const bytes = encodeMediaMix(mixOf(track('a', good()), track('b', good()))), project = createProject();
  assert.equal(samplesRead(() => encodeMediaMix(mixOf(track('a', good())))), 0);
  assert.equal(samplesRead(() => inspectMediaMix(bytes)), 0);
  assert.equal(samplesRead(() => decodeBridgeBundle(encodeBridgeBundle(project, bytes), { audio: false })), 0);
  assert.equal(samplesRead(() => decodeMediaMix(bytes)), 8);
  assert.equal(samplesRead(() => decodeBridgeBundle(encodeBridgeBundle(project, bytes))), 8);
});

test('a package with a damaged or unsuitable WAV is refused by both the check and the decoder', () => {
  const bytes = encodeMediaMix(mixOf(track('a', good()), track('b', good()))), info = inspectMediaMix(bytes);
  const second = info.tracks[1].byteOffset;
  const damaged = bytes.slice(0);
  new DataView(damaged).setUint16(second + 20, 3, true);
  const cut = bytes.slice(0, -1);
  for (const [value, reason] of [[damaged, ENCODING], [cut, /missing, truncated or have trailing bytes/]]) {
    assert.throws(() => inspectMediaMix(value), { message: reason });
    assert.throws(() => decodeMediaMix(value), { message: reason });
    assert.throws(() => encodeBridgeBundle(createProject(), value), { message: reason });
  }
  assert.throws(() => encodeMediaMix(mixOf(track('a', good()), track('b', wav([fmt({ rate: 16000 }), data()])))), /same sample rate/);
  assert.throws(() => encodeMediaMix(mixOf(track('a', good().slice(0, -1)))), HEADER);
  // The ranges it returns are the WAVs themselves.
  for (const [i, { byteOffset, byteLength }] of info.tracks.entries())
    assert.deepEqual(bytes.slice(byteOffset, byteOffset + byteLength), decodeMediaMix(bytes).tracks[i].bytes);
});

test('word-wise comparison finds one changed byte at any position, length and alignment', () => {
  for (let length = 0; length < 14; length++) for (let shift = 0; shift < 5; shift++) {
    const a = Uint8Array.from({ length }, (_, i) => i + 1).buffer;
    const b = bytesOf(new Uint8Array(shift), new Uint8Array(a), [9]).buffer;
    assert.equal(sameBytes(a, b, shift, length), true);
    for (let i = 0; i < length; i++) {
      const changed = b.slice(0);
      new Uint8Array(changed)[shift + i] ^= 0x80;
      assert.equal(sameBytes(a, changed, shift, length), false, `${length} ${shift} ${i}`);
    }
  }
  assert.equal(sameBytes(new ArrayBuffer(4), new ArrayBuffer(5)), false);
});
