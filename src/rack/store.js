// Rack store: durable, conflict-safe persistence of the rack state plus the portable ".daewaeb-rack" file.
// IndexedDB record per session (latest + previous generation, token compare-and-swap, labelled backup slots),
// debounced latest-wins saves, Web Locks write ownership, legacy Effects-layout migration, strict import/export.
// Never silently drops data: unreadable or foreign records are moved into a labelled backup in the same
// transaction that replaces them, and every failure surfaces as a warning object plus an event. MIT licence.
import { validateRack, parseRack, migrateRack, createDefaultRack, RackError, RACK_LIMITS } from './core/rack-state.js';
import { isPlainObject, strictKeys, cloneData } from './core/patch-graph.js';
import { PersistenceError } from '../core/persistence.js';
import { safeSession } from '../core/session.js';

export { RackError };

// ---------------------------------------------------------------- constants

/** IndexedDB database holding rack records (separate from project/media recovery databases). */
export const RACK_STORE_DB = 'daewaeb-rack';
/** Object store inside {@link RACK_STORE_DB}; out-of-line keys `rack:<session>` and `rack:<session>:backup:<n>`. */
export const RACK_STORE_OBJECT_STORE = 'racks';
/** `format` marker of the persisted session record. */
export const RACK_RECORD_FORMAT = 'daewaeb.rack-store';
/** `format` marker of a labelled backup slot record. */
export const RACK_BACKUP_FORMAT = 'daewaeb.rack-backup';
/** Number of labelled backup slots per session. */
export const MAX_BACKUPS = 3;
/** Largest backup text kept per slot (UTF-16 units); a longer foreign blob is kept truncated and flagged. */
export const MAX_BACKUP_CHARS = 1024 * 1024;
/** localStorage key of the legacy Effects page layout (src/effects.js). Read, never modified or deleted. */
export const LEGACY_EFFECTS_KEY = 'daewaeb:effects-layout:v1';
/** Magic string of a portable rack file. */
export const RACK_FILE_MAGIC = 'DAEWAEB-RACK';
/** Portable rack file format version. */
export const RACK_FILE_VERSION = 1;
/** Portable rack file extension. */
export const RACK_FILE_EXTENSION = '.daewaeb-rack';
/** Hard cap for a portable rack file (bytes). */
export const RACK_FILE_MAX_BYTES = 256 * 1024;

const MAX_LEGACY_CHARS = 64 * 1024;
const MAX_WARNINGS = 32;
const MAX_REVISION = 2 ** 31 - 1;
const TOKEN = /^[0-9a-f]{32}$/;
const REASONS = Object.freeze(['corrupt', 'oversize', 'foreign', 'future-version', 'invalid', 'pre-import']);
const BACKUP_OPTIONS = Object.freeze(['pre-import']);
const RECORD_KEYS = ['format', 'version', 'token', 'revision', 'latest', 'previous'];
const BACKUP_KEYS = ['format', 'version', 'label', 'reason', 'source', 'savedAt', 'kind', 'truncated', 'length', 'text'];
const SOURCES = ['record', 'latest', 'previous'];
const KINDS = ['text', 'json', 'unknown'];

// ---------------------------------------------------------------- errors and warnings

/** Storage-level failure (blocked, quota, conflict, read-only ...). `code` is a stable slug. */
export class RackStoreError extends PersistenceError {
  /**
   * @param {string} message user-readable detail
   * @param {string} [code] 'storage-failed' | 'storage-unavailable' | 'storage-blocked' | 'storage-denied' |
   *   'quota-exceeded' | 'conflict' | 'not-loaded' | 'read-only' | 'dirty' | 'closed' | 'invalid-database'
   * @param {unknown} [cause]
   */
  constructor(message, code = 'storage-failed', cause) {
    super(message, code, cause);
    this.name = 'RackStoreError';
  }
}

/**
 * Map any thrown value to a RackStoreError (idempotent).
 * @param {unknown} error
 * @returns {RackStoreError}
 */
export function toStoreError(error) {
  if (error instanceof RackStoreError) return error;
  if (error?.name === 'QuotaExceededError') return new RackStoreError('Local storage is full. Export the rack file to keep your changes.', 'quota-exceeded', error);
  if (error?.name === 'SecurityError' || error?.name === 'NotAllowedError') return new RackStoreError('The browser denied access to local rack storage. Export the rack file to keep your changes.', 'storage-denied', error);
  return new RackStoreError('Local rack storage failed. Export the rack file to keep your changes.', 'storage-failed', error);
}

/**
 * Build a frozen warning object.
 * @param {string} code stable slug
 * @param {'info'|'warning'|'error'} severity
 * @param {string} message user-readable
 * @param {object} [detail] extra plain data
 * @returns {Readonly<{code:string,severity:string,message:string,detail?:object}>}
 */
export function makeWarning(code, severity, message, detail) {
  return Object.freeze({ code, severity, message, ...(detail ? { detail: Object.freeze({ ...detail }) } : {}) });
}

// ---------------------------------------------------------------- small pure helpers

const byteLength = text => new TextEncoder().encode(text).length;
const isoOk = value => typeof value === 'string' && value.length <= 35 && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const stamp = iso => iso.replace(/[-:.]/g, '');
const primaryKey = session => `rack:${session}`;
const backupKey = (session, slot) => `rack:${session}:backup:${slot}`;
const exactKeys = (value, keys) => isPlainObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function randomToken() {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
}

/** FNV-1a over the JSON text: identifies an unreadable blob so compare-and-swap can pin it. */
function fingerprint(value) {
  let text;
  try { text = JSON.stringify(value); } catch { text = undefined; }
  if (typeof text !== 'string') return 'unhashable';
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `${hash.toString(16)}:${text.length}`;
}

function reasonOf(error) {
  if (!(error instanceof RackError)) return 'invalid';
  if (error.code === 'too-large' || error.code === 'too-deep') return 'oversize';
  if (error.code === 'unsupported-version') return 'future-version';
  if (error.code === 'parse') return 'corrupt';
  return 'invalid';
}

