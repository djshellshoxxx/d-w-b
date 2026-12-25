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
//   version 1: {version, session, bytes}, bytes being the whole bundle. Older versions of this page know only this form
//              and also stored a mix inside it, which is still read.
//   version 2: {version, session, bytes, media}, bytes being the bundle without its mix and media the id of that mix or
//              null. Older versions cannot read it.
// Both generations of a record are written in the same form: version 2 while either has a mix, otherwise version 1. An
// older page that can read the latest generation takes the record over, sees a previous one in the other form as absent
// and writes over it. When it can read neither, it refuses to open or write the record.
// A mix is stored once under a key of its own in the same object store, so every change to it commits or aborts with
// its record, and saving a project edit neither reads nor rewrites the audio. Its id is random and its bytes are never
// replaced.
const separated = stored => stored?.version === 2 && exact(stored, ['version', 'session', 'bytes', 'media']) &&
  (stored.media === null || isToken(stored.media));
const mediaIds = record => new Set([record?.latest, record?.previous].filter(separated).map(stored => stored.media).filter(Boolean));
const readMix = (id, bytes) => {
  try { return { id, bytes, info: inspectMediaMix(bytes) }; } catch { return null; }
};

/** One generation in memory, in the same shape whatever form it is stored in. */
class Generation {
  /** @param mix {id, bytes, info}, null for a project without one, undefined when its stored mix cannot be read */
  constructor(session, project, projectBytes, mix) { Object.assign(this, { session, project, projectBytes, mix }); }
  get lostMix() { return this.mix === undefined; }
  get bundle() { return { project: this.project, mediaBytes: this.mix?.bytes ?? null, mix: this.mix?.info ?? null }; }
  /** The complete bundle. With a mix every use makes a copy of it. */
  get bytes() { return this.mix ? addBundleMedia(this.projectBytes, this.mix.bytes) : this.projectBytes; }
  get snapshot() { return { version: 1, session: this.session, bytes: this.bytes }; }
}

function decodeGeneration(stored, session, mixes) {
  if (stored?.session !== session) return null;
  try {
    const own = separated(stored);
    if (!own && !(stored.version === 1 && exact(stored, ['version', 'session', 'bytes']))) return null;
    const { project, mediaBytes, mix: info } = decodeBridgeBundle(stored.bytes, { audio: false });
    if (mediaBytes === null)
      return new Generation(session, project, stored.bytes, own && stored.media !== null ? mixes.get(stored.media) : null);
    return own ? null : new Generation(session, project, removeBundleMedia(stored.bytes), { id: newToken(), bytes: mediaBytes, info });
  } catch { return null; }
}

/** `withoutMix` holds the intact projects whose mix cannot be read. They never count as a valid generation. */
export function inspectCombinedRecord(record, session, mixes = new Map()) {
  validateSession(session);
  if (record === undefined)
    return { token: null, snapshot: null, bundle: null, recoveredPrevious: false };
  if (!exact(record, ['token', 'latest', 'previous']) || !isToken(record.token))
    throw new MediaRecoveryError('Invalid combined Bridge recovery record.', 'invalid-record');
  const found = [record.latest, record.previous].map(stored => decodeGeneration(stored, session, mixes));
  if (!found.some(Boolean)) throw new MediaRecoveryError('No valid combined Bridge snapshot. Open a portable project backup.', 'invalid-record');
  const [latest, previous] = found.map(item => (item?.lostMix ? null : item));
  const withoutMix = found.map(item => (item?.lostMix ? item : null));
  const valid = latest ?? previous;
  return { token: record.token, snapshot: valid, bundle: valid?.bundle ?? null, latest, previous, recoveredPrevious: !latest,
    withoutMix: { latest: withoutMix[0], previous: withoutMix[1] } };
}

// The entire bundle, including explicit no-media state, rotates under one CAS
// transaction. Session (not project ID) is the scope so replacement is atomic.
// Callers must hold the session lock and explicitly handle fallback; never
// merge these snapshots with the independent legacy project/media stores.
export class BridgeCombinedStore extends SnapshotRecoveryStore {
  // Mixes of the stored record by id, each {id, bytes, info}. The bytes are also what `read` and `keep` hand out as
  // review copies: callers must not write to them.
  #held = new Map();
  #known = new WeakMap(); // media key (see BridgeStateHistory.captureMedia) -> id
  #inspectPair;
  #damaged = new Set(); // ids of mixes whose stored copy could not be read. One this page holds is stored again
  #failed = new Set(); // ids whose request failed during the running read, see #readAround
  #written = null; // what the last transaction that wrote a mix or a record changes here once it has committed
  #reads = Promise.resolve();
  #closes = 0;

