import test from 'node:test';
import assert from 'node:assert/strict';
const { AudioEngine } = await import(`../src/core/engine.js`);
const { createProject } = await import('../src/core/project.js');
const { encodeWav } = await import('../src/core/synthesis.js');
const { encodeMediaMix } = await import('../src/core/media-mix.js');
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
async function harness(t,config={}) {
  Context.all=[];Context.next=config;globalThis.AudioContext=Context;
  const e=new AudioEngine();const p=createProject();e.setProject(p);
  t.after(async()=>{for(const c of Context.all){c.config.closeGate?.resolve();c.config.resumeGate?.resolve();} clearInterval(e._timer);try{await e.close()}catch{}delete globalThis.AudioContext;});
  return {e,p};
}
function forceRollback(e) {
  const next=structuredClone(e.project);next.master.gain=.2;next.tracks[0].pan=.4;
  const graph=e.graph;let adopting=true;
  // Fail either immediate (suspended) or smooth adoption, then fail rollback.
  graph.channels.get('keys').pan.pan.cancelScheduledValues=()=>{adopting=false;throw Error('adoption failure')};
  const set=graph.master.gain.setValueAtTime.bind(graph.master.gain);
  graph.master.gain.setValueAtTime=(...args)=>{if(!adopting)throw Error('rollback failure');return set(...args)};
  assert.throws(()=>e.setProject(next),/adoption failure/);return graph;
}
async function mediaFixture() { const samples=new Float32Array(4800).fill(.1);const wav=await encodeWav({numberOfChannels:1,length:samples.length,sampleRate:48000,getChannelData:()=>samples}).arrayBuffer();return encodeMediaMix({name:'Fixture',masterGain:.8,tracks:[{id:'a',name:'A',gain:1,pan:0,mute:false,solo:false,bytes:wav}]}); }
test('actual engine starts, previews, stops and closes',async t=>{const {e}=await harness(t);await e.start();assert.equal(e.playing,true);assert.ok(e._voices.size);await e.preview(64);assert.ok(e._midiQueue.length);e.stop();assert.equal(e.playing,false);assert.equal(e._voices.size,0);const ctx=e.context;await e.close();assert.equal(ctx.state,'closed');assert.equal(e.getStats().state,'closed');});
test('recoverable adoption failure restores project and prior parameter values',async t=>{const {e}=await harness(t);await e.start();const old=e.project,ctx=e.context;const next=structuredClone(old);next.master.gain=.2;next.tracks[0].pan=.4;const pan=e.graph.channels.get('keys').pan.pan;pan.setTargetAtTime=()=>{throw Error('adoption failure')};assert.throws(()=>e.setProject(next),/adoption failure/);assert.equal(e.project,old);assert.equal(e.context,ctx);assert.equal(e.graph.master.gain.value,old.master.gain);assert.equal(e.playing,false);});
test('actual media bytes survive retirement, regenerate on explicit restart',async t=>{const {e,p}=await harness(t);e.setProject(p,await mediaFixture());await e.start();const old=e.project,media=e._media,buffer=e._mediaBuffer,ctx=e.context;const graph=forceRollback(e);assert.equal(e.project,old);assert.equal(e._media,media);assert.equal(e._mediaBuffer,null);assert.equal(e.playing,false);assert.equal(graph.analyser.connections.size,0);assert.equal(e.context,null);await e._retirement.promise;assert.equal(ctx.state,'closed');await e.start();assert.notEqual(e.context,ctx);assert.notEqual(e._mediaBuffer,buffer);assert.equal(e._media,media);assert.equal(e.playing,true);});
test('failed graph initialization blocks concurrent start and preview until closure',async t=>{const gate=deferred();const {e}=await harness(t,{failInit:true,closeGate:gate});const first=e.start();const firstResult=assert.rejects(first,/init failure/);await tick();const concurrent=e.preview(64);try{await assert.rejects(concurrent,/recovery is in progress/);assert.equal(Context.all.length,1);}finally{gate.resolve();await firstResult;}await e.start();assert.equal(Context.all.length,2);assert.equal(e.playing,true);});
test('failed initialization and failed context closure forbid a replacement',async t=>{const {e}=await harness(t,{failInit:true,failClose:true});await assert.rejects(e.start(),/init failure/);await assert.rejects(e.start(),/recovery failed/);assert.equal(Context.all.length,1);assert.equal(e.context,null);});
test('closing engine during retirement waits for original context closure',async t=>{const gate=deferred();const {e}=await harness(t,{closeGate:gate});await e.start();const ctx=e.context;forceRollback(e);let done=false;const closing=e.close().then(()=>done=true);try{await tick();assert.equal(done,false);assert.equal(ctx.closeCalls,1);await assert.rejects(e.start(),/closed/);}finally{gate.resolve();await closing;}assert.equal(ctx.state,'closed');assert.equal(e.getStats().state,'closed');});
test('failed retirement close is reported to caller, terminal close cannot restart',async t=>{const {e}=await harness(t,{failClose:true});await e.start();forceRollback(e);await e._retirement.promise;await assert.rejects(e.close(),/close failure/);await assert.rejects(e.start(),/closed/);assert.equal(Context.all.length,1);});
test('status events distinguish closing, ready and failed recovery without changing existing state enum',async t=>{const gate=deferred();const {e}=await harness(t,{closeGate:gate});await e.start();const statuses=[];e.addEventListener('statechange',ev=>statuses.push(ev.detail));forceRollback(e);try{assert.equal(e.getStats().recoveryState,'closing');assert.equal(statuses.at(-1).recoveryState,'closing');assert.equal(e.getStats().state,'idle');}finally{gate.resolve();await e._retirement.promise;}assert.equal(statuses.at(-1).recoveryState,'ready');await e.start();e.context.config.failClose=true;forceRollback(e);await e._retirement.promise;assert.equal(statuses.at(-1).recoveryState,'failed');});
test('stale pending resume cannot start audio on a replacement context',async t=>{const gate=deferred();const {e}=await harness(t,{suspended:true,resumeGate:gate});const pending=e.start();const rejection=assert.rejects(pending,/context changed/);await tick();const ctx=e.context;forceRollback(e);await e._retirement.promise;await e.start();const fresh=e.context;gate.resolve();await rejection;assert.notEqual(ctx,fresh);assert.equal(e.context,fresh);assert.equal(e.playing,true);});
test('terminal close immediately disconnects and reentrant MIDI observer shares cleanup',async t=>{const gate=deferred();const {e}=await harness(t,{closeGate:gate});await e.start();const ctx=e.context,graph=e.graph;let reentered;let calls=0; e.addEventListener('midi',ev=>{if(ev.detail.data[1]===123){calls++;reentered??=e.close();}});const closing=e.close();try{assert.equal(graph.analyser.connections.size,0);assert.equal(e.context,null);assert.equal(calls,2);assert.ok(reentered);assert.equal(e.getStats().recoveryState,'closing');await tick();assert.equal(ctx.closeCalls,1);}finally{gate.resolve();await closing;await reentered;}assert.equal(ctx.closeCalls,1);assert.equal(e.getStats().recoveryState,'none');});

