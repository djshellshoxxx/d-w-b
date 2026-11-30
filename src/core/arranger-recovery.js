import { encodeArrangement, decodeArrangement } from './arrangement.js';
import { SnapshotRecoveryStore, MediaRecoveryError, isToken } from './snapshot-recovery.js';

export const ARRANGER_RECOVERY_DB = 'daewaeb-arranger-recovery';
export const ARRANGER_RECOVERY_STORE = 'arrangements';
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
const validName = v => typeof v === 'string' && v.length <= 80 && v.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(v);
const validGain = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

export function createArrangementRecoverySnapshot({mix,starts}) {
  if (!mix || !Array.isArray(mix.tracks) || !Array.isArray(starts) ||
      mix.tracks.length !== starts.length) throw new TypeError('Invalid arrangement recovery state.');
  const savedAt = new Date().toISOString();
  if (mix.tracks.length) return {kind:'arrangement',bytes:encodeArrangement(mix,starts),savedAt};
  if (!validName(mix.name) || !validGain(mix.masterGain)) throw new TypeError('Invalid empty arrangement.');
  return {kind:'empty',name:mix.name,masterGain:mix.masterGain,savedAt};
}
function decode(snapshot) {
  try {
    if (!snapshot || typeof snapshot.savedAt !== 'string' ||
        new Date(snapshot.savedAt).toISOString() !== snapshot.savedAt) return null;
    if (snapshot.kind === 'arrangement' && exact(snapshot,['kind','bytes','savedAt']))
      return decodeArrangement(snapshot.bytes);
    if (snapshot.kind === 'empty' && exact(snapshot,['kind','name','masterGain','savedAt']) &&
        validName(snapshot.name) && validGain(snapshot.masterGain))
      return {mix:{name:snapshot.name,masterGain:snapshot.masterGain,tracks:[]},starts:[]};
  } catch { /* An invalid latest snapshot can fall back to the previous valid one. */ }
  return null;
}
export function inspectArrangementRecoveryRecord(record) {
  if (record === undefined) return {token:null,project:null,snapshot:null,recoveredPrevious:false};
  if (!exact(record,['token','latest','previous']) || !isToken(record.token))
    throw new MediaRecoveryError('Invalid local arrangement recovery record.','invalid-record');
  for (const [snapshot,recoveredPrevious] of [[record.latest,false],[record.previous,true]]) {
    const project = decode(snapshot);
    if (project) return {token:record.token,project,snapshot,recoveredPrevious};
  }
  throw new MediaRecoveryError('Both local arrangement recovery snapshots are invalid. Open a portable backup.','invalid-record');
}
export class ArrangementRecoveryStore extends SnapshotRecoveryStore {
  constructor(key='standalone') {
    super({dbName:ARRANGER_RECOVERY_DB,storeName:ARRANGER_RECOVERY_STORE,
      inspect:inspectArrangementRecoveryRecord,snapshot:createArrangementRecoverySnapshot,
      conflictMessage:'Another page changed local arrangement recovery. Download your arrangement before reloading.'},key);
  }
  async read() {
    const {token,project,recoveredPrevious}=await super.read();
    return {token,project,recoveredPrevious};
  }
}
