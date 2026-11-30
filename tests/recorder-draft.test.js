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