function readEntry(entry) {
  if (!exactKeys(entry, ['json', 'savedAt']) || typeof entry.json !== 'string' || !isoOk(entry.savedAt)) return { ok: false, reason: 'corrupt' };
  try {
    return { ok: true, rack: parseRack(entry.json), json: entry.json, savedAt: entry.savedAt };
  } catch (error) {
    return { ok: false, reason: reasonOf(error) };
  }
}

/**
 * Classify a raw stored value. Pure; never throws. States: `absent` (nothing stored), `ok` (valid latest),
 * `recovered` (latest unreadable, previous valid) and `invalid` (nothing usable: corrupt, oversize, foreign
 * or from a newer build). `bad` lists the unreadable parts that must be backed up before they are replaced.
 * @param {unknown} raw value read from the object store
 * @returns {{state:'absent'|'ok'|'recovered'|'invalid', token?:string, revision?:number, latest?:object|null,
 *   previous?:object|null, reason?:string, bad:Array<{source:string,reason:string,value:unknown}>}}
 */
export function inspectRecord(raw) {
  if (raw === undefined) return { state: 'absent', bad: [] };
  const invalid = reason => ({ state: 'invalid', reason, bad: [{ source: 'record', reason, value: raw }] });
  if (!isPlainObject(raw) || raw.format !== RACK_RECORD_FORMAT) return invalid('foreign');
  if (typeof raw.version === 'number' && raw.version > 1) return invalid('future-version');
  if (!exactKeys(raw, RECORD_KEYS) || raw.version !== 1 || typeof raw.token !== 'string' || !TOKEN.test(raw.token) ||
      !Number.isInteger(raw.revision) || raw.revision < 1 || raw.revision > MAX_REVISION) return invalid('corrupt');
  const latest = readEntry(raw.latest);
  const previous = raw.previous === null ? null : readEntry(raw.previous);
  const bad = [];
  if (previous && !previous.ok) bad.push({ source: 'previous', reason: previous.reason, value: raw.previous });
  const keptPrevious = previous && previous.ok ? previous : null;
  if (latest.ok) return { state: 'ok', token: raw.token, revision: raw.revision, latest, previous: keptPrevious, bad };
  if (keptPrevious) {
    return { state: 'recovered', token: raw.token, revision: raw.revision, latest: null, previous: keptPrevious, bad: [{ source: 'latest', reason: latest.reason, value: raw.latest }, ...bad] };
  }
  return invalid(latest.reason);
}

const baseOf = observed => observed.state === 'absent' ? { kind: 'absent' }
  : observed.state === 'invalid' ? { kind: 'invalid', print: fingerprint(observed.bad[0].value) }
    : { kind: 'record', token: observed.token };
const sameBase = (a, b) => a.kind === b.kind && a.token === b.token && a.print === b.print;

/**
 * Turn an arbitrary unreadable value into bounded backup text. Strings are kept verbatim (truncated and
 * flagged beyond {@link MAX_BACKUP_CHARS}); other values are kept as JSON; unserialisable values are flagged.
 * @param {unknown} value
 * @returns {{kind:'text'|'json'|'unknown', text:string, truncated:boolean, length:number}}
 */
export function backupText(value) {
  let kind = 'text';
  let text = value;
  if (typeof value !== 'string') {
    kind = 'json';
    try { text = JSON.stringify(value); } catch { text = undefined; }
    if (typeof text !== 'string') return { kind: 'unknown', text: '', truncated: true, length: 0 };
  }
  return { kind, text: text.slice(0, MAX_BACKUP_CHARS), truncated: text.length > MAX_BACKUP_CHARS, length: text.length };
}

function backupMeta(slot, raw) {
  if (!exactKeys(raw, BACKUP_KEYS) || raw.format !== RACK_BACKUP_FORMAT || raw.version !== 1 || typeof raw.label !== 'string' ||
      raw.label.length > 96 || !REASONS.includes(raw.reason) || !SOURCES.includes(raw.source) || !isoOk(raw.savedAt) ||
      !KINDS.includes(raw.kind) || typeof raw.truncated !== 'boolean' || !Number.isSafeInteger(raw.length) || typeof raw.text !== 'string') return null;
  return Object.freeze({ slot, label: raw.label, reason: raw.reason, source: raw.source, savedAt: raw.savedAt, kind: raw.kind, truncated: raw.truncated, length: raw.length });
}

const keepRank = reason => reason === 'pre-import' ? 1 : 2;

/**
 * Choose the backup slot for a new backup: an empty slot, else evict the lowest-ranked oldest entry
 * (a `pre-import` convenience backup never evicts a corruption backup). Pure.
 * @param {Array<object|null>} slots current slot metadata (null = empty), length {@link MAX_BACKUPS}
 * @param {string} reason reason of the backup to place
 * @returns {{slot:number, evicted:object|null}|null} null when nothing may be evicted
 */
export function pickBackupSlot(slots, reason) {
  const empty = slots.findIndex(meta => !meta);
  if (empty >= 0) return { slot: empty, evicted: null };
  const rank = keepRank(reason);
  const victims = slots.filter(meta => keepRank(meta.reason) <= rank).sort((a, b) => keepRank(a.reason) - keepRank(b.reason) || a.savedAt.localeCompare(b.savedAt) || a.slot - b.slot);
  return victims.length ? { slot: victims[0].slot, evicted: victims[0] } : null;
}

// ---------------------------------------------------------------- portable rack file

function guardRack(action) {
  try { return action(); } catch (error) {
    if (error instanceof RackError) throw error;
    throw new RackError('internal', 'The rack file could not be processed.');
  }
}

/**
 * Encode a rack as a portable `.daewaeb-rack` file (minified JSON, versioned, magic string).
 * @param {object} rack rack state (re-validated)
 * @param {{now?:()=>number}} [options] clock seam
 * @returns {string} text of at most {@link RACK_FILE_MAX_BYTES} bytes
 * @throws {RackError} invalid state, or a file that would exceed the cap
 */