  constructor(session, { projectOnly = false, requireValidLatest = false } = {}) {
    // A session never contains '/', so these keys cannot meet the key of a record or those of another session.
    const mediaKey = id => session + '/' + id;
    const inspectPair = (record, parts) => inspectCombinedRecord(record, session, parts?.mixes);
    super({
      dbName: BRIDGE_COMBINED_DB,
      storeName: BRIDGE_COMBINED_STORE,
      load: (record, store, mode, next) => {
        const mixes = new Map(), lost = []; // lost: mixes of the record that only this page still has
        const load = keys => {
          let waiting = 1;
          const done = () => { if (--waiting === 0) next({ mixes, keys, lost }); };
          for (const id of mediaIds(record)) {
            const held = this.#held.get(id);
            // Its bytes never change, so the copy of this page stands in for a stored one that is gone or damaged.
            if (held) mixes.set(id, held);
            if (keys) {
              // A save only has to know that a mix this page has read or written is still there. A read reads it again.
              if (!keys.includes(mediaKey(id))) this.#damaged.add(id);
              if (held && this.#damaged.has(id)) lost.push(held);
              if (held || this.#damaged.has(id)) continue;
            } else if (this.#failed.has(id)) continue;
            waiting++;
            const request = store.get(mediaKey(id));
            request.onerror = () => {
              // One failed request aborts the transaction and with it the other requests, which says nothing about them.
              if (request.error?.name === 'AbortError') return;
              this.#damaged.add(id);
              this.#failed.add(id);
            };
            request.onsuccess = () => {
              const { result } = request;
              const mix = held && result instanceof ArrayBuffer && sameBytes(held.bytes, result) ? held : readMix(id, result);
              if (mix) { mixes.set(id, mix); this.#held.set(id, mix); this.#damaged.delete(id); } else this.#damaged.add(id);
              done();
            };
          }
          done();
        };
        if (mode !== 'readwrite') { load(null); return; }
        const request = store.getAllKeys();
        request.onsuccess = () => load(request.result.filter(key => typeof key === 'string' && key.startsWith(mediaKey(''))));
      },
      unchanged: (store, token, { lost }) => {
        for (const mix of lost) store.put(mix.bytes, mediaKey(mix.id));
        this.#written = { token, stored: lost, leaving: [] };
      },
      write: (store, { token, latest, previous }, key, { mixes, keys, lost }) => {
        const present = [...mixes.values()], kept = new Map();
        const place = generation => {
          if (!generation?.mix) return null;
          let mix = present.find(({ bytes }) => sameBytes(bytes, generation.mix.bytes));
          if (!mix) {
            present.push(mix = generation.mix);
            store.put(mix.bytes, mediaKey(mix.id));
          } else if (lost.includes(mix) && !kept.has(mix.id)) store.put(mix.bytes, mediaKey(mix.id));
          kept.set(mix.id, mix);
          return mix.id;
        };
        const media = [latest, previous].map(place);
        const stored = (generation, id) => generation && (kept.size
          ? { version: 2, session, bytes: generation.projectBytes, media: id } : generation.snapshot);
        // Whatever else is stored for this session belongs to no generation: a mix that has just left the record, or one
        // that an older page left behind when it wrote over a record it could not read.
        for (const other of keys) if (!kept.has(other.slice(mediaKey('').length))) store.delete(other);
        store.put({ token, latest: stored(latest, media[0]), previous: stored(previous, media[1]) }, key);
        // Until this has committed, the record names the mixes it named before, and this page may have the only copy.
        const leaving = [];
        for (const id of this.#held.keys()) if (!kept.has(id)) { if (mixes.has(id)) leaving.push(id); else this.#held.delete(id); }
        for (const mix of kept.values()) this.#held.set(mix.id, mix);
        this.#written = { token, stored: [...kept.values()], leaving };
      },
      inspect: (record, parts) => {
        const result = inspectPair(record, parts);
        if (result.token === null) return result;
        const { withoutMix } = result;
        if (!result.snapshot || ((projectOnly || requireValidLatest) && result.recoveredPrevious))
          throw new MediaRecoveryError(withoutMix.latest
            ? 'The audio mix attached to the saved project could not be read from browser storage. The project itself is intact and nothing was changed.'
            : !result.snapshot
            ? 'The saved project and the audio mix of the previous one could not be read from browser storage. The previous project itself is intact and nothing was changed.'
            : 'Combined recovery requires explicit review of the previous bundle.', 'review-required');
        if (projectOnly && [result.latest, result.previous, withoutMix.latest, withoutMix.previous].some(item => item && item.mix !== null))
          throw new MediaRecoveryError('Combined recovery contains audio media. This Bridge cannot open it yet; all stored bytes are preserved.', 'media-unsupported');
        return result;
      },
      snapshot: value => {
        const generation = value instanceof Generation ? value : this.#split(value);
        if (projectOnly && generation.mix)
          throw new MediaRecoveryError('Project-only recovery cannot write audio media.', 'media-unsupported');
        return generation;
      },
      // An identical whole bundle must not replace the previous distinct
      // recovery generation, whether or not it contains audio media.
      sameSnapshot: (a, b) => (a.mix && b.mix
        ? sameBytes(a.projectBytes, b.projectBytes) && sameBytes(a.mix.bytes, b.mix.bytes)
        : !a.mix && !b.mix && sameBytes(a.bytes, b.bytes)),
      conflictMessage: 'Combined Bridge recovery changed. Reopen the committed project before retrying.',
    }, validateSession(session));
    // A store that takes any valid generation also serves the rescue, which has to see what is left of a damaged record.
    if (!projectOnly && !requireValidLatest) this.#inspectPair = inspectPair;
  }

  #hold(mediaBytes) {
    for (const mix of this.#held.values()) if (sameBytes(mix.bytes, mediaBytes)) return mix;
    const id = newToken(), mix = { id, bytes: mediaBytes, info: inspectMediaMix(mediaBytes) };
    this.#held.set(id, mix);
    return mix;
  }

  #split(bytes) {
    const { project, mediaBytes } = decodeBridgeBundle(bytes, { audio: false });
    return mediaBytes === null ? new Generation(this.key, project, createCombinedSnapshot(this.key, bytes).bytes, null)
      : new Generation(this.key, project, removeBundleMedia(bytes), this.#hold(mediaBytes));
  }

  /** Take over a private copy of a mix and learn what `mediaKey` stands for. Returns the copy this store uses. */
  keep(mediaBytes, mediaKey) {
    const mix = this.#hold(mediaBytes);
    if (mediaKey) this.#known.set(mediaKey, mix.id);
    return mix.bytes;
  }

  /** True for the review copies this store hands out, which stand for the stored bytes without another comparison. */
  keeps(mediaBytes) { return [...this.#held.values()].some(mix => mix.bytes === mediaBytes); }

  /** A generation to save for a project whose mix is already here, or null when `mediaKey` is not known. */
  prepare(project, mediaKey) {
    const mix = this.#held.get(this.#known.get(mediaKey));
    return mix ? new Generation(this.key, project, encodeBridgeBundle(project, null), mix) : null;
  }

  /** True when a mix this page holds could not be read from storage. The next save, also an identical one, stores it again. */
  get needsRewrite() { return [...this.#damaged].some(id => this.#held.has(id)); }

  save(...args) { return this.#committed(super.save(...args)); }
  initializePair(...args) { return this.#committed(super.initializePair(...args)); }
  async #committed(saving) {
    const token = await saving;
    if (this.#written?.token === token) {
      for (const { id } of this.#written.stored) this.#damaged.delete(id);
      for (const id of this.#written.leaving) this.#held.delete(id);
      this.#written = null;
    }
    return token;
  }

  close() { this.#closes++; return super.close(); }

  // Chromium keeps a large value in a file of its own. When that file is gone or cut, the request fails and the
  // transaction aborts, which would hide the intact projects too. Read again without the mix that failed. One read at
  // a time, so that each knows what failed in it.
  #readAround(read) {
    const closes = this.#closes; // whoever closed the store meanwhile does not want the database opened again
    const operation = this.#reads.then(async () => {
      this.#failed.clear();
      if (this.#closes !== closes) throw new MediaRecoveryError('Combined Bridge recovery was closed.', 'storage-failed');
      for (;;) {
        const known = this.#failed.size;
        try { return await read(); } catch (error) { if (this.#failed.size === known || this.#closes !== closes) throw error; }
      }
    });
    this.#reads = operation.catch(() => {});
    return operation;
  }
  async readPair() {
    const { token, latest = null, previous = null, recoveredPrevious, withoutMix = { latest: null, previous: null } } = await this.#readAround(() => super.read(this.#inspectPair));
    return { token, latest, previous, recoveredPrevious, withoutMix };
  }
  async read() {
    const { token, snapshot, bundle, recoveredPrevious } = await this.#readAround(() => super.read());
    return { token, bytes: snapshot?.bytes ?? null, bundle, recoveredPrevious };
  }
}
