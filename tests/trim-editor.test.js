import test from 'node:test';
import assert from 'node:assert/strict';
import { TrimEditor } from '../src/core/trim-editor.js';
import { encodeEditorProject, decodeEditorProject } from '../src/core/editor-project.js';
import { decodePcm16Wav } from '../src/core/media.js';

function fixture(channels = 2) {
  const samples = [-32768, 32767, -1, 1, 12345, -23456];
  const bytes = new ArrayBuffer(44 + samples.length * channels * 2);
  const v = new DataView(bytes);
  const tag = (o, s) => [...s].forEach((c,i) => v.setUint8(o+i,c.charCodeAt(0)));
  tag(0,'RIFF'); v.setUint32(4,bytes.byteLength-8,true); tag(8,'WAVE'); tag(12,'fmt ');
  v.setUint32(16,16,true); v.setUint16(20,1,true); v.setUint16(22,channels,true);
  v.setUint32(24,8000,true); v.setUint32(28,8000*channels*2,true); v.setUint16(32,channels*2,true); v.setUint16(34,16,true);
  tag(36,'data'); v.setUint32(40,bytes.byteLength-44,true);
  for(let i=0;i<samples.length;i++) for(let c=0;c<channels;c++) v.setInt16(44+(i*channels+c)*2,samples[(i+c)%samples.length],true);
  return bytes;
}
test('trim export is sample-exact, keeps channel count/rate, and never mutates input', () => {
  for(const channels of [1,2]) {
    const bytes=fixture(channels), original=bytes.slice(0), editor=new TrimEditor(bytes);
    editor.trim(1,5);
    const out=decodePcm16Wav(editor.exportWav()), source=decodePcm16Wav(original);
    assert.equal(out.sampleRate,8000); assert.equal(out.channels.length,channels);
    for(let c=0;c<channels;c++) assert.deepEqual(out.channels[c],source.channels[c].slice(1,5));
    assert.deepEqual(bytes,original);
    editor.undo(); assert.deepEqual(editor.exportWav(), original);
  }
});
test('nested trim uses relative frames, history branches correctly', () => {
  const editor=new TrimEditor(fixture());
  assert.equal(editor.trim(0,6),false); assert.equal(editor.canUndo,false);
  editor.trim(1,5); editor.trim(1,3);
  assert.equal(editor.frames,2); assert.equal(editor.render()[0][0],-1/32768);
  assert.equal(editor.undo(),true); assert.equal(editor.frames,4);
  assert.equal(editor.redo(),true); assert.equal(editor.frames,2);
  editor.undo(); editor.trim(0,1); assert.equal(editor.canRedo,false);
});
test('invalid edits and selections are atomic, rendered copies are isolated', () => {
  const editor=new TrimEditor(fixture(1));
  for(const [a,b] of [[-1,2],[0,0],[3,2],[0,7],[0,1.5],[NaN,2]]) {
    assert.throws(()=>editor.trim(a,b),RangeError); assert.throws(()=>editor.render(a,b),RangeError);
  }
  assert.equal(editor.frames,6); assert.equal(editor.canUndo,false);
  const copy=editor.render(); copy[0][0]=0; assert.equal(editor.render()[0][0],-1);
});
test('waveform extrema include all samples and remain bounded', () => {
  const editor=new TrimEditor(fixture(1));
  assert.deepEqual(editor.peaks(1),[[-1,32767/32768]]);
  assert.equal(editor.peaks(2048).length,6);
  assert.throws(()=>editor.peaks(2049),RangeError);
  editor.trim(2,4); assert.deepEqual(editor.peaks(1),[[-1/32768,1/32768]]);
});
test('history is bounded even for repeated valid one-frame trims', () => {
  const bytes=new ArrayBuffer(44+200*2);
  new Uint8Array(bytes).set(new Uint8Array(fixture(1)).subarray(0,44));
  const v=new DataView(bytes); v.setUint32(4,bytes.byteLength-8,true); v.setUint32(40,400,true);
  const editor=new TrimEditor(bytes);
  for(let i=0;i<100;i++) editor.trim(1,editor.frames);
  let count=0; while(editor.undo()) count++;
  assert.equal(count,64); assert.equal(editor.frames,164);
});

