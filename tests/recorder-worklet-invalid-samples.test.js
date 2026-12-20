import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/recorder-worklet.js', import.meta.url), 'utf8');
function capture(maxFrames) {
  let Processor;
  class AudioWorkletProcessor {
    constructor() {
      this.messages = [];
      this.port = {postMessage: (message, transfer = []) => {
        this.messages.push(structuredClone(message, {transfer}));
      }};
    }
  }
  runInNewContext(source, {AudioWorkletProcessor, Float32Array,
    registerProcessor(name, processor) { assert.equal(name, 'local-recorder'); Processor = processor; }});
  return new Processor({processorOptions:{maxFrames}});
}
function feed(recorder, input) {
  const output = new Float32Array(input[0].length).fill(1);
  const running = recorder.process([input], [[output]]);
  assert.ok(output.every(x => x === 0), 'capture never monitors input');
  return running;
}
function block(start, length, channels) {
  return Array.from({length:channels}, (_, c) => Float32Array.from({length}, (_,i) => ((start+i+c*3)%17-8)/8));
}
function check(recorder, count, channels, reason) {
  const messages = recorder.messages;
  assert.deepEqual(messages.at(-1), {type:'end', reason});
  let offset = 0;
  for (const message of messages.slice(0,-1)) {
    assert.equal(message.type,'pcm');
    assert.equal(message.channels.length,channels);
    const n=message.channels[0].length;
    assert.ok(n > 0 && n <= 2048);
    const expected=block(offset,n,channels);
    for (let c=0;c<channels;c++) assert.deepEqual(message.channels[c],expected[c]);
    offset+=n;
  }
  assert.equal(offset,count);
  const messageCount=messages.length;
  recorder.port.onmessage({data:'stop'});
  assert.equal(feed(recorder,block(count,128,channels)),false);
  assert.equal(recorder.messages.length,messageCount);
}
for (const channels of [1,2]) {
  test(`invalid ${channels}-channel input terminates at first invalid frame without losing the valid prefix`, () => {
    for (const value of [NaN,Infinity,-Infinity]) {
      for (const position of [0,1,127,2047,2048,2049,4095]) {
        for (let badChannel=0;badChannel<channels;badChannel++) {
          const r=capture(8192);
          let start=0;
          while(start+128 <= position) {
            assert.equal(feed(r,block(start,128,channels)),true);
            start+=128;
          }
          const input=block(start,128,channels);
          input[badChannel][position-start]=value;
          assert.equal(feed(r,input),false);
          check(r,position,channels,'invalid-sample');
        }
      }
    }
  });
}
test('finite sample limit wins over invalid samples beyond capture boundary', () => {
  for (const channels of [1,2]) {
    const r=capture(129);
    assert.equal(feed(r,block(0,128,channels)),true);
    const input=block(128,128,channels);
    input[channels-1][1]=NaN;
    assert.equal(feed(r,input),false);
    check(r,129,channels,'limit');
  }
});
