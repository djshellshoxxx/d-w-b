import test from 'node:test';
import assert from 'node:assert/strict';
import {openPage,useFakeStorage,wavFile,until,fire} from './recovery-page-rig.js';
import {encodeMediaMix} from '../src/core/media-mix.js';
import {bindImportedExactControl,bindImportedRangeControl} from '../src/imported-mixer-controls.js';
const descendants=node=>[node,...(node?.children ?? []).flatMap(descendants)];
async function loaded(t) {
  useFakeStorage(t);
  const page=await openPage('mixer-media.js',{overrides:{bindKnobDrag(){},createDial:()=>({dial:{children:[]}})},expose:['snapshot:()=>({mix,editVersion,history:editHistory})']});
  await until(()=>/recovery ready/.test(page.text('media-recovery-state')));
  page.$('media-import').files=[await wavFile('First.wav'),await wavFile('Second.wav')];
  await fire(page.$('media-import'),'change');
  await until(()=>/recovery saved/.test(page.text('media-recovery-state')));
  return page;
}

test('Retired imported-track slider cannot edit the next track at the same index',async t=>{
  const page=await loaded(t);
  const first=page.$('media-tracks').children[0];
  const gain=descendants(first).find(node=>node.type==='range');gain.isConnected=true;
  await fire(gain,'focus');await fire(gain,'pointerdown',{button:0,isPrimary:true});
  const remove=first.children.at(-1);
  await fire(remove,'click');gain.isConnected=false;
  const before=page.api.snapshot();assert.equal(before.mix.tracks.length,1);
  gain.value='0.25';await fire(gain,'input');await fire(gain,'change');
  const after=page.api.snapshot();
  assert.equal(after.mix.tracks[0].name,'Second.wav');
  assert.equal(after.mix.tracks[0].gain,1);
  assert.equal(after.editVersion,before.editVersion);
  await fire(page.window,'pagehide');
});

for (const transition of ['append','remove','undo','replace']) {
  test(`A numerical draft cannot cross ${transition} or address replacement controls`,async t=>{
    const page=await loaded(t);
    const first=page.$('media-tracks').children[0];
    const number=descendants(first).find(node=>node.type==='number'&&node.dataset.mediaExact==='gain');number.isConnected=true;
    await fire(number,'focus');number.value='35';await fire(number,'input');
    const source=page.api.snapshot().mix.tracks[0].bytes;
    if(transition==='append') {page.$('media-import').files=[await wavFile('Third.wav')];await fire(page.$('media-import'),'change');}
    else if(transition==='replace'){page.$('media-open').files=[new File([encodeMediaMix(page.api.snapshot().mix)],'Replacement.daewaeb-mix')];await fire(page.$('media-open'),'change');}
    else if(transition==='remove') await fire(first.children.at(-1),'click');
    else await fire(page.$('media-undo'),'click');
    const state=page.api.snapshot();
    number.value='35';await fire(number,'change');
    assert.equal(page.api.snapshot().editVersion,state.editVersion);
    assert.deepEqual(page.api.snapshot().mix,state.mix);
    if(transition==='append')assert.equal(page.api.snapshot().mix.tracks[0].bytes,source);
    await fire(page.window,'pagehide');
  });
}

test('Numerical gain, pan and reset reuse existing immutable history and source bytes',async t=>{
  const page=await loaded(t);
  const first=page.$('media-tracks').children[0];
  const nodes=descendants(first), number=nodes.find(node=>node.type==='number'&&node.dataset.mediaExact==='gain');
  number.isConnected=true;
  const before=page.api.snapshot(),bytes=before.mix.tracks[0].bytes,audio=before.mix.tracks[0].audio;
  await fire(number,'focus');number.value='35';await fire(number,'input');await fire(number,'change');
  let state=page.api.snapshot();
  assert.equal(state.mix.tracks[0].gain,.35);assert.equal(state.editVersion,before.editVersion+1);
  assert.equal(state.mix.tracks[0].bytes,bytes);assert.equal(state.mix.tracks[0].audio,audio);
  number.value='35';await fire(number,'input');await fire(number,'change');
  assert.equal(page.api.snapshot().editVersion,state.editVersion,'no-op creates no history');
  for(const value of ['', '32.5','NaN','101','-1']) {
    number.value=value;await fire(number,'input');await fire(number,'change');
    assert.equal(page.api.snapshot().editVersion,state.editVersion,value);
  }
  const reset=nodes.find(node=>node?.dataset?.mediaReset==='gain');reset.isConnected=true;
  await fire(reset,'click');assert.equal(page.api.snapshot().mix.tracks[0].gain,1);
  await fire(page.$('media-undo'),'click');assert.equal(page.api.snapshot().mix.tracks[0].gain,.35);
  await fire(page.$('media-redo'),'click');assert.equal(page.api.snapshot().mix.tracks[0].gain,1);
  assert.equal(page.api.snapshot().mix.tracks[0].bytes,bytes);
  await fire(page.window,'pagehide');
});