test('portable editor project preserves original bytes, current range and both history stacks', () => {
  const original=fixture(2), editor=new TrimEditor(original);
  editor.trim(1,5); editor.trim(1,3); editor.undo();
  const stored=encodeEditorProject(editor,'source.wav');
  const reopened=decodeEditorProject(stored);
  assert.equal(reopened.name,'source.wav');
  assert.deepEqual(reopened.editor.originalBytes(),original);
  assert.deepEqual(reopened.editor.snapshot(),editor.snapshot());
  assert.deepEqual(reopened.editor.exportWav(),editor.exportWav());
  assert.equal(reopened.editor.redo(),true); assert.equal(reopened.editor.frames,2);
  assert.equal(reopened.editor.undo(),true); assert.equal(reopened.editor.undo(),true);
  assert.deepEqual(reopened.editor.exportWav(),original);
  assert.equal(reopened.editor.hasHistory,true);
  const copy=reopened.editor.originalBytes(); new Uint8Array(copy).fill(0);
  assert.deepEqual(reopened.editor.originalBytes(),original);
});
test('editor project rejects bad header, truncation, trailing bytes and invalid history', () => {
  const original=fixture(), editor=new TrimEditor(original);
  const stored=encodeEditorProject(editor,'original.wav');
  const bad=stored.slice(0); new Uint8Array(bad)[0]=0;
  assert.throws(()=>decodeEditorProject(bad),TypeError);
  assert.throws(()=>decodeEditorProject(stored.slice(0,-1)),TypeError);
  const trailing=new Uint8Array(stored.byteLength+1); trailing.set(new Uint8Array(stored));
  assert.throws(()=>decodeEditorProject(trailing.buffer),TypeError);
  const invalidLength=stored.slice(0); new DataView(invalidLength).setUint32(8,0xffffffff,true);
  assert.throws(()=>decodeEditorProject(invalidLength),TypeError);
  for(const state of [
    {range:{start:0,end:7},undo:[],redo:[]},
    {range:{start:0,end:6},undo:[{start:1,end:5}],redo:[]},
    {range:{start:0,end:6},undo:[],redo:[{start:0,end:6}]},
    {range:{start:0,end:6},undo:[],redo:Array(65).fill({start:1,end:5})}
  ]) assert.throws(()=>TrimEditor.restore(original,state),TypeError);
  assert.throws(()=>encodeEditorProject(editor,''),TypeError);
});
test('portable project preserves non-audio WAV chunks byte-for-byte', () => {
  const source=fixture(1), extra=new Uint8Array(source.byteLength+12);
  extra.set(new Uint8Array(source).subarray(0,12));
  extra.set([74,85,78,75,4,0,0,0,11,22,33,44],12);
  extra.set(new Uint8Array(source).subarray(12),24);
  new DataView(extra.buffer).setUint32(4,extra.byteLength-8,true);
  const editor=new TrimEditor(extra.buffer); editor.trim(1,5);
  const restored=decodeEditorProject(encodeEditorProject(editor,'chunks.wav')).editor;
  assert.deepEqual(restored.originalBytes(),extra.buffer);
  assert.deepEqual(restored.exportWav(),editor.exportWav());
});