test('Stop with a failing voice cancellation retires graph, clears MIDI and resets position',async t=>{
  const {e}=await harness(t);await e.start();e.seek(2);const ctx=e.context,graph=e.graph;
  await e.preview(64);const voice=[...e._voices][0];voice.cancel=()=>{throw Error('cancel failure')};
  const statuses=[];e.addEventListener('statechange',ev=>statuses.push(ev.detail));
  assert.throws(()=>e.stop(),/cancel failure/);
  assert.equal(e.playing,false);assert.equal(e.getStats().beat,0);assert.equal(e.context,null);
  assert.equal(e._voices.size,0);assert.equal(e._midiQueue.length,0);assert.equal(graph.analyser.connections.size,0);
  assert.equal(statuses.at(-1).recoveryState,'closing');await e._retirement.promise;assert.equal(ctx.state,'closed');
});
test('Panic with a failing cancellation retires output and preserves playhead',async t=>{
  const {e}=await harness(t);await e.start();e.seek(3);const ctx=e.context,graph=e.graph;
  await e.preview(64);[...e._voices][0].cancel=()=>{throw Error('cancel failure')};
  assert.throws(()=>e.panic(),/cancel failure/);assert.equal(e.getStats().beat,3);assert.equal(e.context,null);
  assert.equal(graph.analyser.connections.size,0);assert.equal(e._midiQueue.length,0);await e._retirement.promise;assert.equal(ctx.state,'closed');
});
test('reentrant Stop from all-notes-off during start prevents attached media scheduling',async t=>{
  const {e,p}=await harness(t);e.setProject(p,await mediaFixture());await e.preview(64);const ctx=e.context;
  let stopped=false;e.addEventListener('midi',ev=>{if(!stopped&&ev.detail.data[1]===123){stopped=true;e.stop();}});
  await e.start();assert.equal(stopped,true);assert.equal(e.playing,false);assert.equal(e.getStats().beat,0);
  assert.equal(e._voices.size,0);assert.equal(e._midiQueue.length,0);assert.equal(ctx.lastSource,undefined);
});
test('reentrant close from all-notes-off during start does not use detached graph',async t=>{
  const {e,p}=await harness(t);e.setProject(p,await mediaFixture());await e.preview(64);const ctx=e.context;
  let closing;e.addEventListener('midi',ev=>{if(!closing&&ev.detail.data[1]===123)closing=e.close();});
  await e.start();assert.ok(closing);await closing;assert.equal(e.context,null);assert.equal(ctx.state,'closed');assert.equal(e._voices.size,0);
});

