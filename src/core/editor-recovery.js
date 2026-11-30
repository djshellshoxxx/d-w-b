import { encodeEditorProject, decodeEditorProject } from './editor-project.js';
import { SnapshotRecoveryStore, MediaRecoveryError, isToken } from './snapshot-recovery.js';

export const EDITOR_RECOVERY_DB = 'daewaeb-editor-recovery';
export const EDITOR_RECOVERY_STORE = 'edits';
const exactKeys = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));

export function createEditorRecoverySnapshot({ editor, name }) {
  return { bytes: encodeEditorProject(editor, name), savedAt: new Date().toISOString() };
}
function decode(snapshot) {
  try {
    if (!exactKeys(snapshot, ['bytes','savedAt']) || typeof snapshot.savedAt !== 'string' ||
        new Date(snapshot.savedAt).toISOString() !== snapshot.savedAt) return null;
    return decodeEditorProject(snapshot.bytes);
  } catch { return null; }
}
export function inspectEditorRecoveryRecord(record) {
  if (record === undefined) return { token:null, project:null, snapshot:null, recoveredPrevious:false };
  if (!exactKeys(record,['token','latest','previous']) || !isToken(record.token)) {
    throw new MediaRecoveryError('Invalid local editor recovery record.', 'invalid-record');
  }
  for (const [snapshot, recoveredPrevious] of [[record.latest,false],[record.previous,true]]) {
    const project = decode(snapshot);
    if (project) return { token:record.token, project, snapshot, recoveredPrevious };
  }
  throw new MediaRecoveryError('Both local editor recovery snapshots are invalid. Open a portable backup.', 'invalid-record');
}
export class EditorRecoveryStore extends SnapshotRecoveryStore {
  constructor(key = 'standalone') {
    super({ dbName: EDITOR_RECOVERY_DB, storeName: EDITOR_RECOVERY_STORE,
      inspect: inspectEditorRecoveryRecord, snapshot: createEditorRecoverySnapshot,
      conflictMessage: 'Another page changed local editor recovery. Download your editor project before reloading.' },key);
  }
  async read() {
    const { token, project, recoveredPrevious } = await super.read();
    return { token, project, recoveredPrevious };
  }
}
