import test from 'node:test';
import assert from 'node:assert/strict';
import {createProject,applyCommand} from '../src/core/project.js';
import {ProjectController} from '../src/core/project-controller.js';
import {describeProjectEdit,historyButtonLabel,historyShortcut,restoreHistoryFocus} from '../src/tool-history-controls.js';
const event=(key,extra={})=>({key,ctrlKey:true,target:{closest:()=>null},...extra});

test('Platform history shortcuts map undo and both redo conventions',()=>{
  assert.equal(historyShortcut(event('z')),'undo');
  assert.equal(historyShortcut(event('Z',{shiftKey:true})),'redo');
  assert.equal(historyShortcut(event('y')),'redo');
  assert.equal(historyShortcut(event('z',{ctrlKey:false,metaKey:true})),'undo');
  assert.equal(historyShortcut(event('a')),null);
});
test('Inputs, inherited editability and shadow-path editors retain native history',()=>{
  for(const target of [{closest:()=>({})},{isContentEditable:true,closest:()=>null}])
    assert.equal(historyShortcut(event('z',{target})),null);
  assert.equal(historyShortcut(event('z',{composedPath:()=>[{closest:()=>null},{isContentEditable:true}]})),null);
});
test('Dialogs retain their own history scope even when a noneditable button is focused',()=>{
  for(const selector of ['dialog[open]','[role="dialog"]','[role="alertdialog"]']) {
    const target={closest:query=>query.includes(selector)?{}:null};
    assert.equal(historyShortcut(event('z',{target})),null);
  }
});
test('Held keys, IME, Alt, consumed keys and unmodified keys do not dispatch',()=>{
  for(const extra of [{repeat:true},{isComposing:true},{keyCode:229},{altKey:true},{defaultPrevented:true},{ctrlKey:false}])
    assert.equal(historyShortcut(event('z',extra)),null);
});
test('Labels describe the actual change in either direction, excluding timestamps',()=>{
  const before=createProject();
  for(const [command,label] of [
    [{type:'track.set',id:'keys',values:{gain:.32}},'Keys gain'],
    [{type:'track.set',id:'drums',values:{pan:-.4}},'Drums pan'],
    [{type:'master.set',values:{gain:.4}},'master gain'],
    [{type:'transport.set',values:{bpm:150}},'tempo'],
    [{type:'notes.set',notes:[]},'notes'],
    [{type:'project.rename',name:'Edited'},'project name'],
  ]) {
    const after=applyCommand(before,command);
    assert.equal(describeProjectEdit(before,after),label);
    assert.equal(historyButtonLabel('undo',after,before),'Undo '+label);
    assert.equal(historyButtonLabel('redo',before,after),'Redo '+label);
  }
  assert.equal(historyButtonLabel('undo',before,null),'Undo');
  assert.equal(describeProjectEdit(before,{...before,updatedAt:before.updatedAt+1}),'project edit');
});
test('Multi-field or imported-project changes receive an honest general label',()=>{
  const before=createProject(), after=structuredClone(before);
  after.name='Imported';after.notes=[];
  assert.equal(describeProjectEdit(before,after),'project edit');
});
test('1,000 real controller edit/undo/redo cycles retain exact state and meaningful labels',async()=>{
  const prior=globalThis.document;globalThis.document=new EventTarget();
  const controller=new ProjectController('test:tool-history');controller.queueSave=()=>{};
  try {
    for(let n=0;n<1000;n++) {
      const old=structuredClone(controller.project),gain=n%2?.32:.53;
      await controller.dispatch({type:'track.set',id:'keys',values:{gain}});
      const edited=structuredClone(controller.project);
      assert.equal(historyButtonLabel('undo',controller.project,controller.history.at(-1)),'Undo Keys gain');
      await controller.undo();assert.deepEqual(controller.project,old);
      assert.equal(historyButtonLabel('redo',controller.project,controller.future.at(-1)),'Redo Keys gain');
      await controller.redo();assert.deepEqual(controller.project,edited);
      assert.ok(controller.history.length<=50);
    }
  } finally {controller.close();if(prior===undefined)delete globalThis.document;else globalThis.document=prior;}
});

test('Only a focused history button becoming disabled restores focus to the opposite enabled action',()=>{
  const visits=[];
  const undo={disabled:true,focus:()=>visits.push('undo')},redo={disabled:false,focus:()=>visits.push('redo')};
  restoreHistoryFocus(undo,undo,redo);assert.deepEqual(visits,['redo']);
  undo.disabled=false;redo.disabled=true;restoreHistoryFocus(redo,undo,redo);assert.deepEqual(visits,['redo','undo']);
  restoreHistoryFocus({},undo,redo);assert.equal(visits.length,2);
  undo.disabled=true;restoreHistoryFocus(redo,undo,redo);assert.equal(visits.length,2);
});
