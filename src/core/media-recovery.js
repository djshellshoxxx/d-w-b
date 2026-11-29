import { encodeMediaMix, decodeMediaMix } from './media-mix.js';

// Separate from the Bridge v1 database. Tokens are opaque CAS leases, not clocks.
export const MEDIA_RECOVERY_DB = 'daewaeb-media-recovery';
export const MEDIA_RECOVERY_STORE = 'mixes';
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
const isToken = value => typeof value === 'string' && /^[0-9a-f]{32}$/u.test(value);
const newToken = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
const validName = value => typeof value === 'string' && value.length <= 80 && value.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
const validGain = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const hasKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export function createMediaRecoverySnapshot(mix) {
  if (!mix || !Array.isArray(mix.tracks)) throw new TypeError('Invalid media mix.');
  const savedAt = new Date().toISOString();
  if (mix.tracks.length) return { kind: 'mix', bytes: encodeMediaMix(mix), savedAt };
  if (!validName(mix.name) || !validGain(mix.masterGain)) throw new TypeError('Invalid empty media mix.');
  return { kind: 'empty', name: mix.name, masterGain: mix.masterGain, savedAt };
}
function decodeSnapshot(snapshot) {
  try {
    if (!snapshot || typeof snapshot.savedAt !== 'string' || new Date(snapshot.savedAt).toISOString() !== snapshot.savedAt) return null;
    if (snapshot.kind === 'mix' && hasKeys(snapshot, ['kind', 'bytes', 'savedAt'])) return decodeMediaMix(snapshot.bytes);
    if (snapshot.kind === 'empty' && hasKeys(snapshot, ['kind', 'name', 'masterGain', 'savedAt']) && validName(snapshot.name) && validGain(snapshot.masterGain)) {
      return { name: snapshot.name, masterGain: snapshot.masterGain, tracks: [] };
    }
  } catch { /* Malformed snapshot is eligible for previous-version fallback. */ }
  return null;
}
export function inspectMediaRecoveryRecord(record) {
  if (record === undefined) return { token: null, mix: null, snapshot: null, recoveredPrevious: false };
  if (!hasKeys(record, ['token', 'latest', 'previous']) || !isToken(record.token)) {
    throw new MediaRecoveryError('Local media recovery record is invalid.', 'invalid-record');
  }
  const latest = decodeSnapshot(record.latest);
  if (latest) return { token: record.token, mix: latest, snapshot: record.latest, recoveredPrevious: false };
  const previous = decodeSnapshot(record.previous);
  if (previous) return { token: record.token, mix: previous, snapshot: record.previous, recoveredPrevious: true };
  throw new MediaRecoveryError('Both local media recovery snapshots are invalid. Open a portable backup.', 'invalid-record');
}
function transact(db, mode, key, action) {
  return new Promise((resolve, reject) => {
    let tx, failure, result;
    const abort = error => {
      failure = error;
      try { tx.abort(); } catch { reject(storageError(error)); }
    };
    try {
      tx = db.transaction(MEDIA_RECOVERY_STORE, mode);
      tx.oncomplete = () => resolve(result);
      tx.onerror = event => { failure ||= event.target?.error || tx.error; };
      tx.onabort = () => reject(storageError(failure || tx.error));
      const store = tx.objectStore(MEDIA_RECOVERY_STORE);
      const request = store.get(key);
      request.onsuccess = () => {
        try { result = action(request.result, store); } catch (error) { abort(error); }
      };
    } catch (error) {
      if (tx) abort(error); else reject(storageError(error));
    }
  });
}
export class MediaRecoveryStore {
  constructor(key = 'standalone') {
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
        request = globalThis.indexedDB.open(MEDIA_RECOVERY_DB, 1);
      } catch (error) { fail(error); return; }
      request.onblocked = () => fail(new MediaRecoveryError('Media recovery database is blocked by another page.', 'storage-blocked'));
      request.onerror = () => fail(request.error);
      request.onupgradeneeded = () => {
        if (settled) { request.transaction?.abort(); return; }
        try {
          if (!request.result.objectStoreNames.contains(MEDIA_RECOVERY_STORE)) request.result.createObjectStore(MEDIA_RECOVERY_STORE);
        } catch (error) { fail(error); request.transaction?.abort(); }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) { db.close(); return; }
        if (!db.objectStoreNames.contains(MEDIA_RECOVERY_STORE)) {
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
  async read() {
    const db = await this.database();
    return transact(db, 'readonly', this.key, value => {
      const { token, mix, recoveredPrevious } = inspectMediaRecoveryRecord(value);
      return { token, mix, recoveredPrevious };
    });
  }
  async save(mix, expectedToken) {
    if (expectedToken !== null && !isToken(expectedToken)) throw new TypeError('Invalid expected recovery token.');
    // Snapshot the caller's exact original media bytes before any asynchronous operation.
    const latest = createMediaRecoverySnapshot(mix);
    const token = newToken();
    const db = await this.database();
    return transact(db, 'readwrite', this.key, (value, store) => {
      const current = inspectMediaRecoveryRecord(value);
      if (current.token !== expectedToken) throw new MediaRecoveryError('Another page changed local media recovery. Download your mix before reloading.', 'conflict');
      // Retain the last valid snapshot, even when the current latest is corrupt.
      store.put({ token, latest, previous: current.snapshot }, this.key);
      return token;
    });
  }
  async close() {
    const pending = this.pending;
    if (!pending) return;
    try { (await pending).close(); } finally { if (this.pending === pending) this.pending = null; }
  }
}
