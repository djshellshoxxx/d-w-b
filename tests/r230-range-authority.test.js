import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {ToolController} from '../src/core/tool-controller.js';
import {SessionHost} from '../src/core/session.js';
import {SnapshotStore} from '../src/core/persistence.js';
import {applyCommand} from '../src/core/project.js';

// A serialized transaction boundary, not an IndexedDB implementation. Native
// Node BroadcastChannel and full production SessionHost/Client/ToolController
// are used without replacing handshake, command, snapshot or teardown methods.
function storageFixture() {
  const records = new Map();
  let tail = Promise.resolve(), failNext = false, writes = 0, gate = null;
  const db = { transaction(_name,mode) {
    let release;
    const previous = tail;
    tail = new Promise(r=>{release=r});
    let aborted = false, staged = null;
    const tx = {abort(){aborted=true;},objectStore(){return {
      get(key){
        const req={};
        previous.then(async()=>{
          try {
            if(!aborted){req.result=structuredClone(records.get(key)); req.onsuccess();}
            if(staged && gate){const waiting = gate; gate = null; waiting.started(); await waiting.promise;}
            if(staged && failNext){failNext=false;tx.error=new DOMException('fixture quota','QuotaExceededError');aborted=true;}
            if(aborted){tx.onabort();return;}
            if(staged){records.set(staged.key,staged.value);writes++;}
            tx.oncomplete();
          } finally {release();}
        });
        return req;
      },
      put(value,key){assert.equal(mode,'readwrite');staged={key,value:structuredClone(value)};}
    };}};
    return tx;
  }};
  return {db, fail:()=>{failNext=true;}, writes:()=>writes, holdWrite(){
    let release, started; const promise = new Promise(r=>release=r); const entered = new Promise(r=>started=r);
    gate = {promise,started}; return {release,entered};
  }};
}
const rename=name=>({type:'project.rename',name});
async function until(predicate){const end=performance.now()+3000;while(!predicate()){if(performance.now()>end)throw Error('fixture timed out');await delay(2);}}
// Use live session authority with a controlled recovery boundary.
async function setup(t,kind){
  const original=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request:async(name,_opts,cb)=>cb({name})}}});
  globalThis.document=new EventTarget(); document.hidden=false; globalThis.location={search:''};
  const fixture=storageFixture(); const tool=new ToolController(kind); tool.store.database=async()=>fixture.db;
  const other=new SnapshotStore(tool.store.key);other.database=async()=>fixture.db;
  let host; const releases=[];
  t.after(async()=>{for(const r of releases)r();host?.close();await tool.close();await tool._saveQueue.catch(()=>{});delete globalThis.document;delete globalThis.location;if(original)Object.defineProperty(globalThis,'navigator',original);else delete globalThis.navigator;});
  await tool.init(); await tool.dispatch({type:'settings.set',values:{autosave:false,autosaveMs:5000}});
  await tool.dispatch(rename('Saved A')); await tool.checkpoint(); const before=await other.read();
  let remote=applyCommand(tool.project,rename('Remote B')), revision=100; const commands=[]; const session=`r230-${crypto.randomUUID()}`;
  host=new SessionHost({session,getSnapshot:()=>({project:remote,revision,mediaAttached:false,stats:{playing:false}}),onCommand:command=>{commands.push(command);remote=applyCommand(remote,command);revision++;},onAction:()=>{throw Error('Unexpected playback');}});
  assert.equal(await host.start(),true);
  await tool.dispatch(rename('Unsaved C'));
  const holdWrite=()=>{const h=fixture.holdWrite();releases.push(h.release);return h;};
  return {tool,host,other,before,fixture,session,holdWrite,commands,remote:()=>remote};
}
async function entered(gate,ms=3000){await Promise.race([gate.entered,delay(ms,undefined,{ref:false}).then(()=>{throw Error('expected storage write never began');})]);}
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
// Evaluate the production UI queue/slider functions. Only the DOM/timer
// and storage/lock boundaries are synthetic; the session handshake is native.
const source=readFileSync(new URL('../src/tools.js',import.meta.url),'utf8');
const guardedStart=source.indexOf('function editAuthority()');
const start=guardedStart>=0?guardedStart:source.indexOf('function enqueueAction(');
const end=source.indexOf('\nfunction updateRangeReadout(',start);
assert.ok(start>=0&&end>start,'UI queue source boundaries missing');
const excerpt=source.slice(start,end);
function ui(controller) {
  const range=new EventTarget(); const pendingRanges=new Map(); const errors=[];
  const ctx={controller,window:new EventTarget(),pendingRanges,pendingActions:0,commandChain:Promise.resolve(),$:()=>range,syncUnloadGuard(){},feedback(message,error){if(error) errors.push(message);},syncProject(){},updateRangeReadout(){},setTimeout:fn=>fn,clearTimeout(){}};
  const api=runInNewContext(excerpt+'\n({queueRange,flushRanges,enqueueAction,enqueue,drain:()=>commandChain})',ctx);
  api.queueRange('attack',attack=>({type:'instrument.set',values:{attack}}),()=>controller.project.instrument.attack);
  return {...api,errors,key(repeat=false){const event=new Event('keydown');Object.defineProperties(event,{key:{value:'ArrowRight'},repeat:{value:repeat}});range.dispatchEvent(event);},release(){const event=new Event('keyup');Object.defineProperty(event,'key',{value:'ArrowRight'});range.dispatchEvent(event);},input(gain){range.value=String(gain);range.dispatchEvent(new Event('input'));},value:()=>Number(range.value),block(promise){ctx.commandChain=promise;}};
}
const gain=p=>p.instrument.attack;
for(const kind of ['mixer','piano-roll']) {
  test(`${kind}: range input while connecting cannot modify remote project after handshake`,{timeout:8000},async t=>{
    const {tool,host,session,holdWrite,commands,remote}=await setup(t,kind);const view=ui(tool);const gate=holdWrite();const initial=gain(remote());
    const connect=tool.connect(session);connect.catch(()=>{});await entered(gate);assert.equal(tool.mode,'connecting');view.key();view.input(.13);
    gate.release();await connect;await until(()=>host.peers.get(tool.client.id)?.state==='connected');
    view.flushRanges();await view.drain();assert.equal(commands.length,0);assert.equal(gain(remote()),initial);
    view.key(true);view.input(.23);view.flushRanges();await view.drain();assert.equal(commands.length,0);assert.equal(gain(remote()),initial);assert.equal(view.value(),initial);view.release();
    view.key();view.input(.25);view.release();view.flushRanges();await view.drain();assert.equal(commands.length,1);assert.equal(gain(remote()),.25);
  });
  test(`${kind}: connected pending range cannot mutate detached local copy`,{timeout:8000},async t=>{
    const {tool,host,session,remote}=await setup(t,kind);const view=ui(tool);await tool.connect(session);await until(()=>host.peers.get(tool.client.id)?.state==='connected');const initial=gain(remote());
    view.key();view.input(.14);await tool.detach();const revision=tool.revision;view.flushRanges();await view.drain();assert.equal(gain(tool.project),initial);assert.equal(tool.revision,revision);
    view.key(true);view.input(.24);view.flushRanges();await view.drain();assert.equal(gain(tool.project),initial);assert.equal(tool.revision,revision);assert.equal(view.value(),initial);view.release();
    view.key();view.input(.26);view.release();view.flushRanges();await view.drain();assert.equal(gain(tool.project),.26);
  });
  test(`${kind}: deferred ordinary edit cannot cross connection authority`,{timeout:8000},async t=>{
    const {tool,host,session,holdWrite,commands,remote}=await setup(t,kind);const view=ui(tool);const gate=holdWrite();let release;view.block(new Promise(r=>release=r));
    const connect=tool.connect(session);connect.catch(()=>{});await entered(gate);view.enqueue(rename('Unintended remote rename'));gate.release();await connect;await until(()=>host.peers.get(tool.client.id)?.state==='connected');release();await view.drain();assert.equal(commands.length,0);assert.equal(remote().name,'Remote B');
  });
}
for(const kind of ['mixer','piano-roll']) {
  test(`${kind}: valid coalesced range and sequential edits stay with their original authority`,{timeout:8000},async t=>{
    const {tool,host,session,commands,remote,other}=await setup(t,kind);const view=ui(tool);
    view.key();view.input(.17);view.key(true);view.input(.33);view.release();view.flushRanges();await view.drain();assert.equal(gain(tool.project),.33);
    await tool.connect(session);await until(()=>host.peers.get(tool.client.id)?.state==='connected');assert.equal(gain((await other.read()).latest.project),.33);
    view.enqueue(rename('Valid remote edit'));view.key();view.input(.48);view.key(true);view.input(.52);view.release();view.flushRanges();await view.drain();assert.equal(commands.length,2);assert.equal(remote().name,'Valid remote edit');assert.equal(gain(remote()),.52);assert.deepEqual(view.errors,[]);
  });
}
