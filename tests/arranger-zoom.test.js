import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openPage, useFakeStorage, wavFile, until, fire } from './recovery-page-rig.js';
import { selectedClipViewport, timelineViewport } from '../src/core/arrangement-view.js';

test('Arranger exposes a visible Zoom to selection action and keeps it disabled without a selected clip',async t=>{
  const markup=readFileSync(new URL('../arranger/index.html',import.meta.url),'utf8');
  assert.match(markup,/id="arr-zoom-selection"[^>]*disabled[^>]*>Zoom to selection/);
  useFakeStorage(t);
  const page=await openPage('arranger.js',{expose:['selectClip','state:()=>({mix,starts,revision,currentView})','encode:()=>encodeArrangement(mix,starts)','setBusy:value=>{busy=value;controls();}']});
  page.$('arr-view').value='fit';
  await until(()=>/No local arrangement saved/.test(page.text('arr-recovery')));
  assert.equal(page.$('arr-zoom-selection').disabled,true);
  page.$('arr-import').files=[await wavFile('Clip.wav')];await fire(page.$('arr-import'),'change');
  const before=page.api.encode(),revision=page.api.state().revision;
  page.api.selectClip(page.api.state().mix.tracks[0].id);
  assert.equal(page.$('arr-zoom-selection').disabled,false);
  await fire(page.$('arr-zoom-selection'),'click');
  assert.equal(page.$('arr-view').value,'selection');
  assert.equal(page.$('arr-view-start').disabled,true);
  assert.deepEqual(page.api.encode(),before);assert.equal(page.api.state().revision,revision);
  page.api.setBusy(true);
  assert.equal(page.$('arr-zoom-selection').disabled,true);
  page.$('arr-view').value='fit';await fire(page.$('arr-zoom-selection'),'click');
  assert.equal(page.$('arr-view').value,'fit','busy rejects programmatic activation too');
  page.api.setBusy(false);
  await fire(page.$('arr-zoom-selection'),'click');
  page.api.selectClip(null);
  assert.equal(page.$('arr-zoom-selection').disabled,true);
  assert.equal(page.$('arr-view').value,'fit');
});

test('selected viewport includes margins, clamps endpoints and safely frames zero/minimum lengths',()=>{
  const rate=8000;
  assert.deepEqual(selectedClipViewport(rate,80000,88000),{start:79200,end:88800,span:9600,maxOffsetSeconds:58.8});
  assert.deepEqual(selectedClipViewport(rate,0,8000),{start:0,end:9600,span:9600,maxOffsetSeconds:58.8});
  assert.deepEqual(selectedClipViewport(rate,472000,480000),{start:470400,end:480000,span:9600,maxOffsetSeconds:58.8});
  assert.deepEqual(selectedClipViewport(rate,0,480000),{start:0,end:480000,span:480000,maxOffsetSeconds:0});
  for(const [from,to] of [[0,0],[0,1],[100,100],[239999,240000],[479999,480000],[480000,480000]]){
    const view=selectedClipViewport(rate,from,to);
    assert.ok(view.start<=from&&view.end>=to);
    assert.ok(view.span>=800&&view.span<=480000);
    assert.ok(view.start>=0&&view.end<=480000);
  }
  for(const args of [[0,0,1],[8000,-1,1],[8000,2,1],[8000,0,480001],[8000,0,NaN],[8000,.5,1],[48001,0,1]])
    assert.throws(()=>selectedClipViewport(...args),RangeError);
  assert.deepEqual(timelineViewport(rate,88000,'fit'),{start:0,end:88000,span:88000,maxOffsetSeconds:0},'Fit arrangement remains unchanged');
});

test('10,000 repeated selected viewports remain finite, contain the range and stay within the timeline',()=>{
  let seed=0x1ce5;
  const random=max=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%(max+1);};
  for(let n=0;n<10000;n++){
    const rate=[8000,44100,48000][n%3],limit=rate*60;
    const from=random(limit),to=from+random(limit-from),view=selectedClipViewport(rate,from,to);
    assert.ok(Number.isSafeInteger(view.start)&&Number.isSafeInteger(view.end)&&Number.isSafeInteger(view.span));
    assert.ok(view.span>0&&view.start>=0&&view.end<=limit);
    assert.ok(view.start<=from&&view.end>=to);
    assert.equal(view.end-view.start,view.span);
    assert.deepEqual(selectedClipViewport(rate,from,to),view);
  }
});
