// Local offline serial rack; no shared transport or plugin execution.
import { decodePcm16Wav, MEDIA_LIMITS } from './media.js';
import { encodeWav } from './synthesis.js';
import { validateLayout, TYPES } from './effects-layout.js';
import { createEffectNodes } from './effects-nodes.js';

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
