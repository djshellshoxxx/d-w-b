import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage, useFakeStorage, wavFile, until, fire } from './recovery-page-rig.js';

async function loaded(t) {
  useFakeStorage(t);
  const page = await openPage('arranger.js', { expose: ['state:()=>({mix,starts,revision})', 'selectClip', 'selection', 'encode:()=>encodeArrangement(mix,starts)'] });
  page.$('arr-view').value = 'fit';
  await until(() => /No local arrangement saved/.test(page.text('arr-recovery')));
  page.$('arr-import').files = await Promise.all(['First.wav','Second.wav','Third.wav'].map(name => wavFile(name)));
  await fire(page.$('arr-import'), 'change');
  await until(() => /Local recovery saved/.test(page.text('arr-recovery')));
  return page;
}
function editGroup(row) { return row.children.find(child => child.className === 'editor-row arr-edit'); }

test('retired clip controls cannot edit another clip after removal shifts indices', async t => {
  const page = await loaded(t), stale = page.$('arr-start-1');
  const original = page.api.state();
  await fire(editGroup(page.$('arr-lanes').children[0]).children.at(-1), 'click');
  assert.equal(page.api.state().mix.tracks[1].name, 'Third.wav');
  const revision = page.api.state().revision;
  stale.value = '111';
  await fire(stale, 'change');
  assert.deepEqual(page.api.state().starts, [0, 0], 'the stale Second control must never move Third');
  assert.equal(page.api.state().revision, revision);
  assert.equal(page.api.state().mix.tracks[0].bytes, original.mix.tracks[1].bytes);
  assert.match(page.text('arr-feedback'), /changed|stale|retry/i);
});

test('single selection exposes current context without changing project bytes or history revision', async t => {
  const page=await loaded(t),before=page.api.encode(),revision=page.api.state().revision;
  const id=page.api.state().mix.tracks[0].id;
  page.api.selectClip(id);
  assert.equal(page.api.selection.id,id);
  assert.match(page.text('arr-inspector-title'),/First.wav/);
  assert.match(page.text('arr-inspector-summary'),/Start 0 frames.*length 8000 frames.*8000 Hz/);
  page.api.selectClip(page.api.state().mix.tracks[1].id);
  assert.match(page.text('arr-inspector-title'),/Second.wav/);
  await fire(page.$('arr-clear-selection'),'click');
  assert.equal(page.api.selection.id,null);
  assert.match(page.text('arr-inspector-summary'),/No clip selected.*Single-clip/);
  assert.deepEqual(page.api.encode(),before);
  assert.equal(page.api.state().revision,revision);
});

test('selection change restores a pending field and refuses its late change event',async t=>{
  const page=await loaded(t),[first,second]=page.api.state().mix.tracks;
  page.api.selectClip(first.id);
  const field=page.$('arr-start-0');
  await fire(field,'focus');field.value='111';await fire(field,'input');
  page.api.selectClip(second.id);
  assert.equal(field.value,'0');
  const revision=page.api.state().revision;
  field.value='222';await fire(field,'change');
  assert.deepEqual(page.api.state().starts,[0,0,0]);
  assert.equal(page.api.state().revision,revision);
  assert.match(page.text('arr-feedback'),/Stale edit refused/);
  await fire(page.$('arr-start-1'),'focus');page.$('arr-start-1').value='333';await fire(page.$('arr-start-1'),'change');
  assert.deepEqual(page.api.state().starts,[0,333,0]);
  assert.match(page.text('arr-inspector-summary'),/Start 333 frames/);
});

test('removal clears deleted selection and Undo cannot revive a retired control',async t=>{
  const page=await loaded(t),id=page.api.state().mix.tracks[1].id;
  page.api.selectClip(id);
  const stale=page.$('arr-start-1');
  await fire(stale,'focus');stale.value='123';await fire(stale,'input');
  await fire(page.$('arr-remove-1'),'click');
  assert.equal(page.api.selection.id,null);
  assert.match(page.text('arr-inspector-summary'),/No clip selected/);
  await fire(page.$('arr-undo'),'click');
  const revision=page.api.state().revision;
  stale.value='456';await fire(stale,'change');
  assert.deepEqual(page.api.state().starts,[0,0,0]);
  assert.equal(page.api.state().revision,revision);
});

test('held gesture that already committed cannot rebase late events after selection changes',async t=>{
  const page=await loaded(t),[first,second]=page.api.state().mix.tracks;
  page.api.selectClip(first.id);
  const field=page.$('arr-start-0');
  await fire(field,'pointerdown',{button:0,isPrimary:true});
  field.value='100';await fire(field,'input');await fire(field,'change');
  assert.equal(page.api.state().starts[0],100);
  page.api.selectClip(second.id);
  const revision=page.api.state().revision;
  for(let repeat=0;repeat<10;repeat++){
    field.value='200';await fire(field,'input');await fire(field,'change');
    assert.equal(page.api.state().starts[0],100);
    assert.equal(page.api.state().revision,revision);
  }
  await fire(field,'focus');field.value='300';await fire(field,'input');await fire(field,'change');
  assert.equal(page.api.state().starts[0],100,'focus alone must not renew stale intent');
  await fire(field,'keydown',{key:'ArrowUp',repeat:false});
  field.value='101';await fire(field,'input');await fire(field,'change');
  assert.equal(page.api.state().starts[0],101,'a fresh editing key starts new intent');
  page.api.selectClip(first.id);page.api.selectClip(second.id);
  field.value='300';await fire(field,'input');await fire(field,'change');
  assert.equal(page.api.state().starts[0],101);
  await fire(field,'paste');field.value='102';await fire(field,'input');await fire(field,'change');
  assert.equal(page.api.state().starts[0],102,'explicit paste starts a fresh text edit');
});

test('a canceled source-range draft stays refused until a deliberate fresh editing gesture',async t=>{
  const page=await loaded(t),[first,second]=page.api.state().mix.tracks;
  page.api.selectClip(first.id);
  const field=page.$('arr-trim-from-0'),apply=page.$('arr-trim-apply-0');
  await fire(field,'focus');field.value='100';await fire(field,'input');
  page.api.selectClip(second.id);
  const revision=page.api.state().revision;
  for(let repeat=0;repeat<10;repeat++){
    field.value='200';await fire(field,'input');await fire(apply,'click');
    assert.equal(page.api.state().revision,revision);
    assert.equal(field.value,'0');
  }
  await fire(field,'focus');field.value='300';await fire(field,'input');await fire(apply,'click');
  assert.equal(page.api.state().revision,revision,'focus alone cannot rearm canceled trim');
  await fire(field,'keydown',{key:'1',repeat:false});field.value='100';await fire(field,'input');await fire(apply,'click');
  assert.deepEqual(page.api.state().mix.tracks[0].trim,[100,8000]);
});
