import test from 'node:test';
import assert from 'node:assert/strict';
import { eventsInWindow } from '../src/core/engine.js';

const makeProject = (loopStart, loopEnd) => ({
  transport: { loop: true, loopStart, loopEnd, metronome: false, beatsPerBar: 4 },
  notes: [
    { id: 'start', beat: loopStart, pitch: 60, duration: 0.25, velocity: 0.8 },
    { id: 'inside', beat: loopEnd - 2e-8, pitch: 61, duration: 0.25, velocity: 0.8 },
    { id: 'edge', beat: loopEnd - 5e-9, pitch: 62, duration: 0.25, velocity: 0.8 },
    { id: 'outside', beat: loopEnd, pitch: 63, duration: 0.25, velocity: 0.8 },
  ],
  drums: [{ beat: loopEnd - 5e-9, voice: 'hat', velocity: 0.8 }],
});
const signature = events => events.map(({type, at, value}) => [type, at, value.id ?? value.voice]);

test('tolerance-deferred events from the prior loop cycle survive an exact wrap boundary', () => {
  const project = makeProject(0, 4);
  const whole = eventsInWindow(project, 3.9, 4.1);
  assert.deepEqual(signature(whole), [
    ['note', 4 - 2e-8, 'inside'], ['note', 4 - 5e-9, 'edge'],
    ['drum', 4 - 5e-9, 'hat'], ['note', 4, 'start'],
  ]);
  assert.deepEqual(signature([
    ...eventsInWindow(project, 3.9, 4), ...eventsInWindow(project, 4, 4.1),
  ]), signature(whole));
});

test('adjacent scheduling windows preserve exactly one occurrence per eligible event across quarter-beat loop regions with eligible near-end notes', () => {
  let scenarios = 0;
  for (let start = 0; start < 31; start++) {
    for (let end = start + 1; end <= 31; end++) {
      const loopStart = start / 4, loopEnd = end / 4, length = loopEnd - loopStart;
      const project = makeProject(loopStart, loopEnd);
      for (const cycle of [0, 1, 7, 1024]) {
        const boundary = loopEnd + cycle * length;
        const from = boundary - 0.01, to = boundary + 0.01;
        const expected = [
          ['note', loopEnd - 2e-8 + cycle * length, 'inside'],
          ['note', loopEnd - 5e-9 + cycle * length, 'edge'],
          ['drum', loopEnd - 5e-9 + cycle * length, 'hat'],
          ['note', loopStart + (cycle + 1) * length, 'start'],
        ];
        assert.deepEqual(signature(eventsInWindow(project, from, to)), expected);
        for (const split of [boundary - 1e-8, boundary - 2e-9, boundary, boundary + 2e-9, boundary + 1e-8]) {
          const actual = signature([...eventsInWindow(project, from, split), ...eventsInWindow(project, split, to)]);
          assert.deepEqual(actual, expected, `loop ${loopStart}–${loopEnd}, cycle ${cycle}, split ${split}`);
          scenarios++;
        }
      }
    }
  }
  assert.equal(scenarios, 9920);
});
