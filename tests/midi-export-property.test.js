import test from 'node:test';
import { encodePatternMidi } from '../src/core/midi-export.js';

// Deterministic independently parsed SMF and per-pitch oracle. Synthetic data only.
function check(encode,count){
 let seed=0x93c1f64b,events=0,notes=0,drums=0;
 const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296};
 const int=n=>Math.floor(random()*n);
 const assert=(x,msg)=>{if(!x)throw Error(msg)};
 const eq=(a,b,msg)=>assert(JSON.stringify(a)===JSON.stringify(b),msg);
 function parse(b){
  eq([...b.slice(0,14)],[77,84,104,100,0,0,0,6,0,1,0,3,1,224],'SMF header');
  let pos=14;const tracks=[];
  const u32=i=>b[i]*16777216+b[i+1]*65536+b[i+2]*256+b[i+3];
  while(pos<b.length){
   eq([...b.slice(pos,pos+4)],[77,84,114,107],'track marker');
   const end=pos+8+u32(pos+4);pos+=8;
   assert(end<=b.length,'track length');
   let time=0;const items=[];
   const vlq=()=>{let n=0,k=0,v;do{assert(pos<end&&k++<4,'VLQ bounds');v=b[pos++];n=n*128+(v&127)}while(v&128);return n};
   while(pos<end){
    time+=vlq();const status=b[pos++];let data;
    if(status===255){const type=b[pos++],n=vlq();assert(pos+n<=end,'meta length');data=[type,...b.slice(pos,pos+n)];pos+=n}
    else{assert((status&240)===128||(status&240)===144,'channel event status');assert(pos+2<=end,'channel event length');data=[b[pos++],b[pos++]];assert(data.every(x=>x<128),'MIDI data bounds')}
    items.push([time,status,...data]);events++;
   }
   eq(items.at(-1).slice(1),[255,47],'end of track');assert(items.filter(x=>x[1]===255&&x[2]===47).length===1,'unique EOT');tracks.push(items);
  }
  assert(pos===b.length&&tracks.length===3,'whole file');
  return tracks;
 }
 const expected=(arr,ch)=>{
  const groups=new Map();
  for(const {beat,duration,pitch,velocity} of arr){
   if(!groups.has(pitch))groups.set(pitch,new Map());const g=groups.get(pitch);
   const start=Math.round(beat*480),end=Math.round((beat+duration)*480),prev=g.get(start);
   g.set(start,[Math.max(prev?.[0]??0,end),Math.max(prev?.[1]??0,Math.round(127*velocity))]);
  }
  const items=[];
  for(const [pitch,g] of groups){
   const starts=[...g.keys()].sort((a,b)=>a-b);
   starts.forEach((s,i)=>{let [e,v]=g.get(s);e=Math.min(e,starts[i+1]??Infinity);items.push([s,144+ch,pitch,v],[e,128+ch,pitch,0])});
  }
  return items.sort((a,b)=>a[0]-b[0]||a[1]-b[1]||a[2]-b[2]);
 };
 for(let k=0;k<count;k++){
  const p={format:'daewaeb.project',version:1,id:'fixture',name:'MIDI test',updatedAt:'2026-01-01T00:00:00.000Z',transport:{bpm:k%7===0?40:k%7===1?240:40+random()*200,beatsPerBar:3+int(5),loop:!!(k%2),loopStart:0,loopEnd:8,metronome:!!(k%3)},master:{gain:.7},tracks:[{id:'keys',name:k%2?'Keys é 🎹':'Keys',kind:'synth',gain:.7,pan:0,mute:false,solo:false},{id:'drums',name:'Drums',kind:'drums',gain:.65,pan:0,mute:false,solo:false}],instrument:{waveform:'triangle',attack:.01,release:.2,cutoff:8000},notes:[],drums:[],settings:{lookaheadMs:100,schedulerIntervalMs:25,autosave:true,autosaveMs:1000,heartbeatTimeoutMs:8000}};
  const nc=k%8===0?512:k%8===1?0:int(100);const dc=k%8===0?96:k%8===1?0:int(40);
  for(let i=0;i<nc;i++)p.notes.push({id:'n'+i,beat:i%5===0?.5+i%3*.0001:i%7===0?7.75:random()*7.75,pitch:i%3===0?60:48+int(37),duration:.25+random()*3.75,velocity:.05+random()*.95});
  for(let i=0;i<dc;i++)p.drums.push({beat:(i%32)*.25+(i%2)*.0001-(i%32===31?.0001:0),voice:['kick','snare','hat'][Math.floor(i/32)],velocity:.05+random()*.95});
  notes+=nc;drums+=dc;
  const before=JSON.stringify(p),b=encode(p),t=parse(b);
  eq(JSON.stringify(p),before,'input unchanged');
  const ks=expected(p.notes,0),ds=expected(p.drums.map(d=>({...d,pitch:{kick:36,snare:38,hat:42}[d.voice],duration:.25})),9);
  const cmp=(a,b)=>a[0]-b[0]||a[1]-b[1]||a[2]-b[2];
  for(const [i,want,ch] of [[1,ks,0],[2,ds,9]]){
   const raw=t[i].slice(1,-1);eq(raw.slice().sort(cmp),want,'event oracle '+k+' track '+i);
   const active=new Set();
   for(const [time,status,pitch,vel] of raw){if(status===144+ch){assert(vel>0&&!active.has(pitch),'overlap/order');active.add(pitch)}else{assert(active.has(pitch),'unmatched release/order');active.delete(pitch)}}
   assert(!active.size,'stuck note');
   eq(t[i][0],[0,255,3,...new TextEncoder().encode(p.tracks[i-1].name)],'track name');
  }
  const us=Math.round(60000000/p.transport.bpm);
  eq(t[0].slice(0,-1),[[0,255,81,us>>>16,(us>>>8)&255,us&255],[0,255,88,p.transport.beatsPerBar,2,24,8]],'tempo/meter');
  const end=Math.max(3840,ks.at(-1)?.[0]??0,ds.at(-1)?.[0]??0);
  assert(t.every(x=>x.at(-1)[0]===end),'EOT timing');
 }
 return {projects:count,notes,drums,parsedEvents:events};
}

test('SMF export preserves quantized event semantics, metadata, and project state across 512 fixtures',()=>{
 const result=check(encodePatternMidi,512);
 if(JSON.stringify(result)!==JSON.stringify({projects:512,notes:51736,drums:13550,parsedEvents:116518}))throw Error('Deterministic fixture coverage changed: '+JSON.stringify(result));
});
