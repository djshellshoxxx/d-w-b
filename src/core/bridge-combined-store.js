// Atomic project + media recovery foundation. Not a live Bridge controller.
import { addBundleMedia, decodeBridgeBundle, encodeBridgeBundle, removeBundleMedia, BRIDGE_BUNDLE_LIMITS } from './bridge-bundle.js';
import { inspectMediaMix, sameBytes } from './media-mix.js';
import { SnapshotRecoveryStore, MediaRecoveryError, isToken, newToken } from './snapshot-recovery.js';

export const BRIDGE_COMBINED_DB = 'daewaeb-bridge-combined';
export const BRIDGE_COMBINED_STORE = 'snapshots';

function validateSession(session) {
  if (typeof session !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(session))
    throw new TypeError('Invalid combined Bridge session scope.');
  return session;
}

const exact = (value, keys) => value && typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
  Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const d = Object.getOwnPropertyDescriptor(value, key);
    return d && d.enumerable && Object.hasOwn(d, 'value');
  });

export function createCombinedSnapshot(session, bytes) {
  validateSession(session);
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > BRIDGE_BUNDLE_LIMITS.maxBundleBytes)
    throw new TypeError('Invalid combined Bridge package.');
  const copy = bytes.slice(0);
  decodeBridgeBundle(copy, { audio: false });
  return { version: 1, session, bytes: copy };
}

// A stored snapshot has one of two forms:
//   version 1: {version, session, bytes}, bytes being the whole bundle. Written for a project without a mix, and
//              read with a mix inside, because older versions of this page stored it that way.
//   version 2: {version, session, bytes, media}, bytes being the bundle without its mix and media the id of that mix.
// A mix is stored once under a key of its own in the same object store, so every change to it commits or aborts with
// its record, and saving a project edit neither reads nor rewrites the audio. Its id is random and its bytes are never
// replaced. A page that only knows version 1 finds no valid snapshot here and refuses to write.
const separated = snapshot => snapshot?.version === 2 && isToken(snapshot.media);
const mediaIds = record => new Set([record?.latest, record?.previous].filter(separated).map(snapshot => snapshot.media));
const readMix = bytes => {
  try { return { bytes, mix: inspectMediaMix(bytes) }; } catch { return null; }
};

function decodeSnapshot(stored, session, mixes) {
  if (stored?.session !== session) return null;
  try {
    if (stored.version === 1 && exact(stored, ['version', 'session', 'bytes']))
      return { stored, snapshot: stored, bundle: decodeBridgeBundle(stored.bytes, { audio: false }) };
    if (!separated(stored) || !exact(stored, ['version', 'session', 'bytes', 'media'])) return null;
    const { project, mediaBytes } = decodeBridgeBundle(stored.bytes), media = mixes.get(stored.media);
    if (mediaBytes !== null || !media) return null;
    return {
      stored, bundle: { project, mediaBytes: media.bytes, mix: media.mix },
      // Whoever takes the snapshot out of the store gets the complete bundle, whatever form it is stored in.
      get snapshot() { return { version: 1, session, bytes: addBundleMedia(stored.bytes, media.bytes) }; },
    };
  } catch { return null; }
}

export function inspectCombinedRecord(record, session, mixes = new Map()) {
  validateSession(session);
  if (record === undefined)
    return { token: null, snapshot: null, bundle: null, recoveredPrevious: false };
  if (!exact(record, ['token', 'latest', 'previous']) || !isToken(record.token))
    throw new MediaRecoveryError('Invalid combined Bridge recovery record.', 'invalid-record');
  const latest = decodeSnapshot(record.latest, session, mixes);
  const previous = decodeSnapshot(record.previous, session, mixes);
  const valid = latest ?? previous;
  if (!valid) throw new MediaRecoveryError('No valid combined Bridge snapshot. Open a portable project backup.', 'invalid-record');
  return { token: record.token, snapshot: valid.stored, bundle: valid.bundle, latest, previous, recoveredPrevious: !latest };
}

// The entire bundle, including explicit no-media state, rotates under one CAS
// transaction. Session (not project ID) is the scope so replacement is atomic.
// Callers must hold the session lock and explicitly handle fallback; never
// merge these snapshots with the independent legacy project/media stores.
export class BridgeCombinedStore extends SnapshotRecoveryStore {
  // Mixes of the stored record by id, each {bytes, mix}. The bytes are also what `read` and `keep` hand out as
  // review copies: callers must not write to them.
  #held = new Map();
  #known = new WeakMap(); // media key (see BridgeStateHistory.captureMedia) -> id
  #prepared = new WeakMap(); // version 2 snapshot made here -> its mix

