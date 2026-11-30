import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav } from '../src/core/synthesis.js';
import { decodePcm16Wav, MEDIA_LIMITS } from '../src/core/media.js';
import { encodeArrangement, decodeArrangement, renderArrangement, readArrangement, MAX_ARRANGEMENT_BYTES } from '../src/core/arrangement.js';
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
