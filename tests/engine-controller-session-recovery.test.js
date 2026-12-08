import test from 'node:test';
import assert from 'node:assert/strict';
const { ProjectController } = await import(`../src/core/project-controller.js`);
const { SessionHost, SessionClient } = await import(`../src/core/session.js`);
function deferred() { let resolve, reject; const promise = new Promise((a,b)=>{resolve=a;reject=b}); return {promise,resolve,reject}; }
class Param {
  value=0;
  cancelScheduledValues() {}
  setValueAtTime(v) { this.value=v; }
  setTargetAtTime(v) { this.value=v; }
  linearRampToValueAtTime(v) { this.value=v; }
  exponentialRampToValueAtTime(v) { this.value=v; }
}
class Node extends EventTarget {
  connections=new Set(); gain=new Param(); pan=new Param(); frequency=new Param(); Q=new Param();
  connect(n) { this.connections.add(n); return n; }
  disconnect() { this.connections.clear(); }
  getFloatTimeDomainData(data) { data.fill(0); }
  start() { this.started=true; }
  stop() { this.stopped=true; }
}
class Context extends EventTarget {
  static all=[]; static next={};
  constructor() { super(); this.config=Context.next;Context.next={}; Context.all.push(this); this.state=this.config.suspended?'suspended':'running'; }
  currentTime=1; sampleRate=48000; destination=new Node(); closeCalls=0;
  createGain() { if(this.config.failInit) throw Error('init failure');return new Node(); }
  createStereoPanner() { return new Node(); }
  createAnalyser() { return new Node(); }
  createOscillator() { return new Node(); }
  createBiquadFilter() { return new Node(); }
  createBufferSource() { const n=new Node(); this.lastSource=n;return n; }
  createBuffer(channels,length,sampleRate) { const data=Array.from({length:channels},()=>new Float32Array(length));return {numberOfChannels:channels,length,sampleRate,getChannelData:i=>data[i]}; }
  async close() { this.closeCalls++;if(this.config.closeGate) await this.config.closeGate.promise;if(this.config.failClose) throw Error('close failure');this.state='closed';this.dispatchEvent(new Event('statechange')); }
  async resume() { if(this.config.resumeGate) await this.config.resumeGate.promise;this.state='running';this.dispatchEvent(new Event('statechange')); }
}
const tick=()=>new Promise(r=>setImmediate(r));
const delay = ms => new Promise(r => setTimeout(r, ms));
async function until(check) { const end = performance.now()+2000; while(!check()) { if(performance.now()>end) throw Error('fixture timed out'); await delay(5); } }
const rename = name => ({type:'project.rename',name});
const gain = value => ({type:'master.set',values:{gain:value}});
function state(c) { return structuredClone({project:c.project,engineProject:c.engine.project,history:c.history,future:c.future,revision:c.revision,dirty:c.dirty,saves:c.saves}); }
function setup(t,config={}) {
  Context.all=[]; Context.next=config; globalThis.AudioContext=Context;
  globalThis.document=new EventTarget();
  const c=new ProjectController('test:r209'); c.engine.setProject(c.project);
  c.saves=0; c.queueSave=()=>c.saves++;
  t.after(async()=>{for(const ctx of Context.all){ctx.config.closeGate?.resolve();ctx.config.resumeGate?.resolve();}clearInterval(c.engine._timer);try{await c.engine.close()}catch{}delete globalThis.AudioContext;delete globalThis.document;});
  return c;
}
function failMix(c,persistent=false) {
  const graph=c.engine.graph;
  graph.channels.get('keys').pan.pan.setTargetAtTime=()=>{throw Error('injected parameter failure')};
  if(persistent)graph.master.gain.setValueAtTime=()=>{throw Error('injected rollback failure')};
  return graph;
}
test('R209 standalone failed engine adoption preserves authoritative project, redo and revision, then explicit recovery works',async t=>{
  const c=setup(t);await c.dispatch(rename('First'));await c.undo();await c.play();
  const before=state(c),ctx=c.engine.context;const graph=failMix(c,true);
  await assert.rejects(c.dispatch(gain(.25)),/injected parameter failure/);
  assert.deepEqual(state(c),before);assert.equal(c.engine.playing,false);
  assert.equal(graph.analyser.connections.size,0);assert.equal(c.engine.context,null);
  await c.engine._retirement.promise;assert.equal(ctx.state,'closed');
  await c.redo();assert.equal(c.project.name,'First');assert.deepEqual(c.project,c.engine.project);
  await c.play();assert.notEqual(c.engine.context,ctx);assert.equal(c.engine.playing,true);
});
test('R209 native session returns old revision after actual controller and engine rejection, then accepts fresh edit',async t=>{
  const c=setup(t);await c.dispatch(rename('Initial'));await c.play();
  const navigatorDescriptor=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request:async(name,opts,cb)=>cb({name})}}});
  const host=new SessionHost({session:`r209-${crypto.randomUUID()}`,getSnapshot:()=>({project:c.project,revision:c.revision,mediaAttached:false,stats:c.getStats()}),onCommand:command=>c.dispatch(command),onAction:action=>c[action]()});
  const client=new SessionClient('mixer',host.session);const snapshots=[];client.addEventListener('snapshot',e=>snapshots.push(e.detail));
  t.after(async()=>{client.close();host.close();await host.queue;if(navigatorDescriptor)Object.defineProperty(globalThis,'navigator',navigatorDescriptor);else delete globalThis.navigator;});
  await host.start();await client.connect();await until(()=>host.peers.get(client.id)?.state==='connected');
  const before=state(c);failMix(c,true);await assert.rejects(client.request('command',gain(.25)),/injected parameter failure/);
  assert.deepEqual(state(c),before);assert.equal(client.revision,before.revision);
  assert.deepEqual(snapshots.at(-1).project,before.project);assert.equal(snapshots.at(-1).stats.playing,false);
  await c.engine._retirement.promise;await client.request('command',rename('Fresh'));
  assert.equal(c.project.name,'Fresh');assert.equal(client.revision,before.revision+1);assert.deepEqual(c.engine.project,c.project);
  await client.request('play',{});assert.equal(c.engine.playing,true);await client.request('stop',{});assert.equal(c.engine.playing,false);
});
test('R209 controller close exposes rejection to awaiting callers and reports ignored pagehide closure failures',async t=>{
  const c=setup(t,{failClose:true});await c.play();
  const statuses=[];c.addEventListener('status',()=>statuses.push(c.statusText));
  const closing=c.close();
  assert.ok(closing instanceof Promise,'controller must return the engine cleanup promise');
  await assert.rejects(closing,/close failure/);
  await tick();assert.equal(c.writable,false);assert.match(c.statusText,/Audio cleanup failed/);
  assert.ok(statuses.some(s=>s.includes('close failure')));
  assert.equal(c.close(),closing);
});
test('R209 ignored controller close does not escape as an unhandled rejection',async t=>{
  const c=setup(t,{failClose:true});await c.play();
  c.close(); // Match existing pagehide callers, which discard the return value.
  await tick();await tick();assert.match(c.statusText,/Audio cleanup failed: close failure/);
});
test('R209 synchronous status observer reentering close shares cleanup promise',async t=>{
  const c=setup(t);await c.play();const ctx=c.engine.context;let entered=false,reentered;
  c.addEventListener('status',()=>{if(!entered){entered=true;reentered=c.close();}});
  const closing=c.close();assert.equal(reentered,closing);await closing;assert.equal(ctx.closeCalls,1);
});
