import test from 'node:test';
import assert from 'node:assert/strict';
import { eventsInWindow, positionAt } from '../src/core/engine.js';

// Deterministic musical-time stress. This is not physical clock/driver qualification.
test('long irregular scheduling windows match an independent quarter-beat loop oracle', () => {
  let seed = 0x768b11;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const key = event => [event.type, event.at, event.value.id ?? event.value.voice ?? event.value.accent];
  for (let scenario = 0; scenario < 64; scenario++) {
    const lo = Math.floor(next() * 30) / 4;
    const hi = lo + (1 + Math.floor(next() * (32 - lo * 4))) / 4;
    const project = {
      notes: Array.from({ length: 32 }, (_, i) => ({ id: 'n' + i, beat: i / 4 })),
      drums: [{ voice: 'kick', beat: 0 }, { voice: 'snare', beat: 3.5 }],
      transport: { loop: true, loopStart: lo, loopEnd: hi,
        metronome: scenario % 2 === 0, beatsPerBar: 3 + scenario % 5 },
    };
    const end = lo + 3600;
    // Independent grid oracle: iterate absolute quarter-beat ticks instead of
    // enumerating potentially intersecting cycles for each scheduling window.
    const expected = [];
    const width = (hi - lo) * 4;
    for (let tick = 0; tick < 3600 * 4; tick++) {
      const beat = lo + (tick % width) / 4;
      const at = lo + tick / 4;
      expected.push(['note', at, 'n' + beat * 4]);
      for (const hit of project.drums) {
        if (hit.beat === beat) expected.push(['drum', at, hit.voice]);
      }
      if (project.transport.metronome && Number.isInteger(beat)) {
        expected.push(['click', at, beat % project.transport.beatsPerBar === 0]);
      }
    }
    const actual = [];
    // Nonuniform windows include many boundaries that are not binary-exact.
    for (let from = lo; from < end;) {
      const to = Math.min(end, from + 0.01 + next() * 0.7);
      for (const event of eventsInWindow(project, from, to)) actual.push(key(event));
      from = to;
    }
    assert.deepEqual(actual, expected, 'seeded scenario ' + scenario);
    assert.equal(positionAt(end, project.transport), lo + ((3600 * 4) % width) / 4);
  }
});

test('one-pass media-length windows preserve extended metronome and exclude the end boundary', () => {
  const project = {
    notes: [{ id: 'last', beat: 7.75 }], drums: [{ voice: 'hat', beat: 7.75 }],
    transport: { loop: false, loopStart: 0, loopEnd: 8, metronome: true, beatsPerBar: 4 },
  };
  const end = 12;
  const actual = [...eventsInWindow(project, 0, 7.75, true, end),
    ...eventsInWindow(project, 7.75, 8, true, end),
    ...eventsInWindow(project, 8, 12, true, end)];
  assert.deepEqual(actual.filter(e => e.type === 'click').map(e => e.at),
    Array.from({ length: 12 }, (_, i) => i));
  assert.deepEqual(actual.filter(e => e.type !== 'click').map(e => [e.type, e.at]),
    [['note', 7.75], ['drum', 7.75]]);
  assert.equal(positionAt(99, project.transport, end), end);
  assert.deepEqual(eventsInWindow(project, end, end + 1, true, end), []);
});
