import { applyCommand, createProject } from '../src/core/project.js';
import { SnapshotStore, SNAPSHOT_DATABASE_NAME, SNAPSHOT_OBJECT_STORE } from '../src/core/persistence.js';

import { BridgeCombinedStore } from '../src/core/bridge-combined-store.js';
import { BridgeProjectRecoveryStore, BridgeWholeStateRecoveryStore } from '../src/core/bridge-project-recovery.js';
import { BridgeRecoveryAuthority } from '../src/core/bridge-recovery-authority.js';
import { encodeBridgeBundle } from '../src/core/bridge-bundle.js';
import { BridgeMediaStore } from '../src/core/bridge-media-store.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const equal = (left, right, message) => assert(JSON.stringify(left) === JSON.stringify(right), message);
async function rejects(operation, code) {
  try { await operation(); } catch (error) {
    if (code) assert(error.code === code, `Expected ${code}; received ${error.code || error.message}`);
    return;
  }
  throw new Error('Expected the operation to reject.');
}

async function writeRaw(scope, record) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(SNAPSHOT_DATABASE_NAME, 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(SNAPSHOT_OBJECT_STORE, 'readwrite');
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error || new Error('Test transaction aborted.'));
      transaction.objectStore(SNAPSHOT_OBJECT_STORE).put(record, scope);
    });
  } finally { db.close(); }
}

