import test from 'node:test';
import assert from 'node:assert/strict';
import { MediaEditHistory } from '../src/core/media-edit-history.js';

function rng(seed) {
  return n => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n; };
}
// Use deliberately shared original WAV buffers and PCM backing storage (including
// distinct subviews) to exercise allocation identity, not clip count or view size.
function assets() {
  const wav = [8, 12, 20, 48, 64].map(n => new ArrayBuffer(n));
  const pcm = [16, 24, 40, 64, 128].map(n => new ArrayBuffer(n));
  return Array.from({length:9}, (_,i) => ({
    bytes:wav[i%5], audio:{channels:[new Float32Array(pcm[(i+1)%5],0,2),new Float32Array(pcm[(i+1)%5],8,2)]},
    source:i,
  }));
}
function state(random,pool,id,arranger){
  const tracks=Array.from({length:random(6)},(_,i)=>({...pool[random(pool.length)],id:`${id}-${i}`,gain:random(11)/10}));
  return {mix:{name:`Revision ${id}`,masterGain:1,tracks},...(arranger?{starts:tracks.map(()=>random(1000))}:{})};
}
function ownedBuffers(s){
  const result=new Set();
  for(const t of s.mix.tracks){result.add(t.bytes);for(const c of t.audio.channels)result.add(c.buffer);}
  return result;
}
function retainedBytes(states,current){
  const all=new Set();for(const state of states)for(const buf of ownedBuffers(state))all.add(buf);
  for(const buf of ownedBuffers(current))all.delete(buf);
  return [...all].reduce((n,b)=>n+b.byteLength,0);
}
// Independent chronological model: the current revision is at cursor; undo
// moves left, redo moves right. Eviction removes oldest past, then farthest
// future, until both count and distinct retained allocation budgets are met.
function modelTrim(model,limit,budget){
  while(model.list.length-1>limit || retainedBytes(model.list,model.list[model.cursor])>budget){
    if(model.cursor>0){model.list.shift();model.cursor--;}
    else model.list.pop();
  }
}
function sameState(actual,expected){
  assert.deepEqual(actual,expected);
  if(!actual)return;
  assert.notEqual(actual.mix.tracks,expected.mix.tracks);
  if(expected.starts)assert.notEqual(actual.starts,expected.starts);
  actual.mix.tracks.forEach((t,i)=>{
    assert.equal(t,expected.mix.tracks[i]);
    assert.equal(t.bytes,expected.mix.tracks[i].bytes);
    assert.equal(t.audio,expected.mix.tracks[i].audio);
  });
}

test('randomized media history preserves contiguous undo/redo and unique backing allocation budgets',()=>{
  let operations=0,undo=0,redo=0,record=0;
  for(const arranger of [false,true])for(const limit of [0,1,4,50])for(const budget of [0,16,80,256,1024])for(let seed=1;seed<=10;seed++){
    const random=rng(seed*137+limit*31+budget+1),pool=assets();
    let current=state(random,pool,0,arranger);
    const h=new MediaEditHistory(limit,budget),m={list:[current],cursor:0};
    for(let i=1;i<=100;i++){
      const op=random(5);let result=null,expected=null;
      if(op<3){
        const next=state(random,pool,i,arranger);
        h.record(current,next);m.list.splice(m.cursor+1);m.list.push(next);m.cursor++;current=next;record++;
      }else if(op===3){
        result=h.undo(current);if(m.cursor>0)expected=m.list[--m.cursor];
        if(expected)undo++;sameState(result,expected);if(result)current=result;
      }else{
        result=h.redo(current);if(m.cursor<m.list.length-1)expected=m.list[++m.cursor];
        if(expected)redo++;sameState(result,expected);if(result)current=result;
      }
      modelTrim(m,limit,budget);
      assert.equal(h.canUndo,m.cursor>0);assert.equal(h.canRedo,m.cursor<m.list.length-1);
      assert.deepEqual(h.past.map(s=>s.mix.name),m.list.slice(0,m.cursor).map(s=>s.mix.name));
      assert.deepEqual(h.future.map(s=>s.mix.name),m.list.slice(m.cursor+1).reverse().map(s=>s.mix.name));
      assert.ok(h.past.length+h.future.length<=limit);
      assert.ok(retainedBytes([...h.past,...h.future],current)<=budget);
      operations++;
    }
  }
  assert.equal(operations,40000);assert.ok(undo>0&&redo>0);
  console.log(JSON.stringify({operations,record,successfulUndo:undo,successfulRedo:redo}));
});

