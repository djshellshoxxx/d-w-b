import test from 'node:test';
import assert from 'node:assert/strict';
import { createArrangementRecoverySnapshot, inspectArrangementRecoveryRecord } from '../src/core/arranger-recovery.js';
import { appendMediaFiles } from '../src/core/media-import.js';
import { encodeWav } from '../src/core/synthesis.js';
const token='b'.repeat(32);
const empty={mix:{name:'Song',masterGain:1,tracks:[]},starts:[]};

test('arranger empty checkpoint is explicit, distinct from absence, and validates offsets',()=>{
  assert.equal(inspectArrangementRecoveryRecord(undefined).project,null);
  const latest=createArrangementRecoverySnapshot(empty);
  assert.deepEqual(inspectArrangementRecoveryRecord({token,latest,previous:null}).project,empty);
  assert.throws(()=>createArrangementRecoverySnapshot({...empty,starts:[0]}),TypeError);
  assert.throws(()=>createArrangementRecoverySnapshot({...empty,mix:{...empty.mix,masterGain:NaN}}),TypeError);
});
test('arrangement recovery preserves exact media and captured offsets independently of edits',async()=>{
  const data=new Float32Array([.5,-.25]);
  const wav=encodeWav({sampleRate:8000,numberOfChannels:1,length:data.length,getChannelData:()=>data});
  const mix=await appendMediaFiles(empty.mix,[new File([wav],'source.wav')]);
  const starts=[123],latest=createArrangementRecoverySnapshot({mix,starts});
  starts[0]=456;
  new Uint8Array(mix.tracks[0].bytes).fill(0);
  const restored=inspectArrangementRecoveryRecord({token,latest,previous:null}).project;
  assert.deepEqual(restored.starts,[123]);
  assert.deepEqual(restored.mix.tracks[0].bytes,await wav.arrayBuffer());
});
test('invalid latest falls back with the actual current token, and valid empty wins over previous',()=>{
  const previous=createArrangementRecoverySnapshot(empty),latest={kind:'arrangement',bytes:new ArrayBuffer(1),savedAt:previous.savedAt};
  const recovered=inspectArrangementRecoveryRecord({token,latest,previous});
  assert.deepEqual(recovered.project,empty);
  assert.equal(recovered.recoveredPrevious,true);
  assert.equal(recovered.token,token);
  assert.equal(inspectArrangementRecoveryRecord({token,latest:previous,previous:latest}).recoveredPrevious,false);
  assert.throws(()=>inspectArrangementRecoveryRecord({token,latest,previous:latest}),/Both/);
  assert.throws(()=>inspectArrangementRecoveryRecord({token:'invalid',latest,previous}),/Invalid/);
});
