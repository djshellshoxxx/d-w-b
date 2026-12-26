// Seeded fuzz of rack commands: invariants hold, bad commands throw RackError, undo returns to start. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultRack, validateRack, applyCommand, RackHistory, RackError, serializeRack, parseRack } from '../src/rack/core/rack-state.js';
import { findCycles, topoOrder } from '../src/rack/core/patch-graph.js';
import { xorshift, randomCommand } from './rack-core-helpers.js';

const RUNS = 2000;
const STEPS = 12;

// JSON text comparison: key order is canonical, and far cheaper than deep assertions in a hot loop.
const same = (a, b, message) => { const x = JSON.stringify(a), y = JSON.stringify(b); if (x !== y) assert.deepEqual(a, b, message); };

const sessionOnly = s => ({ ...s, view: 'front', selection: [], devices: s.devices.map(d => { const { side, ...rest } = d; return rest; }) });

function checkInvariants(state) {
  same(validateRack(state), state, 'validateRack must accept and not change a produced state');
  assert.equal(Object.isFrozen(state), true);
  assert.deepEqual(findCycles(state), []);
  assert.equal(topoOrder(state).length, state.devices.length);
  const placed = state.cabinets.flatMap(c => c.slots).filter(Boolean);
  assert.equal(placed.length, state.devices.length);
  assert.ok(state.cables.length <= 256 && state.devices.length <= 64);
}

for (const [label, transient, runs] of [['document commands', false, RUNS], ['with selection/view/flip', true, 600]]) {
  test(`fuzz ${runs} seeded sequences (${label}): invariants hold and undo-all returns to the start`, () => {
    let applied = 0, rejected = 0;
    for (let seed = 1; seed <= runs; seed++) {
      const r = xorshift(seed * 2654435761 + (transient ? 7 : 0));
      const start = createDefaultRack();
      const history = new RackHistory(start);
      for (let step = 0; step < STEPS; step++) {
        const command = randomCommand(r, history.state, { transient });
        const before = history.state;
        try {
          const result = history.apply(command);
          applied++;
          assert.ok(Array.isArray(result.changes));
          if (step % 3 === 0 || step === STEPS - 1) checkInvariants(history.state);
          if (!result.transient && step % 2 === 0) {
            // The recorded undo command restores the previous state exactly.
            same(applyCommand(history.state, result.undo).state, before);
          }
        } catch (error) {
          assert.ok(error instanceof RackError, `seed ${seed} step ${step}: non-RackError ${error?.stack}`);
          assert.equal(history.state, before, 'a rejected command must leave state untouched');
          rejected++;
        }
      }
      const end = history.state;
      while (history.undo());
      if (transient) same(sessionOnly(history.state), sessionOnly(start), `seed ${seed}: undo-all`);
      else same(history.state, start, `seed ${seed}: undo-all`);
      while (history.redo());
      if (!transient) same(history.state, end, `seed ${seed}: redo-all`);
      same(parseRack(serializeRack(end)), end);
    }
    assert.ok(applied > runs * 3, `expected many accepted commands, got ${applied}`);
    assert.ok(rejected > runs / 2, `expected many rejected commands, got ${rejected}`);
  });
}
