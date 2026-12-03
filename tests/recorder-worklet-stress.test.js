import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/recorder-worklet.js', import.meta.url), 'utf8');

function createCapture(maxFrames) {
  let Processor;
  class AudioWorkletProcessor {
    constructor() {
      this.messages = [];
      this.port = { postMessage: (message, transfer = []) => {
        this.messages.push(structuredClone(message, { transfer }));
      } };
    }
  }
  runInNewContext(source, { AudioWorkletProcessor, Float32Array,
    registerProcessor(name, processor) {
      assert.equal(name, 'local-recorder');
      Processor = processor;
    } });
  return new Processor({ processorOptions: { maxFrames } });
}

function sample(frame, channel) {
  return Math.fround(((frame * 17 + channel * 43) % 257 - 128) / 128);
}

function feed(recorder, start, count, channels) {
  const input = Array.from({ length: channels }, (_, c) =>
    Float32Array.from({ length: count }, (_, i) => sample(start + i, c)));
  const outputs = [new Float32Array(count).fill(0.75)];
  const running = recorder.process([input], [outputs]);
  assert.ok(outputs[0].every(value => value === 0), 'capture must never monitor input');
  return running;
}

function verify(recorder, frames, channels, reason) {
  let offset = 0;
  const messages = recorder.messages;
  assert.equal(messages.at(-1)?.type, 'end');
  assert.equal(messages.at(-1)?.reason, reason);
  assert.equal(messages.filter(message => message.type === 'end').length, 1);
  for (const message of messages.slice(0, -1)) {
    assert.equal(message.type, 'pcm');
    assert.equal(message.channels.length, channels);
    const length = message.channels[0].length;
    assert.ok(length >= 1 && length <= 2048);
    for (let c = 0; c < channels; c++) {
      assert.equal(message.channels[c].length, length);
      for (let i = 0; i < length; i++) {
        assert.equal(message.channels[c][i], sample(offset + i, c));
      }
    }
    offset += length;
  }
  assert.equal(offset, frames);
  const count = messages.length;
  recorder.port.onmessage({ data: 'stop' });
  assert.equal(feed(recorder, frames, 128, channels), false);
  assert.equal(messages.length, count, 'no duplicate PCM or end after termination');
}

test('worklet seeded varying quantum stress preserves exact stereo/mono frames and silence', () => {
  let seed = 0x6da77;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (const channels of [1, 2]) {
    for (const limit of [1, 127, 128, 129, 2047, 2048, 2049, 65539, 480000]) {
      const recorder = createCapture(limit);
      let offset = 0;
      while (offset < limit) {
        const count = 1 + next() % 512;
        assert.equal(feed(recorder, offset, count, channels), offset + count < limit);
        offset += count;
      }
      verify(recorder, limit, channels, 'limit');
    }
  }
});

test('worklet explicit stop flushes partial chunk exactly once at every boundary', () => {
  for (const channels of [1, 2]) {
    for (const frames of [0, 1, 127, 128, 2047, 2048, 2049, 4097]) {
      const recorder = createCapture(10000);
      for (let offset = 0; offset < frames; offset += 128) {
        assert.equal(feed(recorder, offset, Math.min(128, frames - offset), channels), true);
      }
      recorder.port.onmessage({ data: 'stop' });
      verify(recorder, frames, channels, 'stopped');
    }
  }
});

test('worklet channel change flushes only preceding accepted frames', () => {
  for (const channels of [1, 2]) {
    const recorder = createCapture(10000);
    assert.equal(feed(recorder, 0, 2048, channels), true);
    assert.equal(feed(recorder, 2048, 19, channels), true);
    assert.equal(feed(recorder, 2067, 128, 3 - channels), false);
    verify(recorder, 2067, channels, 'channel-change');
  }
});
