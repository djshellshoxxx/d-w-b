// MIDI order for back-to-back notes: the old note is released before the new one starts. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioEngine } from '../src/core/engine.js';
import { createProject } from '../src/core/project.js';
import { FakeContext } from './rack-audio-fake.js';

const noteOn = message => message.data[0] === 0x90;

async function playLegato(bpm, step, startTime) {
  const base = createProject();
  const context = new FakeContext();
  context.currentTime = startTime;
  const engine = new AudioEngine();
  const notes = Array.from({ length: 8 / step }, (_, i) => ({ id: `n${i}`, beat: i * step, pitch: 72, duration: step, velocity: 1 }));
  engine.setProject({ ...base, notes, drums: [], transport: { ...base.transport, bpm, loop: false } });
  engine.adoptContext(context);
  clearInterval(engine._timer);
  const sent = [];
  engine.addEventListener('midi', event => sent.push(event.detail));
  await engine.start();
  for (let i = 0; i < 1000 && (engine.playing || engine._midiQueue.length); i++) {
    context.currentTime += 0.025;
    engine._tick();
  }
  await engine.close();
  return { sent, count: notes.length };
}

test('legato notes of one pitch alternate on and off at every tempo', async () => {
  for (const [bpm, step] of [[120, 0.5], [130, 0.5], [130, 0.25], [90, 0.5], [100, 0.5], [140, 0.5], [97, 1]]) {
    for (let k = 0; k < 12; k++) {
      const { sent, count } = await playLegato(bpm, step, Math.round((1 + k * 1.37) * 375) / 375);
      const where = `${bpm} BPM, step ${step}, start ${k}`;
      assert.equal(sent.filter(noteOn).length, count, where);
      sent.slice(0, count * 2).forEach((message, i) => assert.equal(noteOn(message), i % 2 === 0, `${where}: message ${i}`));
      for (let i = 1; i < sent.length; i++) assert.ok(sent[i].timestamp >= sent[i - 1].timestamp, `${where}: time never runs backwards`);
      // Equal times land on one sample frame in the plugin hosts, whatever the rounding.
      for (let i = 2; i < count * 2; i += 2) assert.equal(sent[i].timestamp, sent[i - 1].timestamp, `${where}: message ${i}`);
    }
  }
});

test('the old note is released first whichever note was queued first', () => {
  const engine = new AudioEngine();
  engine._queueMidi(60, 1, 2, 3, 'sequence', 0);
  engine._queueMidi(60, 1, 1, 2 + 1e-10, 'audition', 0);
  assert.deepEqual(engine._midiQueue.map(m => [m.data[0], m.timestamp]), [[0x90, 1], [0x80, 2], [0x90, 2], [0x80, 3]]);
});

test('a release that a plugin may have been sent already keeps its time: the next note moves to it', () => {
  const engine = new AudioEngine();
  engine._queueMidi(60, 1, 1, 2 + 1e-10, 'sequence', 0);
  engine._queueMidi(60, 1, 2, 3, 'sequence', 0);
  assert.deepEqual(engine._midiQueue.map(m => [m.data[0], m.timestamp]), [[0x90, 1], [0x80, 2 + 1e-10], [0x90, 2 + 1e-10], [0x80, 3]]);
});

test('notes that really overlap or leave a gap keep their own times', () => {
  const engine = new AudioEngine();
  engine._queueMidi(60, 1, 1, 2.00001, 'sequence', 0);
  engine._queueMidi(60, 1, 2, 3, 'sequence', 0);
  engine._queueMidi(64, 0.5, 3.00001, 4, 'sequence', 0);
  assert.deepEqual(engine._midiQueue.map(m => [m.data[0], m.data[1], m.timestamp]), [
    [0x90, 60, 1], [0x90, 60, 2], [0x80, 60, 2.00001], [0x80, 60, 3], [0x90, 64, 3.00001], [0x80, 64, 4],
  ]);
});

test('another pitch or channel at almost the same moment does not move a release', () => {
  const engine = new AudioEngine();
  engine._queueMidi(60, 1, 1, 2, 'sequence', 0);
  engine._queueMidi(60, 1, 2, 3, 'sequence', 0);
  engine._queueMidi(64, 1, 2 + 5e-7, 3, 'sequence', 0);
  engine._queueMidi(60, 1, 2 + 6e-7, 3, 'sequence', 9);
  const ofKeys60 = engine._midiQueue.filter(m => m.data[1] === 60 && (m.data[0] & 0x0f) === 0);
  assert.deepEqual(ofKeys60.map(m => [m.data[0], m.timestamp]), [[0x90, 1], [0x80, 2], [0x90, 2], [0x80, 3]]);
});
