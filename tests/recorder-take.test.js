import test from 'node:test';
import assert from 'node:assert/strict';
import { RecorderTake } from '../src/core/recorder-take.js';
import { decodePcm16Wav } from '../src/core/media.js';

test('recording keeps actual rate, channel order and clipped PCM16 in WAV',async()=>{
  const take=new RecorderTake(8000);
  take.append([Float32Array.of(-2,0,1),Float32Array.of(.5,-.5,2)]);
  const out=take.finish(),decoded=decodePcm16Wav(await out.wav.arrayBuffer());
  assert.equal(out.frames,3);assert.equal(decoded.sampleRate,8000);
  assert.deepEqual([...decoded.channels[0]],[-1,0,32767/32768]);
  assert.deepEqual([...decoded.channels[1]],[16383/32768,-.5,32767/32768]);
  assert.equal(take.peak,1);
});
test('recording rejects malformed or changed chunks before mutation',()=>{
  const take=new RecorderTake(8000);
  assert.throws(()=>take.finish(),/No audio/);
  take.append([Float32Array.of(.25)]);
  for(const input of [[Float32Array.of(NaN)],[Float32Array.of(.5),Float32Array.of(.5)],
      [new Float32Array(2049)],[new Float32Array(0)]])assert.throws(()=>take.append(input));
  assert.equal(take.frames,1);assert.equal(take.finish().channels[0][0],.25);
  assert.throws(()=>new RecorderTake(96000),/sample rate/);
});
test('recording enforces frame limit without overrun',()=>{
  const take=new RecorderTake(8000);const chunk=new Float32Array(2048);
  while(take.frames+chunk.length<=take.limit)take.append([chunk]);
  take.append([new Float32Array(take.limit-take.frames)]);
  assert.equal(take.frames,480000);assert.throws(()=>take.append([Float32Array.of(0)]));
});
test('worklet emits silence, batches PCM and flushes the exact limit',async()=>{
  let Processor;globalThis.AudioWorkletProcessor=class{constructor(){this.messages=[];this.port={postMessage:m=>this.messages.push(m)};}};
  globalThis.registerProcessor=(_,cls)=>{Processor=cls;};
  try{
    await import('../src/recorder-worklet.js');
    const p=new Processor({processorOptions:{maxFrames:2050}});
    const output=[[new Float32Array(128).fill(1)]];
    for(let i=0;i<16;i++)assert.equal(p.process([[new Float32Array(128).fill(.25)]],output),true);
    assert.equal(p.process([[Float32Array.of(.5,.75,1)]],output),false);
    assert.ok(output[0][0].every(x=>x===0));
    assert.deepEqual(p.messages.map(m=>m.type==='pcm'?m.channels[0].length:m.reason),[2048,2,'limit']);
    assert.deepEqual([...p.messages[1].channels[0]],[.5,.75]);
    const q=new Processor({processorOptions:{maxFrames:100}});
    q.process([[Float32Array.of(.25)]],output);q.port.onmessage({data:'stop'});
    assert.deepEqual(q.messages.map(m=>m.type==='pcm'?m.channels[0].length:m.reason),[1,'stopped']);
  }finally{delete globalThis.AudioWorkletProcessor;delete globalThis.registerProcessor;}
});
