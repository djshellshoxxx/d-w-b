import { RecorderTake } from './core/recorder-take.js';
import { resumePreviewContext } from './core/media-preview.js';
import { RecorderRecoveryStore } from './core/recorder-recovery.js';
const $=id=>document.getElementById('rec-'+id);
const AudioContextClass=globalThis.AudioContext||globalThis.webkitAudioContext;
let active=null,last=null,dirty=false,preview=null,previewSource=null,previewGeneration=0,deviceGeneration=0;
const recovery=new RecorderRecoveryStore();
let restoring=true,saving=false,knownBaseline=false,recoveryToken=null;
const recoveryStatus=text=>$('recovery').textContent=text;
const state=text=>$('state').textContent=text;
const feedback=text=>$('feedback').textContent=text;
function controls(){
  $('start').disabled=restoring||saving||!!active; $('stop').disabled=!active;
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
  }catch(e){feedback('Input list unavailable: '+e.message);}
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
  last=take;dirty=true;
  $('take').textContent=take.frames+' frames · '+take.sampleRate+' Hz · '+take.channels.length+' channel(s)';
}
async function checkpoint(take){
  if(!knownBaseline){recoveryStatus('Local recovery unavailable. Download this take; stored audio has not been overwritten.');return;}
  saving=true;controls();recoveryStatus('Saving local recovery…');
  try{
    recoveryToken=await recovery.save(await take.wav.arrayBuffer(),recoveryToken);
    recoveryStatus('Local recovery saved. Download a separate WAV backup.');
  }catch(error){
    knownBaseline=false;
    recoveryStatus('Recovery not saved: '+error.message+' Download WAV to preserve this take.');
  }finally{saving=false;controls();}
}
async function restore(){
  controls();state('Loading local recovery…');
  try{
    const result=await recovery.read();
    recoveryToken=result.token;knownBaseline=true;
    if(result.take){
      showTake(result.take);
      recoveryStatus(result.recoveredPrevious?'Recovered previous valid take; latest snapshot was invalid. Download a backup.':'Recovered last locally saved take. Download a backup.');
    }else recoveryStatus('No local take saved yet.');
  }catch(error){recoveryStatus('Local recovery unavailable: '+error.message+' Record and download manually.');}
  finally{restoring=false;state('Ready. Microphone permission is requested only when starting.');controls();devices();}
}
function finish(s,reason,keep=true){
  if(active!==s)return;
  active=null;release(s);
  $('level').value=0;
  if(keep&&s.take?.frames){
    try{
      const take=s.take.finish(); showTake(take);
      state(reason==='limit'?'Recording reached the 60 second limit.':reason==='stopped'?'Recording stopped.':'Recording interrupted; captured portion retained.');
      feedback((reason==='stopped'||reason==='limit'?'':reason+'. ')+'Download WAV to keep this take.');
      void checkpoint(take);
    }catch(e){state('Recording could not be finalized.');feedback(e.message);}
  }else{
    state(reason==='stopped'?'Recording canceled.':'Recording unavailable or interrupted.');
    feedback(reason==='stopped'?'Previous take preserved.':reason+' Previous take preserved.');
  }
  controls();devices();
}
function stopCapture(reason='stopped'){
  const s=active;if(!s)return;
  if(!s.node){finish(s,reason,false);return;}
  // A suspended/closed context cannot be relied on to flush its worklet.
  // Release the input immediately and keep all complete PCM chunks already received.
  if(s.context.state!=='running'){finish(s,reason,true);return;}
  if(s.stopping)return;
  s.stopping=true;s.reason=reason;
  state('Finalizing recording…');
  try{s.node.port.postMessage('stop');}
  catch{finish(s,'Capture finalization unavailable',true);return;}
  s.timer=setTimeout(()=>finish(s,'Capture finalization timed out',true),3000);
}
async function start(){
  if(active||restoring||saving)return;
  if(dirty&&!confirm('Replace the unsaved take if this recording succeeds?'))return;
  stopPreview();
  const s={};active=s;++deviceGeneration;controls();feedback('');
  $('progress').textContent='0 frames';state('Requesting microphone access…');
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
          $('level').value=s.take.peak;
          $('progress').textContent=s.take.frames+' frames · '+(s.take.frames/s.take.sampleRate).toFixed(2)+' s';
        }else if(e.data.type==='end')finish(s,s.reason||e.data.reason,true);
      }catch(error){finish(s,error.message,true);}
    };
    s.node.onprocessorerror=()=>finish(s,'Audio processor interrupted',true);
    const checkCaptureContext=()=>{
      if(active!==s)return;
      if(!s.stream.getAudioTracks().every(t=>t.readyState==='live')){
        finish(s,'Input disconnected',true);return;
      }
      if(s.context.state!=='running')stopCapture('Audio device interrupted');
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
  c?.close().catch(()=>{});controls();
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
    source.start();feedback('Auditioning last take.');
  }catch(e){if(token===previewGeneration){stopPreview();feedback(e.message);}}
}
$('devices').onclick=devices;$('start').onclick=start;$('stop').onclick=()=>stopCapture();
$('play').onclick=play;$('pause').onclick=stopPreview;
$('save').onclick=()=>{
  if(!last)return;const url=URL.createObjectURL(last.wav),a=document.createElement('a');
  a.href=url;a.download='daewaeb-take.wav';document.body.append(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),10000);
  feedback('WAV download requested. Verify the file before closing.');
};
window.addEventListener('beforeunload',e=>{if(active||dirty){e.preventDefault();e.returnValue='';}});
window.addEventListener('pagehide',event=>{
  const s=active;
  if(s&&event.persisted)finish(s,'Page suspended',true);
  else if(s){active=null;release(s);}
  stopPreview();
});
window.addEventListener('pageshow',event=>{if(event.persisted){controls();devices();}});
navigator.mediaDevices?.addEventListener?.('devicechange',devices);
void restore();
