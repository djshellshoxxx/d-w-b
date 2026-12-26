import {appendMediaFiles} from './media-import.js';
import {MEDIA_LIMITS} from './media.js';
import {uniqueArrangementAssets,encodeArrangement} from './arrangement.js';

// Prepare one immutable import. The caller owns revision, history and recovery.
// Existing clip/range identities survive; newly placed clips retain source bytes.
export async function prepareArrangementImport({mix,starts},files,startFrame=0){
  if(!Number.isSafeInteger(startFrame)||startFrame<0)throw new TypeError('Choose a whole nonnegative start frame.');
  if(mix.tracks.length+files.length>MEDIA_LIMITS.maxTracks)throw new TypeError('Maximum eight clips.');
  const assets=uniqueArrangementAssets(mix.tracks);
  const next=await appendMediaFiles({...mix,tracks:assets},files);
  const ids=new Set(mix.tracks.map(track=>track.id));let n=1;
  const added=next.tracks.slice(assets.length).map(track=>{
    while(ids.has('part-'+n))n++;
    const id='part-'+n++;ids.add(id);return {...track,id};
  });
  const result={mix:{...mix,tracks:[...mix.tracks,...added]},starts:[...starts,...Array(added.length).fill(startFrame)]};
  encodeArrangement(result.mix,result.starts);
  return result;
}
