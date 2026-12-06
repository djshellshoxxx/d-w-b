import test from 'node:test';
import assert from 'node:assert/strict';
import { eventsInWindow } from '../src/core/engine.js';

// Adjacent floating-point values around powers of two have unequal spacing.
const f = new Float64Array(1);
const u = new BigUint64Array(f.buffer);
function step(x, n) { f[0] = x; u[0] += BigInt(n); return f[0]; }
const signature = events => events.map(({ type, at, value }) => [type, at, value.id ?? value.voice]);

test('adjacent windows partition notes and drums at floating-point tolerance boundaries', () => {
  let cases = 0;
  for (const loop of [false, true]) for (let power = -10; power <= 2; power++) {
    for (let n = -100; n <= 100; n++) {
      const beat = step(2 ** power, n);
      const project = {
        transport: { loop, loopStart: 0, loopEnd: 8, metronome: false, beatsPerBar: 4 },
        notes: [{ id: 'note', beat, pitch: 60, duration: 0.25, velocity: 0.8 }],
        drums: [{ beat, voice: 'hat', velocity: 0.8 }],
      };
      for (const cycle of loop ? [0, 1, 7, 1024] : [0]) {
        const at = beat + cycle * 8;
        for (let offset = -2; offset <= 2; offset++) {
          const split = step(at + 1e-8, offset);
          const from = at - 0.0001, to = at + 0.0001;
          const expected = [['note', at, 'note'], ['drum', at, 'hat']];
          assert.deepEqual(signature(eventsInWindow(project, from, to)), expected);
          assert.deepEqual(signature([
            ...eventsInWindow(project, from, split), ...eventsInWindow(project, split, to),
          ]), expected, `loop=${loop}, beat=${beat}, cycle=${cycle}, split=${split}`);
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 65325);
});
