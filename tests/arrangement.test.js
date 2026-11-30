import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav } from '../src/core/synthesis.js';
import { decodePcm16Wav, MEDIA_LIMITS } from '../src/core/media.js';
import { encodeArrangement, decodeArrangement, renderArrangement, readArrangement, MAX_ARRANGEMENT_BYTES, clipBounds, trimArrangementClip, splitArrangementClip } from '../src/core/arrangement.js';
async function fixture(){
  const tracks=[];
  for(const [i,values] of [[0,[.5,.25]],[1,[.25,.5]]]){
    const data=Float32Array.from(values);
    const bytes=await encodeWav({sampleRate:8000,numberOfChannels:1,length:data.length,getChannelData:()=>data}).arrayBuffer();
    tracks.push({id:'clip-'+i,name:'Clip '+i,bytes,audio:decodePcm16Wav(bytes),gain:1,pan:-1,mute:false,solo:false});
  }
  return {name:'Song',masterGain:1,tracks};
}
test('arrangement renders exact frame offsets, leading silence and overlap without source mutation',async()=>{
  const mix=await fixture(),a=mix.tracks[0].audio.channels[0],b=mix.tracks[1].audio.channels[0];
  const source=[...a],rendered=renderArrangement(mix,[1,2]);
  assert.equal(rendered.length,4);
  assert.deepEqual([...rendered.getChannelData(0)],[0,a[0],a[1]+b[0],b[1]]);
  assert.deepEqual([...rendered.getChannelData(1)],[0,0,0,0]);
  assert.deepEqual([...a],source);
});
test('portable arrangement preserves source bytes, offsets and identical rendered WAV',async()=>{
  const mix=await fixture(),starts=[0,3],bytes=encodeArrangement(mix,starts);
  const opened=await readArrangement(new Blob([bytes]));
  assert.deepEqual(opened.starts,starts);
  assert.deepEqual(opened.mix.tracks.map(t=>t.bytes),mix.tracks.map(t=>t.bytes));
  assert.deepEqual(await encodeWav(renderArrangement(opened.mix,opened.starts)).arrayBuffer(),
    await encodeWav(renderArrangement(mix,starts)).arrayBuffer());
});
test('offset and envelope validation reject malformed, oversized and out-of-range arrangements',async()=>{
  const mix=await fixture();
  for(const offsets of [[0],[-1,0],[1.5,0],[NaN,0],[8000*MEDIA_LIMITS.maxSeconds,0]]){
    assert.throws(()=>renderArrangement(mix,offsets),TypeError);
    assert.throws(()=>encodeArrangement(mix,offsets),TypeError);
  }
  const bytes=encodeArrangement(mix,[0,0]);
  assert.throws(()=>decodeArrangement(bytes.slice(0,-1)),TypeError);
  const bad=bytes.slice(0);new DataView(bad).setUint32(8,0xffffffff,true);
  assert.throws(()=>decodeArrangement(bad),TypeError);
  let read=false;
  await assert.rejects(readArrangement({size:MAX_ARRANGEMENT_BYTES+1,arrayBuffer(){read=true;}}),TypeError);
  assert.equal(read,false);
});

test('nondestructive source-frame trim is anchored and roundtrips with exact original media',async()=>{
  const mix=await fixture(),starts=[0,1],source=mix.tracks[0];
  const trimmed=trimArrangementClip(mix,starts,0,1,2);
  assert.equal(trimmed.tracks[0].bytes,source.bytes);
  assert.equal(trimmed.tracks[0].audio,source.audio);
  assert.deepEqual(clipBounds(source),[0,2]);
  assert.deepEqual(clipBounds(trimmed.tracks[0]),[1,2]);
  const rendered=renderArrangement(trimmed,starts);
  assert.deepEqual([...rendered.getChannelData(0)],[source.audio.channels[0][1],...mix.tracks[1].audio.channels[0]]);
  const v1=encodeArrangement(mix,starts);
  assert.equal(new TextDecoder().decode(v1.slice(0,8)),'DWARR001');
  const v2=encodeArrangement(trimmed,starts);
  assert.equal(new TextDecoder().decode(v2.slice(0,8)),'DWARR002');
  const opened=decodeArrangement(v2);
  assert.deepEqual(opened.starts,starts);
  assert.deepEqual(opened.mix.tracks[0].bytes,source.bytes);
  assert.deepEqual(clipBounds(opened.mix.tracks[0]),[1,2]);
  assert.deepEqual(encodeArrangement(opened.mix,opened.starts),v2);
  assert.deepEqual(await encodeWav(renderArrangement(opened.mix,opened.starts)).arrayBuffer(),
    await encodeWav(rendered).arrayBuffer());
  assert.equal(trimArrangementClip(trimmed,starts,0,1,2),trimmed);
  const reset=trimArrangementClip(trimmed,starts,0,0,2);
  assert.deepEqual(encodeArrangement(reset,starts),v1);
});
test('clip trimming rejects malformed ranges, invalid indices, overrun and corrupted V2 fields',async()=>{
  const mix=await fixture(),starts=[0,0],limit=8000*MEDIA_LIMITS.maxSeconds;
  for(const [from,to] of [[0,0],[2,1],[-1,1],[0,3],[0.5,2],[0,NaN],[0,Infinity]]){
    assert.throws(()=>trimArrangementClip(mix,starts,0,from,to),TypeError);
  }
  assert.throws(()=>trimArrangementClip(mix,starts,2,0,1),TypeError);
  const trimmed=trimArrangementClip(mix,starts,0,1,2);
  assert.throws(()=>trimArrangementClip(trimmed,[limit-1,0],0,0,2),TypeError);
  const bytes=encodeArrangement(trimmed,starts);
  for(const [offset,value] of [[8,0xffffffff],[12,limit],[16,2],[20,3]]){
    const bad=bytes.slice(0);new DataView(bad).setUint32(offset,value,true);
    assert.throws(()=>decodeArrangement(bad),TypeError);
  }
  assert.throws(()=>decodeArrangement(bytes.slice(0,24)),TypeError);
  const forged={...trimmed,tracks:[{...trimmed.tracks[0],trim:[0,3]},trimmed.tracks[1]]};
  assert.throws(()=>encodeArrangement(forged,starts),TypeError);
});