test('adoption rollback cancellation failure retains original retirement until closure',async t=>{
  const gate=deferred();const {e}=await harness(t,{closeGate:gate});await e.start();const ctx=e.context,old=e.project;
  await e.preview(64);[...e._voices][0].cancel=()=>{throw Error('cancel failure')};
  const next=structuredClone(old);next.master.gain=.2;e.graph.master.gain.setTargetAtTime=()=>{throw Error('adoption failure')};
  assert.throws(()=>e.setProject(next),/adoption failure/);assert.equal(e.project,old);assert.equal(e.context,null);
  try{await tick();assert.equal(ctx.closeCalls,1);await assert.rejects(e.start(),/recovery is in progress/);assert.equal(Context.all.length,1);}
  finally{gate.resolve();await e._retirement.promise;}
  assert.equal(ctx.state,'closed');await e.start();assert.equal(Context.all.length,2);
});
test('media replacement cancellation failure does not retain old context buffer',async t=>{
  const {e,p}=await harness(t);e.setProject(p,await mediaFixture());await e.start();const old=e.project,media=e._media,ctx=e.context;
  assert.ok(e._mediaBuffer);[...e._voices][0].cancel=()=>{throw Error('cancel failure')};
  assert.throws(()=>e.setProject(p,null),/cancel failure/);assert.equal(e.project,old);assert.equal(e._media,media);assert.equal(e._mediaBuffer,null);
  await e._retirement.promise;assert.equal(ctx.state,'closed');await e.start();assert.ok(e._mediaBuffer);assert.equal(e._media,media);
});