test('gain and fades process original coordinates, preserve source and roundtrip V2 history',()=>{
  const original=fixture(2), editor=new TrimEditor(original);
  const base=editor.render();
  editor.gain(0,3,.5); editor.fade(0,3,'fade-in');
  for(let c=0;c<2;c++){
    const expected=base[c].slice(); expected[0]=0; expected[1]*=.25; expected[2]*=.5;
    assert.deepEqual(editor.render()[c],expected);
  }
  const processed=editor.render(); editor.trim(1,5);
  assert.deepEqual(editor.render()[0],processed[0].slice(1,5));
  editor.undo(); editor.undo();
  const saved=encodeEditorProject(editor,'effects.wav');
  assert.equal(new TextDecoder().decode(saved.slice(0,8)),'DWAEDIT2');
  const restored=decodeEditorProject(saved).editor;
  assert.deepEqual(restored.snapshot(),editor.snapshot());
  assert.equal(restored.redo(),true); assert.deepEqual(restored.render()[1],processed[1]);
  assert.deepEqual(restored.originalBytes(),original);
  assert.equal(restored.redo(),true); assert.equal(restored.frames,4);
  assert.deepEqual(restored.exportWav(),(()=>{editor.redo();editor.redo();return editor.exportWav()})());
});
test('gain clips at PCM limits and fade endpoints agree with WAV export and extrema',()=>{
  const e=new TrimEditor(fixture(1)); e.gain(0,2,4);
  assert.deepEqual(Array.from(e.render(0,2)[0]),[-1,32767/32768]);
  e.fade(0,2,'fade-out');
  assert.deepEqual(Array.from(e.render(0,2)[0]),[-1,0]);
  assert.equal(new DataView(e.exportWav()).getInt16(46,true),0);
  assert.deepEqual(e.peaks(1),[[-1,12345/32768]]);
});
test('invalid and exhausted effects are atomic; legacy project version remains readable',()=>{
  const e=new TrimEditor(fixture(1)), legacy=encodeEditorProject(e,'v1.wav');
  assert.equal(new TextDecoder().decode(legacy.slice(0,8)),'DWAEDIT1');
  assert.deepEqual(decodeEditorProject(legacy).editor.originalBytes(),e.originalBytes());
  assert.equal(e.gain(0,6,1),false);
  for(const value of [NaN,Infinity,-1,4.1]) assert.throws(()=>e.gain(0,6,value),RangeError);
  assert.throws(()=>e.fade(0,1,'fade-in'),RangeError);
  for(let i=0;i<16;i++) e.gain(0,6,.5);
  const before=e.snapshot(); assert.throws(()=>e.gain(0,6,.5),RangeError);
  assert.deepEqual(e.snapshot(),before);
  const malformed=structuredClone(before); malformed.range.effects[0].value=Infinity;
  assert.throws(()=>TrimEditor.restore(e.originalBytes(),malformed),TypeError);
  const v2=encodeEditorProject(e,'advanced.wav'); new Uint8Array(v2)[7]=49;
  assert.throws(()=>decodeEditorProject(v2),TypeError);
});

test('selection WAV and split projects preserve PCM, effect coordinates and parent history',()=>{
  for(const count of [1,2]){
    const original=fixture(count), e=new TrimEditor(original);
    e.gain(0,6,.5); e.fade(0,6,'fade-out'); e.trim(1,5);
    e.trim(0,2); e.undo(); // Parent retains its alternate redo branch.
    const before=e.snapshot(), full=decodePcm16Wav(e.exportWav());
    const selected=decodePcm16Wav(e.exportWav(1,3));
    assert.equal(selected.sampleRate,e.sampleRate); assert.equal(selected.channels.length,count);
    for(let c=0;c<count;c++)assert.deepEqual(selected.channels[c],full.channels[c].slice(1,3));
    for(const [a,b] of [[0,2],[2,4]]){
      const fork=e.forkRange(a,b);
      const restored=decodeEditorProject(encodeEditorProject(fork,'split.wav')).editor;
      assert.deepEqual(restored.originalBytes(),original);
      assert.deepEqual(restored.exportWav(),e.exportWav(a,b));
      assert.equal(restored.canRedo,false);
      assert.equal(restored.undo(),true);
      assert.deepEqual(restored.exportWav(),e.exportWav());
    }
    assert.deepEqual(e.snapshot(),before);
    assert.equal(e.canRedo,true);
    assert.deepEqual(e.originalBytes(),original);
  }
});
test('range exports reject invalid boundaries without edits, including empty split sides',()=>{
  const e=new TrimEditor(fixture(1)), before=e.snapshot();
  for(const [a,b] of [[0,0],[6,6],[-1,2],[0,7],[1.5,3],[NaN,3]]){
    assert.throws(()=>e.exportWav(a,b),RangeError);
    assert.throws(()=>e.forkRange(a,b),RangeError);
  }
  assert.deepEqual(e.snapshot(),before);
  assert.deepEqual(e.exportWav(0,6),e.exportWav());
});