class NumericInput extends EventTarget {
  constructor(){super();this.value='100';this.min='0';this.max='100';this.isConnected=true;this.ownerDocument={activeElement:null};}
  blur(){this.dispatchEvent(new Event('blur'));}
}
test('1,000 imported numerical edit/cancel/reset/stale cycles do not retain draft state',()=>{
  const input=new NumericInput(),reset=new NumericInput();
  let value=1,version=0,pending=false,commits=0,busy=false;
  const binding=bindImportedExactControl({input,reset,read:()=>value,capture:()=>version,
    isCurrent:origin=>!busy&&origin===version,defaultValue:1,
    commit:v=>{if(v!==value){value=v;version++;commits++;}},report:()=>{},draftChanged:d=>pending=d});
  for(let n=0;n<1000;n++){
    input.dispatchEvent(new Event('focus'));input.dispatchEvent(Object.assign(new Event('pointerdown'),{button:0,isPrimary:true}));input.value=String(n%100);input.dispatchEvent(new Event('input'));
    if(n%4===0)binding.cancel();
    else if(n%4===1){version++;input.dispatchEvent(new Event('change'));}
    else if(n%4===2)input.dispatchEvent(new Event('change'));
    else reset.dispatchEvent(new Event('click'));
    assert.equal(pending,false);assert.ok(value>=0&&value<=1);
  }
  assert.equal(commits,500);
  busy=true;input.value='42';input.dispatchEvent(new Event('focus'));input.dispatchEvent(new Event('input'));input.dispatchEvent(new Event('change'));assert.equal(value,1);
});

test('Canceled numerical tails cannot re-arm without fresh focus, pointer or editing key',()=>{
  const input=new NumericInput(),reset=new NumericInput();let value=1,version=0,calls=0;
  const binding=bindImportedExactControl({input,reset,read:()=>value,capture:()=>version,isCurrent:v=>v===version,
    defaultValue:1,commit:v=>{value=v;version++;calls++;},report:()=>{},draftChanged:()=>{}});
  input.dispatchEvent(new Event('focus'));input.value='20';input.dispatchEvent(new Event('input'));
  version++;binding.cancel();
  for(let n=0;n<100;n++){
    input.dispatchEvent(Object.assign(new Event('keydown'),{key:'2',repeat:true}));input.value='20';
    input.dispatchEvent(new Event('input'));input.dispatchEvent(new Event('change'));
  }
  assert.equal(calls,0);assert.equal(value,1);
  input.dispatchEvent(Object.assign(new Event('keydown'),{key:'2',repeat:false}));input.value='20';
  input.dispatchEvent(new Event('input'));input.dispatchEvent(new Event('change'));
  assert.equal(value,.2);assert.equal(calls,1);
});

test('Persistent master range admits held-key steps after its own synchronous render cancellation',()=>{
  const input=new NumericInput();input.min='0';input.max='1';input.value='1';
  let version=0,value=1,calls=0,binding;
  binding=bindImportedRangeControl({input,read:()=>value,capture:()=>({version}),isCurrent:v=>v.version===version,
    commit:v=>{value=v;version++;calls++;binding.cancel();},preview:()=>{},report:()=>{}});
  input.dispatchEvent(new Event('focus'));
  for(const next of [.99,.98,.97]){
    input.value=String(next);input.dispatchEvent(new Event('input'));input.dispatchEvent(new Event('change'));
  }
  assert.equal(value,.97);assert.equal(calls,3);
});

