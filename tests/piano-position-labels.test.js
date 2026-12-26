import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {formatPosition} from '../src/core/project.js';
import {formatBbt} from '../src/rack/devices/draw/format.js';

const source=readFileSync(new URL('../src/tools.js',import.meta.url),'utf8');
function fixture(per=4){
  const labels=Array.from({length:8},(_,i)=>({dataset:{rulerStep:String(i*4)},textContent:String(i+1)}));
  const attrs={},cell={dataset:{pitch:'60',step:'16'},classList:{toggle(){}},style:{setProperty(){}},setAttribute:(name,value)=>attrs[name]=value};
  const grid={querySelectorAll:selector=>selector==='.note-cell'?[cell]:labels};
  const controller={project:{transport:{beatsPerBar:per},notes:[]}};
  const context={controller,formatPosition,noteName:()=> 'C4',menuCell:null,$:id=>id==='piano-grid'?grid:{textContent:''}};
  const helper=source.indexOf('function pianoPosition('),build=source.indexOf('function buildPianoGrid(');
  if(helper>=0)runInNewContext(source.slice(helper,build),context);
  const start=source.indexOf('function syncNotes('),end=source.indexOf('function toggleNote(');
  const sync=runInNewContext(source.slice(start,end)+'\nsyncNotes;',context);
  return {sync,controller,cell,labels,attrs};
}

test('Piano note position labels agree with transport at bar boundaries instead of absolute beat numbers',()=>{
  for(const [per,step] of [[4,16],[3,12],[7,28]]){
    const f=fixture(per);f.cell.dataset.step=String(step);f.sync();
    assert.equal(f.attrs['aria-label'],`C4, position ${formatPosition(step/4,per)}, empty`);
  }
});

test('ruler labels update in place when the project meter changes',()=>{
  const f=fixture(4),nodes=f.labels.slice();f.sync();
  assert.equal(f.labels[4].textContent,'2.1');
  f.controller.project.transport.beatsPerBar=3;f.sync();
  assert.equal(f.labels[3].textContent,'2.1');
  assert.equal(f.labels[7].textContent,'3.2');
  assert.deepEqual(f.labels,nodes);
  assert.equal(f.labels[3].title,'002.1.00');
});

test('all 160 valid meter/grid positions use the same 100-tick format as Bridge',()=>{
  const f=fixture();
  for(let per=3;per<=7;per++){
    f.controller.project.transport.beatsPerBar=per;
    for(let step=0;step<32;step++){
      f.cell.dataset.step=String(step);f.sync();
      const expected=formatPosition(step/4,per);
      assert.equal(expected,formatBbt(step/4,per));
      assert.equal(f.attrs['aria-label'],`C4, position ${expected}, empty`);
    }
  }
});
