// Versioned standalone timeline; embedded media-mix envelope preserves original WAV bytes.
// V1 stores positions only; V2 stores source-frame half-open clip ranges.
// V3 stores independently identified clips referencing a bounded unique-source envelope.
import { MEDIA_LIMITS, mixPcmTracks } from './media.js';
import { MEDIA_MIX_LIMITS, encodeMediaMix, decodeMediaMix } from './media-mix.js';
const MAGIC1 = new TextEncoder().encode('DWARR001');
const MAGIC2 = new TextEncoder().encode('DWARR002');
const MAGIC3 = new TextEncoder().encode('DWARR003');
const HEADER = 12;
const MAX_CLIP_MANIFEST_BYTES = MEDIA_MIX_LIMITS.maxManifestBytes;
export const MAX_ARRANGEMENT_BYTES = HEADER + MAX_CLIP_MANIFEST_BYTES + MEDIA_MIX_LIMITS.maxPackageBytes;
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
  let samples=0;
  for (const [i, track] of mix.tracks.entries()) {
    const start = starts[i], audio = track.audio, [from,to]=clipBounds(track);
    requireArrangement(Number.isSafeInteger(start) && start >= 0 && audio &&
      start + to-from <= audio.sampleRate * MEDIA_LIMITS.maxSeconds,
      'Clip exceeds the 60 second timeline limit.');
    samples+=(to-from)*audio.channels.length;
    requireArrangement(samples<=MEDIA_LIMITS.maxTotalFrames,'Combined PCM sample limit exceeded.');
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
// Split at an interior source frame. Both halves keep the exact same original
// source buffers; insert the new clip immediately after its left sibling.
export function splitArrangementClip(mix,starts,index,frame) {
  validatePositions(mix,starts);
  requireArrangement(Number.isSafeInteger(index)&&index>=0&&index<mix.tracks.length,'Invalid clip index.');
  requireArrangement(mix.tracks.length<MEDIA_LIMITS.maxTracks,'Maximum eight clips.');
  const track=mix.tracks[index],[from,to]=clipBounds(track);
  requireArrangement(Number.isSafeInteger(frame)&&frame>from&&frame<to,'Split must be inside the clip source range.');
  const ids=new Set(mix.tracks.map(t=>t.id));
  let n=1;while(ids.has('split-'+n))n++;
  const left={...track,trim:[from,frame]};
  const right={...track,id:'split-'+n,name:track.name.slice(0,72)+' (split)',trim:[frame,to]};
  const next={mix:{...mix,tracks:[...mix.tracks.slice(0,index),left,right,...mix.tracks.slice(index+1)]},
    starts:[...starts.slice(0,index),starts[index],starts[index]+frame-from,...starts.slice(index+1)]};
  validatePositions(next.mix,next.starts);
  return next;
}

export function uniqueArrangementAssets(tracks) {
  return [...new Map(tracks.map(t=>[t.bytes,t])).values()];
}
const clipKeys=['id','name','gain','pan','mute','solo','asset','start','from','to'];
const label=v=>typeof v==='string'&&v.length<=80&&v.trim().length>0&&!/[\u0000-\u001f\u007f-\u009f]/u.test(v);
const unit=(v,min,max)=>typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max;
function restoreShared(assets,clips) {
  requireArrangement(Array.isArray(clips)&&clips.length>=1&&clips.length<=MEDIA_LIMITS.maxTracks,'Invalid shared clip count.');
  const ids=new Set(),used=new Set();
  const tracks=clips.map(c=>{
    requireArrangement(c&&typeof c==='object'&&!Array.isArray(c)&&Object.keys(c).length===clipKeys.length&&
      clipKeys.every(k=>Object.hasOwn(c,k))&&typeof c.id==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/u.test(c.id)&&
      !ids.has(c.id)&&label(c.name)&&unit(c.gain,0,1)&&unit(c.pan,-1,1)&&
      typeof c.mute==='boolean'&&typeof c.solo==='boolean'&&Number.isSafeInteger(c.asset)&&
      c.asset>=0&&c.asset<assets.tracks.length,'Invalid shared clip metadata.');
    ids.add(c.id);used.add(c.asset);
    const source=assets.tracks[c.asset];
    const track={id:c.id,name:c.name,gain:c.gain,pan:c.pan,mute:c.mute,solo:c.solo,
      bytes:source.bytes,audio:source.audio,trim:[c.from,c.to]};
    clipBounds(track);
    if(c.from===0&&c.to===source.audio.channels[0].length)delete track.trim;
    return track;
  });
  requireArrangement(used.size===assets.tracks.length,'Unused shared source.');
  const mix={name:assets.name,masterGain:assets.masterGain,tracks},starts=clips.map(c=>c.start);
  validatePositions(mix,starts);
  return {mix,starts};
}
function encodeShared(mix,starts) {
  validatePositions(mix,starts);
  const assets=uniqueArrangementAssets(mix.tracks);
  const indices=new Map(assets.map((t,i)=>[t.bytes,i]));
  // The embedded mix is an asset carrier, not the clip metadata authority.
  const embedded=encodeMediaMix({...mix,tracks:assets.map((t,i)=>({
    id:'asset-'+i,name:'Source '+(i+1),bytes:t.bytes,gain:1,pan:0,mute:false,solo:false
  }))});
  const clips=mix.tracks.map((t,i)=>{
    const [from,to]=clipBounds(t);
    return {id:t.id,name:t.name,gain:t.gain,pan:t.pan,mute:t.mute,solo:t.solo,
      asset:indices.get(t.bytes),start:starts[i],from,to};
  });
  // Revalidate against decoded authoritative bytes, not cached PCM.
  restoreShared(decodeMediaMix(embedded),clips);
  const manifest=new TextEncoder().encode(JSON.stringify(clips));
  requireArrangement(manifest.byteLength<=MAX_CLIP_MANIFEST_BYTES,'Shared clip manifest too large.');
  const out=new ArrayBuffer(HEADER+manifest.byteLength+embedded.byteLength),data=new Uint8Array(out);
  data.set(MAGIC3);new DataView(out).setUint32(8,manifest.byteLength,true);
  data.set(manifest,HEADER);data.set(new Uint8Array(embedded),HEADER+manifest.byteLength);
  return out;
}
function decodeShared(bytes) {
  const length=new DataView(bytes).getUint32(8,true),prefix=HEADER+length;
  requireArrangement(length>0&&length<=MAX_CLIP_MANIFEST_BYTES&&prefix<bytes.byteLength,'Invalid shared clip manifest length.');
  let clips;
  try{clips=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(new Uint8Array(bytes,HEADER,length)));}
  catch{throw new TypeError('Invalid shared clip manifest JSON or UTF-8.');}
  return restoreShared(decodeMediaMix(bytes.slice(prefix)),clips);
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
  validatePositions(mix,starts);
  if(uniqueArrangementAssets(mix.tracks).length!==mix.tracks.length)return encodeShared(mix,starts);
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
  if(MAGIC3.every((b,i)=>data[i]===b))return decodeShared(bytes);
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