export function encodeRackFile(rack, { now = Date.now } = {}) {
  return guardRack(() => {
    const state = validateRack(rack);
    const text = JSON.stringify({ magic: RACK_FILE_MAGIC, version: RACK_FILE_VERSION, exportedAt: new Date(now()).toISOString(), rack: state });
    if (byteLength(text) > RACK_FILE_MAX_BYTES) throw new RackError('too-large', 'The rack is too large to export (limit 256 KiB).');
    return text;
  });
}

function bytesOf(input) {
  if (typeof input === 'string') {
    if (input.length > RACK_FILE_MAX_BYTES) throw new RackError('too-large', 'Rack files must be 256 KiB or smaller.');
    const bytes = new TextEncoder().encode(input);
    if (bytes.byteLength > RACK_FILE_MAX_BYTES) throw new RackError('too-large', 'Rack files must be 256 KiB or smaller.');
    return bytes;
  }
  if (input instanceof ArrayBuffer) input = new Uint8Array(input);
  else if (ArrayBuffer.isView(input)) input = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  else throw new RackError('invalid-shape', 'A rack file must be text or bytes.');
  if (input.byteLength > RACK_FILE_MAX_BYTES) throw new RackError('too-large', 'Rack files must be 256 KiB or smaller.');
  return input;
}

/**
 * Strictly decode a portable rack file. Accepts a v1 `.daewaeb-rack` envelope, the bare rack state that earlier
 * builds offered as a backup download, and (migration) a legacy Effects preset (`format: "daewaeb.effects"`).
 * Never mutates its input; throws only RackError.
 * @param {string|ArrayBuffer|ArrayBufferView} input file contents
 * @returns {{rack:object, exportedAt:string|null, migrated:boolean}} validated deep-frozen rack
 * @throws {RackError} codes: too-large, invalid-shape, encoding, parse, bad-magic, unsupported-version, ...
 */
export function decodeRackFile(input) {
  return guardRack(() => {
    const bytes = bytesOf(input);
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw new RackError('encoding', 'The rack file is not valid UTF-8 text.'); }
    let parsed;
    try { parsed = JSON.parse(text.replace(/^﻿/u, '')); } catch { throw new RackError('parse', 'The rack file is not valid JSON.'); }
    const value = cloneData(parsed);
    if (isPlainObject(value) && value.format === 'daewaeb.effects') return { rack: migrateRack(value), exportedAt: null, migrated: true };
    if (isPlainObject(value) && !Object.hasOwn(value, 'magic') && Array.isArray(value.cabinets)) return { rack: migrateRack(value), exportedAt: null, migrated: false };
    strictKeys(value, ['magic', 'version', 'rack'], ['exportedAt'], 'rack file');
    if (value.magic !== RACK_FILE_MAGIC) throw new RackError('bad-magic', 'This is not a dæwæb rack file.');
    if (typeof value.version !== 'number') throw new RackError('invalid-shape', 'Rack file version must be a number.');
    if (value.version > RACK_FILE_VERSION) throw new RackError('unsupported-version', `Rack file version ${value.version} is newer than this build.`);
    if (value.version !== RACK_FILE_VERSION) throw new RackError('unsupported-version', 'Unsupported rack file version.');
    if (value.exportedAt !== undefined && !isoOk(value.exportedAt)) throw new RackError('invalid-value', 'exportedAt must be an ISO timestamp.');
    return { rack: validateRack(value.rack), exportedAt: value.exportedAt ?? null, migrated: false };
  });
}

/**
 * Read and decode a File/Blob chosen by the user. The size is checked before any bytes are read.
 * @param {{size:number, arrayBuffer:()=>Promise<ArrayBuffer>}} file
 * @returns {Promise<{rack:object, exportedAt:string|null, migrated:boolean}>}
 * @throws {RackError}
 */
export async function readRackFile(file) {
  let bytes;
  try {
    if (!file || typeof file.arrayBuffer !== 'function' || !Number.isSafeInteger(file.size) || file.size < 2) throw new RackError('invalid-shape', 'Select a rack file to open.');
    if (file.size > RACK_FILE_MAX_BYTES) throw new RackError('too-large', 'Rack files must be 256 KiB or smaller.');
    const size = file.size;
    bytes = await file.arrayBuffer();
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== size) throw new RackError('read-failed', 'The rack file could not be read completely.');
  } catch (error) {
    throw error instanceof RackError ? error : new RackError('read-failed', 'The rack file could not be read.');
  }
  return decodeRackFile(bytes);
}

/**
 * Suggested file name for an exported rack.
 * @param {Date} [date]
 * @returns {string} e.g. `daewaeb-rack-20261216.daewaeb-rack`
 */
export function rackFileName(date = new Date()) {
  return `daewaeb-rack-${date.toISOString().slice(0, 10).replace(/-/g, '')}${RACK_FILE_EXTENSION}`;
}

/**
 * The file a backup slot is downloaded as: an importable rack file, or the stored text as it is when it holds no
 * readable rack (or one too large for the file envelope).
 * @param {number} slot
 * @param {string} text backup text
 * @param {{now?:()=>number}} [options] clock seam
 * @returns {{filename:string, text:string, type:string}}
 */
export function rackBackupDownload(slot, text, options = {}) {
  const name = `daewaeb-rack-backup-${slot + 1}`;
  try {
    return { filename: `${name}${RACK_FILE_EXTENSION}`, text: encodeRackFile(parseRack(text), options), type: 'application/json' };
  } catch {
    return { filename: `${name}.txt`, text, type: 'text/plain' };
  }
}

/**
 * Browser helper: offer the rack as a downloaded file.
 * @param {object} rack
 * @param {{document?:Document, URL?:typeof URL, Blob?:typeof Blob, now?:()=>number}} [env] DOM seam
 * @returns {string} file name
 * @throws {RackError} invalid state; {Error} outside a browser
 */
export function downloadRackFile(rack, env = {}) {
  const text = encodeRackFile(rack, { now: env.now });
  const doc = env.document ?? globalThis.document;
  const urls = env.URL ?? globalThis.URL;
  const BlobCtor = env.Blob ?? globalThis.Blob;
  if (!doc || typeof urls?.createObjectURL !== 'function' || typeof BlobCtor !== 'function') throw new Error('Rack downloads require a browser window.');
  const filename = rackFileName(new Date((env.now ?? Date.now)()));
  const url = urls.createObjectURL(new BlobCtor([text], { type: 'application/json' }));
  const link = doc.createElement('a');
  try {
    link.href = url;
    link.download = filename;
    link.hidden = true;
    (doc.body || doc.documentElement).append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => urls.revokeObjectURL(url), 1000);
  }
  return filename;
}

