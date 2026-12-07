import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeController } from '../src/core/bridge-controller.js';
import { BridgeRecoveryAuthority } from '../src/core/bridge-recovery-authority.js';
import { createProject } from '../src/core/project.js';

test('live migration requires review, freezes edits, and adopts only committed authority', async () => {
  const oldDocument = globalThis.document;
  const originalMigrate = BridgeRecoveryAuthority.prototype.migrate;
  globalThis.document = new EventTarget();
  const bridge = new BridgeController('migration-unit');
  const previous = {...createProject(), name:'Previous'};
  const latest = {...previous, name:'Latest'};
  bridge.project = latest;
  bridge.engine.setProject(latest);
  bridge.writable = true;
  bridge.recoveryBaselineKnown = true;
  bridge.host = {active:true,epoch:'test',publish(){},close(){this.active=false;}};
  const pair = {latest:{project:latest,savedAt:'2026-01-01T00:00:01.000Z'},previous:{project:previous,savedAt:'2026-01-01T00:00:00.000Z'}};
  bridge.snapshots = pair;
  let finish, entered;
  const boundary = new Promise(resolve => { entered = resolve; });
  BridgeRecoveryAuthority.prototype.migrate = async (reviewed, guard) => {
    guard();
    assert.deepEqual(reviewed.snapshots,pair);
    await new Promise(resolve => { finish = resolve; entered(); });
    guard();
    return {token:'a'.repeat(32),bundle:{project:latest}};
  };
  try {
    bridge.dirty = true;
    assert.equal(bridge.canMigrateRecovery(),false);
    await assert.rejects(bridge.migrateRecovery(pair),/Save a checkpoint/);
    bridge.dirty = false;
    await assert.rejects(bridge.migrateRecovery({...pair,previous:null}),/review/);
    const pending = bridge.migrateRecovery(structuredClone(pair));
    await boundary;
    assert.equal(bridge.store,bridge.legacyStore);
    await assert.rejects(bridge.dispatch({type:'project.rename',name:'Blocked'}),/migration is in progress/);
    await assert.rejects(bridge.checkpoint(),/migration is in progress/);
    finish();
    await pending;
    assert.equal(bridge.store,bridge.combinedStore);
    assert.equal(bridge.requireRecoveryBackup,true);
    assert.equal(bridge.snapshots.previous.project.name,'Previous');
    assert.equal(bridge.snapshots.latest.savedAt,null);
    assert.equal(bridge.snapshots.latest.mediaBytes,null);
    assert.equal(bridge.snapshots.previous.mediaBytes,null);
    assert.equal(bridge.revision,1);
    assert.equal(bridge.canMigrateRecovery(),false);
    assert.equal(bridge.getStats().playing,false);
  } finally {
    finish?.();
    bridge.close();
    await bridge._recoveryClose;
    BridgeRecoveryAuthority.prototype.migrate = originalMigrate;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
  }
});

test('failed preceding checkpoint stops audio before migration releases ownership', async () => {
  const oldDocument = globalThis.document;
  const originalMigrate = BridgeRecoveryAuthority.prototype.migrate;
  globalThis.document = new EventTarget();
  const bridge = new BridgeController('migration-drain-failure');
  const project = createProject();
  bridge.project = project;
  bridge.engine.setProject(project);
  bridge.writable = true;
  bridge.recoveryBaselineKnown = true;
  const pair = {latest:{project,savedAt:'2026-01-01T00:00:00.000Z'},previous:null};
  bridge.snapshots = pair;
  let failCheckpoint, released = 0, cancelled = 0, migrationCalls = 0;
  bridge._saveQueue = new Promise((_, reject) => { failCheckpoint = reject; });
  // Simulate a running transport and scheduled voice without a native device.
  // Use the real AudioEngine.stop/cancellation path.
  bridge.engine.playing = true;
  bridge.engine._voices.add({start:0,end:1,cancel(){cancelled++;}});
  const audioOperation = bridge.engine._operation;
  bridge.host = {
    active:true, epoch:'test', publish(){},
    close(queue) {
      if (!this.active) return;
      assert.equal(bridge.getStats().playing,false);
      assert.equal(bridge.engine._voices.size,0);
      assert.equal(queue,bridge._saveQueue);
      this.active=false;
      released++;
    }
  };
  BridgeRecoveryAuthority.prototype.migrate = async () => { migrationCalls++; throw new Error('Unexpected migration'); };
  try {
    assert.equal(bridge.canMigrateRecovery(),true);
    const pending = bridge.migrateRecovery(structuredClone(pair));
    const rejected = assert.rejects(pending,/Injected preceding checkpoint failure/);
    await Promise.resolve();
    // Capture the state while the preceding write is still stalled. Settle
    // the fixture before asserting so the negative control cannot hang cleanup.
    const whileDraining = {
      playing: bridge.getStats().playing,
      voices: bridge.engine._voices.size,
      operation: bridge.engine._operation,
      cancelled, released, migrationCalls,
      active: bridge.host.active,
      writable: bridge.writable,
      migrating: bridge.migrating,
      legacy: bridge.store === bridge.legacyStore,
      revision: bridge.revision,
      snapshots: structuredClone(bridge.snapshots),
    };
    failCheckpoint(new Error('Injected preceding checkpoint failure'));
    await rejected;
    assert.equal(whileDraining.playing,false);
    assert.equal(whileDraining.voices,0);
    assert.ok(whileDraining.operation > audioOperation);
    assert.equal(whileDraining.cancelled,1);
    assert.equal(whileDraining.released,0);
    assert.equal(whileDraining.migrationCalls,0);
    assert.equal(whileDraining.active,true);
    assert.equal(whileDraining.writable,true);
    assert.equal(whileDraining.migrating,true);
    assert.equal(whileDraining.legacy,true);
    assert.equal(whileDraining.revision,0);
    assert.deepEqual(whileDraining.snapshots,pair);
    assert.equal(bridge.writable,false);
    assert.equal(bridge.host.active,false);
    assert.equal(released,1);
    assert.equal(cancelled,1);
    assert.ok(bridge.engine._operation > audioOperation);
    assert.equal(bridge.migrating,false);
    assert.equal(bridge.store,bridge.legacyStore);
    assert.deepEqual(bridge.snapshots,pair);
    assert.equal(migrationCalls,0);
  } finally {
    // Settle the controlled queue and close even when an assertion fails.
    failCheckpoint(new Error('Fixture cleanup'));
    bridge.close();
    await bridge._recoveryClose;
    BridgeRecoveryAuthority.prototype.migrate = originalMigrate;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
  }
});
