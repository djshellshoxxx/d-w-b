import test from 'node:test';
import assert from 'node:assert/strict';
import { TrimEditor } from '../src/core/trim-editor.js';
import { encodeWav } from '../src/core/synthesis.js';
import { createEditorRecoverySnapshot, inspectEditorRecoveryRecord } from '../src/core/editor-recovery.js';
const token='a'.repeat(32);
async function fixture() {
  const samples=new Float32Array([.5,-.25,.125,-.5]);
  return (await encodeWav({numberOfChannels:1,sampleRate:8000,length:samples.length,getChannelData:()=>samples}).arrayBuffer());
}
test('editor recovery keeps original bytes and redo-only history independently of later edits',async()=>{
  const bytes=await fixture(), editor=new TrimEditor(bytes);
  editor.trim(0,2); editor.undo();
  const latest=createEditorRecoverySnapshot({editor,name:'Source.wav'});
  editor.redo(); new Uint8Array(bytes).fill(0);
  const {project,recoveredPrevious}=inspectEditorRecoveryRecord({token,latest,previous:null});
  assert.equal(recoveredPrevious,false);
  assert.equal(project.editor.frames,4);
  assert.equal(project.editor.canRedo,true);
  assert.deepEqual(project.editor.originalBytes(),await fixture());
});
test('editor fallback preserves token and rejects corrupt records',async()=>{
  const previous=createEditorRecoverySnapshot({editor:new TrimEditor(await fixture()),name:'Previous.wav'});
  const latest={...previous,bytes:new ArrayBuffer(1)};
  const recovered=inspectEditorRecoveryRecord({token,latest,previous});
  assert.equal(recovered.token,token);
  assert.equal(recovered.recoveredPrevious,true);
  assert.equal(recovered.project.name,'Previous.wav');
  assert.throws(()=>inspectEditorRecoveryRecord({token,latest,previous:latest}),/Both/);
  assert.throws(()=>inspectEditorRecoveryRecord({token:'invalid',latest,previous}),/Invalid/);
  assert.equal(inspectEditorRecoveryRecord(undefined).project,null);
});
