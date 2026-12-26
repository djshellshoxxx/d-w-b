import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav } from '../src/core/synthesis.js';

const buffer = (channels, length = channels[0].length) => ({
  numberOfChannels: channels.length, sampleRate: 48000, length,
  getChannelData: i => channels[i],
});

for (const pcm16Input of [false, true]) {
  test(`WAV export rejects non-finite rendered samples (pcm16Input=${pcm16Input})`, () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      for (const badChannel of [0, 1]) {
        const channels = [Float32Array.of(.25, 0, -.25), Float32Array.of(-.25, 0, .25)];
        channels[badChannel][1] = bad;
        assert.throws(() => encodeWav(buffer(channels), { pcm16Input }), /non-finite.*frame 1.*channel [01]/i);
      }
    }
  });
  test(`WAV export rejects missing sample rather than substituting silence (pcm16Input=${pcm16Input})`, () => {
    assert.throws(() => encodeWav(buffer([Float32Array.of(.5, 0), Float32Array.of(.25)], 2), { pcm16Input }), /non-finite/i);
  });
}

test('finite headroom still clips only on PCM encoding and preserves stereo order', async () => {
  const blob = encodeWav(buffer([Float32Array.of(-2, -1, 0, 1, 2), Float32Array.of(2, 1, 0, -1, -2)]));
  const view = new DataView(await blob.arrayBuffer());
  assert.equal(view.byteLength, 64);
  assert.equal(view.getUint16(22, true), 2);
  assert.equal(view.getUint32(24, true), 48000);
  assert.equal(view.getUint32(40, true), 20);
  assert.deepEqual(Array.from({length:10}, (_, i) => view.getInt16(44+i*2, true)), [-32768,32767,-32768,32767,0,0,32767,-32768,32767,-32768]);
});

test('PCM16 input mode preserves all 65536 quantized sample codes exactly', async () => {
  const channel = Float32Array.from({length:65536}, (_, i) => (i-32768)/32768);
  const blob = encodeWav(buffer([channel]), { pcm16Input: true });
  const view = new DataView(await blob.arrayBuffer());
  for (let i=0; i<channel.length; i++) assert.equal(view.getInt16(44+i*2, true), i-32768);
});
