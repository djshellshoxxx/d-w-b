import { decodePcm16Wav } from './media.js';
import { SnapshotRecoveryStore, MediaRecoveryError, isToken } from './snapshot-recovery.js';

export const RECORDER_RECOVERY_DB = 'daewaeb-recorder-recovery';
export const RECORDER_RECOVERY_STORE = 'takes';
const exactKeys=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&
  Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
function decode(snapshot){
  try{
    if(!exactKeys(snapshot,['bytes','savedAt'])||typeof snapshot.savedAt!=='string'||
        new Date(snapshot.savedAt).toISOString()!==snapshot.savedAt)return null;
    const audio=decodePcm16Wav(snapshot.bytes);
    return {...audio,frames:audio.channels[0].length,wav:new Blob([snapshot.bytes],{type:'audio/wav'})};
  }catch{return null;}
}
export function createRecorderSnapshot(bytes){
  // Validate the exact downloaded WAV; never re-encode recovered quantized PCM.
  decodePcm16Wav(bytes);
  return {bytes:bytes.slice(0),savedAt:new Date().toISOString()};
}
export function inspectRecorderRecord(record){
  if(record===undefined)return {token:null,take:null,snapshot:null,recoveredPrevious:false};
  if(!exactKeys(record,['token','latest','previous'])||!isToken(record.token))
    throw new MediaRecoveryError('Invalid local recorder recovery record.','invalid-record');
  for(const [snapshot,recoveredPrevious] of [[record.latest,false],[record.previous,true]]){
    const take=decode(snapshot);
    if(take)return {token:record.token,take,snapshot,recoveredPrevious};
  }
  throw new MediaRecoveryError('Both recorder snapshots are invalid. Keep any downloaded WAV files.','invalid-record');
}
export class RecorderRecoveryStore extends SnapshotRecoveryStore{
  constructor(key='standalone'){
    super({dbName:RECORDER_RECOVERY_DB,storeName:RECORDER_RECOVERY_STORE,
      inspect:inspectRecorderRecord,snapshot:createRecorderSnapshot,
      conflictMessage:'Another page changed recorder recovery. Download your take before leaving.'},key);
  }
}
