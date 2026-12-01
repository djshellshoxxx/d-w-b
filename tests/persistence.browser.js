import { applyCommand, createProject } from '../src/core/project.js';
import { SnapshotStore, SNAPSHOT_DATABASE_NAME, SNAPSHOT_OBJECT_STORE } from '../src/core/persistence.js';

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
    return results;
  } finally {
    // Remove only our randomized attachment test scopes, not the database.
    await Promise.allSettled([attachment, isolatedAttachment].map(async item => {
      const db = await item.database();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(item.storeName, 'readwrite');
        tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
        tx.objectStore(item.storeName).delete(item.key);
      });
    }));
    await Promise.allSettled([attachment.close(), attachmentPeer.close(), isolatedAttachment.close()]);
    await Promise.allSettled([store.clear(), other.clear()]);
    await Promise.allSettled([store.close(), peer.close(), other.close()]);
  }
}
