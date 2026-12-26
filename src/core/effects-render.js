// Local offline serial rack; no shared transport or plugin execution.
import { decodePcm16Wav, MEDIA_LIMITS } from './media.js';
import { encodeWav } from './synthesis.js';
import { validateLayout, TYPES } from './effects-layout.js';
import { createEffectNodes } from './effects-nodes.js';
import { renderDriftDelays } from './drift-delay-offline.js';

export function activeEffects(layout) {
  const valid = validateLayout(layout);
  const devices = new Map(valid.devices.map(device => [device.id, device]));
  return valid.chain.map(id => devices.get(id)).filter(device => !device.bypassed && !TYPES[device.kind].host);
}

// Parameter -> node mapping lives in effects-nodes.js, shared with the live rack.
function appendEffect(context, input, device, channels) {
  const effect = createEffectNodes(context, device.kind, device.params, { channels });
  input.connect(effect.input);
  return effect.output;
}

// A native feedback cycle repeats one render quantum late, so every delay with feedback runs in the Drift kernel.
// Everything else, a single-pass delay included, is exact as native nodes and shares one native stage per run.
const needsKernel = effect => effect.kind === 'delay' && effect.params.feedback > 0;

function planStages(effects) {
  const stages = [];
  for (const effect of effects) {
    const kernel = needsKernel(effect);
    if (stages.at(-1)?.kernel === kernel) stages.at(-1).effects.push(effect);
    else stages.push({ kernel, effects: [effect] });
  }
  return stages;
}

async function renderNative(channels, sampleRate, effects) {
  const frames = channels[0].length;
  const context = new OfflineAudioContext(channels.length, frames, sampleRate);
  const buffer = context.createBuffer(channels.length, frames, sampleRate);
  channels.forEach((channel, index) => buffer.copyToChannel(channel, index));
  const source = context.createBufferSource();
  source.buffer = buffer;
  let tail = source;
  for (const effect of effects) tail = appendEffect(context, tail, effect, channels.length);
  tail.connect(context.destination);
  source.start();
  const rendered = await context.startRendering();
  return channels.map((_, index) => rendered.getChannelData(index));
}

/**
 * Render exactly the source duration and channel count. Delay/filter tails beyond this range are intentionally
 * truncated, not silently advertised as saved. Audio stays 32-bit float between stages.
 *
 * Aborting `signal` rejects with its reason (an AbortError by default) and no result. A delay worker is terminated at
 * once; a native render cannot be interrupted, so the promise settles when the one in progress has drained.
 * @param {Blob} file
 * @param {object} layout effects rack layout v1
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<{original: Blob, processed: Blob, count: number}>}
 */
export async function renderEffectsWav(file, layout, { signal } = {}) {
  signal?.throwIfAborted();
  const effects = activeEffects(layout);
  if (!file || !Number.isSafeInteger(file.size) || file.size < 44 ||
      file.size > MEDIA_LIMITS.maxFileBytes || typeof file.arrayBuffer !== 'function')
    throw new Error('Select a supported PCM16 WAV file of at most 16 MiB.');
  const size = file.size;
  const bytes = await file.arrayBuffer();
  signal?.throwIfAborted();
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== size) throw new Error('Incomplete WAV read.');
  const audio = decodePcm16Wav(bytes);
  const original = new Blob([bytes], { type: 'audio/wav' });
  if (!effects.length) return { original, processed: original, count: 0 };
  const sampleRate = audio.sampleRate;
  let channels = audio.channels;
  for (const stage of planStages(effects)) {
    channels = stage.kernel
      ? await renderDriftDelays(channels, sampleRate, stage.effects.map(effect => effect.params), { signal })
      : await renderNative(channels, sampleRate, stage.effects);
    signal?.throwIfAborted();
  }
  for (const channel of channels) {
    for (const sample of channel) {
      if (!Number.isFinite(sample)) throw new Error('Effect output contained a non-finite sample.');
    }
  }
  const rendered = { numberOfChannels: channels.length, length: channels[0].length, sampleRate, getChannelData: index => channels[index] };
  return { original, processed: encodeWav(rendered), count: effects.length };
}
