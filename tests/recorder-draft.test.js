import test from 'node:test';
import assert from 'node:assert/strict';
import { RecorderTake } from '../src/core/recorder-take.js';
import { createDraftSnapshot, inspectDraftRecord, draftCheckpointDue } from '../src/core/recorder-draft.js';
const token='c'.repeat(32);
async function fixture(){
  const take=new RecorderTake(8000);
  take.append([Float32Array.of(.25,-.5)]);
  return take.finish().wav.arrayBuffer();
}
test('active recorder snapshot is exact and falls back to a valid previous checkpoint',async()=>{
  const bytes=await fixture(),previous=createDraftSnapshot(bytes);
  const record={token,latest:{...previous,bytes:new ArrayBuffer(44)},previous};
  const result=inspectDraftRecord(record);
  assert.equal(result.recoveredPrevious,true);
  assert.equal(result.take.frames,2);
  assert.deepEqual(await result.take.wav.arrayBuffer(),bytes);
  assert.throws(()=>inspectDraftRecord({...record,token:'bad'}),/Invalid active/);
  assert.throws(()=>inspectDraftRecord({...record,previous:null}),/Both active/);
});
test('explicit discard tombstone cannot resurrect older partial audio',async()=>{
  const previous=createDraftSnapshot(await fixture());
  const latest=createDraftSnapshot(null);
  const result=inspectDraftRecord({token,latest,previous});
  assert.equal(result.take,null);
  assert.equal(result.token,token);
  assert.equal(result.recoveredPrevious,false);
  assert.equal(inspectDraftRecord(undefined).token,null);
});
test('active checkpoint cadence is based on confirmed frames and bounded writes',()=>{
  assert.equal(draftCheckpointDue(7999,8000,0),false);
  assert.equal(draftCheckpointDue(8000,8000,0),true);
  assert.equal(draftCheckpointDue(47999,8000,8000),false);
  assert.equal(draftCheckpointDue(48000,8000,8000),true);
  assert.equal(draftCheckpointDue(48000,8000,48000),false);
});

test('60-second stereo checkpoint stress preserves immutable sample-exact WAV prefixes',async()=>{
  const take=new RecorderTake(48000);
  assert.throws(()=>take.checkpoint(),/No audio/);
  let lastFrames=0,count=0,first=null,last=null;
  while(take.frames<take.limit){
    const n=Math.min(2048,take.limit-take.frames);
    const polarity=(Math.floor(take.frames/2048)%2===0)?1:-1;
    take.append([new Float32Array(n).fill(.25*polarity),
      new Float32Array(n).fill(-.5*polarity)]);
    if(draftCheckpointDue(take.frames,take.sampleRate,lastFrames)){
      const snap=take.checkpoint();
      assert.equal(snap.frames,take.frames);
      assert.equal(snap.sampleRate,48000);
      assert.equal(Object.hasOwn(snap,'channels'),false);
      assert.equal(snap.wav.size,44+4*snap.frames);
      if(!first)first=snap;
      last=snap;lastFrames=snap.frames;count++;
    }
  }
  assert.equal(take.frames,2880000);
  assert.equal(count,12);
  const final=take.finish(),fast=take.checkpoint();
  const bytes=Buffer.from(await final.wav.arrayBuffer());
  assert.equal(bytes.length,44+4*2880000);
  assert.equal(Buffer.compare(Buffer.from(await fast.wav.arrayBuffer()),bytes),0);
  for(const snap of [first,last]){
    const prefix=Buffer.from(await snap.wav.arrayBuffer());
    assert.equal(prefix.readUInt32LE(40),snap.frames*4);
    assert.equal(prefix.readUInt32LE(24),48000);
    assert.equal(prefix.readUInt16LE(22),2);
    assert.equal(Buffer.compare(prefix.subarray(44),bytes.subarray(44,44+snap.frames*4)),0);
  }
  assert.throws(()=>take.append([Float32Array.of(0),Float32Array.of(0)]),/frame count/);
});