// ---------------------------------------------------------------- storage backends
//
// Backend contract: `run(mode, work)` executes `work(kv)` inside ONE atomic transaction ('readonly' |
// 'readwrite') and resolves with its result. `kv.get(key)`, `kv.put(key, value)` and `kv.delete(key)` return
// promises. If `work` throws, nothing is written. Errors are RackStoreError. `close()` releases handles.

/** In-memory backend with IndexedDB semantics (structured clones, atomic readwrite, serialised). Test seam. */
export class MemoryBackend {
  #data = new Map();
  #chain = Promise.resolve();
  #failures = [];

  /**
   * Make the next `times` writes (put/delete) fail with `error` (e.g. a QuotaExceededError); the whole transaction aborts.
   * @param {Error} error
   * @param {number} [times]
   */
  failWrites(error, times = 1) { for (let i = 0; i < times; i++) this.#failures.push({ error }); }

  /** @returns {Map<string, unknown>} deep copy of everything stored (tests) */
  snapshot() { return structuredClone(this.#data); }

  /**
   * Store a raw value without any validation (tests: plant corrupt or foreign records).
   * @param {string} key
   * @param {unknown} value
   */
  plant(key, value) { this.#data.set(key, structuredClone(value)); }

  run(mode, work) {
    const next = this.#chain.then(async () => {
      const staged = new Map(this.#data);
      const kv = {
        get: async key => structuredClone(staged.get(key)),
        put: async (key, value) => {
          if (mode !== 'readwrite') throw new RackStoreError('Read-only transaction.', 'storage-failed');
          const failure = this.#failures.shift();
          if (failure) throw failure.error;
          staged.set(key, structuredClone(value));
        },
        delete: async key => {
          if (mode !== 'readwrite') throw new RackStoreError('Read-only transaction.', 'storage-failed');
          const failure = this.#failures.shift();
          if (failure) throw failure.error;
          staged.delete(key);
        }
      };
      let result;
      try { result = await work(kv); } catch (error) { throw toStoreError(error); }
      if (mode === 'readwrite') this.#data = staged;
      return result;
    });
    this.#chain = next.catch(() => {});
    return next;
  }

  async close() {}
}

/** IndexedDB backend following the open/blocked/versionchange handling of src/core/persistence.js. */
export class IdbBackend {
  #factory;
  #name;
  #pending = null;

  /**
   * @param {{indexedDB?:IDBFactory, name?:string}} [options] `indexedDB` is the injection seam (default: global)
   */
  constructor({ indexedDB, name = RACK_STORE_DB } = {}) {
    this.#factory = indexedDB;
    this.#name = name;
  }

  async #database() {
    if (this.#pending) return this.#pending;
    const pending = new Promise((resolve, reject) => {
      let settled = false;
      const fail = error => { if (!settled) { settled = true; reject(toStoreError(error)); } };
      let request;
      try {
        const factory = this.#factory ?? globalThis.indexedDB;
        if (!factory) throw new RackStoreError('Local rack storage is unavailable in this browser. Export the rack file to keep your work.', 'storage-unavailable');
        request = factory.open(this.#name, 1);
      } catch (error) { fail(error); return; }
      request.onblocked = () => fail(new RackStoreError('Local rack storage is blocked by another open dæwæb page. Close older pages and retry.', 'storage-blocked'));
      request.onerror = () => fail(request.error);
      request.onupgradeneeded = () => {
        if (settled) { request.transaction?.abort(); return; }
        try {
          if (!request.result.objectStoreNames.contains(RACK_STORE_OBJECT_STORE)) request.result.createObjectStore(RACK_STORE_OBJECT_STORE);
        } catch (error) { fail(error); request.transaction?.abort(); }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) { db.close(); return; }
        if (!db.objectStoreNames.contains(RACK_STORE_OBJECT_STORE)) {
          db.close();
          fail(new RackStoreError('The local rack database is incomplete. Export your rack before resetting browser storage.', 'invalid-database'));
          return;
        }
        settled = true;
        db.onversionchange = () => { db.close(); if (this.#pending === pending) this.#pending = null; };
        db.onclose = () => { if (this.#pending === pending) this.#pending = null; };
        resolve(db);
      };
    });
    this.#pending = pending;
    try { return await pending; } catch (error) {
      if (this.#pending === pending) this.#pending = null;
      throw error;
    }
  }

  async run(mode, work) {
    const db = await this.#database();
    return new Promise((resolve, reject) => {
      let tx;
      let result;
      let failure;
      try { tx = db.transaction(RACK_STORE_OBJECT_STORE, mode); } catch (error) { reject(toStoreError(error)); return; }
      tx.oncomplete = () => resolve(result);
      tx.onerror = event => { failure ||= event.target?.error || tx.error; };
      tx.onabort = () => reject(toStoreError(failure || tx.error));
      const store = tx.objectStore(RACK_STORE_OBJECT_STORE);
      const request = req => new Promise((ok, no) => { req.onsuccess = () => ok(req.result); req.onerror = () => no(req.error); });
      const kv = {
        get: key => request(store.get(key)),
        put: (key, value) => request(store.put(value, key)),
        delete: key => request(store.delete(key))
      };
      Promise.resolve().then(() => work(kv)).then(value => { result = value; }, error => {
        failure ||= error;
        try { tx.abort(); } catch { reject(toStoreError(error)); }
      });
    });
  }

  async close() {
    const pending = this.#pending;
    if (!pending) return;
    try { (await pending).close(); } finally { if (this.#pending === pending) this.#pending = null; }
  }
}

// ---------------------------------------------------------------- the store

/**
 * @typedef {object} RackStoreWarning
 * @property {string} code stable slug (recovered-previous, corrupt-fallback, legacy-migrated, legacy-invalid,
 *   legacy-unreadable, storage-unavailable, save-failed, backup-created, backup-evicted, backup-skipped, no-web-locks ...)
 * @property {'info'|'warning'|'error'} severity
 * @property {string} message user-readable
 * @property {object} [detail]
 */

/**
 * @typedef {object} RackLoadResult
 * @property {object} rack validated deep-frozen rack (default template when nothing usable is stored)
 * @property {'saved'|'previous'|'legacy-effects'|'default'} source where the rack came from
 * @property {boolean} needsSave true when the shown rack is not yet what is on disk (migration, recovery, default after corruption)
 * @property {string|null} token compare-and-swap token of the record read (null when none)
 * @property {number} revision record revision (0 when none)
 * @property {string|null} savedAt ISO time of the loaded generation
 * @property {{available:boolean, code?:string, writer:boolean}} persistence available=false when storage failed
 * @property {RackStoreWarning[]} warnings
 * @property {object[]} backups labelled backup slot metadata
 */

/**
 * Durable rack state for one session. Reads never write. All writes are compare-and-swap against what
 * {@link RackStore#load} reviewed, serialised, latest-wins, and require write ownership
 * ({@link RackStore#acquireWriter}). Emits `status` and `warning` CustomEvents.
 */
export class RackStore extends EventTarget {
  #session;
  #key;
  #backend;
  #legacy;
  #locks;
  #timers;
  #clock;
  #debounceMs;
  #maxWaitMs;
  #token;
  #loaded = false;
  #base = null;
  #revision = 0;
  #committed = null;
  #pending = null;
  #writing = null; // the last state taken from #pending to be written
  #waiters = [];
  #timer = null;
  #firstAt = 0;
  #running = null;
  #writer = false;
  #release = null;
  #acquiring = null;
  #abort = null;
  #lockEpoch = 0;
  #closed = false;
  #state = 'idle';
  #error = null;
  #warnings = [];

  /**
   * @param {object} [options]
   * @param {string} [options.session] session id (scoped through safeSession; default 'main')
   * @param {{run:Function, close:Function}} [options.backend] storage seam (default: IdbBackend on global indexedDB)
   * @param {{getItem:(key:string)=>string|null}} [options.legacyStorage] localStorage-like source of the legacy Effects layout
   * @param {{request:Function}|null} [options.locks] Web Locks seam (default navigator.locks; null = none)
   * @param {{set:Function, clear:Function}} [options.timers] timer seam (default setTimeout/clearTimeout)
   * @param {()=>number} [options.now] clock seam (ms)
   * @param {number} [options.debounceMs] quiet period before a save (default 400)
   * @param {number} [options.maxWaitMs] longest a pending save may be postponed (default 2000)
   * @param {()=>string} [options.newToken] CAS token factory seam (32 lowercase hex characters)
   */
  constructor(options = {}) {
    super();
    this.#session = safeSession(options.session ?? 'main');
    this.#key = primaryKey(this.#session);
    this.#backend = options.backend ?? new IdbBackend();
    this.#legacy = options.legacyStorage ?? null;
    this.#locks = options.locks === undefined ? globalThis.navigator?.locks ?? null : options.locks;
    this.#timers = options.timers ?? { set: (fn, ms) => setTimeout(fn, ms), clear: id => clearTimeout(id) };
    this.#clock = options.now ?? Date.now;
    this.#debounceMs = Number.isFinite(options.debounceMs) ? Math.max(0, options.debounceMs) : 400;
    this.#maxWaitMs = Number.isFinite(options.maxWaitMs) ? Math.max(this.#debounceMs, options.maxWaitMs) : 2000;
    this.#token = options.newToken ?? randomToken;
  }

  /** @returns {string} the effective (safe) session id */
  get session() { return this.#session; }

  /** @returns {object|null} newest known rack: unsaved pending state, else the last loaded/committed one */
  get current() { return this.#pending?.rack ?? this.#committed; }

  /** @returns {object|null} unsaved rack waiting for a successful write (export it if saving keeps failing) */
  get pending() { return this.#pending?.rack ?? null; }

  /** @returns {boolean} true when a write has not completed yet */
  get dirty() { return this.#pending !== null; }

  /** @returns {boolean} true when this store holds write ownership */
  get writer() { return this.#writer; }

  /** @returns {{state:string, dirty:boolean, writer:boolean, error:{code:string,message:string}|null, warnings:RackStoreWarning[]}} */
  get status() {
    return Object.freeze({ state: this.#state, dirty: this.dirty, writer: this.#writer, error: this.#error, warnings: Object.freeze([...this.#warnings]) });
  }

  #warn(code, severity, message, detail) {
    const warning = makeWarning(code, severity, message, detail);
    this.#warnings.push(warning);
    if (this.#warnings.length > MAX_WARNINGS) this.#warnings.shift();
    this.dispatchEvent(new CustomEvent('warning', { detail: warning }));
    return warning;
  }

  #setState(state, error = null) {
    this.#state = state;
    this.#error = error;
    this.dispatchEvent(new CustomEvent('status', { detail: this.status }));
  }

  #assertOpen() {
    if (this.#closed) throw new RackStoreError('The rack store is closed.', 'closed');
  }

  /**
   * Take write ownership of this session's rack through a Web Lock (`daewaeb:rack:<session>`). Without the
   * Web Locks API the compare-and-swap still prevents silent overwrites and a warning is recorded.
   * @param {{wait?:boolean}} [options] `wait`: queue behind the current holder; `releaseWriter` and `close` end the wait
   * @returns {Promise<boolean>} false when another page holds the lock, or the wait was ended
   */
  async acquireWriter({ wait = false } = {}) {
    this.#assertOpen();
    if (this.#writer) return true;
    if (!this.#locks || typeof this.#locks.request !== 'function') {
      this.#writer = true;
      this.#warn('no-web-locks', 'info', 'Web Locks are unavailable; saving is protected by compare-and-swap only.');
      this.#setState(this.#state);
      return true;
    }
    if (this.#acquiring) return this.#acquiring;
    const epoch = this.#lockEpoch;
    const given = () => this.#closed || epoch !== this.#lockEpoch;
    const abort = wait ? new AbortController() : null;
    this.#abort = abort;
    const request = new Promise((resolve, reject) => {
      this.#locks.request(`daewaeb:rack:${this.#session}`, wait ? { signal: abort.signal } : { ifAvailable: true }, async lock => {
        if (!lock || given()) { resolve(false); return; }
        await new Promise(release => { this.#release = release; resolve(true); });
      }).catch(error => (abort?.signal.aborted ? resolve(false) : reject(error)));
    }).then(acquired => {
      // Given up between the grant and here: releaseWriter has already freed the lock.
      if (given()) return false;
      this.#writer = acquired;
      this.#setState(this.#state);
      return acquired;
    }).finally(() => { if (this.#acquiring === request) this.#acquiring = null; });
    this.#acquiring = request;
    return request;
  }

  /** Give up write ownership, or the wait for it (pending changes stay in memory; export them if needed). */
  releaseWriter() {
    this.#lockEpoch++;
    this.#acquiring = null;
    this.#abort?.abort();
    this.#abort = null;
    this.#writer = false;
    const release = this.#release;
    this.#release = null;
    release?.();
    this.#setState(this.#state);
  }

  #readLegacy(warnings) {
    if (!this.#legacy) return null;
    let text;
    try { text = this.#legacy.getItem(LEGACY_EFFECTS_KEY); } catch {
      warnings.push(this.#warn('legacy-unreadable', 'info', 'The old Effects layout could not be read, so it was not migrated.'));
      return null;
    }
    if (text === null || text === undefined) return null;
    try {
      if (typeof text !== 'string' || text.length > MAX_LEGACY_CHARS) throw new RackError('too-large', 'Legacy layout too large.');
      const rack = migrateRack(JSON.parse(text));
      warnings.push(this.#warn('legacy-migrated', 'info', 'Your saved Effects layout was migrated into the rack. The original stays untouched in this browser.'));
      return rack;
    } catch {
      warnings.push(this.#warn('legacy-invalid', 'warning', 'The old Effects layout is invalid and was not migrated. It stays untouched in this browser.'));
      return null;
    }
  }

  /**
   * Read the saved rack (read-only, safe for non-owners). Falls back, with explicit warnings, to the previous
   * generation, a migrated legacy Effects layout, or the default template. Storage failures do not throw:
   * they return the in-memory fallback with `persistence.available === false`, and saving stays refused
   * until a later load succeeds (so unreviewed data is never overwritten).
   * @param {{discardPending?:boolean}} [options] set discardPending to drop unsaved changes
   * @returns {Promise<RackLoadResult>}
   * @throws {RackStoreError} code 'dirty' when unsaved changes exist and discardPending is not set; 'closed'
   */
  async load({ discardPending = false } = {}) {
    this.#assertOpen();
    if (this.#pending && !discardPending) throw new RackStoreError('Unsaved rack changes would be lost. Save or export them first.', 'dirty');
    if (discardPending) this.#dropPending(new RackStoreError('The rack was reloaded; pending changes were discarded.', 'dirty'));
    const warnings = [];
    let read;
    try {
      read = await this.#backend.run('readonly', async kv => {
        const raw = await kv.get(this.#key);
        const slots = [];
        for (let slot = 0; slot < MAX_BACKUPS; slot++) slots.push(backupMeta(slot, await kv.get(backupKey(this.#session, slot))));
        return { raw, slots };
      });
    } catch (error) {
      const failure = toStoreError(error);
      this.#loaded = false;
      this.#base = null;
      const text = `${failure.message} Rack changes stay in this page only; nothing can be saved until storage works.`;
      // Trying again without success is not news.
      const known = this.#state === 'error' && this.#error?.code === failure.code && this.#warnings.findLast(item => item.message === text);
      warnings.push(known || this.#warn('storage-unavailable', 'error', text, { code: failure.code }));
      // The old layout stands in for a rack that was never read, not for one this page has already shown.
      const rack = (this.#committed ? null : this.#readLegacy(warnings)) ?? createDefaultRack();
      this.#committed = rack;
      this.#setState('error', { code: failure.code, message: failure.message });
      return Object.freeze({ rack, source: 'default', needsSave: false, token: null, revision: 0, savedAt: null, persistence: Object.freeze({ available: false, code: failure.code, writer: this.#writer }), warnings: Object.freeze(warnings), backups: Object.freeze([]) });
    }
    const observed = inspectRecord(read.raw);
    let rack;
    let source;
    let savedAt = null;
    let needsSave = false;
    if (observed.state === 'ok') {
      rack = observed.latest.rack; source = 'saved'; savedAt = observed.latest.savedAt;
      if (observed.bad.length) warnings.push(this.#warn('previous-corrupt', 'info', 'The older saved generation was unreadable; it will be kept as a labelled backup on the next save.'));
    } else if (observed.state === 'recovered') {
      rack = observed.previous.rack; source = 'previous'; savedAt = observed.previous.savedAt; needsSave = true;
      warnings.push(this.#warn('recovered-previous', 'warning', 'The latest saved rack was unreadable, so the previous generation is shown. The unreadable copy will be kept as a labelled backup on the next save.', { reason: observed.bad[0].reason }));
    } else if (observed.state === 'invalid') {
      rack = createDefaultRack(); source = 'default'; needsSave = true;
      warnings.push(this.#warn('corrupt-fallback', 'error', `The saved rack could not be used (${observed.reason}). The default rack is shown; the saved data will be kept as a labelled backup on the next save.`, { reason: observed.reason }));
    } else {
      const legacy = this.#readLegacy(warnings);
      rack = legacy ?? createDefaultRack();
      source = legacy ? 'legacy-effects' : 'default';
      needsSave = legacy !== null;
    }
    this.#base = baseOf(observed);
    this.#revision = observed.revision ?? 0;
    this.#loaded = true;
    this.#committed = rack;
    this.#setState(this.#writer ? 'ready' : 'readonly');
    return Object.freeze({
      rack, source, needsSave, token: observed.token ?? null, revision: this.#revision, savedAt,
      persistence: Object.freeze({ available: true, writer: this.#writer }), warnings: Object.freeze(warnings),
      backups: Object.freeze(read.slots.filter(Boolean))
    });
  }

  /**
   * Queue a save. The rack is validated and copied now; writes are debounced and latest-wins, never
   * overlapping. The promise settles when a commit containing this or a newer state finished (resolves) or the
   * attempt failed (rejects; the state stays pending in memory, see {@link RackStore#pending}).
   * @param {object} rack rack state (validated; never mutated)
   * @param {{immediate?:boolean, backup?:'pre-import', replaced?:{rack?:object, kept:boolean}[]}} [options] immediate skips the
   *   debounce; backup keeps the rack being replaced in a labelled backup slot. A caller whose replacements can be undone
   *   gives with each save, instead of backup, those that the rack contains (`replaced`): the first commit with one that
   *   is not yet `kept` makes the backup, of the `rack` that it replaced, and sets that
   * @returns {Promise<{token:string, revision:number, savedAt:string, unchanged:boolean, backups:object[], evicted:object[]}>}
   * @throws {RackError} invalid rack; {RackStoreError} 'not-loaded' | 'read-only' | 'conflict' | 'closed'
   */
  save(rack, options = {}) {
    try {
      this.#assertOpen();
      if (options.backup !== undefined && !BACKUP_OPTIONS.includes(options.backup)) throw new RackError('bad-command', 'Unknown backup label.');
      const state = validateRack(rack);
      if (!this.#loaded) throw new RackStoreError('Load the saved rack before saving, so existing data is never overwritten unreviewed.', 'not-loaded');
      if (!this.#writer) throw new RackStoreError('Another page owns this rack. This page is read-only; export the rack file to keep changes.', 'read-only');
      if (this.#state === 'conflict') throw new RackStoreError('Another page changed the saved rack. Reload before saving.', 'conflict');
      const carried = this.#pending?.replaced ?? this.#writing?.replaced ?? [];
      const replaced = options.replaced ?? (options.backup ? [...carried, { kept: false }] : carried);
      this.#pending = { rack: state, text: JSON.stringify(state), replaced };
    } catch (error) {
      return Promise.reject(error);
    }
    if (!this.#firstAt) this.#firstAt = this.#clock();
    if (this.#state !== 'saving') this.#setState('dirty');
    const settled = new Promise((resolve, reject) => { this.#waiters.push({ resolve, reject }); });
    // Fire-and-forget callers must not trigger unhandledrejection: failures are reported through status/events.
    settled.catch(() => {});
    if (options.immediate) this.flush().catch(() => {});
    else this.#schedule();
    return settled;
  }

  #schedule() {
    this.#clearTimer();
    const waited = this.#clock() - this.#firstAt;
    const delay = Math.max(0, Math.min(this.#debounceMs, this.#maxWaitMs - waited));
    this.#timer = this.#timers.set(() => { this.#timer = null; this.flush().catch(() => {}); }, delay);
  }

  #clearTimer() {
    if (this.#timer !== null) this.#timers.clear(this.#timer);
    this.#timer = null;
  }

  #dropPending(reason) {
    this.#clearTimer();
    this.#pending = null;
    this.#firstAt = 0;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(reason);
  }

  /**
   * Write any pending state now (also the explicit retry after a failed save).
   * @returns {Promise<void>}
   * @throws {RackStoreError} the failure of the last attempt (state stays pending)
   */
  async flush() {
    this.#clearTimer();
    for (;;) {
      if (!this.#running) {
        if (!this.#pending) return;
        this.#running = this.#drain().finally(() => { this.#running = this.#writing = null; });
      }
      const failure = await this.#running;
      if (failure) throw failure;
      if (!this.#pending) return;
    }
  }

  async #drain() {
    while (this.#pending) {
      const job = this.#writing = this.#pending;
      const batch = this.#waiters.splice(0);
      this.#pending = null;
      this.#firstAt = 0;
      this.#setState('saving');
      try {
        if (!this.#writer) throw new RackStoreError('Another page owns this rack. This page is read-only; export the rack file to keep changes.', 'read-only');
        const result = await this.#commit(job);
        for (const waiter of batch) waiter.resolve(result);
        this.#setState(this.#pending ? 'dirty' : 'ready');
      } catch (cause) {
        const failure = toStoreError(cause);
        this.#pending ??= job;
        for (const waiter of batch) waiter.reject(failure);
        this.#warn('save-failed', 'error', failure.message, { code: failure.code });
        this.#setState(failure.code === 'conflict' ? 'conflict' : 'error', { code: failure.code, message: failure.message });
        return failure;
      }
    }
    return null;
  }

  async #commit(job) {
    const savedAt = new Date(this.#clock()).toISOString();
    const base = this.#base;
    const outcome = await this.#backend.run('readwrite', async kv => {
      const observed = inspectRecord(await kv.get(this.#key));
      if (!sameBase(baseOf(observed), base)) throw new RackStoreError('Another page changed the saved rack. Reload before saving.', 'conflict');
      const stored = observed.latest ?? observed.previous;
      const replaced = new Set(stored ? job.replaced.filter(item => !item.kept).map(item => (item.rack ? JSON.stringify(item.rack) : stored.json)) : []);
      replaced.delete(job.text);
      if (observed.state === 'ok' && observed.latest.json === job.text && !observed.bad.length && !replaced.size) {
        return { token: observed.token, revision: observed.revision, savedAt: observed.latest.savedAt, unchanged: true, created: [], evicted: [], skipped: [] };
      }
      const wanted = observed.bad.map(item => ({ reason: item.reason, source: item.source, value: item.value }));
      for (const value of replaced) wanted.push({ reason: 'pre-import', source: observed.latest ? 'latest' : 'previous', value });
      const placed = wanted.length ? await this.#placeBackups(kv, wanted, savedAt) : { created: [], evicted: [], skipped: [] };
      const older = [observed.latest, observed.previous].find(item => item && item.json !== job.text);
      const record = {
        format: RACK_RECORD_FORMAT, version: 1, token: this.#token(), revision: (observed.revision ?? 0) + 1,
        latest: { json: job.text, savedAt },
        previous: older ? { json: older.json, savedAt: older.savedAt } : null
      };
      await kv.put(this.#key, record);
      return { token: record.token, revision: record.revision, savedAt, unchanged: false, ...placed };
    });
    this.#base = { kind: 'record', token: outcome.token };
    this.#revision = outcome.revision;
    this.#committed = job.rack;
    for (const item of job.replaced) item.kept = true;
    for (const meta of outcome.created) this.#warn('backup-created', 'warning', `Kept the replaced data as backup "${meta.label}" (slot ${meta.slot}).`, { slot: meta.slot, label: meta.label, reason: meta.reason });
    for (const meta of outcome.evicted) this.#warn('backup-evicted', 'warning', `Backup slots were full, so the oldest backup "${meta.label}" was replaced.`, { slot: meta.slot, label: meta.label });
    for (const item of outcome.skipped) this.#warn('backup-skipped', 'warning', `The ${item.reason} backup was skipped because all backup slots hold corruption backups. Delete one to make room.`, { reason: item.reason });
    return Object.freeze({ token: outcome.token, revision: outcome.revision, savedAt: outcome.savedAt, unchanged: outcome.unchanged, backups: Object.freeze(outcome.created), evicted: Object.freeze(outcome.evicted) });
  }

  async #placeBackups(kv, wanted, savedAt) {
    const slots = [];
    for (let slot = 0; slot < MAX_BACKUPS; slot++) slots.push(backupMeta(slot, await kv.get(backupKey(this.#session, slot))));
    const created = [];
    const evicted = [];
    const skipped = [];
    const puts = [];
    wanted.forEach((item, n) => {
      const choice = pickBackupSlot(slots, item.reason);
      if (!choice) { skipped.push({ reason: item.reason }); return; }
      const copy = backupText(item.value);
      const label = `${item.reason}-${stamp(savedAt)}${n ? `-${n + 1}` : ''}`;
      const record = { format: RACK_BACKUP_FORMAT, version: 1, label, reason: item.reason, source: item.source, savedAt, kind: copy.kind, truncated: copy.truncated, length: copy.length, text: copy.text };
      const meta = backupMeta(choice.slot, record);
      slots[choice.slot] = meta;
      if (choice.evicted) evicted.push(choice.evicted);
      created.push(meta);
      puts.push([backupKey(this.#session, choice.slot), record]);
    });
    for (const [key, record] of puts) await kv.put(key, record);
    return { created, evicted, skipped };
  }

  /**
   * List labelled backup slots (metadata only).
   * @returns {Promise<object[]>}
   */
  async listBackups() {
    this.#assertOpen();
    return this.#backend.run('readonly', async kv => {
      const slots = [];
      for (let slot = 0; slot < MAX_BACKUPS; slot++) slots.push(backupMeta(slot, await kv.get(backupKey(this.#session, slot))));
      return slots.filter(Boolean);
    });
  }

  /**
   * Read one backup's raw text (e.g. to offer it as a download).
   * @param {number} slot 0..MAX_BACKUPS-1
   * @returns {Promise<{meta:object, text:string}|null>}
   */
  async readBackup(slot) {
    this.#assertOpen();
    if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_BACKUPS) throw new RangeError('Backup slot out of range.');
    return this.#backend.run('readonly', async kv => {
      const raw = await kv.get(backupKey(this.#session, slot));
      const meta = backupMeta(slot, raw);
      return meta ? { meta, text: raw.text } : null;
    });
  }

  /**
   * Delete one backup slot (explicit user action; requires write ownership).
   * @param {number} slot
   * @returns {Promise<boolean>} true when a backup was removed
   */
  async deleteBackup(slot) {
    this.#assertOpen();
    if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_BACKUPS) throw new RangeError('Backup slot out of range.');
    if (!this.#writer) throw new RackStoreError('Another page owns this rack; backups can only be deleted by the owner.', 'read-only');
    return this.#backend.run('readwrite', async kv => {
      const key = backupKey(this.#session, slot);
      const had = backupMeta(slot, await kv.get(key)) !== null;
      if (had) await kv.delete(key);
      return had;
    });
  }

  /**
   * Import a rack file the user chose: strict decode, then (when `save` is true) an immediate save that keeps
   * the replaced rack in a `pre-import` backup. Nothing changes when decoding fails.
   * @param {{size:number, arrayBuffer:()=>Promise<ArrayBuffer>}} file
   * @param {{save?:boolean}} [options] save defaults to true
   * @returns {Promise<{rack:object, migrated:boolean, commit:object|null}>}
   * @throws {RackError} hostile or invalid file; {RackStoreError} when saving fails (the rack is still returned via `pending`)
   */
  async importFile(file, { save = true } = {}) {
    const { rack, migrated } = await readRackFile(file);
    if (save) await this.flush(); // the backup is a copy of what is stored
    const commit = save ? await this.save(rack, { immediate: true, backup: 'pre-import' }) : null;
    return { rack, migrated, commit };
  }

  /**
   * Encode the current (or given) rack as portable file text.
   * @param {object} [rack] defaults to {@link RackStore#current}
   * @returns {string}
   */
  exportFile(rack = this.current) {
    if (!rack) throw new RackError('invalid-shape', 'There is no rack to export yet.');
    return encodeRackFile(rack, { now: this.#clock });
  }

  /**
   * Flush pending changes (best effort), release write ownership and close storage handles.
   * @param {{flush?:boolean}} [options] flush defaults to true
   * @returns {Promise<void>} rejects with the flush failure after everything was released
   */
  async close({ flush = true } = {}) {
    if (this.#closed) return;
    let failure = null;
    // Also a write that is under way has to end before another page may read the rack.
    if (flush && (this.#pending || this.#running) && this.#writer) { try { await this.flush(); } catch (error) { failure = error; } }
    this.#closed = true;
    this.#dropPending(new RackStoreError('The rack store is closed.', 'closed'));
    this.releaseWriter();
    await this.#backend.close();
    if (failure) throw failure;
  }
}

export { RACK_LIMITS };