function failAfterOscillatorStart(context) {
  const create=context.createOscillator.bind(context);
  const started=[];
  context.createOscillator=()=>{
    const oscillator=create();
    started.push(oscillator);
    oscillator.stop=()=>{throw Error('oscillator stop scheduling failure')};
    return oscillator;
  };
  return started;
}
test('R208 audition allocation failure retires graph even before voice registration',async t=>{
  const {e}=await harness(t);await e.preview(60);e.stop();const ctx=e.context,graph=e.graph;
  const started=failAfterOscillatorStart(ctx);
  await assert.rejects(e.preview(64),/oscillator stop scheduling failure/);
  assert.equal(started.length,1);assert.equal(started[0].started,true);
  assert.equal(e.context,null);assert.equal(graph.analyser.connections.size,0);assert.equal(e._timer,null);
  assert.equal(e._midiQueue.length,0);assert.equal(e.playing,false);
  await e._retirement.promise;assert.equal(ctx.state,'closed');await e.preview(64);assert.notEqual(e.context,ctx);
});
test('R208 initial scheduling failure retires graph before untracked source can persist',async t=>{
  const {e,p}=await harness(t);e.setProject(p,await mediaFixture());await e.preview(60);e.stop();
  const ctx=e.context,graph=e.graph,old=e.project,media=e._media;
  const started=failAfterOscillatorStart(ctx);
  await assert.rejects(e.start(),/oscillator stop scheduling failure/);
  assert.ok(started.some(n=>n.started));assert.equal(e.context,null);assert.equal(graph.analyser.connections.size,0);
  assert.equal(e._voices.size,0);assert.equal(e._timer,null);assert.equal(e.playing,false);
  assert.equal(e.project,old);assert.equal(e._media,media);await e._retirement.promise;assert.equal(ctx.state,'closed');
  await e.start();assert.equal(e.playing,true);assert.notEqual(e.context,ctx);
});
test('R208 later scheduler failure retires graph and cannot repeat failed scheduling',async t=>{
  const {e}=await harness(t);await e.start();const ctx=e.context,graph=e.graph;
  const started=failAfterOscillatorStart(ctx);
  // Reposition the synthetic clock/cursor to a known note onset without using seek (which calls _tick).
  e._anchorBeat=0;e._anchorTime=ctx.currentTime+0.025;e._cursor=0;
  assert.throws(()=>e._tick(),/oscillator stop scheduling failure/);
  assert.ok(started.some(n=>n.started));assert.equal(e.context,null);assert.equal(graph.analyser.connections.size,0);
  assert.equal(e._timer,null);assert.equal(e.playing,false);const count=started.length;e._tick();assert.equal(started.length,count);
  await e._retirement.promise;assert.equal(ctx.state,'closed');
});
test('R208 native interval contains scheduling rejection and publishes recovery status',async t=>{
  const {e}=await harness(t);await e.start();const ctx=e.context,graph=e.graph;
  const started=failAfterOscillatorStart(ctx),statuses=[];
  e.addEventListener('statechange',ev=>statuses.push(ev.detail.recoveryState));
  e._anchorBeat=0;e._anchorTime=ctx.currentTime+0.025;e._cursor=0;
  const deadline=Date.now()+500;
  while(e.context&&Date.now()<deadline) await new Promise(r=>setTimeout(r,5));
  assert.ok(started.some(n=>n.started));assert.equal(e.context,null);assert.equal(e._timer,null);
  assert.equal(graph.analyser.connections.size,0);await e._retirement.promise;
  assert.ok(statuses.includes('closing'));assert.equal(statuses.at(-1),'ready');assert.equal(ctx.state,'closed');
});
test('R208 edit-triggered scheduling failure restores prior project and retains retirement',async t=>{
  const {e}=await harness(t);await e.start();const ctx=e.context,old=e.project,graph=e.graph;
  const started=failAfterOscillatorStart(ctx);const next=structuredClone(old);next.transport.bpm=old.transport.bpm+1;
  const observed=[];e.addEventListener('statechange',()=>observed.push(e.project));
  assert.throws(()=>e.setProject(next),/oscillator stop scheduling failure/);
  assert.ok(started.some(n=>n.started));assert.equal(e.project,old);assert.equal(e.context,null);
  assert.equal(graph.analyser.connections.size,0);assert.ok(observed.length);assert.ok(observed.every(p=>p===old));
  await e._retirement.promise;assert.equal(ctx.state,'closed');await e.start();assert.notEqual(e.context,ctx);
});