test('history counts full backing allocations once and excludes current shared storage',()=>{
  const bytes=new ArrayBuffer(32), backing=new ArrayBuffer(128);
  const track={bytes,audio:{channels:[new Float32Array(backing,0,2),new Float32Array(backing,8,2)]}};
  const clone={...track,id:'second'};
  const a={mix:{name:'a',tracks:[track,clone]},starts:[0,1]},b={mix:{name:'b',tracks:[clone]},starts:[2]},c={mix:{name:'c',tracks:[]},starts:[]};
  const exact=new MediaEditHistory(50,160);exact.record(a,b);exact.record(b,c);
  assert.equal(exact.past.length,2);assert.equal(retainedBytes(exact.past,c),160);
  sameState(exact.undo(c),b);sameState(exact.undo(b),a);
  const short=new MediaEditHistory(50,159);short.record(a,b);assert.equal(short.past.length,1);short.record(b,c);assert.equal(short.past.length,0);
});

// Real production arrangement edits, not mocked mixer metadata. A zero history
// byte budget must retain all edits that share the current source allocations.
import { decodePcm16Wav } from '../src/core/media.js';
import { encodeArrangement, renderArrangement, splitArrangementClip, trimArrangementClip } from '../src/core/arrangement.js';
function makeTrack(random,id,rate,channels){
  const count=64,bytes=new ArrayBuffer(44+count*channels*2),v=new DataView(bytes);
  for(const [offset,tag] of [[0,'RIFF'],[8,'WAVE'],[12,'fmt '],[36,'data']])new Uint8Array(bytes).set(new TextEncoder().encode(tag),offset);
  v.setUint32(4,bytes.byteLength-8,true);v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,channels,true);
  v.setUint32(24,rate,true);v.setUint32(28,rate*channels*2,true);v.setUint16(32,channels*2,true);v.setUint16(34,16,true);
  v.setUint32(40,count*channels*2,true);for(let i=0;i<count*channels;i++)v.setInt16(44+i*2,random(65536)-32768,true);
  return {id,name:id,bytes,audio:decodePcm16Wav(bytes),gain:0.75,pan:random(201)/100-1,mute:false,solo:false};
}
function fingerprint(s){const pcm=renderArrangement(s.mix,s.starts);return {package:encodeArrangement(s.mix,s.starts),left:pcm.getChannelData(0),right:pcm.getChannelData(1)};}
test('real arrangement trim, split and timeline histories restore byte-identical projects and stereo renders',()=>{
  let comparisons=0,frames=0;
  for(let i=0;i<48;i++){
    const random=rng(176001+i),rate=[8000,44100,48000][i%3];
    let current={mix:{name:'Song',masterGain:0.8,tracks:[makeTrack(random,'a',rate,1),makeTrack(random,'b',rate,2)]},starts:[0,12]};
    const h=new MediaEditHistory(50,0),snapshots=[fingerprint(current)];
    function record(next){h.record(current,next);current=next;snapshots.push(fingerprint(current));}
    function compare(want){const actual=fingerprint(current);assert.deepEqual(actual,want);comparisons++;frames+=actual.left.length*2;}
    record({...current,mix:trimArrangementClip(current.mix,current.starts,0,3,57)});
    record(splitArrangementClip(current.mix,current.starts,0,20));
    record(splitArrangementClip(current.mix,current.starts,1,40));
    for(let k=0;k<5;k++)record({...current,starts:current.starts.map((v,j)=>j===k%current.starts.length?v+1+random(20):v)});
    for(let k=snapshots.length-2;k>=0;k--){current=h.undo(current);compare(snapshots[k]);}
    assert.equal(h.undo(current),null);
    for(let k=1;k<snapshots.length;k++){current=h.redo(current);compare(snapshots[k]);}
    assert.equal(h.redo(current),null);
    current=h.undo(current);compare(snapshots.at(-2));
    const branch={...current,starts:current.starts.map(v=>v+33)};h.record(current,branch);current=branch;
    assert.equal(h.canRedo,false);assert.equal(h.redo(current),null);
    current=h.undo(current);compare(snapshots.at(-2));
  }
  assert.equal(comparisons,864);console.log(JSON.stringify({restoredProjects:comparisons,stereoSamples:frames}));
});