// Import this module from the local browser test runner. Every check uses unique
// scopes, so it does not replace a user's Bridge or standalone recovery data.
export async function runPersistenceBrowserTests() {
  const scope = `test:${crypto.randomUUID()}`;
  const store = new SnapshotStore(scope);
  const peer = new SnapshotStore(scope);
  const other = new SnapshotStore(`${scope}:other`);
  const attachment = new BridgeMediaStore(scope.slice(5), 'project-a');
  const attachmentPeer = new BridgeMediaStore(scope.slice(5), 'project-a');
  const isolatedAttachment = new BridgeMediaStore(scope.slice(5), 'project-b');
  const combined = new BridgeCombinedStore(scope.slice(5));
  const combinedPeer = new BridgeCombinedStore(scope.slice(5));
  const wholeRecovery = new BridgeWholeStateRecoveryStore(scope.slice(5));
  const isolatedCombined = new BridgeCombinedStore(scope.slice(5) + '-other');
  const authority = new BridgeRecoveryAuthority(scope.slice(5) + '-other');
  let attachmentToken;
  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push({ name, status: 'passed' }); } catch (cause) {
      throw new Error(`Persistence check failed: ${name}: ${cause.message}`, { cause });
    }
  };
  const first = createProject();
  const second = applyCommand(first, { type: 'project.rename', name: 'Second checkpoint' });
  try {
    await check('empty recovery scope', async () => {
      equal(await store.read(), { latest: null, previous: null }, 'A new scope must be empty.');
    });
    await check('atomic rotation and duplicate-save retention', async () => {
      await store.save(first);
      await store.save(second);
      const saved = await store.read();
      equal(saved.latest.project, second, 'Latest checkpoint must contain the new project.');
      equal(saved.previous.project, first, 'Previous checkpoint must preserve the old project.');
      await store.save(second);
      equal(await store.read(), saved, 'Saving identical data must preserve the previous distinct checkpoint.');
    });
    await check('invalid incoming projects preserve existing checkpoints', async () => {
      const before = await store.read();
      await rejects(() => store.save({ ...second, version: 999 }));
      equal(await store.read(), before, 'Invalid data must not change either checkpoint.');
    });
    await check('pending writes capture an independent project', async () => {
      const incoming = applyCommand(first, { type: 'project.rename', name: 'Captured before await' });
      const expected = structuredClone(incoming);
      const pending = store.save(incoming);
      incoming.name = 'Changed after save began';
      incoming.notes[0].pitch = 84;
      await pending;
      equal((await store.read()).latest.project, expected, 'Edits during an asynchronous save must not leak into its snapshot.');
    });
    await check('aborted writes preserve both checkpoints and reject', async () => {
      const before = await store.read();
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = put.call(this, value, key);
        if (key === scope) this.transaction.abort();
        return request;
      };
      try {
        await rejects(() => store.save(applyCommand(first, { type: 'project.rename', name: 'Must roll back' })), 'storage-failed');
      } finally { IDBObjectStore.prototype.put = put; }
      equal(await store.read(), before, 'An aborted transaction must not partially rotate snapshots.');
    });
    await check('corrupt latest falls back to valid previous and rotates safely', async () => {
      const valid = { project: first, savedAt: new Date().toISOString() };
      await writeRaw(scope, { latest: { project: { ...second, version: 999 }, savedAt: valid.savedAt }, previous: valid });
      const recovered = await store.read();
      assert(recovered.latest === null, 'Invalid latest must not be offered as recoverable.');
      equal(recovered.previous.project, first, 'Valid previous checkpoint must remain accessible.');
      await store.save(second);
      const saved = await store.read();
      equal(saved.latest.project, second, 'New valid data must be saved.');
      equal(saved.previous.project, first, 'The last valid checkpoint must survive replacement of corrupt data.');
    });
    await check('fully corrupt recovery data surfaces an error', async () => {
      await writeRaw(scope, { latest: { project: { version: 999 }, savedAt: 'invalid' }, previous: { project: {}, savedAt: 'invalid' } });
      await rejects(() => store.read(), 'invalid-snapshots');
      await store.save(first);
      equal((await store.read()).latest.project, first, 'A valid explicit save can replace corrupt recovery data.');
    });
    await check('transactions from separate store instances serialize', async () => {
      const a = applyCommand(first, { type: 'project.rename', name: 'Writer A' });
      const b = applyCommand(first, { type: 'project.rename', name: 'Writer B' });
      await Promise.all([store.save(a), peer.save(b)]);
      const saved = await store.read();
      const names = [saved.latest.project.name, saved.previous.project.name].sort();
      equal(names, ['Writer A', 'Writer B'], 'Serialized transactions must keep both completed revisions.');
    });
    await check('reopening storage retains data and clear is scoped', async () => {
      const before = await store.read();
      await store.close();
      equal(await store.read(), before, 'Closing and reopening the connection must retain recovery data.');
      await other.save(first);
      await store.clear();
      equal(await store.read(), { latest: null, previous: null }, 'Clear must remove the requested scope.');
      equal((await other.read()).latest.project, first, 'Clear must not affect another tool or session.');
    });
    await check('Bridge media scope and byte-exact attachment roundtrip', async () => {
      equal(await attachment.read(), { token: null, bytes: null, mix: null, recoveredPrevious: false }, 'New attachment scope is empty.');
      const original = await bridgeMediaFixture();
      const expected = original.slice(0);
      const pending = attachment.save(original, null);
      new Uint8Array(original).fill(0);
      attachmentToken = await pending;
      const loaded = await attachmentPeer.read();
      assert(loaded.token === attachmentToken && loaded.mix.tracks.length === 2, 'Peer must see committed two-track attachment.');
      equal(Array.from(new Uint8Array(loaded.bytes)), Array.from(new Uint8Array(expected)), 'Original package must remain byte-exact.');
      assert((await isolatedAttachment.read()).token === null, 'Other project must remain isolated.');
      await rejects(() => attachmentPeer.save(null, null), 'conflict');
      assert((await attachment.read()).token === attachmentToken, 'Stale detach cannot replace attachment.');
    });
    await check('Bridge media abort preserves committed attachment', async () => {
      const before = await attachment.read();
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(value, key) {
        const request = put.call(this, value, key);
        if (key === attachment.key) this.transaction.abort();
        return request;
      };
      try { await rejects(() => attachment.save(null, attachmentToken), 'storage-failed'); }
      finally { IDBObjectStore.prototype.put = put; }
      const after = await attachment.read();
      assert(after.token === before.token, 'Aborted write must preserve token.');
      equal(Array.from(new Uint8Array(after.bytes)), Array.from(new Uint8Array(before.bytes)), 'Aborted write must preserve bytes.');
    });
    await check('Bridge media detach persists without resurrecting older mix', async () => {
      const detachedToken = await attachment.save(null, attachmentToken);
      await attachment.close();
      const reopened = await attachment.read();
      equal(reopened, { token: detachedToken, bytes: null, mix: null, recoveredPrevious: false }, 'Detached snapshot must remain detached after reopen.');
      await rejects(() => attachmentPeer.save(null, attachmentToken), 'conflict');
    });
    await check('combined Bridge snapshot atomically replaces project and media', async () => {
      const media = await bridgeMediaFixture();
      const bytes = encodeBridgeBundle(first, media);
      const expected = bytes.slice(0);
      const pending = combined.save(bytes, null);
      new Uint8Array(bytes).fill(0);
      const token = await pending;
      const loaded = await combinedPeer.read();
      assert(loaded.token === token, 'Peer must see the committed token.');
      equal(loaded.bundle.project, first, 'Project and media must be committed together.');
      equal(Array.from(new Uint8Array(loaded.bytes)), Array.from(new Uint8Array(expected)), 'Bundle must be byte-exact.');
      assert((await isolatedCombined.read()).token === null, 'Other session must remain isolated.');
      const replacement = encodeBridgeBundle(second, null);
      await rejects(() => combinedPeer.save(replacement, null), 'conflict');
      const next = await combined.save(replacement, token);
      await combined.close();
      const reopened = await combined.read();
      assert(reopened.token === next && reopened.bundle.mediaBytes === null, 'Detached replacement must survive reopen.');
      equal(reopened.bundle.project, second, 'Replacement project must survive reopen with no old media.');
      // A repeated checkpoint must not erase the only distinct prior generation.
      await rejects(() => combinedPeer.save(replacement.slice(0), token), 'conflict');
      const repeated = await combined.save(replacement.slice(0), next);
      assert(repeated === next, 'Identical combined save must retain the committed token.');
      const pair = await combinedPeer.readPair();
      equal(Array.from(new Uint8Array(pair.previous.snapshot.bytes)), Array.from(new Uint8Array(expected)), 'Identical save must preserve the exact previous media-bearing bundle.');
      const reviewed = await wholeRecovery.read();
      assert(reviewed.token === next && reviewed.latest.mediaBytes === null, 'Whole-state adapter must read the existing detached authority.');
      equal(Array.from(new Uint8Array(reviewed.previous.mediaBytes)), Array.from(new Uint8Array(media)), 'Adapter must expose exact previous media.');
      const restored = await wholeRecovery.saveIfCurrent({project:first,mediaBytes:media},reviewed);
      assert(restored.token !== next, 'Reattachment must advance the token.');
      equal(Array.from(new Uint8Array(restored.latest.mediaBytes)), Array.from(new Uint8Array(media)), 'Committed whole-state result must retain original bytes.');
      assert(restored.previous.mediaBytes === null, 'Previous detached generation must remain detached.');
      await rejects(() => wholeRecovery.saveIfCurrent({project:second,mediaBytes:null},reviewed),'conflict');
      const detached = await wholeRecovery.saveIfCurrent({project:second,mediaBytes:null},restored);
      const unchanged = await wholeRecovery.saveIfCurrent({project:second,mediaBytes:null},detached);
      assert(unchanged.token === detached.token, 'Whole-state duplicate must not rotate recovery.');
      equal(Array.from(new Uint8Array(unchanged.previous.mediaBytes)), Array.from(new Uint8Array(media)), 'Whole-state duplicate must retain previous media.');
      const reopenedWhole = await wholeRecovery.read();
      assert(reopenedWhole.token === detached.token && reopenedWhole.latest.mediaBytes === null, 'Full adapter must persist detached state.');
      equal(Array.from(new Uint8Array(reopenedWhole.previous.mediaBytes)), Array.from(new Uint8Array(media)), 'Reopened adapter must retain previous original media.');
    });
    await check('combined Bridge rollback and whole-snapshot fallback', async () => {
      const before = await combined.read();
      const reviewedBeforeCorruption = await wholeRecovery.read();
      const originalPrevious = (await combined.readPair()).previous.snapshot;
      const mutatePrevious = async snapshot => {
        const db = await combined.database();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(combined.storeName, 'readwrite');
          tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
          const store = tx.objectStore(combined.storeName);
          const request = store.get(combined.key);
          request.onsuccess = () => {
            const record = request.result;
            record.previous = snapshot;
            store.put(record, combined.key);
          };
        });
      };
      // Corruption of the prior generation does not advance the CAS token.
      // Both duplicate and distinct saves must reject the stale reviewed pair.
      await mutatePrevious({...originalPrevious,bytes:new ArrayBuffer(1)});
      await rejects(() => wholeRecovery.saveIfCurrent({project:second,mediaBytes:null},reviewedBeforeCorruption),'conflict');
      await rejects(() => wholeRecovery.saveIfCurrent({project:first,mediaBytes:null},reviewedBeforeCorruption),'conflict');
      const afterPriorFault = await wholeRecovery.read();
      assert(afterPriorFault.token === before.token && afterPriorFault.previous === null, 'Prior corruption must not be acknowledged as an intact checkpoint or overwrite current authority.');
      equal(afterPriorFault.latest.project, second, 'Rejected stale review must leave latest project intact.');
      await mutatePrevious(originalPrevious);
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(value, key) {
        const request = put.call(this, value, key);
        if (this.name === combined.storeName && key === combined.key) this.transaction.abort();
        return request;
      };
      try { await rejects(() => combined.save(encodeBridgeBundle(first, null), before.token), 'storage-failed'); }
      finally { IDBObjectStore.prototype.put = put; }
      const after = await combined.read();
      assert(after.token === before.token, 'Abort must preserve token.');
      equal(Array.from(new Uint8Array(after.bytes)), Array.from(new Uint8Array(before.bytes)), 'Abort must preserve entire bundle.');
      const db = await combined.database();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(combined.storeName, 'readwrite');
        tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
        const store = tx.objectStore(combined.storeName);
        const request = store.get(combined.key);
        request.onsuccess = () => {
          const record = request.result;
          record.latest.bytes = new ArrayBuffer(1);
          store.put(record, combined.key);
        };
      });
      await rejects(() => wholeRecovery.read(),'review-required');
      await rejects(() => wholeRecovery.saveIfCurrent({project:second,mediaBytes:null},reviewedBeforeCorruption),'review-required');
      const fallback = await combinedPeer.read();
      assert(fallback.recoveredPrevious && fallback.token === before.token, 'Fallback must be explicit and retain CAS token.');
      equal(fallback.bundle.project, first, 'Fallback must recover the previous whole project.');
      assert(fallback.bundle.mix.tracks.length === 2, 'Fallback must recover matching previous media.');
      const repaired = await combined.save(encodeBridgeBundle(second, null), fallback.token);
      const latest = await combined.read();
      assert(latest.token === repaired && !latest.recoveredPrevious && latest.bundle.mediaBytes === null, 'Explicit repair must clear fallback.');
    });
    await check('explicit legacy migration preserves both generations atomically', async () => {
      const session = scope.slice(5) + '-other';
      await navigator.locks.request('daewaeb:bridge:' + session, async lock => {
        const guard = () => { assert(!!lock, 'Migration requires the session lock.'); };
        await authority.legacy.save(first);
        await authority.legacy.save(second);
        const reviewed = await authority.inspect(guard);
        assert(reviewed.kind === 'legacy' && !reviewed.requiresReview, 'Valid legacy pair must be reviewable.');
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function(value,key) {
          const request = put.call(this,value,key);
          if (this.name === authority.combined.storeName && key === authority.combined.key) this.transaction.abort();
          return request;
        };
        try { await rejects(() => authority.migrate(reviewed,guard), 'storage-failed'); }
        finally { IDBObjectStore.prototype.put = put; }
        assert((await authority.inspect(guard)).kind === 'legacy', 'Aborted migration must retain legacy authority.');
        const result = await authority.migrate(reviewed,guard);
        equal(result.bundle.project,second,'Migrated latest must match reviewed latest.');
        assert(result.bundle.mediaBytes === null,'Legacy migration must not attach unreviewed media.');
        equal(await authority.legacy.read(),reviewed.snapshots,'Legacy pair must remain intact.');
        await rejects(() => authority.migrate(reviewed,guard));
        await rejects(() => isolatedCombined.initializePair(encodeBridgeBundle(first,null)), 'conflict');
        // Exercise the live project-only adapter on the actual migrated store.
        const live = new BridgeProjectRecoveryStore(session);
        try {
          const baseline = await live.read();
          const original = (await authority.combined.readPair()).previous.snapshot;
          const db = await authority.combined.database();
          const setPrior = snapshot => new Promise((resolve,reject) => {
            const tx = db.transaction(authority.combined.storeName,'readwrite');
            tx.oncomplete=resolve; tx.onabort=()=>reject(tx.error);
            const records=tx.objectStore(authority.combined.storeName);
            const request=records.get(authority.combined.key);
            request.onsuccess=()=> {
              const record=request.result;
              record.previous=snapshot;
              records.put(record,authority.combined.key);
            };
          });
          await setPrior({...original,bytes:new ArrayBuffer(1)});
          await rejects(() => live.saveIfCurrent(second,baseline),'conflict');
          await rejects(() => live.saveIfCurrent(first,baseline),'conflict');
          const unchanged = await live.read();
          assert(unchanged.token===baseline.token && unchanged.previous===null,'Live CAS must reject same-token prior corruption without changing latest.');
          equal(unchanged.latest.project,second,'Rejected live CAS must preserve latest.');
          await setPrior(original);
          equal(await live.saveIfCurrent(second,baseline),baseline,'Live CAS must retain restored distinct pair on duplicate.');
        } finally { await live.close(); }
        const db = await authority.combined.database();
        await new Promise((resolve,reject) => {
          const tx = db.transaction(authority.combined.storeName,'readwrite');
          tx.oncomplete=resolve; tx.onabort=()=>reject(tx.error);
          const store=tx.objectStore(authority.combined.storeName);
          const request=store.get(authority.combined.key);
          request.onsuccess=()=> {
            const record=request.result;
            record.latest.bytes=new ArrayBuffer(1);
            store.put(record,authority.combined.key);
          };
        });
        const recovered=await authority.inspect(guard);
        assert(recovered.kind==='combined' && recovered.requiresReview && recovered.token===result.token,'Corrupt latest must retain combined authority and flag fallback.');
        equal(recovered.bundle.project,first,'Previous legacy generation must survive migration as a complete bundle.');
        assert(recovered.bundle.mediaBytes===null,'Previous generation must not attach staging data.');
      });
    });
    return results;
  } finally {
    // Remove only our randomized attachment test scopes, not the database.
    await Promise.allSettled([attachment, isolatedAttachment, combined, isolatedCombined].map(async item => {
      const db = await item.database();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(item.storeName, 'readwrite');
        tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
        tx.objectStore(item.storeName).delete(item.key);
      });
    }));
    await Promise.allSettled([attachment.close(), attachmentPeer.close(), isolatedAttachment.close(), combined.close(), combinedPeer.close(), isolatedCombined.close(), wholeRecovery.close()]);
    await Promise.allSettled([store.clear(), other.clear(), authority.legacy.clear()]);
    await authority.close();
    await Promise.allSettled([store.close(), peer.close(), other.close()]);
  }
}
