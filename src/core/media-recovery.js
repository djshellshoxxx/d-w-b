import { encodeMediaMix, decodeMediaMix } from './media-mix.js';

// Separate from the Bridge v1 database. Tokens are opaque CAS leases, not clocks.
export const MEDIA_RECOVERY_DB = 'daewaeb-media-recovery';
export const MEDIA_RECOVERY_STORE = 'mixes';
import { SnapshotRecoveryStore, MediaRecoveryError, isToken } from './snapshot-recovery.js';
export { MediaRecoveryError };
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
export class MediaRecoveryStore extends SnapshotRecoveryStore {
  constructor(key = 'standalone') {
    super({ dbName: MEDIA_RECOVERY_DB, storeName: MEDIA_RECOVERY_STORE,
      inspect: inspectMediaRecoveryRecord, snapshot: createMediaRecoverySnapshot,
      conflictMessage: 'Another page changed local media recovery. Download your mix before reloading.' }, key);
  }
  async read() {
    const { token, mix, recoveredPrevious } = await super.read();
    return { token, mix, recoveredPrevious };
  }
}
