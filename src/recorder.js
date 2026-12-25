import { resumePreviewContext } from './core/media-preview.js';
import { RecorderRecoveryStore } from './core/recorder-recovery.js';
import { RecorderDraftStore } from './core/recorder-draft.js';
import { RecorderCapture, RecorderKeeper } from './recorder-core.js';
// The capture state machine and the take keeper (recovery record, active-take draft) live in recorder-core.js, which
// the rack's Recorder unit shares. This file is the page: DOM, texts, the input list, audition and download.
const $=id=>document.getElementById('rec-'+id);
const AudioContextClass=globalThis.AudioContext||globalThis.webkitAudioContext;
let last=null,dirty=false,preview=null,previewSource=null,previewGeneration=0,deviceGeneration=0;
const draftStatus=(text,t)=>{$('draft-status').textContent=text;$('draft-status').dataset.tone=t||'';};
const tone=(el,t)=>{el.dataset.tone=t||'';};
const recoveryStatus=(text,t)=>{$('recovery').textContent=text;tone($('recovery'),t);};
// Panel-lamp phase for the stylesheet only (REC lamp / key latch); the status text stays the source of truth.
const deck=document.querySelector('.rec-deck');
const PHASES=[[/^Recording$/,'rec'],[/^Requesting/,'arm'],[/^Finalizing/,'busy']];
const state=text=>{$('state').textContent=text;if(deck)deck.dataset.phase=(PHASES.find(([re])=>re.test(text))||[0,''])[1];};
const feedback=(text,t)=>{$('feedback').textContent=text;tone($('feedback'),t);};
// Display-only meter ladder + clock (the <meter> stays the accessible readout): dB-mapped, 30 segments, short peak hold.
const SEGS=30,FLOOR_DB=60;let hold=0,holdAge=0;
function meter(peak,reset){
  if(reset){hold=0;holdAge=0;}
  const db=peak>1e-5?20*Math.log10(peak):-Infinity;
  const lv=Math.round(Math.max(0,Math.min(1,(db+FLOOR_DB)/FLOOR_DB))*SEGS)/SEGS;
  if(lv>=hold){hold=lv;holdAge=0;}else if(++holdAge>14)hold=Math.max(lv,hold-1/SEGS);
  const el=$('ladder');el.style.setProperty('--lv',lv);el.style.setProperty('--hold',hold);
  $('db').textContent=db===-Infinity?'-INF dB':db.toFixed(1)+' dB';
}
function clock(seconds,fill){
  const t=Math.max(0,seconds),p=n=>String(Math.floor(n)).padStart(2,'0');
  $('clock').textContent=p(t/60)+':'+p(t%60)+'.'+p((t*100)%100);
  $('clock').parentElement.style.setProperty('--t',Math.max(0,Math.min(1,fill)));
}
function controls(){
  const active=capture.active;
  $('start').disabled=keeper.restoring||keeper.saving||active||!!keeper.draftTake; $('stop').disabled=!active;
  $('draft-download').disabled=!keeper.draftTake;
  $('draft-discard').disabled=!keeper.canDiscard||active;
  $('input').disabled=keeper.restoring||active; $('devices').disabled=keeper.restoring||active;
  $('play').disabled=active||!last; $('pause').disabled=!preview; $('save').disabled=!last;
}
async function devices(){
  if(capture.active)return;
  const token=++deviceGeneration;
  try{
    const list=await navigator.mediaDevices.enumerateDevices();
    if(capture.active||token!==deviceGeneration)return;
    const previous=$('input').value;
    $('input').replaceChildren(new Option('System default',''));
    for(const d of list.filter(d=>d.kind==='audioinput'&&d.deviceId&&d.deviceId!=='default'))
      $('input').add(new Option(d.label||'Input '+$('input').length,d.deviceId));
    if([...$('input').options].some(o=>o.value===previous))$('input').value=previous;
  }catch(e){feedback('Input list unavailable: '+e.message,'error');}
}
function showTake(take){
  last=take;dirty=true;$('take').dataset.has='1';clock(take.frames/take.sampleRate,take.frames/(60*take.sampleRate));
  $('take').textContent=take.frames+' frames · '+take.sampleRate+' Hz · '+take.channels.length+' channel(s)';
}
function showDraft(take,discardable){
  draftStatus('Recovered active recording: '+take.frames+' frames. '+(discardable
    ? 'Download or explicitly discard before recording again.'
    : 'Download this partial recording before reloading. Discard is unavailable in this page.')+' The finalized take is unchanged.');
}
// Texts for the keeper's events (the core reports facts, this page words them).
const keeper=new RecorderKeeper({
  recovery:new RecorderRecoveryStore(),drafts:new RecorderDraftStore(),
  hooks:{
    onChange:()=>controls(),
    onRecovery(e){
      switch(e.kind){
        case 'restored':
          showTake(e.take);
          recoveryStatus(e.recoveredPrevious?'Recovered previous valid take; latest snapshot was invalid. Download a backup.':'Recovered last locally saved take. Download a backup.');break;
        case 'empty':recoveryStatus('No local take saved yet.');break;
        case 'read-failed':recoveryStatus('Local recovery unavailable: '+e.error.message+' Record and download manually.','warn');break;
        case 'no-baseline':recoveryStatus('Local recovery unavailable. Download this take; stored audio has not been overwritten.','warn');break;
        case 'saving':recoveryStatus('Saving local recovery…');break;
        case 'save-failed':recoveryStatus('Recovery not saved: '+e.error.message+' Download WAV to preserve this take.','warn');break;
        case 'saved':recoveryStatus('Local recovery saved. Download a separate WAV backup.');break;
      }
    },
    onDraft(e){
      switch(e.kind){
        case 'none':case 'cleared':case 'discarded':draftStatus('No active recovery pending.');break;
        case 'recovered':showDraft(e.take,e.discardable);break;
        case 'read-failed':draftStatus('Active recovery unavailable: '+e.error.message+' Recording and WAV download remain available.','warn');break;
        case 'saved':draftStatus('Active recovery saved: '+e.take.frames+' frames. Newer samples may not survive a crash.');break;
        case 'save-failed':draftStatus('Active recovery not updated: '+e.error.message+' Recording continues; download the finalized WAV.','warn');break;
        case 'clear-failed':draftStatus('Active recovery could not be cleared: '+e.error.message+' Download if needed, then reload.','warn');break;
        case 'discard-failed':draftStatus('Active recovery not discarded: '+e.error.message+' Download if needed, then reload.','warn');break;
        case 'unacknowledged':draftStatus('No active recovery was acknowledged for the failed take.');break;
      }
    }
  }
});
async function discardDraft(){
  if(keeper.restoring||keeper.saving||capture.active||!keeper.draftTake||!keeper.draftAvailable)return;
  if(!confirm('Discard the local partial recording? Download it first if needed.'))return;
  await keeper.discardDraft();
}
async function restore(){
  controls();state('Loading local recovery…');
  await keeper.restore();
  state('Ready. Microphone permission is requested only when starting.');controls();devices();
}
const capture=new RecorderCapture({hooks:{
  onPhase(phase){
    if(phase==='requesting'){
      ++deviceGeneration;controls();feedback('');
      $('progress').textContent='0 frames';clock(0,0);meter(0,true);state('Requesting microphone access…');
    }else if(phase==='recording')state('Recording');
    else if(phase==='finalizing')state('Finalizing recording…');
  },
  onChunk({session:s}){
    $('level').value=s.take.peak;meter(s.take.peak);clock(s.take.frames/s.take.sampleRate,s.take.frames/s.take.limit);
    $('progress').textContent=s.take.frames+' frames · '+(s.take.frames/s.take.sampleRate).toFixed(2)+' s';
    keeper.checkpointDraft(s);
  },
  onEnd({session:s,reason,outcome,take,error}){
    $('level').value=0;meter(0,true);
    if(outcome==='take'){
      showTake(take);
      state(reason==='limit'?'Recording reached the 60 second limit.':reason==='stopped'?'Recording stopped.':'Recording interrupted; captured portion retained.');
      feedback((reason==='stopped'||reason==='limit'?'':reason+'. ')+'Download WAV to keep this take.',reason==='stopped'||reason==='limit'?'':'warn');
      void keeper.commit(s,take);
    }else if(outcome==='finalize-failed'){state('Recording could not be finalized.');feedback(error.message,'error');void keeper.retainFailed(s);}
    else{
      state(reason==='stopped'?'Recording canceled.':'Recording unavailable or interrupted.');
      feedback(reason==='stopped'?'Previous take preserved.':reason+' Previous take preserved.',reason==='stopped'?'':'error');
    }
    controls();devices();
  }
}});
async function start(){
  if(capture.active||!keeper.canStart)return;
  if(dirty&&!confirm('Replace the unsaved take if this recording succeeds?'))return;
  stopPreview();
  await capture.start({deviceId:$('input').value});
}
function stopPreview(){
  previewGeneration++; const c=preview,source=previewSource;preview=null;previewSource=null;
  if(source){source.onended=null;try{source.stop();}catch{}source.disconnect();}
  if(c){c.onstatechange=null;c.close().catch(()=>{});}controls();
}
async function play(){
  if(capture.active||!last)return;stopPreview();
  const token=previewGeneration,take=last;
  try{
    const c=preview=new AudioContextClass();controls();await resumePreviewContext(c);
    if(token!==previewGeneration)return;
    const buffer=c.createBuffer(take.channels.length,take.frames,take.sampleRate);
    take.channels.forEach((x,i)=>buffer.copyToChannel(x,i));
    const source=previewSource=c.createBufferSource();source.buffer=buffer;
    source.connect(c.destination);source.onended=()=>{if(token===previewGeneration)stopPreview();};
    const checkPreviewContext=()=>{
      if(token!==previewGeneration||preview!==c||c.state==='running')return;
      stopPreview();feedback('Audio preview interrupted. Press Play again when the device is available.','warn');
    };
    c.onstatechange=checkPreviewContext;
    source.start();feedback('Auditioning last take.');
    checkPreviewContext();
  }catch(e){if(token===previewGeneration){stopPreview();feedback(e.message,'error');}}
}
$('devices').onclick=devices;$('start').onclick=start;$('stop').onclick=()=>capture.stop();
$('play').onclick=play;$('pause').onclick=stopPreview;
function downloadWav(take,name){
  const url=URL.createObjectURL(take.wav),a=document.createElement('a');
  a.href=url;a.download=name;document.body.append(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),10000);
}
$('save').onclick=()=>{
  if(!last)return;downloadWav(last,'daewaeb-take.wav');
  feedback('WAV download requested. Verify the file before closing.');
};
$('draft-download').onclick=()=>{if(keeper.draftTake)downloadWav(keeper.draftTake,'daewaeb-partial-take.wav');};
$('draft-discard').onclick=discardDraft;
window.addEventListener('beforeunload',e=>{if(capture.active||dirty){e.preventDefault();e.returnValue='';}});
window.addEventListener('pagehide',event=>{
  if(event.persisted)capture.interrupt('Page suspended');
  else capture.abandon();
  stopPreview();
});
window.addEventListener('pageshow',event=>{if(event.persisted){controls();devices();}});
navigator.mediaDevices?.addEventListener?.('devicechange',devices);
void restore();