  constructor(session, { projectOnly = false, requireValidLatest = false } = {}) {
    // A session never contains '/', so these keys cannot meet the key of a record.
    const mediaKey = id => session + '/' + id;
    super({
      dbName: BRIDGE_COMBINED_DB,
      storeName: BRIDGE_COMBINED_STORE,
      load: (record, store, mode, next) => {
        const ids = mediaIds(record), mixes = new Map();
        for (const id of this.#held.keys()) if (!ids.has(id)) this.#held.delete(id);
        let waiting = ids.size;
        if (!waiting) next(mixes);
        for (const id of ids) {
          const held = this.#held.get(id), trusted = held && mode === 'readwrite';
          // A save only has to know that a mix this page has read or written is still there. A read reads it again.
          const request = trusted ? store.getKey(mediaKey(id)) : store.get(mediaKey(id));
          request.onsuccess = () => {
            const { result } = request;
            let mix = null;
            if (trusted) mix = result === undefined ? null : held;
            else if (result instanceof ArrayBuffer) mix = held && sameBytes(held.bytes, result) ? held : readMix(result);
            if (mix) { mixes.set(id, mix); this.#held.set(id, mix); }
            if (--waiting === 0) next(mixes);
          };
        }
      },
      write: (store, record, key, stored, mixes) => {
        const kept = mediaIds(record);
        for (const id of kept) if (!mixes.has(id)) {
          const mix = this.#prepared.get([record.latest, record.previous].find(snapshot => snapshot?.media === id));
          store.put(mix.bytes, mediaKey(id));
          this.#held.set(id, mix);
        }
        for (const id of mediaIds(stored)) if (!kept.has(id)) {
          store.delete(mediaKey(id));
          this.#held.delete(id);
        }
        store.put(record, key);
      },
      inspect: (record, mixes) => {
        const result = inspectCombinedRecord(record, session, mixes);
        if ((projectOnly || requireValidLatest) && result.recoveredPrevious)
          throw new MediaRecoveryError('Combined recovery requires explicit review of the previous bundle.', 'review-required');
        if (projectOnly && result.token !== null) {
          if ([result.latest, result.previous].some(item => item && item.bundle.mediaBytes !== null))
            throw new MediaRecoveryError('Combined recovery contains audio media. This Bridge cannot open it yet; all stored bytes are preserved.', 'media-unsupported');
        }
        return result;
      },
      snapshot: value => {
        if (this.#prepared.has(value)) return value;
        const { mediaBytes } = decodeBridgeBundle(value, { audio: false });
        if (mediaBytes === null) return createCombinedSnapshot(session, value);
        if (projectOnly)
          throw new MediaRecoveryError('Project-only recovery cannot write audio media.', 'media-unsupported');
        return this.#separate(removeBundleMedia(value), this.#hold(mediaBytes));
      },
      sameSnapshot: (a, b) => {
        // An identical whole bundle must not replace the previous distinct
        // recovery generation, whether or not it contains audio media.
        if (a.version === b.version) return a.media === b.media && sameBytes(a.bytes, b.bytes);
        // The stored one may still hold the mix inside. A new one with a mix never does.
        return a.version === 2 && sameBytes(addBundleMedia(a.bytes, this.#prepared.get(a).bytes), b.bytes);
      },
      conflictMessage: 'Combined Bridge recovery changed. Reopen the committed project before retrying.',
    }, validateSession(session));
  }

  #hold(mediaBytes) {
    for (const [id, held] of this.#held) if (sameBytes(held.bytes, mediaBytes)) return id;
    const id = newToken();
    this.#held.set(id, { bytes: mediaBytes, mix: inspectMediaMix(mediaBytes) });
    return id;
  }

  #separate(projectBundle, id) {
    const snapshot = { version: 2, session: this.key, bytes: projectBundle, media: id };
    this.#prepared.set(snapshot, this.#held.get(id));
    return snapshot;
  }

  /** Take over a private copy of a mix and learn what `mediaKey` stands for. Returns the copy this store uses. */
  keep(mediaBytes, mediaKey) {
    const id = this.#hold(mediaBytes);
    if (mediaKey) this.#known.set(mediaKey, id);
    return this.#held.get(id).bytes;
  }

  /** True for the review copies this store hands out, which stand for the stored bytes without another comparison. */
  keeps(mediaBytes) { return [...this.#held.values()].some(held => held.bytes === mediaBytes); }

  /** A snapshot to save for a project whose mix is already here, or null when `mediaKey` is not known. */
  prepare(project, mediaKey) {
    const id = this.#known.get(mediaKey), held = this.#held.get(id);
    if (!held) return null;
    return { value: this.#separate(encodeBridgeBundle(project, null), id), mediaBytes: held.bytes };
  }

  async readPair() {
    const { token, latest, previous, recoveredPrevious } = await super.read();
    return { token, latest: latest ?? null, previous: previous ?? null, recoveredPrevious };
  }
  async read() {
    const { token, latest, previous, bundle, recoveredPrevious } = await super.read();
    return { token, bytes: (latest ?? previous)?.snapshot.bytes ?? null, bundle, recoveredPrevious };
  }
}
