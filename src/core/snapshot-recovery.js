export class MediaRecoveryError extends Error {
  constructor(message, code = 'storage-failed', cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'MediaRecoveryError';
    this.code = code;
  }
}
function storageError(error) {
  if (error instanceof MediaRecoveryError) return error;
  if (error?.name === 'QuotaExceededError') return new MediaRecoveryError('Local media recovery storage is full.', 'quota-exceeded', error);
  if (error?.name === 'SecurityError' || error?.name === 'NotAllowedError') return new MediaRecoveryError('Browser denied local media recovery storage.', 'storage-denied', error);
  return new MediaRecoveryError('Local media recovery storage failed.', 'storage-failed', error);
}
export const isToken = value => typeof value === 'string' && /^[0-9a-f]{32}$/u.test(value);
export const newToken = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
function transact(db, storeName, mode, key, action, load) {
  return new Promise((resolve, reject) => {
    let tx, failure, result;
    const abort = error => {
      failure = error;
      try { tx.abort(); } catch { reject(storageError(error)); }
    };
    try {
      tx = db.transaction(storeName, mode);
      tx.oncomplete = () => resolve(result);
      tx.onerror = event => { failure ||= event.target?.error || tx.error; };
      tx.onabort = () => reject(storageError(failure || tx.error));
      const store = tx.objectStore(storeName);
      const request = store.get(key);
      request.onsuccess = () => {
        const run = parts => {
          try { result = action(request.result, store, parts); } catch (error) { abort(error); }
        };
        try { if (load) load(request.result, store, mode, run); else run(); } catch (error) { abort(error); }
      };
    } catch (error) {
      if (tx) abort(error); else reject(storageError(error));
    }
  });
}
export class SnapshotRecoveryStore {
  constructor({ dbName, storeName, inspect, snapshot, conflictMessage, keepPrevious = () => true, sameSnapshot = () => false,
    load = null, write = (store, record, key) => store.put(record, key), unchanged = null }, key = 'standalone') {
    this.dbName = dbName;
    this.storeName = storeName;
    this.inspect = inspect;
    this.snapshot = snapshot;
    this.conflictMessage = conflictMessage;
    this.keepPrevious = keepPrevious;
    this.sameSnapshot = sameSnapshot;
    // A record may refer to parts under keys of their own. `load` reads them and hands them to `inspect` and `write`;
    // all of it runs inside the one transaction of the record. `unchanged` is called in place of `write` when the
    // snapshot to save is the stored one.
    this.load = load;
    this.write = write;
    this.unchanged = unchanged;
    if (typeof key !== 'string' || !key.trim() || key.length > 160 || /[\u0000-\u001f\u007f]/u.test(key)) throw new TypeError('Invalid media recovery scope.');
    this.key = key;
    this.pending = null;
  }
  async database() {
    if (this.pending) return this.pending;
    const pending = new Promise((resolve, reject) => {
      let request, settled = false;
      const fail = error => {
        if (settled) return;
        settled = true;
        reject(storageError(error));
      };
      try {
        if (!globalThis.indexedDB) throw new MediaRecoveryError('IndexedDB is unavailable.', 'storage-denied');
        request = globalThis.indexedDB.open(this.dbName, 1);
      } catch (error) { fail(error); return; }
      request.onblocked = () => fail(new MediaRecoveryError('Media recovery database is blocked by another page.', 'storage-blocked'));
      request.onerror = () => fail(request.error);
      request.onupgradeneeded = () => {
        if (settled) { request.transaction?.abort(); return; }
        try {
          if (!request.result.objectStoreNames.contains(this.storeName)) request.result.createObjectStore(this.storeName);
        } catch (error) { fail(error); request.transaction?.abort(); }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) { db.close(); return; }
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.close();
          fail(new MediaRecoveryError('Media recovery database is incomplete.', 'invalid-record'));
          return;
        }
        settled = true;
        db.onversionchange = () => { db.close(); if (this.pending === pending) this.pending = null; };
        db.onclose = () => { if (this.pending === pending) this.pending = null; };
        resolve(db);
      };
    });
    this.pending = pending;
    try { return await pending; }
    catch (error) { if (this.pending === pending) this.pending = null; throw error; }
  }
  async read(inspect = this.inspect) {
    const db = await this.database();
    return transact(db, this.storeName, 'readonly', this.key, (value, store, parts) => inspect(value, parts), this.load);
  }
  async save(value, expectedToken, assertReviewed = null) {
    if (expectedToken !== null && !isToken(expectedToken)) throw new TypeError('Invalid expected recovery token.');
    // Snapshot the caller's exact original media bytes before any asynchronous operation.
    const latest = this.snapshot(value);
    const token = newToken();
    const db = await this.database();
    return transact(db, this.storeName, 'readwrite', this.key, (value, store, parts) => {
      const current = this.inspect(value, parts);
      if (current.token !== expectedToken) throw new MediaRecoveryError(this.conflictMessage, 'conflict');
      // An optional whole-state review guard runs inside the same transaction,
      // before even a no-op save can acknowledge a changed recovery pair.
      assertReviewed?.(current);
      // An explicitly configured store may preserve both generations on an
      // identical checkpoint. CAS still runs inside the write transaction.
      if (!current.recoveredPrevious && current.snapshot && this.sameSnapshot(latest, current.snapshot)) {
        this.unchanged?.(store, current.token, parts);
        return current.token;
      }
      // Retain the last valid snapshot, even when the current latest is corrupt.
      this.write(store, { token, latest, previous: this.keepPrevious(latest) ? current.snapshot : null }, this.key, parts);
      return token;
    }, this.load);
  }
  // Initialize both generations atomically. Never replace an existing record,
  // even if it is corrupt. Used when adopting an explicitly reviewed legacy pair.
  async initializePair(value, previousValue = undefined) {
    const latest = this.snapshot(value);
    const previous = previousValue === undefined ? null : this.snapshot(previousValue);
    if (previous !== null && !this.keepPrevious(latest)) throw new TypeError('Previous snapshot is not permitted.');
    const token = newToken();
    const db = await this.database();
    return transact(db, this.storeName, 'readwrite', this.key, (current, store, parts) => {
      if (current !== undefined) throw new MediaRecoveryError(this.conflictMessage, 'conflict');
      this.write(store, { token, latest, previous }, this.key, parts);
      return token;
    }, this.load);
  }
  async close() {
    const pending = this.pending;
    if (!pending) return;
    try { (await pending).close(); } finally { if (this.pending === pending) this.pending = null; }
  }
}
