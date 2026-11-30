// Versioned standalone timeline; embedded media-mix envelope preserves original WAV bytes.
// V1 stores positions only; V2 additionally stores source-frame half-open clip ranges.
import { MEDIA_LIMITS, mixPcmTracks } from './media.js';
import { MEDIA_MIX_LIMITS, encodeMediaMix, decodeMediaMix } from './media-mix.js';
const MAGIC1 = new TextEncoder().encode('DWARR001');
const MAGIC2 = new TextEncoder().encode('DWARR002');
const HEADER = 12;
export const MAX_ARRANGEMENT_BYTES = HEADER + MEDIA_LIMITS.maxTracks * 12 + MEDIA_MIX_LIMITS.maxPackageBytes;
function requireArrangement(ok, message) { if (!ok) throw new TypeError(message); }
export function clipBounds(track) {
  const length=track?.audio?.channels?.[0]?.length;
  requireArrangement(Number.isSafeInteger(length)&&length>0,'Invalid source clip.');
  const range=track.trim===undefined?[0,length]:track.trim;
  requireArrangement(Array.isArray(range)&&range.length===2&&
    Number.isSafeInteger(range[0])&&Number.isSafeInteger(range[1])&&
    range[0]>=0&&range[0]<range[1]&&range[1]<=length,'Invalid clip source range.');
  return range;
}
function validatePositions(mix, starts) {
  requireArrangement(mix && Array.isArray(mix.tracks) && mix.tracks.length > 0 &&
    mix.tracks.length <= MEDIA_LIMITS.maxTracks && Array.isArray(starts) &&
    starts.length === mix.tracks.length, 'Invalid timeline offsets.');
  for (const [i, track] of mix.tracks.entries()) {
    const start = starts[i], audio = track.audio, [from,to]=clipBounds(track);
    requireArrangement(Number.isSafeInteger(start) && start >= 0 && audio &&
      start + to-from <= audio.sampleRate * MEDIA_LIMITS.maxSeconds,
      'Clip exceeds the 60 second timeline limit.');
  }
}
// Source WAV and decoded buffers stay immutable; trimming changes metadata only.
// The timeline start stays anchored. Resetting a trim must still fit the timeline.
export function trimArrangementClip(mix,starts,index,from,to) {
  validatePositions(mix,starts);
  requireArrangement(Number.isSafeInteger(index)&&index>=0&&index<mix.tracks.length,'Invalid clip index.');
  const track=mix.tracks[index], old=clipBounds(track);
  const nextTrack={...track,trim:[from,to]};
  clipBounds(nextTrack);
  if(old[0]===from&&old[1]===to)return mix;
  if(from===0&&to===track.audio.channels[0].length)delete nextTrack.trim;
  const next={...mix,tracks:mix.tracks.map((t,i)=>i===index?nextTrack:t)};
  validatePositions(next,starts);
  return next;
}
export function renderArrangement(mix, starts) {
  validatePositions(mix, starts);
  const tracks=mix.tracks.map(track=>{
    const [from,to]=clipBounds(track);
    if(from===0&&to===track.audio.channels[0].length)return track;
    return {...track,audio:{...track.audio,channels:track.audio.channels.map(c=>c.subarray(from,to))}};
  });
  return mixPcmTracks(tracks, mix.masterGain, starts);
}
export function encodeArrangement(mix, starts) {
  const embedded = encodeMediaMix(mix);
  // Validate ranges and timeline against authoritative stored bytes, not mutable cached PCM.
  const decoded=decodeMediaMix(embedded);
  decoded.tracks=decoded.tracks.map((t,i)=>({...t,...(mix.tracks[i].trim===undefined?{}:{trim:mix.tracks[i].trim})}));
  validatePositions(decoded, starts);
  const ranges=decoded.tracks.map(clipBounds);
  const v2=ranges.some(([from,to],i)=>from!==0||to!==decoded.tracks[i].audio.channels[0].length);
  const stride=v2?12:4, prefix = HEADER + stride * starts.length;
  const bytes = new ArrayBuffer(prefix + embedded.byteLength);
  const data = new Uint8Array(bytes), view = new DataView(bytes);
  data.set(v2?MAGIC2:MAGIC1); view.setUint32(8, starts.length, true);
  starts.forEach((start,i)=>{
    const offset=HEADER+stride*i;
    view.setUint32(offset,start,true);
    if(v2){view.setUint32(offset+4,ranges[i][0],true);view.setUint32(offset+8,ranges[i][1],true);}
  });
  data.set(new Uint8Array(embedded),prefix);
  return bytes;
}
export function decodeArrangement(bytes) {
  requireArrangement(bytes instanceof ArrayBuffer && bytes.byteLength >= HEADER + 4 &&
    bytes.byteLength <= MAX_ARRANGEMENT_BYTES, 'Invalid arrangement package size.');
  const data = new Uint8Array(bytes), view = new DataView(bytes);
  const v2=MAGIC2.every((b,i)=>data[i]===b);
  requireArrangement(v2||MAGIC1.every((b,i)=>data[i]===b),'Unsupported arrangement format.');
  const count=view.getUint32(8,true), stride=v2?12:4, prefix=HEADER+stride*count;
  requireArrangement(count>=1 && count<=MEDIA_LIMITS.maxTracks && prefix<bytes.byteLength,'Invalid arrangement track count.');
  const starts=Array.from({length:count},(_,i)=>view.getUint32(HEADER+stride*i,true));
  const mix=decodeMediaMix(bytes.slice(prefix));
  requireArrangement(mix.tracks.length===count,'Invalid arrangement track count.');
  if(v2)mix.tracks=mix.tracks.map((track,i)=>{
    const offset=HEADER+stride*i,from=view.getUint32(offset+4,true),to=view.getUint32(offset+8,true);
    return from===0&&to===track.audio.channels[0].length?track:{...track,trim:[from,to]};
  });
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
