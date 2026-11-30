import test from 'node:test';
import assert from 'node:assert/strict';
import { ArrangementHistory } from '../src/core/arrangement-history.js';
function track(){return {bytes:new ArrayBuffer(8),audio:{channels:[new Float32Array(4)]}};}
function state(t,start=0){return {mix:{tracks:t,masterGain:1},starts:t.map(()=>start)};}
test('arrangement history retains original immutable media and isolated timeline offsets',()=>{
  const t=track(),a=state([t]),b=state([t],5),h=new ArrangementHistory();
  h.record(a,b);a.starts[0]=9;
  const u=h.undo(b);assert.equal(u.starts[0],0);assert.equal(u.mix.tracks[0],t);
  u.starts[0]=4;const r=h.redo(u);assert.equal(r.starts[0],5);assert.equal(r.mix.tracks[0],t);
});
test('arrangement history handles empty state, branch edits and entry bound',()=>{
  const t=track(),h=new ArrangementHistory(2),a=state([]),b=state([t]),c=state([t],1),d=state([t],2);
  h.record(a,b);h.record(b,c);h.record(c,d);
  assert.deepEqual(h.undo(d).starts,[1]);assert.deepEqual(h.undo(c).starts,[0]);assert.equal(h.undo(b),null);
  assert.equal(h.canRedo,true);h.record(b,a);assert.equal(h.canRedo,false);assert.deepEqual(h.undo(a).starts,[0]);
  const empty=new ArrangementHistory();empty.record(a,b);assert.deepEqual(empty.undo(b),a);
});
test('arrangement history bounds retained unique media, not repeated offsets',()=>{
  const t=track(),other=track(),h=new ArrangementHistory(50,23),a=state([t]),b=state([t],1),c=state([other]);
  h.record(a,b);assert.equal(h.canUndo,true);h.record(b,c);
  assert.equal(h.canUndo,false);assert.equal(h.canRedo,false);
});

test('trim metadata snapshots share buffers without consuming additional media budget',()=>{
  const t=track(),h=new ArrangementHistory(50,0),a=state([t]);
  const b=state([{...t,trim:[1,3]}]),c=state([{...t,trim:[2,4]}]);
  h.record(a,b);h.record(b,c);
  assert.deepEqual(h.undo(c).mix.tracks[0].trim,[1,3]);
  assert.equal(h.undo(b).mix.tracks[0],t);
  assert.deepEqual(h.redo(a).mix.tracks[0].trim,[1,3]);
});
