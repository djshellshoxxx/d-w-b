import { RecorderTake } from './core/recorder-take.js';
import { resumePreviewContext } from './core/media-preview.js';
import { RecorderRecoveryStore } from './core/recorder-recovery.js';
import { RecorderDraftStore, draftCheckpointDue } from './core/recorder-draft.js';
import { isTransientRecoveryError, onFlushRequest } from './core/recovery-retry.js';
const $=id=>document.getElementById('rec-'+id);
const AudioContextClass=globalThis.AudioContext||globalThis.webkitAudioContext;
let active=null,last=null,preview=null,previewSource=null,previewGeneration=0,deviceGeneration=0;
// The take that local recovery holds, and the take that was last downloaded; null when this page knows of none.
let committed=null,downloaded=null;
const recovery=new RecorderRecoveryStore();
const drafts=new RecorderDraftStore();
let draftAvailable=false,draftToken=null,draftTake=null;
// Set while the shown partial copy is all that is left of its take, and once that copy was downloaded.
let draftAlone=false,draftDownloaded=false;
let stalePartial=false; // The partial copy of a finished, saved take could not be removed yet.
// What the partial-copy line says once a new take starts, when it speaks of the finished one; empty when it does not.
let nextTakeStatus='';
const draftStatus=(text,t,next='')=>{$('draft-status').textContent=text;$('draft-status').dataset.tone=t||'';nextTakeStatus=next;};
let restoring=true,saving=false,knownBaseline=false,recoveryToken=null;
let pendingSave=null; // Set while the last recording is being stored.
const tone=(el,t)=>{el.dataset.tone=t||'';};
const recoveryStatus=(text,t)=>{$('recovery').textContent=text;tone($('recovery'),t);};
// Panel-lamp phase for the stylesheet only (REC lamp / key latch); the status text stays the source of truth.
const deck=document.querySelector('.rec-deck');
const PHASES=[[/^Recording$/,'rec'],[/^Requesting/,'arm'],[/^Finalizing/,'busy']];
const state=text=>{$('state').textContent=text;if(deck)deck.dataset.phase=(PHASES.find(([re])=>re.test(text))||[0,''])[1];};
const sentence=text=>/[.!?]$/.test(text)?text:text+'.';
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
  $('start').disabled=restoring||saving||!!active||!!draftTake; $('stop').disabled=!active;
  $('draft-download').disabled=!draftTake;
  $('draft-discard').disabled=restoring||saving||!!active||!draftTake||!draftAvailable;
  $('input').disabled=restoring||!!active; $('devices').disabled=restoring||!!active;
  $('play').disabled=!!active||!last; $('pause').disabled=!preview; $('save').disabled=!last;
}
async function devices(){
  if(active)return;
  const token=++deviceGeneration;
  try{
    const list=await navigator.mediaDevices.enumerateDevices();
    if(active||token!==deviceGeneration)return;
    const previous=$('input').value;
    $('input').replaceChildren(new Option('System default',''));
    for(const d of list.filter(d=>d.kind==='audioinput'&&d.deviceId&&d.deviceId!=='default'))
      $('input').add(new Option(d.label||'Input '+$('input').length,d.deviceId));
    if([...$('input').options].some(o=>o.value===previous))$('input').value=previous;
  }catch(e){feedback('Input list unavailable: '+e.message,'error');}
}
function release(s){
  clearTimeout(s.timer);
  clearInterval(s.contextWatch);
  if(s.node){s.node.port.onmessage=null;s.node.port.close();s.node.onprocessorerror=null;s.node.disconnect();}
  s.source?.disconnect();
  for(const t of s.stream?.getTracks()||[])t.stop();
  if(s.context){s.context.onstatechange=null;s.context.close().catch(()=>{});}
}
function showTake(take){
  last=take;$('take').dataset.has='1';clock(take.frames/take.sampleRate,take.frames/(60*take.sampleRate));
  $('take').textContent=take.frames+' frames · '+take.sampleRate+' Hz · '+take.channels.length+' channel(s)';
}
async function checkpoint(take){
  if(!knownBaseline){recoveryStatus('Local recovery unavailable. Download this take; stored audio has not been overwritten.','warn');return false;}
  recoveryStatus('Saving local recovery…');
  try{
    recoveryToken=await recovery.save(await take.wav.arrayBuffer(),recoveryToken);
    committed=take;
    return true;
  }catch(error){
    knownBaseline=isTransientRecoveryError(error);
    recoveryStatus('Recovery not saved: '+sentence(error.message)+' Download WAV to preserve this take.'+(knownBaseline?' The next take will try again.':''),'warn');
    return false;
  }
}
function checkpointDraft(s){
  if(!draftAvailable||s.draftPaused||s.pendingDraft||!draftCheckpointDue(s.take.frames,s.take.sampleRate,s.draftFrames||0))return;
  s.pendingDraft=(async()=>{
    try{
      const take=s.take.checkpoint();
      const bytes=await take.wav.arrayBuffer();
      draftToken=await drafts.save(bytes,draftToken);
      s.savedDraft=take;s.draftFrames=take.frames;
      draftStatus('Active recovery saved: '+take.frames+' frames. Newer samples may not survive a crash.');
    }catch(error){
      // Not every block of audio may retry: a transient failure pauses this take only, anything else the whole page.
      if(isTransientRecoveryError(error))s.draftPaused=true;else draftAvailable=false;
      draftStatus('Active recovery not updated: '+sentence(error.message)+' Recording continues; download the finalized WAV.','warn');
    }
  })().finally(()=>{s.pendingDraft=null;});
}
function showDraft(take,alone=true){
  draftTake=take;draftAlone=alone;draftDownloaded=false;stalePartial=false;
  draftStatus('Recovered active recording: '+take.frames+' frames. '+(draftAvailable
    ? 'Download or explicitly discard before recording again.'
    : 'Download this partial recording before reloading. Discard is unavailable in this page.')+' The finalized take is unchanged.');
}
async function persistFinished(s,take){
  saving=true;controls();
  try{
    const saved=await checkpoint(take);
    await s.pendingDraft;
    if(s.savedDraft&&!saved)showDraft(s.savedDraft,false);
    else if(saved&&(s.savedDraft||stalePartial)){
      // The finished take replaces its own partial, so the partial never locks Start. The token is the last one
      // this page saved: a partial that another page discarded or replaced is not touched. An earlier take's partial
      // that could not be removed is tried again here.
      try{
        draftToken=await drafts.discard(draftToken);draftAvailable=true;stalePartial=false;
        draftStatus('No active recovery pending.');
      }catch(error){
        const transient=stalePartial=isTransientRecoveryError(error);
        if(!transient)draftAvailable=false;
        const reason=sentence(error.message);
        if(transient)draftStatus('The partial copy of '+(s.savedDraft?'this':'an earlier')+' take was not removed: '+reason+' The finalized take is saved. The partial copy may show again after a reload.','warn',
          'The partial copy of an earlier take was not removed: '+reason+' It may show again after a reload.');
        else draftStatus('Partial recovery is paused in this page: '+reason+' The finalized take is saved. Reload to resume partial recovery.','warn',
          'Partial recovery is paused in this page: '+reason+' Reload to resume partial recovery.');
      }
    }else if(saved&&s.draftPaused)draftStatus('No active recovery pending.');
    // Do not advertise a completed checkpoint while its partial-take cleanup is pending.
    // Reloading at that point can recover the just-finalized draft and block a new take.
    if(saved)recoveryStatus('Local recovery saved. Download a separate WAV backup.');
  }finally{saving=false;controls();}
}
async function discardDraft(){
  if(restoring||saving||active||!draftTake||!draftAvailable)return;
  if(!confirm('Discard the local partial recording? Download it first if needed.'))return;
  saving=true;controls();
  try{
    draftToken=await drafts.discard(draftToken);
    draftTake=null;draftStatus('No active recovery pending.');
  }catch(error){
    const transient=isTransientRecoveryError(error);
    if(!transient)draftAvailable=false;
    draftStatus('Active recovery not discarded: '+sentence(error.message)+' Download if needed, then '+(transient?'try again.':'reload.'),'warn');
  }finally{saving=false;controls();}
}
async function restore(){
  controls();state('Loading local recovery…');
  try{
    const result=await recovery.read();
    recoveryToken=result.token;knownBaseline=true;
    if(result.take){
      showTake(result.take);committed=result.take;
      recoveryStatus(result.recoveredPrevious?'Recovered previous valid take; latest snapshot was invalid. Download a backup.':'Recovered last locally saved take. Download a backup.');
    }else recoveryStatus('No local take saved yet.');
  }catch(error){recoveryStatus('Local recovery unavailable: '+sentence(error.message)+' Record and download manually.','warn');}
  try{
    const result=await drafts.read();
    draftToken=result.token;draftAvailable=true;
    if(result.take)showDraft(result.take);
    else draftStatus('No active recovery pending.');
  }catch(error){draftStatus('Active recovery unavailable: '+sentence(error.message)+' Recording and WAV download remain available.','warn');}
  finally{restoring=false;state('Ready. Microphone permission is requested only when starting.');controls();devices();}
}
// Finalization can fail after a partial checkpoint has been queued. Keep the
// start gate closed until that write settles, then expose the acknowledged draft
// rather than allowing the next recording to replace it without review.
async function retainFailedDraft(s){
  saving=true;controls();
  try{
    await s.pendingDraft;
    if(s.savedDraft)showDraft(s.savedDraft);
    else draftStatus('No active recovery was acknowledged for the failed take.');
  }finally{saving=false;controls();}
}
const inputLive=s=>s.stream.getAudioTracks().every(t=>t.readyState==='live');
const track=save=>{pendingSave=save.finally(()=>{pendingSave=null;});};
function finish(s,reason,keep=true){
  if(active!==s)return;
  active=null;release(s);
  $('level').value=0;meter(0,true);
  if(keep&&s.take?.frames){
    try{
      const take=s.take.finish(); showTake(take);
      state(reason==='limit'?'Recording reached the 60 second limit.':reason==='stopped'?'Recording stopped.':'Recording interrupted; captured portion retained.');
      feedback((reason==='stopped'||reason==='limit'?'':sentence(reason)+' ')+'Download WAV to keep this take.',reason==='stopped'||reason==='limit'?'':'warn');
      track(persistFinished(s,take));
    }catch(e){state('Recording could not be finalized.');feedback(e.message,'error');track(retainFailedDraft(s));}
  }else{
    state(reason==='stopped'?'Recording canceled.':'Recording unavailable or interrupted.');
    feedback(reason==='stopped'?'Previous take preserved.':sentence(reason)+' Previous take preserved.',reason==='stopped'?'':'error');
  }
  s.settle?.();
  controls();devices();
}
function stopCapture(reason='stopped'){
  const s=active;if(!s)return;
  if(!s.node){finish(s,reason,false);return;}
  // Stop can come before the device's own event or the watchdog: a lost input or context is still an interruption.
  if(!inputLive(s)){finish(s,'Input disconnected',true);return;}
  // A suspended/closed context cannot be relied on to flush its worklet.
  // Release the input immediately and keep all complete PCM chunks already received.
  if(s.context.state!=='running'){finish(s,reason==='stopped'?'Audio device interrupted before finalization':reason,true);return;}
  if(s.stopping)return;
  s.stopping=true;s.reason=reason;s.settled=new Promise(resolve=>{s.settle=resolve;});
  state('Finalizing recording…');
  try{s.node.port.postMessage('stop');}
  catch{finish(s,'Capture finalization unavailable',true);return;}
  s.timer=setTimeout(()=>finish(s,'Capture finalization timed out',true),3000);
}
async function start(){
  if(active||restoring||saving||draftTake)return;
  // Local recovery offers only the last take, so a new one asks unless this one was downloaded.
  if(last&&last!==downloaded&&!confirm('Replace the last take if this recording succeeds? Download it first to keep it.'))return;
  stopPreview();
  if(nextTakeStatus)draftStatus(nextTakeStatus,'warn');
  const s={};active=s;++deviceGeneration;controls();feedback('');
  $('progress').textContent='0 frames';clock(0,0);meter(0,true);state('Requesting microphone access…');
  try{
    if(!AudioContextClass||!globalThis.AudioWorkletNode||!navigator.mediaDevices?.getUserMedia)
      throw new Error('Recording requires a secure origin and AudioWorklet support.');
    s.context=new AudioContextClass();
    s.take=new RecorderTake(s.context.sampleRate);
    await resumePreviewContext(s.context);
    if(active!==s)return;
    const id=$('input').value;
    const stream=await navigator.mediaDevices.getUserMedia({audio:{
      ...(id?{deviceId:{exact:id}}:{}),channelCount:{ideal:2},
      echoCancellation:{ideal:false},noiseSuppression:{ideal:false},autoGainControl:{ideal:false}
    },video:false});
    if(active!==s){stream.getTracks().forEach(t=>t.stop());return;}
    s.stream=stream;
    for(const t of stream.getAudioTracks())t.addEventListener('ended',()=>{
      if(active===s)finish(s,'Input disconnected',true);
    },{once:true});
    if(!stream.getAudioTracks().some(t=>t.readyState==='live'))throw new Error('No live input track.');
    await s.context.audioWorklet.addModule(new URL('./recorder-worklet.js',import.meta.url));
    if(active!==s)return;
    if(s.context.state!=='running'||!stream.getAudioTracks().some(t=>t.readyState==='live'))
      throw new Error('Audio input or context interrupted during setup.');
    s.source=s.context.createMediaStreamSource(stream);
    s.node=new AudioWorkletNode(s.context,'local-recorder',{numberOfInputs:1,numberOfOutputs:1,
      outputChannelCount:[1],channelCountMode:'max',processorOptions:{maxFrames:s.take.limit}});
    s.node.port.onmessage=e=>{
      if(active!==s)return;
      try{
        if(e.data.type==='pcm'){
          s.take.append(e.data.channels);
          $('level').value=s.take.peak;meter(s.take.peak);clock(s.take.frames/s.take.sampleRate,s.take.frames/s.take.limit);
          $('progress').textContent=s.take.frames+' frames · '+(s.take.frames/s.take.sampleRate).toFixed(2)+' s';
          checkpointDraft(s);
        }else if(e.data.type==='end'){
          // A terminal message may already be queued when the user presses Stop.
          // Preserve interruption/limit reasons; only a stop acknowledgement may
          // inherit the requested device/page stop reason.
          finish(s,e.data.reason==='stopped'?(s.reason||e.data.reason):e.data.reason,true);
        }
      }catch(error){finish(s,error.message,true);}
    };
    s.node.onprocessorerror=()=>finish(s,'Audio processor interrupted',true);
    const checkCaptureContext=()=>{
      if(active!==s)return;
      if(!inputLive(s)||s.context.state!=='running')stopCapture('Audio device interrupted');
    };
    s.context.onstatechange=checkCaptureContext;
    // A stopped track may not dispatch ended (including explicit stop()).
    // Do not depend on a disconnected input worklet flushing its final block.
    // Check only during capture; release() clears the timer on every exit path.
    s.contextWatch=setInterval(checkCaptureContext,100);
    // The worklet emits only zeros. Connecting it keeps capture running; no microphone monitoring.
    s.source.connect(s.node);s.node.connect(s.context.destination);
    state('Recording');
  }catch(e){if(active===s)finish(s,e.message,false);}
}
function stopPreview(){
  previewGeneration++; const c=preview,source=previewSource;preview=null;previewSource=null;
  if(source){source.onended=null;try{source.stop();}catch{}source.disconnect();}
  if(c){c.onstatechange=null;c.close().catch(()=>{});}controls();
}
async function play(){
  if(active||!last)return;stopPreview();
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
$('devices').onclick=devices;$('start').onclick=start;$('stop').onclick=()=>stopCapture();
$('play').onclick=play;$('pause').onclick=stopPreview;
function downloadWav(take,name){
  const url=URL.createObjectURL(take.wav),a=document.createElement('a');
  a.href=url;a.download=name;document.body.append(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),10000);
}
$('save').onclick=()=>{
  if(!last)return;downloadWav(last,'daewaeb-take.wav');downloaded=last;
  feedback('WAV download requested. Verify the file before closing.');
};
$('draft-download').onclick=()=>{if(draftTake){downloadWav(draftTake,'daewaeb-partial-take.wav');draftDownloaded=true;}};
$('draft-discard').onclick=discardDraft;
// Before the rack removes this page, let a take that was already stopped finish saving. A running recording is left
// alone; beforeunload asks about it.
onFlushRequest(window,()=>{
  if(active)return active.stopping?active.settled.then(()=>pendingSave):null;
  return pendingSave;
});
// Leaving loses a running recording, one that is still being stored, and a take that is in neither local recovery nor a
// downloaded file. The same goes for a partial copy that is all that is left of its take: when this page cannot use the
// stored partial copy any more, another page may have removed it.
const unsaved=()=>active||pendingSave||last&&last!==committed&&last!==downloaded||
  draftTake&&draftAlone&&!draftAvailable&&!draftDownloaded;
window.addEventListener('beforeunload',e=>{if(unsaved()){e.preventDefault();e.returnValue='';}});
window.addEventListener('pagehide',event=>{
  const s=active;
  if(s&&event.persisted)finish(s,'Page suspended',true);
  else if(s){active=null;release(s);}
  stopPreview();
});
window.addEventListener('pageshow',event=>{if(event.persisted){controls();devices();}});
navigator.mediaDevices?.addEventListener?.('devicechange',devices);
void restore();
