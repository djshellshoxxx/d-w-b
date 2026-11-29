import { MEDIA_LIMITS } from './media.js';
import { MEDIA_MIX_LIMITS, encodeMediaMix, decodeMediaMix } from './media-mix.js';

// All-or-nothing import; never modify the supplied mix or read oversized files.
export async function appendMediaFiles(mix, files) {
  if (!Array.isArray(files) || !files.length) throw new TypeError('Select WAV files.');
  if (mix.tracks.length + files.length > MEDIA_LIMITS.maxTracks) throw new TypeError('Maximum eight tracks.');
  let size = mix.tracks.reduce((sum, track) => sum + track.bytes.byteLength, 0);
  for (const file of files) {
    if (!file || !Number.isSafeInteger(file.size) || file.size < 44 ||
        file.size > MEDIA_LIMITS.maxFileBytes || typeof file.arrayBuffer !== 'function') {
      throw new TypeError('Select supported WAV files.');
    }
    size += file.size;
    if (size > MEDIA_MIX_LIMITS.maxAssetBytes) throw new TypeError('Combined media byte limit exceeded.');
  }
  const tracks = [...mix.tracks];
  const ids = new Set(tracks.map(track => track.id));
  let next = 1;
  for (const file of files) {
    const bytes = await file.arrayBuffer();
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== file.size) throw new TypeError('WAV file could not be read completely.');
    while (ids.has('part-' + next)) next++;
    const id = 'part-' + next++;
    ids.add(id);
    const name = String(file.name || '').replace(/[\u0000-\u001f\u007f-\u009f]/gu, '').trim().slice(0, 80) || id;
    tracks.push({ id, name, bytes, gain: 1, pan: 0, mute: false, solo: false });
  }
  // Reuse the portable package contract for all bounds and exact byte identity.
  return decodeMediaMix(encodeMediaMix({ ...mix, tracks }));
}
