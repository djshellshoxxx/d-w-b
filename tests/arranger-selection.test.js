import test from 'node:test';
import assert from 'node:assert/strict';
import { createClipSelection } from '../src/arranger-selection.js';

test('clip selection resolves identity and rejects stale revisions, selections and removed clips',()=>{
  const state={tracks:[{id:'a'},{id:'b'}],revision:0,busy:false},selection=createClipSelection(()=>state);
  assert.equal(selection.id,null);
  assert.equal(selection.select('unknown'),false);
  selection.select('a');const token=selection.capture('a');
  assert.equal(selection.resolve(token),0);
  selection.select('b');assert.equal(selection.resolve(token),-1);
  const next=selection.capture('b');state.revision++;assert.equal(selection.resolve(next),-1);
  const current=selection.capture('b');state.busy=true;assert.equal(selection.resolve(current),-1);
  state.busy=false;state.tracks.shift();assert.equal(selection.resolve(current),0,'identity survives index changes only on the same revision');
  state.tracks=[];selection.reconcile();assert.equal(selection.id,null);assert.equal(selection.resolve(current),-1);
});

test('1,000 selection, deletion, restoration and project revision transitions reject all old intent',()=>{
  const state={tracks:[{id:'a'},{id:'b'}],revision:0,busy:false},selection=createClipSelection(()=>state);
  for(let i=0;i<1000;i++){
    selection.select('a');const token=selection.capture('a');
    if(i%3===0){selection.select('b');}
    else if(i%3===1){state.tracks=[{id:'b'}];state.revision++;selection.reconcile();}
    else{state.revision++;}
    assert.equal(selection.resolve(token),-1);
    state.tracks=[{id:'a'},{id:'b'}];state.revision++;selection.reconcile();
    const fresh=selection.capture('b');assert.equal(selection.resolve(fresh),1);
  }
});
