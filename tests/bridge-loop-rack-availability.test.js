// Rack's media-loop capability follows the cumulative Bridge contract. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { availability } from '../src/rack/app/session-host.js';

function controller() {
  const store = {};
  return { writable: true, host: { active: true }, migrating: false,
    hasAttachedMix: true, store, combinedStore: store,
    project: { transport: { loop: true } }, snapshots: {},
    hasRecoveryBackup: () => false, canMigrateRecovery: () => false };
}

test('attached audio and enabled looping remain compatible with the migrated recovery store', () => {
  const c = controller();
  const can = availability(c, { ready: true });
  assert.equal(can.loop, true, 'cumulative #60/#62 supports native media looping');
  assert.equal(can.attachMix, true, 'looping must not prevent replacing an attached media mix');
  assert.equal(can.save, false, 'a project-only save still cannot omit attached media');
  assert.equal(can.saveBundle, true);
});

test('media-loop controls retain recovery, replacement and ownership restrictions', () => {
  const c = controller();
  for (const flags of [{ ready: false }, { ready: true, replacing: true }]) {
    const can = availability(c, flags);
    assert.equal(can.loop, false);
    assert.equal(can.attachMix, false);
  }
  c.migrating = true;
  assert.equal(availability(c, { ready: true }).loop, false);
  assert.equal(availability(c, { ready: true }).attachMix, false);
  c.migrating = false;
  c.writable = false;
  assert.equal(availability(c, { ready: true }).loop, false);
  assert.equal(availability(c, { ready: true }).attachMix, false);
  c.writable = true;
  c.store = {};
  assert.equal(availability(c, { ready: true }).attachMix, false, 'legacy recovery requires explicit migration');
  c.store = c.combinedStore;
  assert.equal(availability(c, { ready: true, pending: new Set(['attachMix']) }).attachMix, false);
});

test('urgent cancellation stays available to the active owner during recovery work', () => {
  const c = controller();
  c.migrating = true;
  const flags = { ready: true, replacing: true, pending: new Set(['play', 'open', 'checkpoint']) };
  assert.equal(availability(c, flags).edit, false);
  assert.equal(availability(c, flags).play, false);
  assert.equal(availability(c, flags).panic, true);
  c.host.active = false;
  assert.equal(availability(c, flags).panic, false);
  c.host.active = true;
  c.writable = false;
  assert.equal(availability(c, flags).panic, false);
  c.writable = true;
  c.bridgeClosed = true;
  assert.equal(availability(c, flags).panic, false);
  c.bridgeClosed = false;
  assert.equal(availability(c, { ready: false }).panic, false);
});
