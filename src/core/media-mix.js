// Standalone imported-audio project envelope. Existing Bridge v1 projects are unchanged.
import { decodePcm16Wav, inspectPcm16Wav, MEDIA_LIMITS } from './media.js';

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
export function joinBytes(buffers) {
  const output = new Uint8Array(buffers.reduce((total, buffer) => total + buffer.byteLength, 0));
  let offset = 0;
  for (const buffer of buffers) {
    output.set(new Uint8Array(buffer), offset);
    offset += buffer.byteLength;
  }
  return output.buffer;
}

// Exact comparison of a buffer with a range of another one, a 32-bit word at a time and at any alignment.
export function sameBytes(a, b, byteOffset = 0, byteLength = b.byteLength) {
  if (a.byteLength !== byteLength) return false;
  if (a === b) return true;
  const left = new DataView(a), right = new DataView(b, byteOffset, byteLength);
  let i = 0;
  for (; i + 4 <= byteLength; i += 4) if (left.getInt32(i) !== right.getInt32(i)) return false;
  for (; i < byteLength; i++) if (left.getUint8(i) !== right.getUint8(i)) return false;
  return true;
}

// Each asset is the argument list of inspectPcm16Wav: a WAV buffer, or a package and the range of one WAV in it.
function inspectAssets(assets) {
  let rate;
  let samples = 0;
  for (const asset of assets) {
    const { sampleRate, frames, channelCount } = inspectPcm16Wav(...asset);
    rate ??= sampleRate;
    requireMix(sampleRate === rate, 'Media mix tracks must use the same sample rate.');
    samples += frames * channelCount;
    requireMix(samples <= MEDIA_LIMITS.maxTotalFrames, 'Combined PCM sample limit exceeded.');
  }
}

// Everything in a package before its first WAV. Tracks are manifest entries: controls plus the byteLength of their
// WAV, so a mix edit can be written without touching any audio.
export function encodeMediaMixHeader({ name, masterGain, tracks }) {
  const manifest = { format: 'daewaeb.media-mix', version: 1, name, masterGain, tracks };
  manifestOf(manifest);
  const metadata = encoder.encode(JSON.stringify(manifest));
  requireMix(metadata.byteLength <= MEDIA_MIX_LIMITS.maxManifestBytes, 'Media mix manifest too large.');
  const header = new Uint8Array(HEADER_BYTES + metadata.byteLength);
  header.set(encoder.encode(MAGIC));
  new DataView(header.buffer).setUint32(8, metadata.byteLength, true);
  header.set(metadata, HEADER_BYTES);
  return header.buffer;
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
  const header = encodeMediaMixHeader({ name: mix.name, masterGain: mix.masterGain, tracks });
  inspectAssets(mix.tracks.map(track => [track.bytes]));
  return joinBytes([header, ...mix.tracks.map(track => track.bytes)]);
}

// Validates a whole package in place: nothing is copied and no audio is decoded. Tracks give the range of their WAV.
export function inspectMediaMix(bytes) {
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
  const tracks = manifest.tracks.map(track => {
    const byteOffset = offset;
    offset += track.byteLength;
    return { ...track, byteOffset };
  });
  inspectAssets(tracks.map(track => [bytes, track.byteOffset, track.byteLength]));
  return { name: manifest.name, masterGain: manifest.masterGain, tracks };
}

export function decodeMediaMix(bytes) {
  const { name, masterGain, tracks } = inspectMediaMix(bytes);
  return { name, masterGain, tracks: tracks.map(({ byteOffset, byteLength, ...track }) => {
    const asset = bytes.slice(byteOffset, byteOffset + byteLength);
    return { ...track, bytes: asset, audio: decodePcm16Wav(asset) };
  }) };
}

export async function readMediaMix(file) {
  requireMix(file && typeof file.arrayBuffer === 'function' && Number.isSafeInteger(file.size) &&
    file.size >= HEADER_BYTES && file.size <= MEDIA_MIX_LIMITS.maxPackageBytes, 'Media mix file is outside supported limits.');
  const bytes = await file.arrayBuffer();
  requireMix(bytes instanceof ArrayBuffer && bytes.byteLength === file.size, 'Media mix file could not be read completely.');
  return decodeMediaMix(bytes);
}
