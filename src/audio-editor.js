import { TrimEditor } from './core/trim-editor.js';
import { MEDIA_LIMITS } from './core/media.js';
import { encodeEditorProject, decodeEditorProject, MAX_EDITOR_PROJECT_BYTES } from './core/editor-project.js';
import { resumePreviewContext } from './core/media-preview.js';
import { EditorRecoveryStore } from './core/editor-recovery.js';
const $ = id => document.getElementById('editor-' + id);
let editor, filename = 'edited', context, source, generation = 0, busy = true, drag = null, peaks = [];
const recovery = new EditorRecoveryStore();
let recoveryToken = null, recoveryReady = false, dirty = false, editVersion = 0, checkpointPending = false, checkpointTimer;
function recoveryStatus(message) { $('recovery-state').textContent = message; }
function scheduleCheckpoint() {
  clearTimeout(checkpointTimer);
  if (recoveryReady && !checkpointPending && dirty) checkpointTimer = setTimeout(checkpoint,180);
}
async function checkpoint() {
  if (!recoveryReady || checkpointPending || !dirty || !editor) return;
  checkpointPending = true;
  const version = editVersion;
  recoveryStatus('Saving local editor recovery…');
  try {
    recoveryToken = await recovery.save({ editor, name:filename },recoveryToken);
    if (version === editVersion) {
      dirty = false;
      recoveryStatus('Local editor recovery saved.');
    }
  } catch(error) {
    recoveryReady = false;
    recoveryStatus('Local editor recovery unavailable: '+error.message+' Save a portable editor project.');
  } finally {
    checkpointPending = false;
    scheduleCheckpoint();
  }
}
function markDirty() {
  dirty = true; editVersion++;
  if (recoveryReady) recoveryStatus('Local editor recovery pending…');
  scheduleCheckpoint();
}
async function restoreRecovery() {
  try {
    const restored = await recovery.read();
    recoveryToken = restored.token;
    if (restored.project) {
      editor = restored.project.editor; filename = restored.project.name; refresh();
    }
    recoveryReady = true;
    recoveryStatus(restored.recoveredPrevious ? 'Recovered previous local editor snapshot. Save a portable backup.' :
      restored.project ? 'Local editor recovery restored.' : 'Local editor recovery ready.');
  } catch(error) {
    recoveryStatus('Local editor recovery unavailable: '+error.message+' Use portable backups.');
  } finally {
    busy = false; $('file').disabled = false; refresh();
  }
}
function feedback(message) { $('feedback').textContent = message; }
function stop() {
  generation++;
  const old = source; source = null;
  if (old) { old.onended = null; try { old.stop(); } catch {} old.disconnect(); }
  $('play-state').textContent = 'Stopped';
}
function selection() {
  const start = $('start').valueAsNumber, end = $('end').valueAsNumber;
  if (!editor || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > editor.frames) return null;
  return { start, end };
}
function draw() {
  const canvas = $('wave'), g = canvas.getContext('2d');
  if (!g) return;
  const w = canvas.width, h = canvas.height;
  g.fillStyle = '#101811'; g.fillRect(0,0,w,h);
  g.strokeStyle = '#405840'; g.beginPath(); g.moveTo(0,h/2); g.lineTo(w,h/2); g.stroke();
  const range = selection();
  if (range) { g.fillStyle = '#365938'; g.fillRect(range.start/editor.frames*w,0,(range.end-range.start)/editor.frames*w,h); }
  g.strokeStyle='#b7e68c'; g.beginPath();
  for (let i=0;i<peaks.length;i++) {
    const x=(i+.5)*w/peaks.length, [lo,hi]=peaks[i];
    g.moveTo(x,h/2-hi*h*.45); g.lineTo(x,h/2-lo*h*.45);
  }
  g.stroke();
}
function updateSelection() {
  const range=selection();
  $('selection').textContent=range ? ((range.end-range.start)/editor.sampleRate).toFixed(4)+' s selected' : 'Invalid or empty selection';
  $('trim').disabled=!range; $('play').disabled=!range;
  $('export-selection').disabled=!range;
  const canSplit=!!range && range.start>0;
  $('split-left').disabled=!canSplit;
  $('split-right').disabled=!canSplit;
  $('gain-apply').disabled=!range;
  $('fade-in').disabled=!range||range.end-range.start<2;
  $('fade-out').disabled=$('fade-in').disabled;
  draw();
}
function setSelection(start,end) { $('start').value=start; $('end').value=end; updateSelection(); }
function refresh() {
  cancelDrag();
  $('controls').disabled=!editor||busy;
  if (!editor) return;
  $('info').textContent=filename+' · '+editor.frames+' frames · '+editor.sampleRate+' Hz · '+editor.channelCount+' channel(s)';
  $('start').max=editor.frames-1; $('end').max=editor.frames;
  $('undo').disabled=!editor.canUndo; $('redo').disabled=!editor.canRedo;
  peaks=editor.peaks(800); setSelection(0,editor.frames);
}
$('file').addEventListener('change',async event=>{
  const file=event.target.files[0]; event.target.value='';
  if (!file||busy) return;
  
  cancelDrag(); busy=true; $('file').disabled=true; $('controls').disabled=true; stop();
  try {
    const project = /\.daewaeb-edit$/i.test(file.name);
    if(file.size<44||file.size>(project?MAX_EDITOR_PROJECT_BYTES:MEDIA_LIMITS.maxFileBytes)) throw new Error('File size is outside supported limits.');
    const bytes=await file.arrayBuffer();
    if(bytes.byteLength!==file.size) throw new Error('Incomplete WAV read.');
    const next=project?decodeEditorProject(bytes):{editor:new TrimEditor(bytes),name:file.name};
    if ((dirty || editor?.hasHistory) && !confirm('Replace the current editor project? Save a portable project first.')) return;
    editor=next.editor; filename=next.name; refresh(); markDirty();
    feedback(project?'Editor project reopened with original audio and history.':'WAV loaded. Original audio is unchanged.');
  } catch(error) { feedback(error.message+' Existing audio retained.'); }
  finally { busy=false; $('file').disabled=false; $('controls').disabled=!editor; }
});
for(const id of ['start','end']) $(id).addEventListener('input',()=>{stop();updateSelection();});
$('all').addEventListener('click',()=>{stop();setSelection(0,editor.frames);});
for(const id of ['trim','undo','redo']) $(id).addEventListener('click',()=>{
  stop();
  try {
    if (id === 'trim') {
      const range = selection();
      if (!range) return;
      if (!editor.trim(range.start, range.end)) {
        feedback('The selection already covers the whole clip.');
        return;
      }
    } else if (!editor[id]()) return;
    refresh(); markDirty(); feedback('Edit updated. Save a portable editor project for a separate backup.');
  } catch(error) { feedback(error.message); }
});
for(const id of ['gain-apply','fade-in','fade-out']) $(id).addEventListener('click',()=>{
  const r=selection(); if(!r||busy)return;
  stop();
  try {
    const changed=id==='gain-apply'?editor.gain(r.start,r.end,$('gain-value').valueAsNumber/100):editor.fade(r.start,r.end,id);
    if(changed) { refresh(); setSelection(r.start,r.end); markDirty(); feedback('Edit updated. Save a portable editor project for a separate backup.'); }
  } catch(error) { feedback(error.message); }
});
const wave=$('wave');
function cancelDrag() {
  if(!drag)return;
  const previous=drag; drag=null;
  $('start').value=previous.previousStart; $('end').value=previous.previousEnd; updateSelection();
  if(wave.hasPointerCapture(previous.id))wave.releasePointerCapture(previous.id);
}
function frameAt(e) { const rect=wave.getBoundingClientRect(); return Math.max(0,Math.min(editor.frames,Math.round((e.clientX-rect.left)/rect.width*editor.frames))); }
wave.addEventListener('pointerdown',e=>{
  if(!editor||busy||drag||!e.isPrimary||e.button!==0)return;
  try { wave.setPointerCapture(e.pointerId); } catch { return; }
  stop(); drag={id:e.pointerId,start:frameAt(e),previousStart:$('start').value,previousEnd:$('end').value};
});
wave.addEventListener('pointermove',e=>{
  if(drag?.id!==e.pointerId)return;
  const end=frameAt(e); setSelection(Math.min(drag.start,end),Math.max(drag.start,end));
});
for(const type of ['pointerup','pointercancel','lostpointercapture']) wave.addEventListener(type,e=>{
  if(drag?.id!==e.pointerId)return;
  if(type!=='pointerup'){cancelDrag();return;}
  const end=frameAt(e); setSelection(Math.min(drag.start,end),Math.max(drag.start,end));
  drag=null;
});
window.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&drag){cancelDrag();event.preventDefault();}
});
$('play').addEventListener('click',async()=>{
  const r=selection(); if(!r)return;
  stop(); const token=generation; $('play-state').textContent='Starting preview';
  try {
    const AudioContext=globalThis.AudioContext||globalThis.webkitAudioContext;
    if(!AudioContext)throw new Error('Audio preview is unavailable.');
    if(!context){
      const created=new AudioContext(); context=created;
      created.addEventListener('statechange',()=>{if(context===created&&source&&created.state!=='running')stop();});
    }
    await resumePreviewContext(context);
    if(token!==generation)return;
    const channels=editor.render(r.start,r.end);
    const buffer=context.createBuffer(channels.length,channels[0].length,editor.sampleRate);
    channels.forEach((data,i)=>buffer.copyToChannel(data,i));
    const node=context.createBufferSource(); source=node; node.buffer=buffer; node.connect(context.destination);
    node.onended=()=>{if(source===node)stop();}; node.start(); $('play-state').textContent='Playing preview';
  } catch(error) {
    if(token===generation){stop();const failed=context;context=null;failed?.close().catch(()=>{});feedback(error.message);}
  }
});
$('stop').addEventListener('click',stop);
function downloadBase() {
  return filename.replace(/\.wav$/i,'').replace(/[^\p{L}\p{N}._-]+/gu,'-').slice(0,80)||'audio';
}
function download(bytes,type,name) {
  const url=URL.createObjectURL(new Blob([bytes],{type}));
  const link=document.createElement('a');link.href=url;link.download=name;
  link.hidden=true;document.body.append(link);
  try{link.click();}finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}
}
for(const id of ['export','export-selection']) $(id).addEventListener('click',()=>{
  if(!editor||busy)return;
  try {
    const r=id==='export-selection'?selection():{start:0,end:editor.frames};
    if(!r)return;
    download(editor.exportWav(r.start,r.end),'audio/wav',downloadBase()+(id==='export-selection'?'-selection.wav':'-edited.wav'));
    feedback('WAV download requested. Save an editor project to retain history.');
  } catch(error){feedback(error.message);}
});
$('save-project').addEventListener('click',()=>{
  if(!editor||busy)return;
  try {
    download(encodeEditorProject(editor,filename),'application/octet-stream',downloadBase()+'.daewaeb-edit');
    feedback('Editor project download requested. Verify the file before leaving.');
  } catch(error){feedback(error.message);}
});
for(const side of ['left','right']) $('split-'+side).addEventListener('click',()=>{
  const r=selection(); if(!r||r.start===0||busy)return;
  try {
    const fork=side==='left'?editor.forkRange(0,r.start):editor.forkRange(r.start,editor.frames);
    const name=downloadBase()+'-'+side;
    download(encodeEditorProject(fork,name+'.wav'),'application/octet-stream',name+'.daewaeb-edit');
    feedback('Split '+side+' project download requested. Current project and history are unchanged.');
  } catch(error){feedback(error.message);}
});
window.addEventListener('beforeunload',event=>{if(dirty || editor?.hasHistory){event.preventDefault();event.returnValue='';}});
window.addEventListener('pagehide',()=>{cancelDrag();stop();context?.close().catch(()=>{});context=null;});
draw();
restoreRecovery();
