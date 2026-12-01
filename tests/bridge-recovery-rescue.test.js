import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeController } from '../src/core/bridge-controller.js';
import { BridgeCombinedStore, createCombinedSnapshot } from '../src/core/bridge-combined-store.js';
import { createProject } from '../src/core/project.js';
import { encodeBridgeBundle } from '../src/core/bridge-bundle.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';

test('blocked recovery captures exact valid bundle copies but does not adopt or write', async () => {
  const originalDocument = globalThis.document;
  const originalRead = BridgeCombinedStore.prototype.readPair;
  globalThis.document = new EventTarget();
  const session = 'rescue-unit';
  const bridge = new BridgeController(session);
  const project = {...createProject(),name:'Rescue'};
  const bytes = encodeBridgeBundle(project,await bridgeMediaFixture());
  const previous = encodeBridgeBundle(project,null);
  const a = createCombinedSnapshot(session,bytes), b = createCombinedSnapshot(session,previous);
  const host = {closed:false,close(){this.closed=true;}};
  bridge.host = host;
  const initial = bridge.project;
  BridgeCombinedStore.prototype.readPair = async () => ({latest:{snapshot:a},previous:{snapshot:b}});
  try {
    await bridge.inspectBlockedRecovery(host);
    assert.equal(bridge.hasRecoveryBackup('latest'),true);
    assert.equal(bridge.hasRecoveryBackup('previous'),true);
    assert.equal(bridge.hasRecoveryBackup('other'),false);
    assert.deepEqual(bridge.recoveryBackups.latest,bytes);
    assert.deepEqual(bridge.recoveryBackups.previous,previous);
    assert.notEqual(bridge.recoveryBackups.latest,a.bytes);
    assert.equal(bridge.project,initial);
    assert.equal(bridge.writable,false);
    assert.equal(bridge.revision,0);
    assert.equal(bridge.dirty,false);
    bridge.close();
    assert.equal(bridge.hasRecoveryBackup('latest'),false);
    assert.equal(bridge.recoveryBackups,null);
    await assert.rejects(bridge.downloadRecoveryBackup('latest'),/No inspected/);
  } finally {
    bridge.close();
    await bridge._recoveryClose;
    BridgeCombinedStore.prototype.readPair = originalRead;
    if (originalDocument === undefined) delete globalThis.document; else globalThis.document = originalDocument;
  }
});

test('late rescue read after close cannot reintroduce a backup', async () => {
  const originalDocument = globalThis.document;
  const originalRead = BridgeCombinedStore.prototype.readPair;
  globalThis.document = new EventTarget();
  const bridge = new BridgeController('rescue-close');
  const host = {closed:false,close(){this.closed=true;}};
  bridge.host = host;
  let finish;
  BridgeCombinedStore.prototype.readPair = () => new Promise(resolve => {finish=resolve;});
  try {
    const pending = bridge.inspectBlockedRecovery(host);
    bridge.close();
    finish({latest:{snapshot:{bytes:encodeBridgeBundle(createProject(),null)}},previous:null});
    await pending;
    assert.equal(bridge.recoveryBackups,null);
    assert.equal(bridge.hasRecoveryBackup('latest'),false);
  } finally {
    bridge.close();
    await bridge._recoveryClose;
    BridgeCombinedStore.prototype.readPair = originalRead;
    if (originalDocument === undefined) delete globalThis.document; else globalThis.document = originalDocument;
  }
});
