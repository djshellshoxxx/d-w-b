// Local offline serial rack; no shared transport or plugin execution.
import { decodePcm16Wav, MEDIA_LIMITS } from './media.js';
import { encodeWav } from './synthesis.js';
import { validateLayout, TYPES } from './effects-layout.js';

export function activeEffects(layout) {
  const valid = validateLayout(layout);
  const devices = new Map(valid.devices.map(device => [device.id, device]));
  return valid.chain.map(id => devices.get(id)).filter(device => !device.bypassed && !TYPES[device.kind].host);
}

function gain(context, value) {
  const node = context.createGain();
  node.gain.value = value;
  return node;
}

function appendEffect(context, input, device, channels) {
  const p = device.params;
  if (device.kind === 'eq') {
    for (const [type, frequency, value] of [['lowshelf', 200, p.low], ['peaking', 1000, p.mid], ['highshelf', 3000, p.high]]) {
      const node = context.createBiquadFilter();
      node.type = type;
      node.frequency.value = frequency;
      node.Q.value = 1;
      node.gain.value = value;
      input.connect(node);
      input = node;
    }
    return input;
  }
  if (device.kind === 'compressor') {
    const node = context.createDynamicsCompressor();
    node.threshold.value = p.threshold;
    node.knee.value = 0;
    node.ratio.value = p.ratio;
    node.attack.value = p.attack / 1000;
    node.release.value = p.release / 1000;
    input.connect(node);
    return node;
  }
  if (device.kind === 'delay') {
    const output = gain(context, 1);
    const dry = gain(context, 1 - p.mix);
    const wet = gain(context, p.mix);
    const delay = context.createDelay(1.2);
    delay.delayTime.value = p.time / 1000;
    input.connect(dry).connect(output);
    input.connect(delay);
    if (p.feedback > 0) {
      const feedback = gain(context, p.feedback);
      delay.connect(feedback).connect(delay);
    }
    // Width zero sums the wet stereo channels equally; width one retains
    // their original separation. Mono has no stereo width to change.
    if (channels === 2 && p.width !== 1) {
      const split = context.createChannelSplitter(2);
      const merge = context.createChannelMerger(2);
      delay.connect(split);
      for (let source = 0; source < 2; source++) {
        for (let target = 0; target < 2; target++) {
          const amount = gain(context, source === target ? (1 + p.width) / 2 : (1 - p.width) / 2);
          split.connect(amount, source);
          amount.connect(merge, 0, target);
        }
      }
      merge.connect(wet);
    } else delay.connect(wet);
    wet.connect(output);
    return output;
  }
  throw new Error('Unsupported built-in effect.');
}

// Render exactly the source duration and channel count. Delay/filter tails
// beyond this range are intentionally truncated, not silently advertised as saved.
export async function renderEffectsWav(file, layout) {
  const effects = activeEffects(layout);
  if (!file || !Number.isSafeInteger(file.size) || file.size < 44 ||
      file.size > MEDIA_LIMITS.maxFileBytes || typeof file.arrayBuffer !== 'function')
    throw new Error('Select a supported PCM16 WAV file of at most 16 MiB.');
  const size = file.size;
  const bytes = await file.arrayBuffer();
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== size) throw new Error('Incomplete WAV read.');
  const audio = decodePcm16Wav(bytes);
  const original = new Blob([bytes], { type: 'audio/wav' });
  if (!effects.length) return { original, processed: original, count: 0 };
  const channels = audio.channels.length;
  const frames = audio.channels[0].length;
  const context = new OfflineAudioContext(channels, frames, audio.sampleRate);
  const buffer = context.createBuffer(channels, frames, audio.sampleRate);
  audio.channels.forEach((channel, index) => buffer.copyToChannel(channel, index));
  const source = context.createBufferSource();
  source.buffer = buffer;
  let tail = source;
  for (const effect of effects) tail = appendEffect(context, tail, effect, channels);
  tail.connect(context.destination);
  source.start();
  const rendered = await context.startRendering();
  for (let index = 0; index < channels; index++) {
    for (const sample of rendered.getChannelData(index)) {
      if (!Number.isFinite(sample)) throw new Error('Effect output contained a non-finite sample.');
    }
  }
  return { original, processed: encodeWav(rendered), count: effects.length };
}
