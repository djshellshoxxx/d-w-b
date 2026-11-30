import test from 'node:test';
import assert from 'node:assert/strict';
import { RecorderTake } from '../src/core/recorder-take.js';
import { createRecorderSnapshot, inspectRecorderRecord } from '../src/core/recorder-recovery.js';
const token='a'.repeat(32);
async function fixture(){
  const recorder=new RecorderTake(8000);
  recorder.append([Float32Array.of(-1,.5,1),Float32Array.of(.25,-.5,0)]);
  return recorder.finish().wav.arrayBuffer();
}
test('recorder snapshot preserves exact WAV bytes, channel order and sample rate',async()=>{
  const original=await fixture(),snapshot=createRecorderSnapshot(original);
  const result=inspectRecorderRecord({token,latest:snapshot,previous:null});
  assert.equal(result.token,token);assert.equal(result.take.frames,3);
  assert.equal(result.take.sampleRate,8000);assert.equal(result.take.channels.length,2);
  assert.deepEqual(await result.take.wav.arrayBuffer(),original);
  new Uint8Array(original).fill(0);
  assert.equal(result.take.channels[0][0],-1);
  assert.notDeepEqual(await result.take.wav.arrayBuffer(),original);
});
test('recorder recovery rejects bad records and falls back to previous valid WAV',async()=>{
  const previous=createRecorderSnapshot(await fixture());
  const latest={...previous,bytes:new ArrayBuffer(44)};
  assert.equal(inspectRecorderRecord(undefined).token,null);
  assert.equal(inspectRecorderRecord({token,latest,previous}).recoveredPrevious,true);
  assert.throws(()=>inspectRecorderRecord({token,latest,previous:null}),/Both recorder snapshots/);
  assert.throws(()=>inspectRecorderRecord({token:'bad',latest:previous,previous:null}),/Invalid local recorder/);
  assert.throws(()=>createRecorderSnapshot(new ArrayBuffer(44)));
});
