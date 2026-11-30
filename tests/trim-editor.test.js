import test from 'node:test';
import assert from 'node:assert/strict';
import { TrimEditor } from '../src/core/trim-editor.js';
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
