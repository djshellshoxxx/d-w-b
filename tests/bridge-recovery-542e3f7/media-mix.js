// Standalone imported-audio project envelope. Existing Bridge v1 projects are unchanged.
import { decodePcm16Wav, MEDIA_LIMITS } from './media.js';

const MAGIC = 'DWMIX001';
const HEADER_BYTES = 12;
export const MEDIA_MIX_LIMITS = Object.freeze({
  maxManifestBytes: 16 * 1024,
  maxAssetBytes: 16 * 1024 * 1024,
  maxPackageBytes: 16 * 1024 * 1024 + 16 * 1024 + HEADER_BYTES,
});
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const fields = ['id', 'name', 'gain', 'pan', 'mute', 'solo', 'byteLength'];
function requireMix(ok, message) {
  if (!ok) throw new TypeError(message);
}
function record(value, keys) {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => {
      const d = Object.getOwnPropertyDescriptor(value, key);
      return d && d.enumerable && Object.hasOwn(d, 'value');
    });
}
function label(value) {
  return typeof value === 'string' && value.length <= 80 && value.trim().length > 0 &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}
function range(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}
function manifestOf(value) {
  requireMix(record(value, ['format', 'version', 'name', 'masterGain', 'tracks']) &&
    value.format === 'daewaeb.media-mix' && value.version === 1, 'Unsupported media mix format or version.');
  requireMix(label(value.name) && range(value.masterGain, 0, 1), 'Invalid media mix name or master gain.');
  requireMix(Array.isArray(value.tracks) && value.tracks.length >= 1 &&
    value.tracks.length <= MEDIA_LIMITS.maxTracks, 'Invalid media mix track count.');
  const ids = new Set();
  let total = 0;
  for (const track of value.tracks) {
    requireMix(record(track, fields) && typeof track.id === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/u.test(track.id) && !ids.has(track.id) &&
      label(track.name) && range(track.gain, 0, 1) && range(track.pan, -1, 1) &&
      typeof track.mute === 'boolean' && typeof track.solo === 'boolean' &&
      Number.isSafeInteger(track.byteLength) && track.byteLength >= 44 &&
      track.byteLength <= MEDIA_LIMITS.maxFileBytes, 'Invalid or duplicate media mix track.');
    ids.add(track.id);
    total += track.byteLength;
    requireMix(total <= MEDIA_MIX_LIMITS.maxAssetBytes, 'Combined media byte limit exceeded.');
  }
  return total;
}
function inspectAssets(tracks) {
  let rate;
  let samples = 0;
  return tracks.map(track => {
    const audio = decodePcm16Wav(track.bytes);
    rate ??= audio.sampleRate;
    requireMix(audio.sampleRate === rate, 'Media mix tracks must use the same sample rate.');
    samples += audio.channels[0].length * audio.channels.length;
    requireMix(samples <= MEDIA_LIMITS.maxTotalFrames, 'Combined PCM sample limit exceeded.');
    return { ...track, audio };
  });
}

// The stored bytes, not cached decoded audio, are authoritative. Encoding copies
// exact original WAV bytes including metadata. No disk paths or external references.
export function encodeMediaMix(mix) {
  requireMix(mix && Array.isArray(mix.tracks) && mix.tracks.length >= 1 &&
    mix.tracks.length <= MEDIA_LIMITS.maxTracks, 'Invalid media mix track count.');
  const tracks = mix.tracks.map(track => {
    requireMix(track && track.bytes instanceof ArrayBuffer, 'Missing WAV bytes.');
    const { id, name, gain, pan, mute, solo, bytes } = track;
    return { id, name, gain, pan, mute, solo, byteLength: bytes.byteLength };
  });
  const manifest = { format: 'daewaeb.media-mix', version: 1, name: mix.name, masterGain: mix.masterGain, tracks };
  const total = manifestOf(manifest);
  const metadata = encoder.encode(JSON.stringify(manifest));
  requireMix(metadata.byteLength <= MEDIA_MIX_LIMITS.maxManifestBytes, 'Media mix manifest too large.');
  inspectAssets(mix.tracks);
  const result = new ArrayBuffer(HEADER_BYTES + metadata.byteLength + total);
  const output = new Uint8Array(result);
  output.set(encoder.encode(MAGIC));
  new DataView(result).setUint32(8, metadata.byteLength, true);
  output.set(metadata, HEADER_BYTES);
  let offset = HEADER_BYTES + metadata.byteLength;
  for (const track of mix.tracks) {
    output.set(new Uint8Array(track.bytes), offset);
    offset += track.bytes.byteLength;
  }
  return result;
}

export function decodeMediaMix(bytes) {
  requireMix(bytes instanceof ArrayBuffer && bytes.byteLength >= HEADER_BYTES &&
    bytes.byteLength <= MEDIA_MIX_LIMITS.maxPackageBytes, 'Invalid media mix package size.');
  const data = new Uint8Array(bytes);
  requireMix(encoder.encode(MAGIC).every((byte, i) => data[i] === byte), 'Unsupported media mix header.');
  const metadataLength = new DataView(bytes).getUint32(8, true);
  requireMix(metadataLength > 0 && metadataLength <= MEDIA_MIX_LIMITS.maxManifestBytes &&
    HEADER_BYTES + metadataLength <= bytes.byteLength, 'Invalid media mix manifest length.');
  let manifest;
  try {
    manifest = JSON.parse(decoder.decode(data.subarray(HEADER_BYTES, HEADER_BYTES + metadataLength)));
  } catch {
    throw new TypeError('Invalid media mix manifest JSON or UTF-8.');
  }
  const total = manifestOf(manifest);
  let offset = HEADER_BYTES + metadataLength;
  requireMix(total === bytes.byteLength - offset, 'Media mix assets are missing, truncated or have trailing bytes.');
  const tracks = manifest.tracks.map(({ byteLength, ...track }) => {
    const asset = bytes.slice(offset, offset + byteLength);
    offset += byteLength;
    return { ...track, bytes: asset };
  });
  return { name: manifest.name, masterGain: manifest.masterGain, tracks: inspectAssets(tracks) };
}

export async function readMediaMix(file) {
  requireMix(file && typeof file.arrayBuffer === 'function' && Number.isSafeInteger(file.size) &&
    file.size >= HEADER_BYTES && file.size <= MEDIA_MIX_LIMITS.maxPackageBytes, 'Media mix file is outside supported limits.');
  const bytes = await file.arrayBuffer();
  requireMix(bytes instanceof ArrayBuffer && bytes.byteLength === file.size, 'Media mix file could not be read completely.');
  return decodeMediaMix(bytes);
}
