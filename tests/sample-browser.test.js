import test from 'node:test';
import assert from 'node:assert/strict';
import {SampleBrowser, sampleAuditionAllowed} from '../src/sample-browser.js';
import {MediaPreviewPlayer} from '../src/core/media-preview-player.js';
import {prepareArrangementImport} from '../src/core/arrangement-import.js';
import {encodeWav} from '../src/core/synthesis.js';
import {encodeArrangement} from '../src/core/arrangement.js';
import {openPage,useFakeStorage,until,fire} from './recovery-page-rig.js';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const pcm=()=>({sampleRate:8000,channels:[new Float32Array([.1,.2,.3])]});
function file(name='sample.wav'){const bytes=encodeWav({sampleRate:8000,numberOfChannels:1,length:3,getChannelData:()=>pcm().channels[0]});return {name,size:bytes.size,arrayBuffer:()=>bytes.arrayBuffer()};}
function model(options={}){return new SampleBrowser({play:async loader=>Boolean(await loader()),stop:()=>{},place:async()=>{},getRevision:()=>4,getBusy:()=>false,...options});}

test('session-linked, framed and embedded audition is refused without a new owner protocol',()=>{
  assert.equal(sampleAuditionAllowed({search:'',framed:false}),true);
  for(const env of [{search:'?session=main'},{search:'?embed=1'},{search:'',framed:true}])assert.equal(sampleAuditionAllowed(env),false);
});
test('1000 rapid selections coalesce into one reader and only the final selection may sound',async()=>{
  let finish,active=0,peak=0;const reads=[],heard=[];
  const browser=model({read:async f=>{reads.push(f.name);peak=Math.max(peak,++active);try{if(reads.length===1)await new Promise(resolve=>finish=resolve);return pcm();}finally{active--; }},play:async loader=>{const data=await loader();if(data)heard.push(data);return Boolean(data);}});
  browser.setFiles([file('one.wav'),file('two.wav')]);browser.setAudition(true);await tick();
  for(let i=0;i<1000;i++)browser.select(i%2);
  browser.select(1);finish();await tick();await tick();
  assert.equal(peak,1);assert.deepEqual(reads,['one.wav','two.wav']);assert.equal(heard.length,1);assert.equal(browser.cache.file.name,'two.wav');browser.close();
});
test('stop, close and malformed reads cannot restart stale audition',async()=>{
  for(const action of ['stop','close']){let finish,heard=0;const browser=model({read:()=>new Promise(resolve=>finish=resolve),play:async loader=>{if(await loader())heard++;return true;}});browser.setFiles([file()]);browser.setAudition(true);await tick();browser[action]();finish(pcm());await tick();assert.equal(heard,0);}
  const browser=model({read:async()=>{throw new Error('Bad WAV');}});browser.setFiles([file()]);browser.setAudition(true);await tick();assert.equal(browser.armed,false);assert.match(browser.message,/Bad WAV/);
});
test('placement pins file identity and revision without persisting the browsing list',async()=>{
  let captured,finish;const browser=model({place:(f,frame,origin)=>{captured={f,frame,origin};return new Promise(resolve=>finish=resolve);}});
  const files=[file('one.wav'),file('two.wav')];browser.setFiles(files);const placing=browser.place(12);assert.equal(captured.frame,12);assert.equal(captured.origin.revision,4);assert.equal(captured.origin.valid(),true);
  browser.select(1);assert.equal(captured.origin.valid(),false);finish();await placing;assert.equal(browser.placing,false);
  await browser.place(-1);assert.match(browser.message,/whole nonnegative/);browser.close();
});
test('atomic placement keeps existing clips and source bytes, uses explicit frame and respects limits',async()=>{
  const base={mix:{name:'Arrangement',masterGain:1,tracks:[]},starts:[]};const input=file();const added=await prepareArrangementImport(base,[input],12);
  assert.deepEqual(added.starts,[12]);assert.deepEqual(new Uint8Array(added.mix.tracks[0].bytes),new Uint8Array(await input.arrayBuffer()));assert.equal(base.mix.tracks.length,0);
  const second=await prepareArrangementImport(added,[file('second.wav')],0);assert.equal(second.mix.tracks[0],added.mix.tracks[0]);assert.deepEqual(second.starts,[12,0]);encodeArrangement(second.mix,second.starts);
  await assert.rejects(prepareArrangementImport(base,[input],-1),/whole nonnegative/);
  await assert.rejects(prepareArrangementImport(base,new Array(9).fill(input)),/eight/);
});
function fakeAudio(){const contexts=[];let live=0,peak=0;class Context{constructor(){this.state='running';this.onstatechange=null;contexts.push(this);}createBuffer(count,length,rate){return {copyToChannel(){},count,length,rate};}createBufferSource(){let started=false;return {connect(){},disconnect(){},start(){started=true;peak=Math.max(peak,++live);},stop(){if(started){started=false;live--;}}};}async close(){this.state='closed';}}return {Context,contexts,get live(){return live;},get peak(){return peak;}};}
test('one preview player serves arrangement and samples, switching never overlaps sources',async()=>{
  const audio=fakeAudio();const player=new MediaPreviewPlayer({createContext:()=>new audio.Context()});
  for(let i=0;i<1000;i++)await player.play(async()=>pcm(),{sample:true});assert.equal(audio.contexts.length,1);assert.equal(audio.peak,1);
  await player.play(async()=>pcm());assert.equal(audio.live,1);assert.equal(audio.contexts.length,2);player.stop();assert.equal(audio.live,0);
});
test('late read, resume failure and allocation failure cannot retain a playing preview',async()=>{
  const audio=fakeAudio();let finish;const player=new MediaPreviewPlayer({createContext:()=>new audio.Context()});const pending=player.play(()=>new Promise(resolve=>finish=resolve));await tick();player.stop();finish(pcm());assert.equal(await pending,false);assert.equal(audio.live,0);
  const broken=new MediaPreviewPlayer({createContext:()=>{throw new Error('No device');}});await assert.rejects(broken.play(async()=>pcm()),/No device/);assert.equal(broken.active,false);
});