test('Clicking reset discards the unfinished typed draft before native blur/change',()=>{
  const input=new NumericInput(),reset=new NumericInput();let value=.6,version=0,calls=0;
  bindImportedExactControl({input,reset,read:()=>value,capture:()=>version,isCurrent:v=>v===version,
    defaultValue:1,commit:v=>{if(v!==value){value=v;version++;calls++;}},report:()=>{},draftChanged:()=>{}});
  input.dispatchEvent(new Event('focus'));input.value='20';input.dispatchEvent(new Event('input'));
  reset.dispatchEvent(Object.assign(new Event('pointerdown'),{button:0,isPrimary:true}));
  input.dispatchEvent(new Event('change'));input.dispatchEvent(new Event('blur'));reset.dispatchEvent(new Event('click'));
  assert.equal(value,1);assert.equal(calls,1);
});

test('Retired mute and remove controls cannot address a remaining track at a reused index',async t=>{
  const page=await loaded(t), first=page.$('media-tracks').children[0];
  const mute=descendants(first).find(node=>node.type==='checkbox'), remove=first.children.at(-1);
  await fire(remove,'click');const before=page.api.snapshot();
  mute.checked=true;await fire(mute,'change');await fire(remove,'click');
  const after=page.api.snapshot();
  assert.equal(after.mix.tracks.length,1);assert.equal(after.mix.tracks[0].name,'Second.wav');assert.equal(after.mix.tracks[0].mute,false);
  assert.equal(after.editVersion,before.editVersion);
  await fire(page.window,'pagehide');
});

test('Persistent master numerical draft cannot rebase after append, blur and automatic focus restoration',async t=>{
  const page=await loaded(t);
  const input=descendants(page.$('media-master-controls')).find(node=>node.type==='number');input.isConnected=true;
  await fire(input,'focus');input.value='40';await fire(input,'input');
  page.$('media-import').files=[await wavFile('Third.wav')];await fire(page.$('media-import'),'change');
  await fire(input,'blur');await fire(input,'focus');
  const version=page.api.snapshot().editVersion;
  input.value='40';await fire(input,'keydown',{key:'4',repeat:true});await fire(input,'input');await fire(input,'change');
  assert.equal(page.api.snapshot().mix.masterGain,1);assert.equal(page.api.snapshot().editVersion,version);
  await fire(input,'keydown',{key:'4',repeat:false});input.value='40';await fire(input,'input');await fire(input,'change');
  assert.equal(page.api.snapshot().mix.masterGain,.4);
  await fire(page.window,'pagehide');
});

test('Persistent master range draft cannot rebase after append, blur and automatic focus restoration',async t=>{
  const page=await loaded(t),input=page.$('media-master');input.isConnected=true;
  await fire(input,'focus');input.value='0.4';await fire(input,'input');
  page.$('media-import').files=[await wavFile('Third.wav')];await fire(page.$('media-import'),'change');
  await fire(input,'blur');await fire(input,'focus');const version=page.api.snapshot().editVersion;
  input.value='0.4';await fire(input,'keydown',{key:'ArrowDown',repeat:true});await fire(input,'input');await fire(input,'change');
  assert.equal(page.api.snapshot().mix.masterGain,1);assert.equal(page.api.snapshot().editVersion,version);
  await fire(input,'keydown',{key:'ArrowDown',repeat:false});input.value='0.4';await fire(input,'input');await fire(input,'change');
  assert.equal(page.api.snapshot().mix.masterGain,.4);
  await fire(page.window,'pagehide');
});

test('Removing a track focuses the remaining Remove button rather than newly inserted Reset controls',async t=>{
  const page=await loaded(t),first=page.$('media-tracks').children[0];
  const prototype=Object.getPrototypeOf(first),previousQuery=prototype.querySelector,previousFocus=prototype.focus;
  let focused=null;
  prototype.focus=function(){focused=this;};
  prototype.querySelector=function(selector){
    const buttons=descendants(this).filter(node=>node?.type==='button');
    if(selector==='button')return buttons[0]??null;
    if(selector==='button[data-media-remove]')return buttons.find(node=>Object.hasOwn(node.dataset,'mediaRemove'))??null;
    return previousQuery.call(this,selector);
  };
  t.after(()=>{prototype.querySelector=previousQuery;prototype.focus=previousFocus;});
  await fire(first.children.at(-1),'click');
  const remaining=page.$('media-tracks').children[0];
  const remove=descendants(remaining).find(node=>node?.textContent==='Remove track');
  assert.equal(focused,remove,'the next Remove action must stay reachable by keyboard after row rebuild');
  await fire(remove,'click');
  assert.equal(focused,page.$('media-import'),'empty bay returns focus to import');
  await fire(page.window,'pagehide');
});
