// Local staging only: no transport, network messages or v1 project mutation.
import { decodeMediaMix, MEDIA_MIX_LIMITS } from './media-mix.js';
import { SnapshotRecoveryStore, MediaRecoveryError, isToken } from './snapshot-recovery.js';

export const BRIDGE_MEDIA_DB = 'daewaeb-bridge-media';
export const BRIDGE_MEDIA_STORE = 'attachments';
const validSession = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(value);
const validProject = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/u.test(value);

export function bridgeMediaKey(session, projectId) {
  // Unlike safeSession, never silently substitute "main" for an invalid scope.
  if (!validSession(session) || !validProject(projectId)) throw new TypeError('Invalid Bridge media scope.');
  return session + '/' + projectId;
}
const exact = (value, keys) => value && typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
  Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const d = Object.getOwnPropertyDescriptor(value, key);
    return d && d.enumerable && Object.hasOwn(d, 'value');
  });

export function createBridgeMediaSnapshot(session, projectId, bytes) {
  bridgeMediaKey(session, projectId);
  if (bytes !== null) {
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > MEDIA_MIX_LIMITS.maxPackageBytes)
      throw new TypeError('Invalid Bridge media package.');
    // Capture exact original package synchronously, before any storage await.
    bytes = bytes.slice(0);
    decodeMediaMix(bytes);
  }
  return { version: 1, session, projectId, bytes };
}

function decodeSnapshot(snapshot, session, projectId) {
  if (!exact(snapshot, ['version', 'session', 'projectId', 'bytes']) ||
      snapshot.version !== 1 || snapshot.session !== session || snapshot.projectId !== projectId) return null;
  try {
    return { snapshot, mix: snapshot.bytes === null ? null : decodeMediaMix(snapshot.bytes) };
  } catch { return null; }
}

export function inspectBridgeMediaRecord(record, session, projectId) {
  bridgeMediaKey(session, projectId);
  if (record === undefined) return { token: null, snapshot: null, mix: null, recoveredPrevious: false };
  if (!exact(record, ['token', 'latest', 'previous']) || !isToken(record.token))
    throw new MediaRecoveryError('Invalid Bridge media recovery record.', 'invalid-record');
  const latest = decodeSnapshot(record.latest, session, projectId);
  if (latest) return { token: record.token, ...latest, recoveredPrevious: false };
  const previous = decodeSnapshot(record.previous, session, projectId);
  if (previous) return { token: record.token, ...previous, recoveredPrevious: true };
  throw new MediaRecoveryError('No valid Bridge media snapshot. Open a portable mix backup.', 'invalid-record');
}

/** Storage contract, not an ownership or playback controller. Caller must hold
 * the session lock and validate epoch/project/revision before attaching.
 * A recoveredPrevious result requires explicit owner review before routing.
 */
export class BridgeMediaStore extends SnapshotRecoveryStore {
  constructor(session, projectId) {
    super({
      dbName: BRIDGE_MEDIA_DB, storeName: BRIDGE_MEDIA_STORE,
      inspect: record => inspectBridgeMediaRecord(record, session, projectId),
      snapshot: bytes => createBridgeMediaSnapshot(session, projectId, bytes),
      conflictMessage: 'Bridge media changed in another page. Reopen the current attachment before retrying.',
    }, bridgeMediaKey(session, projectId));
  }
  async read() {
    const { token, snapshot, mix, recoveredPrevious } = await super.read();
    return { token, bytes: snapshot?.bytes ?? null, mix, recoveredPrevious };
  }
}
