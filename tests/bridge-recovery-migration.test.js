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