test('split shares original source, preserves exact overlap and roundtrips V3 without duplicate media',async()=>{
  const mix=await fixture(),starts=[1,1],source=mix.tracks[0];
  const next=splitArrangementClip(mix,starts,0,1);
  assert.deepEqual(next.starts,[1,2,1]);
  assert.equal(next.mix.tracks.length,3);
  assert.equal(next.mix.tracks[0].bytes,source.bytes);
  assert.equal(next.mix.tracks[1].bytes,source.bytes);
  assert.equal(next.mix.tracks[1].audio,source.audio);
  assert.notEqual(next.mix.tracks[1].id,source.id);
  const wav=async p=>encodeWav(renderArrangement(p.mix,p.starts)).arrayBuffer();
  assert.deepEqual(await wav(next),await wav({mix,starts}));
  const bytes=encodeArrangement(next.mix,next.starts);
  assert.equal(new TextDecoder().decode(bytes.slice(0,8)),'DWARR003');
  const opened=decodeArrangement(bytes);
  assert.equal(opened.mix.tracks[0].bytes,opened.mix.tracks[1].bytes);
  assert.equal(opened.mix.tracks[0].audio,opened.mix.tracks[1].audio);
  assert.deepEqual(opened.mix.tracks[0].bytes,source.bytes);
  assert.deepEqual(opened.mix.tracks.map(clipBounds),[[0,1],[1,2],[0,2]]);
  assert.deepEqual(await wav(opened),await wav(next));
  assert.deepEqual(encodeArrangement(opened.mix,opened.starts),bytes);
  assert.equal(mix.tracks.length,2);
});
test('split rejects boundary and malformed values, invalid index and clip cap',async()=>{
  const mix=await fixture(),starts=[0,0];
  for(const frame of [-1,0,2,3,0.5,NaN,Infinity]){
    assert.throws(()=>splitArrangementClip(mix,starts,0,frame),TypeError);
  }
  assert.throws(()=>splitArrangementClip(mix,starts,2,1),TypeError);
  const full={...mix,tracks:Array.from({length:MEDIA_LIMITS.maxTracks},(_,i)=>({...mix.tracks[0],id:'id-'+i}))};
  assert.throws(()=>splitArrangementClip(full,full.tracks.map(()=>0),0,1),TypeError);
});
test('shared clip manifest rejects invalid references, duplicate IDs and corrupt lengths',async()=>{
  const mix=await fixture(),next=splitArrangementClip(mix,[0,0],0,1);
  const bytes=encodeArrangement(next.mix,next.starts),length=new DataView(bytes).getUint32(8,true);
  const manifest=JSON.parse(new TextDecoder().decode(bytes.slice(12,12+length)));
  const mutate=fn=>{
    const clips=structuredClone(manifest);fn(clips);
    const meta=new TextEncoder().encode(JSON.stringify(clips)),embedded=bytes.slice(12+length);
    const bad=new ArrayBuffer(12+meta.length+embedded.byteLength),data=new Uint8Array(bad);
    data.set(new Uint8Array(bytes,0,8));new DataView(bad).setUint32(8,meta.length,true);
    data.set(meta,12);data.set(new Uint8Array(embedded),12+meta.length);
    assert.throws(()=>decodeArrangement(bad),TypeError);
  };
  mutate(c=>c[1].id=c[0].id);
  mutate(c=>c[1].asset=99);
  mutate(c=>c[1].from=c[1].to);
  mutate(c=>c[1].gain=2);
  mutate(c=>c[1].unexpected=true);
  mutate(c=>c.pop()); // orphan source
  const malformed=bytes.slice(0);new DataView(malformed).setUint32(8,0xffffffff,true);
  assert.throws(()=>decodeArrangement(malformed),TypeError);
  assert.throws(()=>decodeArrangement(bytes.slice(0,-1)),TypeError);
});
