import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {bindExactMixerControl} from '../src/exact-mixer-control.js';

class Input extends EventTarget {
  constructor() { super(); this.value='70'; this.min='0'; this.max='100'; }
  setCustomValidity(value) { this.validityMessage=value; }
  blur() { globalThis.document.activeElement=null; this.dispatchEvent(new Event('blur')); }
}
function fixture() {
  const input=new Input(), reset=new EventTarget(), commands=[], errors=[], drafts=[];
  let value=.7, owner={mode:'standalone', epoch:1};
  globalThis.document={activeElement:null};
  const control=bindExactMixerControl({input,reset,read:()=>value,defaultValue:.65,
    authority:()=>owner,sameAuthority:(a,b)=>a===b,
    submit:(v,a)=>{commands.push([v,a]); value=v;},report:m=>errors.push(m),draftChanged:(...d)=>drafts.push(d)});
  return {input,reset,commands,errors,drafts,control,get value(){return value;},
    focus(){document.activeElement=input; input.dispatchEvent(new Event('focus'));},
    edit(text){input.value=text;input.dispatchEvent(new Event('input'));},
    commit(){input.dispatchEvent(new Event('change'));},
    changeOwner(mode='connected'){owner={mode,epoch:2};}};
}
const key=(target,key)=>target.dispatchEvent(Object.assign(new Event('keydown',{cancelable:true}),{key}));

test('Mixer exposes exact labelled gain/pan inputs and reset buttons instead of readouts alone',()=>{
  const source=readFileSync(new URL('../src/tools.js',import.meta.url),'utf8');
  const start=source.indexOf('function channelMarkup('), end=source.indexOf('function mixerMarkup(');
  const markup=runInNewContext(source.slice(start,end)+'\nchannelMarkup;');
  const track=markup('keys','Keys','Synth',1), master=markup('master','Master','Bus',0);
  for(const field of ['gain','pan']) {
    assert.match(track,new RegExp(`id="keys-${field}-exact" type="number"`));
    assert.match(track,new RegExp(`id="keys-${field}-reset"`));
  }
  assert.match(master,/id="master-gain-exact"/);
  assert.doesNotMatch(master,/master-pan-exact/);
});

test('Exact percent commits once, matches range resolution, and reset uses the project default',()=>{
  const f=fixture(); f.focus(); f.edit('32'); f.commit();
  assert.equal(f.value,.32); assert.equal(f.commands.length,1);
  assert.equal(f.drafts.at(-1)[0],false);
  f.reset.dispatchEvent(new Event('click')); assert.equal(f.value,.65);
  f.input.blur(); f.control.sync(); assert.equal(f.input.value,'65');
});

test('Empty, nonfinite and out-of-range values never dispatch a mix change',()=>{
  for(const text of ['', ' ', 'NaN', 'Infinity', '-1', '100.001', '32.125']) {
    const f=fixture();f.focus();f.edit(text);f.commit();
    assert.equal(f.commands.length,0,text);assert.equal(f.value,.7,text);
    assert.equal(f.errors.length,1,text);assert.equal(f.input.value,'70',text);
  }
});

test('Signed pan values use the same range and validation',()=>{
  const f=fixture();f.input.min='-100';f.focus();f.edit('-37');f.commit();
  assert.equal(f.value,-.37); f.edit('-100.001');f.commit();assert.equal(f.commands.length,1);
});

test('A draft cannot cross ownership changes, even if typing continues after reconnect',()=>{
  const f=fixture();f.focus();f.edit('40');f.changeOwner();f.edit('50');f.commit();
  assert.equal(f.commands.length,0);assert.match(f.errors[0],/ownership/);
  f.input.blur();f.focus();f.edit('50');f.commit();assert.equal(f.value,.5);
});

test('Disconnected controls refuse edits and Escape discards drafts without a command',()=>{
  const f=fixture();f.focus();f.edit('12');key(f.input,'Escape');
  assert.equal(f.input.value,'70');assert.equal(f.commands.length,0);assert.equal(f.drafts.at(-1)[0],false);
  f.changeOwner('disconnected');f.focus();f.edit('12');f.commit();assert.equal(f.commands.length,0);
});

test('1,000 edit/cancel/reset/authority transitions keep values finite and do not dispatch stale drafts',()=>{
  const f=fixture();
  for(let i=0;i<1000;i++) {
    f.focus();f.edit(String(i%101));
    if(i%4===0){key(f.input,'Escape');}
    else if(i%4===1){f.changeOwner();f.commit();}
    else if(i%4===2){f.commit();}
    else {f.reset.dispatchEvent(new Event('click'));}
    f.input.blur();f.control.sync();
    assert.ok(Number.isFinite(f.value));assert.ok(f.value>=0&&f.value<=1);
    assert.equal(f.drafts.at(-1)[0],false);
  }
  assert.equal(f.commands.length,500);
});
