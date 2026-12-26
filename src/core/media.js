// Bounded PCM16 WAV import and deterministic stereo mix for the standalone mixer.
// This module does not yet mutate the shared v1 project or play audio.
export const MEDIA_LIMITS = Object.freeze({
  maxFileBytes: 16 * 1024 * 1024,
  maxTracks: 8,
  maxTotalFrames: 6_000_000,
  maxSeconds: 60,
  minSampleRate: 8000,
  maxSampleRate: 48000,
});

function requireMedia(condition, message) {
  if (!condition) throw new TypeError(message);
}

function validRate(rate) {
  return Number.isInteger(rate) && rate >= MEDIA_LIMITS.minSampleRate && rate <= MEDIA_LIMITS.maxSampleRate;
}

// Every check decodePcm16Wav makes, without reading a sample: any 16-bit code is a valid sample, so the chunk layout
// alone decides whether a file is accepted. The optional range inspects one WAV in place inside a larger package.
export function inspectPcm16Wav(bytes, byteOffset = 0, byteLength = bytes?.byteLength) {
  requireMedia(bytes instanceof ArrayBuffer, 'Select a WAV byte buffer.');
  requireMedia(byteLength >= 44 && byteLength <= MEDIA_LIMITS.maxFileBytes, 'WAV file size is outside supported limits.');
  const view = new DataView(bytes, byteOffset, byteLength);
  // FourCCs are byte sequences; big-endian reads avoid per-chunk string/array allocations.
  requireMedia(view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57415645 &&
    view.getUint32(4, true) === byteLength - 8, 'Invalid RIFF/WAVE size or header.');
  let format = null;
  let data = null;
  let offset = 12;
  while (offset < byteLength) {
    requireMedia(byteLength - offset >= 8, 'Truncated WAV chunk header.');
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const next = start + length + (length % 2);
    requireMedia(next <= byteLength, 'Truncated WAV chunk.');
    const tag = view.getUint32(offset);
    if (tag === 0x666d7420) { // 'fmt '
      requireMedia(!format && length >= 16, 'Invalid or duplicate WAV format chunk.');
      const encoding = view.getUint16(start, true);
      const channels = view.getUint16(start + 2, true);
      const sampleRate = view.getUint32(start + 4, true);
      const byteRate = view.getUint32(start + 8, true);
      const align = view.getUint16(start + 12, true);
      const bits = view.getUint16(start + 14, true);
      requireMedia(encoding === 1 && bits === 16 && (channels === 1 || channels === 2), 'Only mono/stereo PCM16 WAV is supported.');
      requireMedia(validRate(sampleRate) && align === channels * 2 && byteRate === sampleRate * align, 'Invalid or unsupported WAV sample format.');
      format = { channels, sampleRate, align };
    } else if (tag === 0x64617461) { // 'data'
      requireMedia(!data, 'Duplicate WAV data chunk.');
      data = { start, length };
    }
    offset = next;
  }
  requireMedia(format && data && data.length > 0 && data.length % format.align === 0, 'Missing or incomplete PCM audio.');
  const frames = data.length / format.align;
  requireMedia(frames <= format.sampleRate * MEDIA_LIMITS.maxSeconds, 'WAV exceeds the 60 second import limit.');
  return { sampleRate: format.sampleRate, channelCount: format.channels, frames, start: data.start, align: format.align };
}

export function decodePcm16Wav(bytes) {
  const { sampleRate, channelCount, frames, start, align } = inspectPcm16Wav(bytes);
  const view = new DataView(bytes);
  const channels = Array.from({ length: channelCount }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channels.length; channel++) {
      channels[channel][frame] = view.getInt16(start + frame * align + channel * 2, true) / 32768;
    }
  }
  return { sampleRate, channels };
}

