import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionClient } from '../src/core/session.js';
import { createProject } from '../src/core/project.js';

// Simulate a timer delivered just before the advertised absolute deadline.
// No real sleep or browser clock precision assumption is needed.
for (const action of ['play', 'preview']) {
  for (const outcome of ['timeout', 'response']) {
    test(`${action}: early timer does not reject before host deadline (${outcome})`, async t => {
      let time=1000;
      const previous=Object.getOwnPropertyDescriptor(performance,'now');
      Object.defineProperty(performance,'now',{configurable:true,value:()=>time});
      t.after(()=>{if(previous)Object.defineProperty(performance,'now',previous);else delete performance.now;});
      const scheduled=[],cleared=[];
      t.mock.method(globalThis,'setTimeout',(callback,ms)=>{const timer={callback,ms};scheduled.push(timer);return timer;});
      t.mock.method(globalThis,'clearTimeout',timer=>cleared.push(timer));
      const client=new SessionClient('mixer','timeout-fixture');
      client.mode='connected';client.host='host';client.epoch='epoch';
      let sent;client.send=(type,message)=>{assert.equal(type,'request');sent=message;};
      let settled=false;
      const operation=client.request(action,action==='preview'?{pitch:60}:undefined).then(()=>{settled=true;return 'ok';},error=>{settled=true;return error.message;});
      await Promise.resolve();assert.ok(sent);assert.equal(scheduled.length,1);assert.equal(scheduled[0].ms,5000);
      time=5999.5;scheduled[0].callback();await Promise.resolve();
      assert.equal(settled,false);assert.equal(client.pending.size,1);assert.equal(scheduled.length,2);assert.equal(scheduled[1].ms,1);
      if(outcome==='response'){
        client.receive({app:'daewaeb',version:3,session:client.session,sender:client.host,epoch:client.epoch,type:'response',to:client.id,transportGeneration:0,requestId:sent.requestId,ok:true,snapshot:{project:createProject(),revision:1,mediaAttached:false,stats:{playing:true}}});
        assert.equal(await operation,'ok');assert.ok(cleared.includes(scheduled[1]));
        scheduled[1].callback();assert.equal(scheduled.length,2,'stale timeout cannot rearm after acknowledgment');
      }else{
        time=6000.25;scheduled[1].callback();assert.match(await operation,/did not acknowledge/);
      }
      assert.equal(client.pending.size,0);
    });
  }
}