test('malformed file lists are bounded before reading and linked audition cannot call a player',()=>{
  let read=0,play=0;const browser=model({allowed:false,read:async()=>{read++;return pcm();},play:async()=>{play++;return true;}});
  browser.setFiles([file()]);browser.setAudition(true);assert.equal(play,0);assert.equal(browser.armed,false);
  assert.equal(browser.setFiles(new Array(65).fill(file())),false);
  assert.equal(browser.setFiles([{name:'large.wav',size:17*1024*1024,arrayBuffer:()=>{read++;}}]),false);assert.equal(read,0);
});
test('resume rejection, allocation failure and empty audio close the sole context',async()=>{
  for(const kind of ['resume','allocation','empty']){
    const audio=fakeAudio();const c=new audio.Context();if(kind==='allocation')c.createBuffer=()=>{throw new Error('Allocation failed');};
    const player=new MediaPreviewPlayer({createContext:()=>c,...(kind==='resume'?{resume:async()=>{throw new Error('Resume denied');}}:{})});
    if(kind==='empty')assert.equal(await player.play(async()=>null),false);
    else await assert.rejects(player.play(async()=>pcm()),/denied|failed/);
    assert.equal(player.active,false);assert.equal(c.state,'closed');assert.equal(audio.live,0);
  }
});
test('late resume and retired node callbacks cannot stop or start another preview generation',async()=>{
  const audio=fakeAudio();let resolve;
  const player=new MediaPreviewPlayer({createContext:()=>new audio.Context(),resume:c=>audio.contexts.length===1?new Promise(done=>resolve=done):Promise.resolve()});
  const pending=player.play(async()=>pcm());player.stop();await player.play(async()=>pcm());const current=player.source;resolve();assert.equal(await pending,false);assert.equal(player.source,current);assert.equal(audio.live,1);
  const stale=current.onended;await player.play(async()=>pcm());stale();assert.equal(audio.live,1);player.stop();
});

test('placement drains an outstanding audition read before entering the importer',async()=>{
  let finish,placed=0;const browser=model({read:()=>new Promise(resolve=>finish=resolve),place:async()=>{placed++;}});
  browser.setFiles([file()]);browser.setAudition(true);await tick();const placing=browser.place(0);assert.equal(placed,0);
  finish(pcm());await placing;assert.equal(placed,1);assert.equal(browser.reading,null);browser.close();
});

test('retired browser callbacks cannot start or stop a later player generation',async()=>{
  let played=0,stopped=0;const browser=model({play:async()=>{played++;return true;},stop:()=>stopped++});
  browser.setFiles([file()]);browser.close();const count=stopped;
  assert.equal(browser.setFiles([file()]),false);browser.stop();browser.setAudition(true);await browser.audition();
  assert.equal(played,0);assert.equal(stopped,count);assert.equal(browser.files.length,0);
});

test('a persisted page restoration reloads the disposed sample browser',async t=>{
  useFakeStorage(t);let reloads=0;
  const page=await openPage('arranger.js',{overrides:{location:{search:'',reload:()=>reloads++}},expose:['state:()=>({disposed,closed:samples.closed})']});
  page.$('arr-view').value='fit';
  await until(()=>/No local arrangement saved/.test(page.text('arr-recovery')));
  await fire(page.window,'pagehide',{persisted:true});assert.deepEqual(page.api.state(),{disposed:true,closed:true});
  await fire(page.window,'pageshow',{persisted:false});assert.equal(reloads,0);
  await fire(page.window,'pageshow',{persisted:true});assert.equal(reloads,1);
});