for (const boundary of ['creation', 'start', 'disconnect']) {
  test(`media loop failure at ${boundary} distinguishes contained from unsafe graph state`, async t => {
    const {e,p}=await harness(t);
    p.notes=[];p.drums=[];p.transport.metronome=false;p.transport.loopEnd=1;p.master.gain=.6;
    e.setProject(p,await mediaFixture());await e.start();
    const ctx=e.context,graph=e.graph,old=e.project,media=e._media,buffer=e._mediaBuffer,source=ctx.lastSource;
    ctx.currentTime+=.15;const position=e.getStats().beat;
    const create=ctx.createBufferSource;let failed;
    ctx.createBufferSource=function(){
      if(boundary==='creation')throw Error('media creation failure');
      failed=create.call(this);
      failed.start=()=>{failed.started=true;throw Error('media start failure');};
      if(boundary==='disconnect')failed.disconnect=()=>{throw Error('media disconnect failure');};
      return failed;
    };
    const next={...p,master:{gain:.3},transport:{...p.transport,loopStart:1.25,loopEnd:2}};
    const observed=[];e.addEventListener('statechange',ev=>observed.push({project:e.project,media:e._media,playing:ev.detail.playing,beat:ev.detail.beat}));
    assert.throws(()=>e.setProject(next),new RegExp(`media ${boundary} failure`));
    assert.equal(e.project,old);assert.equal(e._media,media);assert.equal(e.playing,false);assert.equal(e.getStats().beat,position);
    assert.equal(e._voices.size,0);assert.equal(e._midiQueue.length,0);assert.equal(source.stopped,true);assert.equal(source.connections.size,0);
    assert.ok(observed.length);assert.ok(observed.every(x=>x.project===old&&x.media===media&&!x.playing&&x.beat===position));
    if(boundary==='disconnect'){
      assert.equal(e.context,null);assert.equal(e._mediaBuffer,null);assert.equal(graph.analyser.connections.size,0);
      await e._retirement.promise;assert.equal(ctx.state,'closed');
      await e.start();assert.notEqual(e.context,ctx);assert.notEqual(e._mediaBuffer,buffer);
    }else{
      assert.equal(e.context,ctx);assert.equal(e.graph,graph);assert.equal(e._mediaBuffer,buffer);
      assert.equal(graph.master.gain.value,old.master.gain);
      if(failed){assert.equal(failed.started,true);assert.equal(failed.connections.size,0);}
      ctx.createBufferSource=create;await e.start();assert.equal(e.context,ctx);assert.equal(ctx.lastSource.buffer,buffer);
    }
    assert.equal(e.playing,true);assert.equal(e.project,old);assert.equal(e._media,media);
    const restarted=e.context.lastSource;e.setProject(next);
    assert.equal(e.project.transport.loopStart,1.25);assert.equal(e.project.transport.loopEnd,2);
    assert.equal(e.getStats().beat,1.25);assert.equal(e.playing,true);assert.equal(e._voices.size,1);
    assert.equal(restarted.connections.size,0);assert.equal(e.graph.master.gain.value,.3);
  });
}

test('start retires a graph whose authoritative mix cannot settle before scheduling',async t=>{
  const {e}=await harness(t);await e.start();e.stop();
  const graph=e.graph,context=e.context;
  graph.master.gain.setValueAtTime=()=>{throw Error('start mix failure')};
  await assert.rejects(e.start(),/start mix failure/);
  assert.equal(e.playing,false);assert.equal(e.context,null);assert.equal(e._voices.size,0);
  await e._retirement.promise;
  assert.equal(context.state,'closed');
});
