import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {SessionHost,SessionClient} from '../src/core/session.js';
import {createProject,applyCommand} from '../src/core/project.js';
Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request:async(name,opts,callback)=>callback({name})}}});
async function until(fn){const start=performance.now();while(!fn()){if(performance.now()-start>2000)throw Error('fixture wait expired');await delay(5);}}
const result=p=>p.then(()=>({ok:true}),e=>({ok:false,error:e.message}));
async function fixture(fn){
 const session='r192-'+crypto.randomUUID();let project=createProject(), revision=1, playing=false, engineGeneration=0;
 const calls=[], gates=new Map(), sent=[]; const hold=k=>new Promise(r=>gates.set(k,r));
 const host=new SessionHost({session,getSnapshot:()=>({project,revision,mediaAttached:false,stats:{playing}}),onCommand:async cmd=>{calls.push(cmd.name);if(cmd.name==='Block')await hold('command');project=applyCommand(project,cmd);revision++;},onAction:async(action,payload)=>{calls.push(action);if(['stop','panic','pause'].includes(action)){engineGeneration++;playing=false;return;}const start=engineGeneration;if(payload?.block)await hold('audio');if(action==='play'&&start===engineGeneration)playing=true;}});
 const tap=new BroadcastChannel(`daewaeb:session:${session}`);tap.onmessage=({data})=>{if(data.type==='request')sent.push(data)};
 const clients=['mixer','piano-roll','mixer'].map(k=>new SessionClient(k,session));
 try{assert.equal(await host.start(),true);await Promise.all(clients.map(c=>c.connect()));await until(()=>[...host.peers.values()].filter(p=>p.state==='connected').length===3);await fn({host,clients,calls,gates,sent,playing:()=>playing,revision:()=>revision,project:()=>project,tap});}
 finally{for(const r of gates.values())r();await host.queue;for(const c of clients)c.close();host.close();tap.close();}
}
const block=c=>result(c.request('command',{type:'project.rename',name:'Block'}));
test('same-peer stop bypasses local and host queues, queued play is rejected, editing completes',()=>fixture(async({host,clients:[a,b],calls,gates,playing,revision})=>{
 const edit=block(a);await until(()=>gates.has('command'));const play=result(a.request('play'));const stop=result(a.request('stop'));await until(()=>calls.includes('stop'));assert.equal((await stop).ok,true);assert.equal(playing(),false);assert.equal(revision(),1);gates.get('command')();assert.equal((await edit).ok,true);assert.equal((await play).ok,false);assert.equal(revision(),2);assert.deepEqual(calls,['Block','stop']);await until(()=>b.transportGeneration===host.transportGeneration);assert.equal((await result(b.request('play'))).ok,true);assert.equal(playing(),true);
}));
test('cross-peer panic fences both host-queued and not-yet-sent starts',()=>fixture(async({host,clients:[a,b,c],calls,gates,sent,playing})=>{
 const edit=block(a);await until(()=>gates.has('command'));const queued=result(b.request('play'));await until(()=>sent.some(x=>x.action==='play'));const unsent=result(a.request('play'));const panic=result(c.request('panic'));await until(()=>calls.includes('panic'));assert.equal((await panic).ok,true);assert.equal(playing(),false);gates.get('command')();assert.equal((await edit).ok,true);assert.equal((await queued).ok,false);assert.equal((await unsent).ok,false);assert.deepEqual(calls,['Block','panic']);assert.equal(sent.filter(x=>x.action==='play').length,1);
}));
test('already-started asynchronous play is canceled by synthetic engine generation',()=>fixture(async({clients:[a,b],calls,gates,playing})=>{
 const play=result(a.request('play',{block:true}));await until(()=>gates.has('audio'));assert.equal((await result(b.request('panic'))).ok,true);assert.equal(playing(),false);gates.get('audio')();assert.equal((await play).ok,false);assert.equal(playing(),false);assert.deepEqual(calls,['play','panic']);
}));
test('host-queued start expires after real five-second timer; fresh start succeeds',()=>fixture(async({host,clients:[a,b],calls,gates,sent,playing})=>{
 const edit=block(a);await until(()=>gates.has('command'));const play=result(b.request('play'));await until(()=>sent.some(x=>x.action==='play'));assert.equal((await play).ok,false);assert.equal((await edit).ok,false);gates.get('command')();await until(()=>host.getSnapshot().revision===2);await host.queue;assert.deepEqual(calls,['Block']);assert.equal(playing(),false);assert.equal((await result(b.request('play'))).ok,true);assert.equal(playing(),true);
}));
test('wrong epoch and disconnected peer cannot stop or fence; duplicate request does not repeat cancellation',()=>fixture(async({host,clients:[a,b],calls,sent,tap})=>{
 const old=host.transportGeneration;const msg={app:'daewaeb',version:3,session:host.session,sender:a.id,epoch:'wrong',type:'request',to:host.id,requestId:crypto.randomUUID(),action:'panic'};tap.postMessage(msg);await delay(50);assert.equal(host.transportGeneration,old);host.disconnect(a.id);tap.postMessage({...msg,epoch:host.epoch});await delay(50);assert.equal(host.transportGeneration,old);assert.equal((await result(b.request('panic'))).ok,true);await until(()=>sent.some(x=>x.action==='panic'));tap.postMessage(sent.find(x=>x.action==='panic'));await delay(50);assert.equal(host.transportGeneration,old+1);assert.deepEqual(calls,['panic']);
}));
test('owner-local fence hook rejects stale generation even if sender has not processed broadcast; v2 packets ignored',()=>fixture(async({host,clients:[a,b],calls,tap})=>{
 const previous=host.transportGeneration;host.invalidateTransport();
 const envelope={app:'daewaeb',version:3,session:host.session,sender:a.id,epoch:host.epoch,to:host.id,type:'request',action:'play',requestId:crypto.randomUUID(),transportGeneration:previous,deadline:performance.timeOrigin+performance.now()+4000};
 tap.postMessage(envelope);await delay(50);assert.deepEqual(calls,[]);assert.equal(host.transportGeneration,previous+1);
 const old={...envelope,version:2,requestId:crypto.randomUUID(),action:'panic'};tap.postMessage(old);await delay(50);assert.deepEqual(calls,[]);assert.equal(host.transportGeneration,previous+1);
 await until(()=>b.transportGeneration===host.transportGeneration);assert.equal((await result(b.request('play'))).ok,true);assert.deepEqual(calls,['play']);
}));
