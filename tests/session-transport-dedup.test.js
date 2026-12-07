import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionHost, SessionClient } from '../src/core/session.js';
import { createProject } from '../src/core/project.js';

async function until(predicate) {
  const deadline = performance.now() + 2500;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Transport fixture did not reach expected state');
    await delay(5);
  }
}

test('urgent duplicate is reserved while in flight and conflicting replay never reports success', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable:true, value:{locks:{request:async(name,opts,callback)=>callback({name})}} });
  const session = `dedup-${crypto.randomUUID()}`, project = createProject();
  let release, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const host = new SessionHost({session, getSnapshot:()=>({project,revision:0,mediaAttached:false,stats:{}}),
    onCommand:()=>assert.fail('Unexpected command'), onAction:async()=>{calls++; await gate;} });
  const peer = new SessionClient('mixer',session), wire = new BroadcastChannel(`daewaeb:session:${session}`);
  const packets = [], responses = [];
  wire.onmessage = ({data}) => {if(data.type==='request') packets.push(data); if(data.type==='response') responses.push(data);};
  t.after(async()=>{release();peer.close();host.close();wire.close();if(original)Object.defineProperty(globalThis,'navigator',original);else delete globalThis.navigator;});
  await host.start(); await peer.connect(); await until(()=>host.peers.get(peer.id)?.state==='connected');
  const stop = peer.request('stop'); stop.catch(()=>{});
  await until(()=>calls===1 && packets.length===1);
  const packet = packets[0];
  wire.postMessage(packet); wire.postMessage(packet);
  await delay(75);
  assert.equal(calls,1); assert.equal(host.transportGeneration,1); assert.equal(responses.length,0);
  release(); await stop; await until(()=>responses.length===1);
  wire.postMessage(packet); await until(()=>responses.length===2);
  assert.equal(responses[1].ok,true); assert.equal(calls,1);
  wire.postMessage({...packet,action:'panic'}); await until(()=>responses.length===3);
  assert.equal(responses[2].ok,false); assert.match(responses[2].error,/identifier already used/i); assert.equal(calls,1);
  assert.equal(host.inFlight.size,0);
});

test('expired transport delivery and legacy packets cannot start playback; valid new Pause still works', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis,'navigator');
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request:async(name,opts,callback)=>callback({name})}}});
  const session=`deadline-${crypto.randomUUID()}`, project=createProject(), calls=[];
  const host=new SessionHost({session,getSnapshot:()=>({project,revision:0,mediaAttached:false,stats:{}}),onCommand:()=>{},onAction:action=>calls.push(action)});
  const client=new SessionClient('mixer',session), wire=new BroadcastChannel(`daewaeb:session:${session}`), responses=[];
  wire.onmessage=({data})=>{if(data.type==='response')responses.push(data);};
  t.after(()=>{client.close();host.close();wire.close();if(original)Object.defineProperty(globalThis,'navigator',original);else delete globalThis.navigator;});
  await host.start(); await client.connect(); await until(()=>host.peers.get(client.id)?.state==='connected');
  const packet={app:'daewaeb',version:3,session,sender:client.id,epoch:host.epoch,to:host.id,type:'request',action:'play',requestId:'expired',transportGeneration:0,deadline:performance.timeOrigin+performance.now()-100};
  wire.postMessage(packet); await until(()=>responses.length===1);
  assert.equal(responses[0].ok,false); assert.match(responses[0].error,/expired/i); assert.deepEqual(calls,[]);
  wire.postMessage({...packet,version:2,requestId:'old',deadline:performance.timeOrigin+performance.now()+4000});
  await delay(75); assert.deepEqual(calls,[]); assert.equal(responses.length,1);
  await client.request('pause'); assert.deepEqual(calls,['pause']); assert.equal(host.transportGeneration,1);
});
