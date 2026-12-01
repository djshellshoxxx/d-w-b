import { encodeMediaMix } from '../src/core/media-mix.js';
import { encodeWav } from '../src/core/synthesis.js';

export async function bridgeMediaFixture() {
  const track = async (id, samples, pan) => {
    const pcm = new Float32Array(samples);
    const bytes = await encodeWav({ numberOfChannels: 1, sampleRate: 8000, length: pcm.length, getChannelData: () => pcm }).arrayBuffer();
    return { id, name: id + '.wav', gain: 0.75, pan, mute: false, solo: false, bytes };
  };
  return encodeMediaMix({ name: 'Bridge fixture', masterGain: 0.5,
    tracks: [await track('a', [0.5, -0.25], -1), await track('b', [0.25, 0], 1)] });
}
