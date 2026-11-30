// Versioned standalone timeline; embedded media-mix envelope preserves original WAV bytes.
import { MEDIA_LIMITS, mixPcmTracks } from './media.js';
import { MEDIA_MIX_LIMITS, encodeMediaMix, decodeMediaMix } from './media-mix.js';
const MAGIC = new TextEncoder().encode('DWARR001');
const HEADER = 12;
export const MAX_ARRANGEMENT_BYTES = HEADER + MEDIA_LIMITS.maxTracks * 4 + MEDIA_MIX_LIMITS.maxPackageBytes;
function requireArrangement(ok, message) { if (!ok) throw new TypeError(message); }
function validatePositions(mix, starts) {
  requireArrangement(mix && Array.isArray(mix.tracks) && mix.tracks.length > 0 &&
    mix.tracks.length <= MEDIA_LIMITS.maxTracks && Array.isArray(starts) &&
    starts.length === mix.tracks.length, 'Invalid timeline offsets.');
  for (const [i, track] of mix.tracks.entries()) {
    const start = starts[i], audio = track.audio;
    requireArrangement(Number.isSafeInteger(start) && start >= 0 && audio &&
      start + audio.channels[0].length <= audio.sampleRate * MEDIA_LIMITS.maxSeconds,
      'Clip exceeds the 60 second timeline limit.');
  }
}
export function renderArrangement(mix, starts) {
  validatePositions(mix, starts);
  return mixPcmTracks(mix.tracks, mix.masterGain, starts);
}
export function encodeArrangement(mix, starts) {
  const embedded = encodeMediaMix(mix);
  // Validate against authoritative stored bytes, not cached mutable PCM.
  validatePositions(decodeMediaMix(embedded), starts);
  const prefix = HEADER + 4 * starts.length;
  const bytes = new ArrayBuffer(prefix + embedded.byteLength);
  const data = new Uint8Array(bytes), view = new DataView(bytes);
  data.set(MAGIC); view.setUint32(8, starts.length, true);
  starts.forEach((start,i)=>view.setUint32(HEADER+4*i,start,true));
  data.set(new Uint8Array(embedded),prefix);
  return bytes;
}
export function decodeArrangement(bytes) {
  requireArrangement(bytes instanceof ArrayBuffer && bytes.byteLength >= HEADER + 4 &&
    bytes.byteLength <= MAX_ARRANGEMENT_BYTES, 'Invalid arrangement package size.');
  const data = new Uint8Array(bytes), view = new DataView(bytes);
  requireArrangement(MAGIC.every((b,i)=>data[i]===b),'Unsupported arrangement format.');
  const count=view.getUint32(8,true), prefix=HEADER+4*count;
  requireArrangement(count>=1 && count<=MEDIA_LIMITS.maxTracks && prefix<bytes.byteLength,'Invalid arrangement track count.');
  const starts=Array.from({length:count},(_,i)=>view.getUint32(HEADER+4*i,true));
  const mix=decodeMediaMix(bytes.slice(prefix));
  validatePositions(mix,starts);
  return {mix,starts};
}
export async function readArrangement(file) {
  requireArrangement(file && Number.isSafeInteger(file.size) && file.size>=HEADER+4 &&
    file.size<=MAX_ARRANGEMENT_BYTES && typeof file.arrayBuffer==='function','Invalid arrangement file size.');
  const bytes=await file.arrayBuffer();
  requireArrangement(bytes instanceof ArrayBuffer && bytes.byteLength===file.size,'Arrangement file could not be read completely.');
  return decodeArrangement(bytes);
}
