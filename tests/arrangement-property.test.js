import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePcm16Wav, MEDIA_LIMITS } from '../src/core/media.js';
import { clipBounds, decodeArrangement, encodeArrangement, renderArrangement, splitArrangementClip, trimArrangementClip, uniqueArrangementAssets } from '../src/core/arrangement.js';

// Deterministic PCM fixtures, independent of the application's WAV encoder.
function wav(rate, count, channels, next) {
  const bytes = new ArrayBuffer(56 + count * channels * 2);
  const v = new DataView(bytes);
  const tag = (p, s) => { for (let i=0;i<4;i++) v.setUint8(p+i,s.charCodeAt(i)); };
  tag(0,'RIFF');v.setUint32(4,bytes.byteLength-8,true);tag(8,'WAVE');
  tag(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,channels,true);
  v.setUint32(24,rate,true);v.setUint32(28,rate*channels*2,true);v.setUint16(32,channels*2,true);v.setUint16(34,16,true);
  tag(36,'JUNK');v.setUint32(40,3,true);v.setUint8(44,7);v.setUint8(45,19);v.setUint8(46,23);
  tag(48,'data');v.setUint32(52,count*channels*2,true);
  for(let i=0;i<count*channels;i++)v.setInt16(56+2*i,next(65536)-32768,true);
  return bytes;
}
function rng(seed) { return n=>{seed ^= seed<<13;seed ^= seed>>>17;seed ^= seed<<5;return (seed>>>0)%n;}; }
function fixture(next, rate, count) {
  return {name:'Arrangement property',masterGain:next(101)/100,tracks:Array.from({length:count},(_,i)=>{
    const bytes=wav(rate,12+next(117),1+next(2),next);
    return {id:'clip-'+i,name:'Source '+i,bytes,audio:decodePcm16Wav(bytes),gain:next(101)/100,pan:(next(201)-100)/100,mute:next(5)===0,solo:next(6)===0};
  })};
}
const channels = rendered => [rendered.getChannelData(0),rendered.getChannelData(1)];
const tag = bytes=>new TextDecoder().decode(bytes.slice(0,8));
// Output-centric stereo matrix oracle, using explicit clip intervals and a
// double-precision accumulator. Float32 roundoff is bounded by tolerance.
function oracle(mix, starts) {
  const intervals=mix.tracks.map((t,i)=>({t,start:starts[i],range:t.trim??[0,t.audio.channels[0].length]}));
  const length=Math.max(...intervals.map(({start,range:[a,b]})=>start+b-a));
  const result=[new Float64Array(length),new Float64Array(length)];
  const solo=mix.tracks.some(t=>t.solo);
  for(let frame=0;frame<length;frame++) for(const {t,start,range:[a,b]} of intervals) {
    if(t.mute || (solo&&!t.solo) || frame<start || frame>=start+b-a)continue;
    const index=a+frame-start, [l,r]=t.audio.channels;
    const x=l[index], y=r?.[index]??0, p=t.pan, g=t.gain*mix.masterGain;
    let left,right;
    if(!r){left=x*Math.sin((1-p)*Math.PI/4);right=x*Math.sin((1+p)*Math.PI/4);}
    else if(p<0){left=x-y*Math.sin(p*Math.PI/2);right=y*Math.cos(p*Math.PI/2);}
    else {left=x*Math.cos(p*Math.PI/2);right=y+x*Math.sin(p*Math.PI/2);}
    result[0][frame]+=left*g;result[1][frame]+=right*g;
  }
  return result;
}
function compareOracle(mix, starts) {
  const want=oracle(mix,starts), got=channels(renderArrangement(mix,starts));
  assert.equal(got[0].length,want[0].length);
  for(let c=0;c<2;c++)for(let i=0;i<want[c].length;i++)assert.ok(Math.abs(got[c][i]-want[c][i])<=2e-6,`oracle mismatch channel ${c} frame ${i}`);
  return want[0].length*2;
}
function roundtrip(mix,starts,format) {
  const bytes=encodeArrangement(mix,starts);assert.equal(tag(bytes),format);
  const opened=decodeArrangement(bytes);assert.deepEqual(opened.starts,starts);
  for(let i=0;i<mix.tracks.length;i++){
    const a=mix.tracks[i],b=opened.mix.tracks[i];
    assert.deepEqual(b.bytes,a.bytes);assert.deepEqual(clipBounds(b),clipBounds(a));
    for(const k of ['id','name','gain','pan','mute','solo'])assert.equal(b[k],a[k]);
  }
  assert.deepEqual(channels(renderArrangement(opened.mix,opened.starts)),channels(renderArrangement(mix,starts)));
  assert.deepEqual(encodeArrangement(opened.mix,opened.starts),bytes);
  assert.equal(uniqueArrangementAssets(opened.mix.tracks).length,uniqueArrangementAssets(mix.tracks).length);
  for(let i=0;i<mix.tracks.length;i++)for(let j=0;j<i;j++){
    assert.equal(opened.mix.tracks[i].bytes===opened.mix.tracks[j].bytes,mix.tracks[i].bytes===mix.tracks[j].bytes);
    assert.equal(opened.mix.tracks[i].audio===opened.mix.tracks[j].audio,mix.tracks[i].audio===mix.tracks[j].audio);
  }
  return opened;
}
test('seeded V1/V2/V3 arrangements preserve offsets, controls, WAV metadata and exact split audio',()=>{
  const next=rng(0x175cad1), rates=[8000,44100,48000];
  let samples=0, splits=0, saves=0;
  for(let iteration=0;iteration<256;iteration++){
    let mix=fixture(next,rates[iteration%3],2+next(4));
    let starts=mix.tracks.map(()=>1+next(180));
    const originals=mix.tracks.map(t=>({bytes:t.bytes,copy:t.bytes.slice(0),channels:t.audio.channels.map(c=>c.slice())}));
    samples+=compareOracle(mix,starts);roundtrip(mix,starts,'DWARR001');saves++;
    for(let i=0;i<mix.tracks.length;i++){
      const len=mix.tracks[i].audio.channels[0].length;
      const from=1+next(Math.floor(len/3)),to=len-next(Math.floor(len/3));
      mix=trimArrangementClip(mix,starts,i,from,to);
    }
    samples+=compareOracle(mix,starts);roundtrip(mix,starts,'DWARR002');saves++;
    while(mix.tracks.length<MEDIA_LIMITS.maxTracks){
      const candidates=mix.tracks.map((t,i)=>[i,clipBounds(t)]).filter(([,r])=>r[1]-r[0]>1);
      if(!candidates.length)break;
      const [i,[from,to]]=candidates[next(candidates.length)];
      const before=channels(renderArrangement(mix,starts));
      const prev=mix, previousStarts=starts.slice();
      const split=splitArrangementClip(mix,starts,i,from+1+next(to-from-1));
      assert.equal(prev.tracks.length+1,split.mix.tracks.length);assert.deepEqual(starts,previousStarts);
      assert.deepEqual(channels(renderArrangement(split.mix,split.starts)),before);
      mix=split.mix;starts=split.starts;splits++;
      samples+=compareOracle(mix,starts);
      const opened=roundtrip(mix,starts,'DWARR003');saves++;
      // Reopen on the next step in a subset of cases to exercise repeated
      // persistence and deduplication, not merely in-memory split metadata.
      if(iteration%2===0){mix=opened.mix;starts=opened.starts;}
    }
    for(const original of originals){assert.deepEqual(original.bytes,original.copy);}
    for(const t of mix.tracks){const original=originals.find(o=>Buffer.from(o.copy).equals(Buffer.from(t.bytes)));assert.ok(original);assert.deepEqual(t.audio.channels,original.channels);}
  }
  console.log(JSON.stringify({seed:'0x175cad1',arrangements:256,splits,roundtrips:saves,oracleSamples:samples}));
});
test('trimmed shared source can end at exact timeline limit but not one frame beyond',()=>{
  const next=rng(12345),rate=8000;let mix=fixture(next,rate,2),starts=[0,0];
  const end=rate*MEDIA_LIMITS.maxSeconds;
  mix=trimArrangementClip(mix,starts,0,3,7);
  starts=[end-4,0];
  const split=splitArrangementClip(mix,starts,0,5);
  const rendered=renderArrangement(split.mix,split.starts);assert.equal(rendered.length,end);
  const reopened=roundtrip(split.mix,split.starts,'DWARR003');assert.equal(renderArrangement(reopened.mix,reopened.starts).length,end);
  const bad=split.starts.slice();bad[1]++;
  assert.throws(()=>renderArrangement(split.mix,bad),/60 second timeline limit/);
  assert.throws(()=>encodeArrangement(split.mix,bad),/60 second timeline limit/);
  assert.throws(()=>trimArrangementClip(mix,starts,0,0,7),/60 second timeline limit/);
  const bytes=encodeArrangement(split.mix,split.starts),size=new DataView(bytes).getUint32(8,true);
  const clips=JSON.parse(new TextDecoder().decode(bytes.slice(12,12+size)));clips[1].start++;
  const manifest=new TextEncoder().encode(JSON.stringify(clips));
  const malformed=new ArrayBuffer(12+manifest.length+bytes.byteLength-12-size),data=new Uint8Array(malformed);
  data.set(new Uint8Array(bytes,0,8));new DataView(malformed).setUint32(8,manifest.length,true);
  data.set(manifest,12);data.set(new Uint8Array(bytes,12+size),12+manifest.length);
  assert.throws(()=>decodeArrangement(malformed),/60 second timeline limit/);
});