export async function readPcm16Wav(file) {
  requireMedia(file && typeof file.arrayBuffer === 'function' && Number.isSafeInteger(file.size) && file.size >= 44 && file.size <= MEDIA_LIMITS.maxFileBytes, 'Select a supported WAV file of at most 16 MiB.');
  const bytes = await file.arrayBuffer();
  requireMedia(bytes instanceof ArrayBuffer && bytes.byteLength === file.size, 'WAV file changed or could not be read completely.');
  return decodePcm16Wav(bytes);
}

function unit(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

export function mixPcmTracks(tracks, masterGain = 1, startFrames = null) {
  requireMedia(Array.isArray(tracks) && tracks.length >= 1 && tracks.length <= MEDIA_LIMITS.maxTracks, 'Select between 1 and 8 audio tracks.');
  requireMedia(unit(masterGain, 0, 1), 'Invalid master gain.');
  requireMedia(startFrames === null || (Array.isArray(startFrames) && startFrames.length === tracks.length), 'Invalid timeline offsets.');
  let sampleRate;
  let length = 0;
  let totalFrames = 0;
  for (const [index, track] of tracks.entries()) {
    requireMedia(track && unit(track.gain, 0, 1) && unit(track.pan, -1, 1) && typeof track.mute === 'boolean' && typeof track.solo === 'boolean', 'Invalid mixer controls.');
    const audio = track.audio;
    requireMedia(audio && validRate(audio.sampleRate) && Array.isArray(audio.channels) && (audio.channels.length === 1 || audio.channels.length === 2), 'Invalid audio track.');
    sampleRate ??= audio.sampleRate;
    requireMedia(audio.sampleRate === sampleRate, 'Tracks must use the same sample rate; resampling is not yet supported.');
    const frames = audio.channels[0]?.length;
    requireMedia(Number.isInteger(frames) && frames > 0 && frames <= sampleRate * MEDIA_LIMITS.maxSeconds, 'Invalid audio length.');
    totalFrames += frames * audio.channels.length;
    requireMedia(totalFrames <= MEDIA_LIMITS.maxTotalFrames, 'Combined PCM sample limit exceeded.');
    for (const channel of audio.channels) {
      requireMedia(channel instanceof Float32Array && channel.length === frames, 'Invalid PCM channel length.');
      for (const sample of channel) requireMedia(unit(sample, -1, 1), 'Invalid PCM sample.');
    }
    const start = startFrames === null ? 0 : startFrames[index];
    requireMedia(Number.isSafeInteger(start) && start >= 0 && start + frames <= sampleRate * MEDIA_LIMITS.maxSeconds, 'Clip exceeds the 60 second timeline limit.');
    length = Math.max(length, start + frames);
  }
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const anySolo = tracks.some(track => track.solo);
  for (const [index, { audio, gain, pan, mute, solo }] of tracks.entries()) {
    const start = startFrames === null ? 0 : startFrames[index];
    if (mute || (anySolo && !solo)) continue;
    const level = gain * masterGain;
    const [a, b] = audio.channels;
    const angle = (pan + 1) * Math.PI / 4;
    const stereoAngle = Math.abs(pan) * Math.PI / 2;
    const cross = Math.sin(stereoAngle);
    const remain = Math.cos(stereoAngle);
    for (let i = 0; i < a.length; i++) {
      if (!b) {
        left[start + i] += a[i] * Math.cos(angle) * level;
        right[start + i] += a[i] * Math.sin(angle) * level;
      } else if (pan <= 0) {
        left[start + i] += (a[i] + b[i] * cross) * level;
        right[start + i] += b[i] * remain * level;
      } else {
        left[start + i] += a[i] * remain * level;
        right[start + i] += (b[i] + a[i] * cross) * level;
      }
    }
  }
  // Retain internal headroom; PCM16 encoding clamps only at output.
  return { sampleRate, numberOfChannels: 2, length, getChannelData(index) {
    if (index === 0) return left;
    if (index === 1) return right;
    throw new RangeError('Invalid stereo channel.');
  } };
}
