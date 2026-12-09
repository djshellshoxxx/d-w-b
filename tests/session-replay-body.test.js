import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {SessionHost,SessionClient} from '../src/core/session.js';
import {createProject,applyCommand} from '../src/core/project.js';
async function until(predicate){const end=performance.now()+2500;while(!predicate()){if(performance.now()>end)throw Error('fixture timed out');await delay(5);}}
async function fixture(t){
 const original=Object.getOwnPropertyDescriptor(globalThis,'navigator');
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request:async(name,opts,cb)=>cb({name})}}});
 let project=createProject(),revision=7,playing=false;const commands=[],actions=[],responses=[];
 const session=`r197-${crypto.randomUUID()}`,sender=crypto.randomUUID();
 const host=new SessionHost({session,getSnapshot:()=>({project,revision,mediaAttached:false,stats:{playing}}),
 onCommand:p=>{project=applyCommand(project,p);revision++;commands.push(p);},
 onAction:(a,p)=>{actions.push({action:a,payload:p});if(a==='play')playing=true;if(['stop','panic','pause'].includes(a))playing=false;}});
 const wire=new BroadcastChannel(`daewaeb:session:${session}`);
 wire.onmessage=({data})=>{if(data.type==='response')responses.push(data);};
 t.after(()=>{host.close();wire.close();if(original)Object.defineProperty(globalThis,'navigator',original);else delete globalThis.navigator;});
 assert.equal(await host.start(),true);
 const send=(type,extra={})=>wire.postMessage({app:'daewaeb',version:3,session,sender,epoch:host.epoch,to:host.id,type,...extra});
 send('hello',{kind:'mixer'});await until(()=>host.peers.has(sender));send('ready');await until(()=>host.peers.get(sender).state==='connected');
 async function request(requestId,action,payload,rev=revision){const n=responses.length;send('request',{requestId,action,payload,revision:rev,transportGeneration:host.transportGeneration,deadline:performance.timeOrigin+performance.now()+4000});await until(()=>responses.length>n);return responses[n];}
 return {request,commands,actions,host,send,responses};
}
test('wire: identical rename replay remains idempotent',async t=>{
 const f=await fixture(t),p={type:'project.rename',name:'First'};
 assert.equal((await f.request('id','command',p,7)).ok,true);
 const r=await f.request('id','command',p,7);assert.equal(r.ok,true);assert.equal(r.snapshot.revision,8);assert.equal(f.commands.length,1);
});
test('wire: changed rename with reused request ID must reject',async t=>{
 const f=await fixture(t);assert.equal((await f.request('id','command',{type:'project.rename',name:'First'},7)).ok,true);
 const r=await f.request('id','command',{type:'project.rename',name:'Second'},8);assert.equal(r.snapshot.project.name,'First');assert.equal(f.commands.length,1);assert.equal(r.ok,false,'Unapplied second rename acknowledged');
});
test('wire: changed preview pitch with reused request ID must reject',async t=>{
 const f=await fixture(t);assert.equal((await f.request('id','preview',{pitch:60,velocity:.8,duration:.3})).ok,true);
 const r=await f.request('id','preview',{pitch:72,velocity:.8,duration:.3});assert.equal(f.actions.length,1);assert.equal(f.actions[0].payload.pitch,60);assert.equal(r.ok,false,'Unplayed second note acknowledged');
});
test('wire: different action collision remains rejected',async t=>{
 const f=await fixture(t);assert.equal((await f.request('id','stop')).ok,true);assert.equal((await f.request('id','panic')).ok,false);assert.equal(f.actions.length,1);
});
test('candidate: equal body with different object key order replays, but different command revision does not',async t=>{
 const f=await fixture(t),p={type:'project.rename',name:'First'};
 const first=await f.request('id','command',p,7);assert.equal(first.ok,true);assert.equal(Object.hasOwn(first,'body'),false);
 const reordered=await f.request('id','command',{name:'First',type:'project.rename'},7);assert.equal(reordered.ok,true);assert.equal(Object.hasOwn(reordered,'body'),false);
 assert.equal((await f.request('id','command',p,8)).ok,false);assert.equal(f.commands.length,1);
});
test('candidate: malformed structured-clone bodies never inherit successful outcomes',async t=>{
 const f=await fixture(t),p={type:'project.rename',name:'First'};
 assert.equal((await f.request('id','command',p,7)).ok,true);
 const cyclic={type:'project.rename',name:'First'};cyclic.self=cyclic;
 for(const invalid of [cyclic,{...p,extra:undefined},{...p,extra:new Map()}, {...p,extra:NaN}, {...p,extra:'x'.repeat(512*1024)}, {...p,extra:new Uint8Array(1)}]){
  assert.equal((await f.request('id','command',invalid,7)).ok,false);
 }
 assert.equal(f.commands.length,1);assert.equal((await f.request('id','command',p,7)).ok,true);
});
test('candidate: full 512-note supported project command can be replayed without another mutation',async t=>{
 const f=await fixture(t);
 const notes=Array.from({length:512},(_,i)=>({id:`n${i}`.padEnd(80,'x'),beat:(i%32)/4,pitch:48+i%37,duration:0.25123456789012345,velocity:0.5123456789012345}));
 const p={type:'notes.set',notes};const first=await f.request('notes','command',p,7);assert.equal(first.ok,true);assert.equal(first.snapshot.project.notes.length,512);
 assert.equal((await f.request('notes','command',p,7)).ok,true);
 const changed=structuredClone(p);changed.notes[511].pitch=48+(changed.notes[511].pitch-47)%37;
 assert.equal((await f.request('notes','command',changed,7)).ok,false);assert.equal(f.commands.length,1);
});
test('candidate: Play replay still returns current stopped state without restarting',async t=>{
 const f=await fixture(t);assert.equal((await f.request('play','play')).snapshot.stats.playing,true);
 assert.equal((await f.request('stop','stop')).snapshot.stats.playing,false);
 const r=await f.request('play','play');assert.equal(r.ok,true);assert.equal(r.snapshot.stats.playing,false);assert.deepEqual(f.actions.map(a=>a.action),['play','stop']);
});
test('candidate: preview replay is idempotent; malformed new requests do not schedule',async t=>{
 const f=await fixture(t),p={pitch:60,velocity:.8,duration:.3};
 assert.equal((await f.request('p','preview',p)).ok,true);assert.equal((await f.request('p','preview',{duration:.3,velocity:.8,pitch:60})).ok,true);
 assert.equal((await f.request('p','preview',{...p,extra:42})).ok,false);assert.equal((await f.request('bad2','preview',{...p,velocity:NaN})).ok,false);
 assert.equal(f.actions.length,1);assert.equal((await f.request('new','preview',{...p,pitch:72})).ok,true);assert.equal(f.actions.length,2);
});
test('bounded: valid large commands discard old identities but retain outcomes and refuse ambiguous replay',async t=>{
 const f=await fixture(t);
 const notes=Array.from({length:512},(_,i)=>({id:`n${i}`.padEnd(80,'x'),beat:(i%32)/4,pitch:48+i%37,duration:.25123456789012345,velocity:.5123456789012345}));
 const p={type:'notes.set',notes};
 const first=await f.request('large-0','command',p,7);assert.equal(first.ok,true);
 for(let i=1;i<18;i++)assert.equal((await f.request(`large-${i}`,'command',p,7+i)).ok,true);
 assert.equal(f.host.responses.size,18);
 const retained=[...f.host.responses.values()].reduce((sum,e)=>sum+(typeof e.body==='string'?e.body.length:0),0);
 assert.ok(retained<=1024*1024);assert.ok([...f.host.responses.values()].some(e=>e.body===null));
 assert.equal((await f.request('large-0','command',p,7)).ok,false);
 assert.equal((await f.request('large-0','command',{type:'project.rename',name:'Changed'},25)).ok,false);
 assert.equal((await f.request('large-17','command',p,24)).ok,true);
 assert.equal(f.commands.length,18);
 assert.equal((await f.request('stop','stop')).ok,true);
});
test('compatible: synthetic callback can receive a JSON-shaped empty preview; changed body never inherits success',async t=>{
 const f=await fixture(t);
 assert.equal((await f.request('empty','preview',{})).ok,true);
 assert.equal((await f.request('empty','preview',{pitch:60,velocity:.8,duration:.3})).ok,false);
 assert.equal(f.actions.length,1);
 assert.equal((await f.request('empty','preview',{})).ok,true);
});
test('bounded: 256-outcome window retains newest entries and does not leak identity fields to wire',async t=>{
 const f=await fixture(t),p={pitch:60,velocity:.8,duration:.3};
 for(let i=0;i<257;i++){const r=await f.request(`p${i}`,'preview',p);assert.equal(r.ok,true);assert.equal(Object.hasOwn(r,'body'),false);}
 assert.equal(f.host.responses.size,256);
 assert.equal([...f.host.responses.keys()].some(k=>JSON.parse(k)[1]==='p0'),false);
 const replay=await f.request('p256','preview',p);assert.equal(replay.ok,true);assert.equal(Object.hasOwn(replay,'body'),false);
 assert.equal(f.actions.length,257);
});
test('failed command outcome cannot turn into success for a reused ID', async t => {
 const f=await fixture(t);
 assert.equal((await f.request('failed','command',{type:'project.rename',name:''},7)).ok,false);
 assert.equal((await f.request('failed','command',{type:'project.rename',name:'Valid'},7)).ok,false);
 assert.equal(f.commands.length,0);
 assert.equal((await f.request('fresh','command',{type:'project.rename',name:'Valid'},7)).ok,true);
 assert.equal(f.commands.length,1);
});
test('ordinary SessionClient can edit and preview, then cancel without protocol change', async t => {
 const f=await fixture(t);
 const client=new SessionClient('piano-roll',f.host.session);
 t.after(()=>client.close());
 await client.connect(); await until(()=>f.host.peers.get(client.id)?.state==='connected');
 await client.request('command',{type:'project.rename',name:'Client edit'});
 assert.equal(client.revision,8);
 await client.request('preview',{pitch:60,velocity:.8,duration:.3});
 await client.request('play'); await client.request('stop');
 assert.equal(client.stats.playing,false);
 assert.equal(f.commands.length,1);
 assert.deepEqual(f.actions.map(a=>a.action),['preview','play','stop']);
});
