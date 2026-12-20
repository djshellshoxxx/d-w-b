import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePcm16Wav, mixPcmTracks, MEDIA_LIMITS } from '../src/core/media.js';
import { encodeMediaMix, decodeMediaMix, MEDIA_MIX_LIMITS } from '../src/core/media-mix.js';

const rate = 48000, durationFrames = 2880000, sampleLimit = 6000000;
const encoder = new TextEncoder();
function wav(frames, channels = 1, code = 8192, junk = 0) {
  assert.ok(junk % 2 === 0);
  const extra = junk ? 8 + junk : 0;
  const bytes = new ArrayBuffer(44 + extra + frames * channels * 2);
  const v = new DataView(bytes), a = new Uint8Array(bytes);
  const tag = (at, s) => a.set(encoder.encode(s), at);
  tag(0, 'RIFF'); v.setUint32(4, bytes.byteLength - 8, true); tag(8, 'WAVE');
  tag(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, channels, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * channels * 2, true); v.setUint16(32, channels * 2, true); v.setUint16(34, 16, true);
  if (junk) { tag(36, 'JUNK'); v.setUint32(40, junk, true); a[44] = 0x5a; a[43+junk] = 0xa5; }
  const at = 36 + extra;
  tag(at, 'data'); v.setUint32(at+4, frames*channels*2, true);
  for (let i = 0; i < frames; i++) {
    v.setInt16(at+8+i*channels*2, (i%2 ? -1 : 1)*code, true);
    if (channels === 2) v.setInt16(at+10+i*channels*2, (i%2 ? 1 : -1)*code, true);
  }
  return bytes;
}
const track = (id, bytes, overrides = {}) => ({id, name:id, bytes, gain:1, pan:0, mute:false, solo:false, ...overrides});
const model = tracks => ({name:'Capacity boundary',masterGain:1,tracks});
const same = (a,b) => assert.equal(Buffer.compare(Buffer.from(a),Buffer.from(b)),0);
// Independent construction intentionally bypasses the production encoder so the
// decoder's rejection is exercised even if encoding refuses an invalid mix.
function rawPackage(mix) {
  const tracks = mix.tracks.map(({id,name,gain,pan,mute,solo,bytes}) => ({id,name,gain,pan,mute,solo,byteLength:bytes.byteLength}));
  const meta = encoder.encode(JSON.stringify({format:'daewaeb.media-mix',version:1,name:mix.name,masterGain:mix.masterGain,tracks}));
  const bytes = new ArrayBuffer(12+meta.length+tracks.reduce((n,t)=>n+t.byteLength,0));
  const out = new Uint8Array(bytes);
  out.set(encoder.encode('DWMIX001')); new DataView(bytes).setUint32(8,meta.length,true); out.set(meta,12);
  let at=12+meta.length;
  for (const t of mix.tracks) {out.set(new Uint8Array(t.bytes),at);at+=t.bytes.byteLength;}
  return bytes;
}

test('48 kHz stereo 60-second boundary: complete PCM accepted, one extra frame rejected',()=>{
  assert.equal(MEDIA_LIMITS.maxSeconds,60);
  const bytes=wav(durationFrames,2);
  const a=decodePcm16Wav(bytes);
  assert.equal(a.channels[0].length,durationFrames);
  assert.equal(a.channels[1].length,durationFrames);
  for(let i=0;i<durationFrames;i++) {
    const sign=i%2?-1:1;
    assert.equal(a.channels[0][i],sign*.25);
    assert.equal(a.channels[1][i],-sign*.25);
  }
  assert.throws(()=>decodePcm16Wav(wav(durationFrames+1,2)),/60 second/);
});

test('exact six-million-sample package survives reopen and mix; first excess sample rejected independently',()=>{
  assert.equal(MEDIA_LIMITS.maxTotalFrames,sampleLimit);
  const stereo=track('stereo',wav(durationFrames,2));
  const remaining=sampleLimit-durationFrames*2;
  const mono=track('mono',wav(remaining,1,4096),{pan:-1});
  const mix=model([stereo,mono]);
  const encoded=encodeMediaMix(mix); same(encoded,rawPackage(mix));
  const reopened=decodeMediaMix(encoded);
  same(reopened.tracks[0].bytes,stereo.bytes); same(reopened.tracks[1].bytes,mono.bytes);
  same(encodeMediaMix(reopened),encoded);
  const result=mixPcmTracks(reopened.tracks,reopened.masterGain);
  assert.equal(result.length,durationFrames);
  const l=result.getChannelData(0),r=result.getChannelData(1);
  for(let i=0;i<durationFrames;i++) {
    const sign=i%2?-1:1;
    assert.equal(l[i],sign*(i < remaining ? .375 : .25));
    assert.equal(r[i],-sign*.25);
  }
  const excessive=model([stereo,track('mono',wav(remaining+1,1,4096),{pan:-1})]);
  assert.throws(()=>encodeMediaMix(excessive),/Combined PCM sample limit/);
  assert.throws(()=>decodeMediaMix(rawPackage(excessive)),/Combined PCM sample limit/);
  const decodedExcessive=excessive.tracks.map(t=>({...t,audio:decodePcm16Wav(t.bytes)}));
  assert.throws(()=>mixPcmTracks(decodedExcessive),/Combined PCM sample limit/);
});

test('exact 16 MiB aggregate original WAV bytes including metadata preserved; +2 bytes rejected',()=>{
  assert.equal(MEDIA_MIX_LIMITS.maxAssetBytes,16*1024*1024);
  const each=8*1024*1024;
  const first=track('first',wav(2,1,8192,each-56));
  const second=track('second',wav(2,1,4096,each-56));
  assert.equal(first.bytes.byteLength+second.bytes.byteLength,16*1024*1024);
  const mix=model([first,second]), bytes=encodeMediaMix(mix), reopened=decodeMediaMix(bytes);
  same(reopened.tracks[0].bytes,first.bytes); same(reopened.tracks[1].bytes,second.bytes);
  same(encodeMediaMix(reopened),bytes);
  const overflow=model([first,track('second',wav(2,1,4096,each-54))]);
  assert.throws(()=>encodeMediaMix(overflow),/Combined media byte limit/);
  assert.throws(()=>decodeMediaMix(rawPackage(overflow)),/Combined media byte limit/);
});
