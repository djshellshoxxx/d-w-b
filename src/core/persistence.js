import { PROJECT_LIMITS, validateProject } from './project.js';

export const SNAPSHOT_DATABASE_NAME = 'daewaeb-bridge-snapshots';
export const SNAPSHOT_OBJECT_STORE = 'snapshots';

export class PersistenceError extends Error {
  constructor(message, code = 'storage-failed', cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'PersistenceError';
    this.code = code;
  }
}

function storageError(error) {
  if (error instanceof PersistenceError) return error;
  if (error?.name === 'QuotaExceededError') return new PersistenceError('Local storage is full. Download a project file to keep your changes.', 'quota-exceeded', error);
  if (error?.name === 'SecurityError' || error?.name === 'NotAllowedError') return new PersistenceError('The browser denied access to local recovery storage. Download a project file to keep your work.', 'storage-denied', error);
  return new PersistenceError('Local recovery storage failed. Download a project file to keep your changes.', 'storage-failed', error);
}

function validSnapshot(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    if (Object.keys(value).length !== 2 || !Object.hasOwn(value, 'project') || !Object.hasOwn(value, 'savedAt')) return null;
    if (typeof value.savedAt !== 'string' || value.savedAt.length > 35 || !Number.isFinite(Date.parse(value.savedAt)) || new Date(value.savedAt).toISOString() !== value.savedAt) return null;
    return { project: validateProject(value.project), savedAt: new Date(value.savedAt).toISOString() };
  } catch {
    return null;
  }
}

function snapshots(value, strict = false) {
  if (value === undefined) return { latest: null, previous: null };
  const record = value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 2 && Object.hasOwn(value, 'latest') && Object.hasOwn(value, 'previous') ? value : null;
  const latest = record ? validSnapshot(record.latest) : null;
  const previous = record ? validSnapshot(record.previous) : null;
  if (strict && !latest && !previous && (!record || record.latest !== null || record.previous !== null)) {
    throw new PersistenceError('Saved recovery data is invalid. Open a downloaded project file or start a new project.', 'invalid-snapshots');
  }
  return { latest, previous };
}

function transact(db, mode, action) {
  return new Promise((resolve, reject) => {
    let transaction;
    let failure;
    let result;
    try {
      transaction = db.transaction(SNAPSHOT_OBJECT_STORE, mode);
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = (event) => { failure ||= event.target?.error || transaction.error; };
      transaction.onabort = () => reject(storageError(failure || transaction.error));
      const abort = (error) => {
        failure = error;
        try { transaction.abort(); } catch { reject(storageError(error)); }
      };
      action(transaction.objectStore(SNAPSHOT_OBJECT_STORE), (value) => { result = value; }, abort);
    } catch (error) {
      if (transaction) {
        failure = error;
        try { transaction.abort(); } catch { reject(storageError(error)); }
      } else {
        reject(storageError(error));
      }
    }
  });
}

export class SnapshotStore {
  constructor(key) {
    if (typeof key !== 'string' || !key.trim() || key.length > 160 || /[\u0000-\u001f\u007f]/u.test(key)) throw new TypeError('A valid recovery scope is required.');
    this.key = key;
    this.databasePromise = null;
  }

  async database() {
    if (this.databasePromise) return this.databasePromise;
    const pending = new Promise((resolve, reject) => {
      let request;
      let settled = false;
      const rejectOnce = (error) => {
        if (settled) return;
        settled = true;
        reject(storageError(error));
      };
      try {
        if (!globalThis.indexedDB) throw new PersistenceError('Local recovery storage is unavailable in this browser. Download a project file to keep your work.', 'storage-unavailable');
        request = globalThis.indexedDB.open(SNAPSHOT_DATABASE_NAME, 1);
      } catch (error) {
        rejectOnce(error);
        return;
      }
      request.onblocked = () => rejectOnce(new PersistenceError('Local recovery storage is blocked by another open dæwæb page. Close older pages and retry.', 'storage-blocked'));
      request.onerror = () => rejectOnce(request.error);
      request.onupgradeneeded = () => {
        if (settled) {
          request.transaction?.abort();
          return;
        }
        try {
          if (!request.result.objectStoreNames.contains(SNAPSHOT_OBJECT_STORE)) request.result.createObjectStore(SNAPSHOT_OBJECT_STORE);
        } catch (error) {
          rejectOnce(error);
          request.transaction?.abort();
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          db.close();
          return;
        }
        if (!db.objectStoreNames.contains(SNAPSHOT_OBJECT_STORE)) {
          db.close();
          rejectOnce(new PersistenceError('The local recovery database is incomplete. Download your project before resetting browser storage.', 'invalid-database'));
          return;
        }
        settled = true;
        db.onversionchange = () => {
          db.close();
          this.databasePromise = null;
        };
        db.onclose = () => { this.databasePromise = null; };
        resolve(db);
      };
    });
    this.databasePromise = pending;
    try {
      return await pending;
    } catch (error) {
      if (this.databasePromise === pending) this.databasePromise = null;
      throw error;
    }
  }

