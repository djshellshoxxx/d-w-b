import test from 'node:test';
import assert from 'node:assert/strict';
import {MediaControlsView} from '../src/media-controls.js';

// Production view and listeners with DOM event seams; actual focus/layout are
// separately exercised by the native view helper. No audio/session claim here.
function setup(t, respond = async () => {}) {
  class Element extends EventTarget {
    constructor(tag) { super(); this.tagName=tag;this.children=[];this.dataset={};this.attrs=new Map(); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children=nodes; }
    setAttribute(key,value) {this.attrs.set(key,String(value));}
    getAttribute(key) {return this.attrs.get(key)??null;}
    set value(value) {this._value=String(value);}
    get value() {return this._value;}
  }
  const prior=Object.getOwnPropertyDescriptor(globalThis,'document');
  Object.defineProperty(globalThis,'document',{configurable:true,value:{createElement:tag=>new Element(tag)}});
  t.after(()=>prior?Object.defineProperty(globalThis,'document',prior):delete globalThis.document);
  const root=new Element('section');
  const state={attached:true,editable:true,revision:4,authority:{},epoch:'one',media:{name:'Source',masterGain:.8,
    tracks:[{id:'a',name:'First',gain:.75,pan:-.4,mute:false,solo:false}]}};
  const calls=[];
  const view=new MediaControlsView(root,{read:()=>state,dispatch:command=>{calls.push(command);return respond(command,state);}});
  t.after(()=>view.close());
  const find=(node,id)=>node.id===id?node:node.children.map(child=>find(child,id)).find(Boolean);
  const control=id=>{const found=find(root,id);assert.ok(found,`Missing control ${id}`);return found;};
  const emit=(id,type,props={})=>control(id).dispatchEvent(Object.assign(new Event(type,{cancelable:true}),props));
  const draft=(id,text)=>{emit(id,'pointerdown');emit(id,'focus');control(id).value=text;emit(id,'input');};
  return {root,state,calls,view,control,emit,draft};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const gain='media-track-0-gain-exact', pan='media-track-0-pan-exact', master='media-master-gain-exact';

test('focusing a numerical companion preserves the canceled-drag warning until a real edit',async t=>{
  const ui=setup(t);
  ui.draft('media-track-0-gain','0.5');
  ui.state.revision++;
  ui.view.render();
  assert.match(ui.control('media-controls-status').textContent,/unfinished stem edit was canceled/);
  ui.emit('media-track-0-gain','blur');
  ui.emit(gain,'focus');
  ui.control('media-track-0-gain').value='0.9';
  ui.emit('media-track-0-gain','input');ui.emit('media-track-0-gain','change');await flush();
  assert.equal(ui.calls.length,0,'the canceled pointer tail still cannot write');
  assert.match(ui.control('media-controls-status').textContent,/unfinished stem edit was canceled/);
  ui.emit(gain,'keydown',{key:'5',repeat:false});ui.control(gain).value='53';ui.emit(gain,'input');ui.emit(gain,'change');await flush();
  assert.equal(ui.calls.length,1,'a fresh explicit numerical edit remains usable');
});

test('attached exact gain, signed pan and submix preserve one revision-pinned command per commit',async t=>{
  const ui=setup(t,async(command,state)=>{if(command.id)Object.assign(state.media.tracks[0],command.values);else state.media.masterGain=command.values.gain;state.revision++;});
  for(const [id,value,expected] of [[gain,'53',{gain:.53}],[pan,'-32',{pan:-.32}],[master,'64',{gain:.64}]]) {
    const revision=ui.state.revision;
    ui.draft(id,value);ui.view.render();assert.equal(ui.control(id).value,value);
    ui.emit(id,'keydown',{key:'Enter'});await flush();ui.emit(id,'change');await flush();
    assert.deepEqual(ui.calls.at(-1),{type:id===master?'media.master.set':'media.track.set',expectedRevision:revision,...(id===master?{}:{id:'a'}),values:expected});
  }
  assert.equal(ui.calls.length,3);
});

test('whole-percent inputs reject empty, invalid, fractional and out-of-range drafts without writing',async t=>{
  const ui=setup(t);
  for(const id of [gain,pan,master])for(const value of ['', 'no', '1.5', '101', '-101', ...(id===pan?[]:['-1'])]) {
    ui.draft(id,value);ui.emit(id,'keydown',{key:'Enter'});await flush();
    assert.equal(ui.calls.length,0,`${id} ${value}`);
    assert.match(ui.control('media-controls-status').textContent,/whole percent/);
  }
});

test('no-op and Escape do not change playback or history, while reset uses gain1/pan0',async t=>{
  const ui=setup(t,async(command,state)=>{if(command.id)Object.assign(state.media.tracks[0],command.values);else state.media.masterGain=command.values.gain;state.revision++;});
  ui.draft(gain,'75');ui.emit(gain,'change');await flush();assert.equal(ui.calls.length,0);
  ui.draft(pan,'50');ui.emit(pan,'keydown',{key:'Escape'});ui.emit(pan,'change');await flush();assert.equal(ui.calls.length,0);assert.equal(ui.control(pan).value,'-40');
  for(const [id,expected]of[['media-track-0-gain-reset',{gain:1}],['media-track-0-pan-reset',{pan:0}],['media-master-gain-reset',{gain:1}]]) {
    ui.emit(id,'pointerdown');ui.emit(id,'click');await flush();assert.deepEqual(ui.calls.at(-1).values,expected);
  }
  ui.emit('media-master-gain-reset','click');await flush();assert.equal(ui.calls.length,3,'already-default reset is a no-op');
});

test('revision, authority, epoch and lost connection cancel numeric drafts and held tails',async t=>{
  for(const transition of [state=>state.revision++,state=>state.authority={},state=>state.epoch='two',state=>state.editable=false]) {
    const ui=setup(t);ui.draft(gain,'53');transition(ui.state);ui.view.render();
    ui.control(gain).value='54';ui.emit(gain,'keydown',{key:'4',repeat:true});ui.emit(gain,'input');ui.emit(gain,'change');await flush();
    assert.equal(ui.calls.length,0);assert.equal(ui.control(gain).value,'75');
  }
});

test('retired exact/reset nodes cannot edit replacement media with reused numeric indices',async t=>{
  const ui=setup(t);const retired=ui.control(gain),reset=ui.control('media-track-0-gain-reset');
  ui.draft(gain,'53');ui.state.media.tracks=[{...ui.state.media.tracks[0],id:'b',gain:.2}];ui.state.revision++;ui.view.render();
  retired.value='54';retired.dispatchEvent(new Event('change'));reset.dispatchEvent(new Event('click'));await flush();
  assert.equal(ui.calls.length,0);assert.equal(ui.control(gain).value,'20');
});

test('pending acknowledgements disable numeric/reset siblings and duplicate changes never write',async t=>{
  let finish;const ui=setup(t,()=>new Promise(resolve=>finish=resolve));
  ui.draft(gain,'53');ui.emit(gain,'change');
  for(const id of [gain,pan,master,'media-track-0-gain-reset'])assert.equal(ui.control(id).disabled,true);
  ui.emit(gain,'change');ui.emit('media-track-0-gain-reset','click');assert.equal(ui.calls.length,1);
  finish();await flush();assert.equal(ui.control(gain).disabled,false);
});

test('reset pointer intent discards an unfinished number draft before native blur/change',async t=>{
  const ui=setup(t);ui.draft(gain,'53');ui.emit('media-track-0-gain-reset','pointerdown');ui.emit(gain,'change');ui.emit(gain,'blur');ui.emit('media-track-0-gain-reset','click');await flush();
  assert.deepEqual(ui.calls,[{type:'media.track.set',expectedRevision:4,id:'a',values:{gain:1}}]);
});

test('rejected exact command cancels repeated key tails until a deliberate fresh key',async t=>{
  const ui=setup(t,async()=>{throw new Error('Rejected state; retry.');});
  ui.draft(gain,'53');ui.emit(gain,'change');await flush();assert.equal(ui.calls.length,1);
  ui.emit(gain,'focus'); // retainFocus may restore the disabled field without new editing intent.
  ui.emit(gain,'keydown',{key:'3',repeat:true});ui.control(gain).value='53';ui.emit(gain,'input');ui.emit(gain,'change');await flush();assert.equal(ui.calls.length,1);
  ui.emit(gain,'keydown',{key:'4',repeat:false});ui.control(gain).value='54';ui.emit(gain,'input');ui.emit(gain,'change');await flush();assert.equal(ui.calls.length,2);
});

test('successful settlement and replacement cannot rebase a restored-focus repeat tail',async t=>{
  let finish;const ui=setup(t,()=>new Promise(resolve=>finish=resolve));
  ui.draft(gain,'53');ui.emit(gain,'change');assert.equal(ui.calls.length,1);
  // An accepted command is followed by a replacement while its acknowledgement
  // is pending. The same authority/epoch and reused track ID are deliberate.
  ui.state.revision+=2;ui.state.media={...ui.state.media,name:'Replacement',tracks:[{...ui.state.media.tracks[0],gain:.2}]};ui.view.render();
  finish();await flush();ui.emit(gain,'focus');
  ui.emit(gain,'keydown',{key:'3',repeat:true});ui.control(gain).value='53';ui.emit(gain,'input');ui.emit(gain,'change');await flush();
  assert.equal(ui.calls.length,1,'a successful old gesture tail must not edit the replacement');
  assert.equal(ui.control(gain).value,'20');
  ui.emit(gain,'keydown',{key:'4',repeat:false});ui.control(gain).value='54';ui.emit(gain,'input');ui.emit(gain,'change');
  assert.equal(ui.calls.length,2);assert.equal(ui.calls.at(-1).expectedRevision,6);
  finish();await flush();
});

test('initial numeric focus admits typing and a fresh editing key after Enter admits the next draft',async t=>{
  const ui=setup(t,async(command,state)=>{Object.assign(state.media.tracks[0],command.values);state.revision++;});
  ui.emit(gain,'focus');ui.control(gain).value='53';ui.emit(gain,'input');ui.emit(gain,'keydown',{key:'Enter'});await flush();
  assert.equal(ui.calls.length,1);ui.emit(gain,'focus');
  ui.emit(gain,'keydown',{key:'4',repeat:false});ui.control(gain).value='54';ui.emit(gain,'input');ui.emit(gain,'keydown',{key:'Enter'});await flush();
  assert.deepEqual(ui.calls.at(-1),{type:'media.track.set',expectedRevision:5,id:'a',values:{gain:.54}});assert.equal(ui.calls.length,2);
});

test('a deliberate paste starts fresh numeric intent after canceled-focus restoration',async t=>{
  const ui=setup(t);ui.draft(gain,'53');ui.state.revision++;ui.view.render();
  ui.emit(gain,'focus');ui.emit(gain,'paste');ui.control(gain).value='54';ui.emit(gain,'input');ui.emit(gain,'change');await flush();
  assert.deepEqual(ui.calls,[{type:'media.track.set',expectedRevision:5,id:'a',values:{gain:.54}}]);
});

test('a rejected existing range also refuses its held repeat tail before a fresh editing key',async t=>{
  const ui=setup(t,async()=>{throw new Error('Rejected state; retry.');});
  const id='media-track-0-gain';ui.emit(id,'pointerdown');ui.control(id).value='.53';ui.emit(id,'input');ui.emit(id,'change');await flush();
  ui.emit(id,'keydown',{key:'ArrowLeft',repeat:true});ui.control(id).value='.52';ui.emit(id,'input');ui.emit(id,'change');await flush();
  assert.equal(ui.calls.length,1);
  ui.emit(id,'keydown',{key:'ArrowLeft',repeat:false});ui.control(id).value='.52';ui.emit(id,'input');ui.emit(id,'change');await flush();
  assert.equal(ui.calls.length,2);
});

test('1000 exact edit/cancel cycles stay bounded and send control metadata only',async t=>{
  const ui=setup(t,async(command,state)=>{Object.assign(state.media.tracks[0],command.values);state.revision++;});
  const entryCount=ui.view.entries.length;
  for(let n=0;n<1000;n++) {
    ui.draft(gain,n%2?'53':'54');ui.emit(gain,'change');await flush();
    ui.draft(pan,'50');ui.emit(pan,'keydown',{key:'Escape'});
    assert.equal(ui.view.gestures.size,0);assert.equal(ui.view.entries.length,entryCount);assert.equal(ui.view.pending,false);
  }
  assert.equal(ui.calls.length,1000);
  // This view owns command metadata only. Byte identity is qualified by the
  // existing Bridge/media tests, not by this bounded DOM event seam.
  assert.ok(ui.calls.every(command=>!('audio' in command)&&!('bytes' in command)));
});
