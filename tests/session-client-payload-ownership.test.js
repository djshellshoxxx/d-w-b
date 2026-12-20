import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {SessionHost, SessionClient} from '../src/core/session.js';
import {createProject, applyCommand} from '../src/core/project.js';
async function until(fn) { const end = performance.now()+2000; while (!fn()) { if(performance.now()>end) throw new Error('fixture timeout'); await delay(5); } }
async function fixture(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis,'navigator');
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request:async(name,opts,cb)=>cb({name})}}});
  let project=createProject(), revision=1, entered=false, release;
  const gate=new Promise(resolve=>{release=resolve});
  const commands=[], actions=[];
  const host=new SessionHost({session:`r200-${crypto.randomUUID()}`,getSnapshot:()=>({project,revision,mediaAttached:false,stats:{playing:false}}),onCommand:async cmd=>{
    if(cmd.type==='project.rename'&&cmd.name==='Gate'){entered=true;await gate;}
    project=applyCommand(project,cmd);revision++;commands.push(structuredClone(cmd));
  },onAction:action=>{actions.push(action);}});
  const client=new SessionClient('piano-roll',host.session);
  t.after(()=>{release();client.close();host.close();if(original)Object.defineProperty(globalThis,'navigator',original);else delete globalThis.navigator;});
  await host.start();await client.connect();await until(()=>host.peers.get(client.id)?.state==='connected');
  return {host,client,commands,actions,release,entered:()=>entered,revision:()=>revision};
}
test('queued command owns nested payload from the time of request, not later caller mutation',async t=>{
  const f=await fixture(t);
  const first=f.client.request('command',{type:'project.rename',name:'Gate'});
  await until(f.entered);
  const payload={type:'master.set',values:{gain:0.25}};
  const second=f.client.request('command',payload);
  payload.values.gain=0.75;
  f.release();await first;await second;
  assert.deepEqual(f.commands[1],{type:'master.set',values:{gain:0.25}});
  assert.equal(f.revision(),3,'late envelope CAS must still follow acknowledged revision');
});
test('failed structured cloning does not retain pending request state',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.client.request('command',{type:'project.rename',name:()=>{}}),{name:'DataCloneError'});
  assert.equal(f.client.pending.size,0,'failed send leaked pending request and timeout');
  await f.client.request('command',{type:'project.rename',name:'Fresh'});
  assert.equal(f.commands.length,1);
});
test('synchronous transport send failure releases pending bookkeeping',async t=>{
  const f=await fixture(t);
  const send=f.client.send.bind(f.client);
  f.client.send=(type,values)=>{if(type==='request') throw new Error('fixture transport failure');return send(type,values);};
  await assert.rejects(f.client.request('command',{type:'project.rename',name:'Never sent'}),/fixture transport failure/);
  assert.equal(f.client.pending.size,0,'failed send leaked pending request and timeout');
  f.client.send=send;
  await f.client.request('command',{type:'project.rename',name:'Fresh'});
  assert.equal(f.commands.length,1);
});

test('urgent Stop still bypasses blocked editing and fences queued Play',async t=>{
  const f=await fixture(t);
  const first=f.client.request('command',{type:'project.rename',name:'Gate'});
  await until(f.entered);
  const obsolete=f.client.request('play');
  const rejected=assert.rejects(obsolete,/superseded/);
  await f.client.request('stop');
  assert.deepEqual(f.actions,['stop']);
  assert.equal(f.revision(),1,'edit still blocked');
  f.release();await first;await rejected;
  await f.client.request('play');
  assert.deepEqual(f.actions,['stop','play']);
});

test('maximum-size supported note edit owns all notes while urgent cancellation bypasses it', async t=>{
  const f=await fixture(t);
  const first=f.client.request('command',{type:'project.rename',name:'Gate'});
  await until(f.entered);
  const notes=Array.from({length:512},(_,i)=>({id:`n${i}`.padEnd(80,'x'),beat:(i%32)/4,pitch:48+i%37,duration:0.25123456789012345,velocity:0.5123456789012345}));
  const expected=structuredClone(notes);
  const second=f.client.request('command',{type:'notes.set',notes});
  notes[511].pitch=48+(notes[511].pitch-47)%37;
  notes.splice(0,1);
  await f.client.request('panic');
  assert.deepEqual(f.actions,['panic']);
  assert.equal(f.revision(),1,'the edit must remain stalled until explicitly released');
  f.release(); await first; await second;
  assert.deepEqual(f.commands[1],{type:'notes.set',notes:expected});
  assert.equal(f.revision(),3);
  assert.equal(f.client.pending.size,0);
});

test('failed clone is rejected at admission even while the ordinary queue is blocked',async t=>{
  const f=await fixture(t);
  const first=f.client.request('command',{type:'project.rename',name:'Gate'});
  await until(f.entered);
  const bad=f.client.request('command',{type:'project.rename',name:()=>{}});
  const refused=assert.rejects(bad,{name:'DataCloneError'});
  let timeout;
  try {
    await Promise.race([refused,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('invalid request waited behind the blocked edit')),500);})]);
  } catch (error) {
    f.release();
    await Promise.allSettled([first,refused]);
    throw error;
  } finally {clearTimeout(timeout);}
  assert.equal(f.client.pending.size,1,'only the blocked valid edit is pending');
  await f.client.request('stop');
  assert.deepEqual(f.actions,['stop']);
  f.release(); await first;
  await f.client.request('command',{type:'project.rename',name:'Fresh'});
  assert.equal(f.commands.length,2);
});

// The first request can time out after it actually starts. A subsequent
// never-sent command must not silently acquire a new five-second window.
test('client queue does not transmit an expired never-sent edit after an ambiguous predecessor', async t=>{
  const f=await fixture(t);
  const first=f.client.request('command',{type:'project.rename',name:'Gate'});
  const firstOutcome=first.then(()=>null,error=>error);
  await until(f.entered);
  // Leave a generous separation between the first acknowledgement timer
  // and the two subsequent admission deadlines.
  await delay(150);
  const second=f.client.request('command',{type:'project.rename',name:'Second'});
  const secondOutcome=second.then(()=>null,error=>error);
  const expired=f.client.request('command',{type:'project.rename',name:'Expired'});
  const expiredOutcome=expired.then(()=>null,error=>error);
  // Urgent cancellation must still execute before the blocked edit settles.
  await f.client.request('stop');
  assert.deepEqual(f.actions,['stop']);
  assert.match((await firstOutcome)?.message??'',/did not acknowledge/);
  // The second command has now been transmitted, but cannot execute until
  // the first callback settles; the third command remains in the client queue.
  await until(()=>f.client.pending.size===1);
  await delay(350);
  f.release();
  assert.match((await secondOutcome)?.message??'',/Project changed/);
  const outcome=await expiredOutcome;
  assert.match(outcome?.message??'',/Queued edit expired before sending/);
  assert.ok(!f.commands.some(cmd=>cmd.name==='Expired'),'expired edit must never reach the host');
  // The already-started first operation remains an explicitly unknown outcome,
  // so synchronize before the user's new explicit retry.
  assert.equal(f.revision(),2,'only the already-started edit completed');
  await until(()=>f.client.revision===f.revision());
  await f.client.request('command',{type:'project.rename',name:'Fresh'});
  assert.equal(f.commands.at(-1).name,'Fresh');
  assert.equal(f.client.pending.size,0);
});