  async read() {
    const db = await this.database();
    return transact(db, 'readonly', (store, complete, abort) => {
      const request = store.get(this.key);
      request.onsuccess = () => {
        try { complete(snapshots(request.result, true)); } catch (error) { abort(error); }
      };
    });
  }

  async save(project) {
    // Validate and copy before opening storage. The caller may keep editing while
    // IndexedDB waits for another transaction, without changing this snapshot.
    const copy = validateProject(project);
    const serialized = JSON.stringify(copy);
    const db = await this.database();
    return transact(db, 'readwrite', (store, complete, abort) => {
      const request = store.get(this.key);
      request.onsuccess = () => {
        try {
          const current = snapshots(request.result);
          if (current.latest && JSON.stringify(current.latest.project) === serialized) {
            complete(current.latest);
            return;
          }
          const lastValid = current.latest || current.previous;
          const latest = { project: copy, savedAt: new Date().toISOString() };
          const previous = lastValid && JSON.stringify(lastValid.project) !== serialized ? lastValid : null;
          store.put({ latest, previous }, this.key);
          complete(latest);
        } catch (error) {
          abort(error);
        }
      };
    });
  }

  /** Compare the last observed snapshot pair and rotate in one transaction.
   * Existing v1 records remain readable; callers must retain the returned pair.
   */
  async saveIfCurrent(project, expected) {
    const copy = validateProject(project);
    const serialized = JSON.stringify(copy);
    const baseline = JSON.stringify(expected);
    const db = await this.database();
    return transact(db, 'readwrite', (store, complete, abort) => {
      const request = store.get(this.key);
      request.onsuccess = () => {
        try {
          const current = snapshots(request.result, true);
          if (JSON.stringify(current) !== baseline) {
            throw new PersistenceError('Another page changed local recovery. Download your project before reloading.', 'conflict');
          }
          if (current.latest && JSON.stringify(current.latest.project) === serialized) {
            complete(current);
            return;
          }
          const lastValid = current.latest || current.previous;
          const latest = { project: copy, savedAt: new Date().toISOString() };
          const previous = lastValid && JSON.stringify(lastValid.project) !== serialized ? lastValid : null;
          const next = { latest, previous };
          store.put(next, this.key);
          complete(next);
        } catch (error) { abort(error); }
      };
    });
  }

  async clear() {
    const db = await this.database();
    return transact(db, 'readwrite', (store) => { store.delete(this.key); });
  }

  async close() {
    const pending = this.databasePromise;
    if (!pending) return;
    try { (await pending).close(); } finally {
      if (this.databasePromise === pending) this.databasePromise = null;
    }
  }
}

export function downloadProject(project) {
  const copy = validateProject(project);
  if (!globalThis.document || typeof globalThis.URL?.createObjectURL !== 'function') throw new Error('Project downloads require a browser window.');
  const filename = `${copy.name.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 80) || 'daewaeb-project'}.daewaeb.json`;
  const url = URL.createObjectURL(new Blob([JSON.stringify(copy, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  try {
    link.href = url;
    link.download = filename;
    link.hidden = true;
    (document.body || document.documentElement).append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return filename;
}

export async function readProjectFile(file) {
  if (!file || typeof file.text !== 'function' || typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size < 0) throw new TypeError('Select a project file to open.');
  if (file.size > PROJECT_LIMITS.maxJsonBytes) throw new Error('Project files must be 512 KiB or smaller.');
  let contents;
  try { contents = await file.text(); } catch (cause) { throw new Error('The project file could not be read.', { cause }); }
  if (typeof contents !== 'string' || new TextEncoder().encode(contents).byteLength > PROJECT_LIMITS.maxJsonBytes) throw new Error('Project files must be 512 KiB or smaller.');
  let parsed;
  try { parsed = JSON.parse(contents.replace(/^\uFEFF/u, '')); } catch (cause) { throw new Error('The selected file is not valid project JSON.', { cause }); }
  return validateProject(parsed);
}
