// A separate local active-take checkpoint, never a replacement for finalized recovery.
import { SnapshotRecoveryStore, MediaRecoveryError, isToken } from './snapshot-recovery.js';
import { createRecorderSnapshot, inspectRecorderRecord } from './recorder-recovery.js';
export const RECORDER_DRAFT_DB='daewaeb-recorder-draft';
export const RECORDER_DRAFT_STORE='drafts';
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&
  Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
export function createDraftSnapshot(bytes){
  return bytes===null?{bytes:null,savedAt:new Date().toISOString()}:createRecorderSnapshot(bytes);
}
export function inspectDraftRecord(record){
  if(record===undefined)return {token:null,take:null,snapshot:null,recoveredPrevious:false};
  if(!exact(record,['token','latest','previous'])||!isToken(record.token))
    throw new MediaRecoveryError('Invalid active recorder recovery record.','invalid-record');
  for(const [snapshot,recoveredPrevious] of [[record.latest,false],[record.previous,true]]){
    if(!exact(snapshot,['bytes','savedAt']))continue;
    try{
      if(typeof snapshot.savedAt!=='string'||new Date(snapshot.savedAt).toISOString()!==snapshot.savedAt)continue;
      // A valid tombstone terminates recovery. Never revive discarded audio.
      if(snapshot.bytes===null)return {token:record.token,take:null,snapshot,recoveredPrevious};
      const result=inspectRecorderRecord({token:record.token,latest:snapshot,previous:null});
      return {...result,recoveredPrevious};
    }catch{}
  }
  throw new MediaRecoveryError('Both active recorder snapshots are invalid.','invalid-record');
}
export class RecorderDraftStore extends SnapshotRecoveryStore{
  constructor(key='standalone'){
    super({dbName:RECORDER_DRAFT_DB,storeName:RECORDER_DRAFT_STORE,
      inspect:inspectDraftRecord,snapshot:createDraftSnapshot,
      conflictMessage:'Another page changed active recorder recovery.',
      // Clear both audio snapshots atomically, keeping a fresh revision token.
      keepPrevious:snapshot=>snapshot.bytes!==null},key);
  }
  discard(expectedToken){return this.save(null,expectedToken);}
}
// Save the first acknowledged second, then no more often than every five seconds.
// The caller limits writes to one in flight and keeps recording if storage fails.
export function draftCheckpointDue(frames,sampleRate,lastFrames){
  return frames>=sampleRate && (lastFrames===0||frames-lastFrames>=5*sampleRate);
}
