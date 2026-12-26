// Atomic project + media recovery foundation. Not a live Bridge controller.
import { decodeBridgeBundle, BRIDGE_BUNDLE_LIMITS } from './bridge-bundle.js';
import { SnapshotRecoveryStore, MediaRecoveryError, isToken } from './snapshot-recovery.js';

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
  decodeBridgeBundle(copy);
  return { version: 1, session, bytes: copy };
}

function decodeSnapshot(snapshot, session) {
  if (!exact(snapshot, ['version', 'session', 'bytes']) ||
      snapshot.version !== 1 || snapshot.session !== session) return null;
  try { return { snapshot, bundle: decodeBridgeBundle(snapshot.bytes) }; }
  catch { return null; }
}

export function inspectCombinedRecord(record, session) {
  validateSession(session);
  if (record === undefined)
    return { token: null, snapshot: null, bundle: null, recoveredPrevious: false };
  if (!exact(record, ['token', 'latest', 'previous']) || !isToken(record.token))
    throw new MediaRecoveryError('Invalid combined Bridge recovery record.', 'invalid-record');
  const latest = decodeSnapshot(record.latest, session);
  const previous = decodeSnapshot(record.previous, session);
  if (latest) return { token: record.token, ...latest, latest, previous, recoveredPrevious: false };
  if (previous) return { token: record.token, ...previous, latest: null, previous, recoveredPrevious: true };
  throw new MediaRecoveryError('No valid combined Bridge snapshot. Open a portable project backup.', 'invalid-record');
}

// The entire bundle, including explicit no-media state, rotates under one CAS
// transaction. Session (not project ID) is the scope so replacement is atomic.
// Callers must hold the session lock and explicitly handle fallback; never
// merge these snapshots with the independent legacy project/media stores.
export class BridgeCombinedStore extends SnapshotRecoveryStore {
  constructor(session, { projectOnly = false, requireValidLatest = false } = {}) {
    super({
      dbName: BRIDGE_COMBINED_DB,
      storeName: BRIDGE_COMBINED_STORE,
      inspect: record => {
        const result = inspectCombinedRecord(record, session);
        if ((projectOnly || requireValidLatest) && result.recoveredPrevious)
          throw new MediaRecoveryError('Combined recovery requires explicit review of the previous bundle.', 'review-required');
        if (projectOnly && result.token !== null) {
          if ([result.latest, result.previous].some(item => item && item.bundle.mediaBytes !== null))
            throw new MediaRecoveryError('Combined recovery contains audio media. This Bridge cannot open it yet; all stored bytes are preserved.', 'media-unsupported');
        }
        return result;
      },
      snapshot: bytes => {
        const snapshot = createCombinedSnapshot(session, bytes);
        if (projectOnly && decodeBridgeBundle(snapshot.bytes).mediaBytes !== null)
          throw new MediaRecoveryError('Project-only recovery cannot write audio media.', 'media-unsupported');
        return snapshot;
      },
      sameSnapshot: (a, b) => {
        // An identical whole bundle must not replace the previous distinct
        // recovery generation, whether or not it contains audio media.
        if (a.bytes.byteLength !== b.bytes.byteLength) return false;
        const right = new Uint8Array(b.bytes);
        return new Uint8Array(a.bytes).every((byte, i) => byte === right[i]);
      },
      conflictMessage: 'Combined Bridge recovery changed. Reopen the committed project before retrying.',
    }, validateSession(session));
  }
  async readPair() {
    const { token, latest, previous, recoveredPrevious } = await super.read();
    return { token, latest: latest ?? null, previous: previous ?? null, recoveredPrevious };
  }
  async read() {
    const { token, snapshot, bundle, recoveredPrevious } = await super.read();
    return { token, bytes: snapshot?.bytes ?? null, bundle, recoveredPrevious };
  }
}
