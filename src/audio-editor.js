import { TrimEditor } from './core/trim-editor.js';
import { MEDIA_LIMITS } from './core/media.js';
import { encodeEditorProject, decodeEditorProject, MAX_EDITOR_PROJECT_BYTES, validEditorProjectName } from './core/editor-project.js';
import { resumePreviewContext } from './core/media-preview.js';
import { EditorRecoveryStore } from './core/editor-recovery.js';
import { isTransientRecoveryError, onFlushRequest } from './core/recovery-retry.js';
const $ = id => document.getElementById('editor-' + id);
let editor, filename = 'edited', context, source, generation = 0, busy = true, drag = null, peaks = [];
const recovery = new EditorRecoveryStore();
let recoveryToken = null, recoveryReady = false, dirty = false, editVersion = 0, checkpointRun = null;
let checkpointTimer = null; // Null when no save is scheduled.
let fileVersion = null; // The version last written to or opened from a file; null when this page knows of none.
const inFile = () => fileVersion === editVersion;
function recoveryStatus(message) { $('recovery-state').textContent = message; }
function scheduleCheckpoint() {
  clearTimeout(checkpointTimer); checkpointTimer = null;
  if (recoveryReady && !checkpointRun && dirty) checkpointTimer = setTimeout(checkpoint,180);
}
function checkpoint() {
  clearTimeout(checkpointTimer); checkpointTimer = null;
  if (!checkpointRun && recoveryReady && dirty && editor) checkpointRun = saveCheckpoint();
  return checkpointRun;
}
async function saveCheckpoint() {
  const version = editVersion;
  let failed = false;
  recoveryStatus('Saving local editor recovery…');
  try {
    recoveryToken = await recovery.save({ editor, name:filename },recoveryToken);
    if (version === editVersion) {
      dirty = false;
      recoveryStatus('Local editor recovery saved.');
    }
  } catch(error) {
    failed = true;
    recoveryReady = isTransientRecoveryError(error);
    recoveryStatus(recoveryReady ? 'Local editor recovery not saved: '+error.message+' The next edit will try again. Save a portable editor project.' :
      'Local editor recovery unavailable: '+error.message+' Save a portable editor project.');
  } finally {
    checkpointRun = null;
    // After a failure only an edit made meanwhile starts another attempt; a full disk is not retried in a loop.
    if (!failed || version !== editVersion) scheduleCheckpoint();
  }
}
async function flushRecovery() {
  // A save already under way may hold an older version: wait for it, then save what is left.
  if (checkpointRun) await checkpointRun;
  await checkpoint();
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
// ---- sampler screen. Pure rendering: colours come from --ed-* tokens (audio-editor.css), the backing store tracks the
// glass size x devicePixelRatio so the trace is crisp at any DPR, and nothing here changes selection or audio state.
const RULER_H = 20, FLAG_W = 14, FLAG_H = 36, MONO = 'ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace';
let scale = 1, peaksColumns = 0, layoutFrame = 0, peaksTimer;
function fit() {
  const canvas = $('wave'), rect = canvas.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return;
  scale = Math.max(1, Math.min(3, globalThis.devicePixelRatio || 1));
  const w = Math.round(rect.width * scale), h = Math.round(rect.height * scale);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
}
function columns() { return Math.max(200, Math.min(2048, Math.round($('wave').width || 800))); }
function loadPeaks() { fit(); peaksColumns = columns(); peaks = editor.peaks(peaksColumns); }
function colors() {
  const style = getComputedStyle($('wave')), token = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
  return {
    bg: token('--ed-glass-bg', '#031012'), ink: token('--ed-glass-ink', '#7ff3ff'), dim: token('--ed-glass-dim', '#4db9c6'),
    grid: token('--ed-glass-grid', 'rgba(127,243,255,.13)'), band: token('--ed-wave-sel', 'rgba(127,243,255,.17)'), handle: token('--ed-handle', '#ffb02e')
  };
}
function tickStep(seconds, width) {
  for (const step of [.0005,.001,.002,.005,.01,.02,.05,.1,.2,.5,1,2,5,10,15,30,60]) if (width * step / seconds >= 84) return step;
  return 60;
}
function flag(g, x, dir, mid, c) {
  const x0 = dir > 0 ? x : x - FLAG_W, y0 = mid - FLAG_H / 2;
  g.fillStyle = c.handle; g.beginPath(); if (g.roundRect) g.roundRect(x0, y0, FLAG_W, FLAG_H, 3); else g.rect(x0, y0, FLAG_W, FLAG_H); g.fill();
  g.strokeStyle = 'rgba(20,12,0,.75)'; g.lineWidth = 1; g.beginPath();
  for (const dx of [4, 7, 10]) { g.moveTo(x0 + dx + .5, y0 + 8); g.lineTo(x0 + dx + .5, y0 + FLAG_H - 8); }
  g.stroke();
}
function draw() {
  const canvas = $('wave'), g = canvas.getContext('2d');
  if (!g) return;
  const w = canvas.width / scale, h = canvas.height / scale, c = colors(), top = RULER_H, mid = (top + h) / 2, amp = (h - top) / 2 * .9;
  g.setTransform(scale, 0, 0, scale, 0, 0);
  g.fillStyle = c.bg; g.fillRect(0, 0, w, h);
  g.lineWidth = 1; g.font = '600 11px ' + MONO; g.textBaseline = 'middle';
  const seconds = editor ? editor.frames / editor.sampleRate : 0;
  // horizontal graticule: quarter lines, brighter centre
  g.strokeStyle = c.grid; g.beginPath();
  for (const f of [.25, .75]) { const y = Math.round(top + (h - top) * f) + .5; g.moveTo(0, y); g.lineTo(w, y); }
  g.stroke();
  // ruler band with time ticks (vertical graticule lines run the full height)
  g.fillStyle = 'rgba(127,243,255,.07)'; g.fillRect(0, 0, w, top);
  g.strokeStyle = c.grid; g.beginPath(); g.moveTo(0, top + .5); g.lineTo(w, top + .5); g.stroke();
  if (editor && seconds > 0) {
    const step = tickStep(seconds, w), decimals = step >= 1 ? 0 : Math.min(4, Math.ceil(-Math.log10(step)));
    g.fillStyle = c.dim; g.textAlign = 'left'; g.beginPath(); g.strokeStyle = c.grid;
    for (let t = 0; t <= seconds + 1e-9; t += step) {
      const x = Math.round(t / seconds * w) + .5;
      g.moveTo(x, 0); g.lineTo(x, h);
    }
    g.stroke();
    for (let t = 0; t <= seconds + 1e-9; t += step) {
      const x = t / seconds * w; if (x > w - 34) break;
      g.fillText(t.toFixed(decimals) + 's', x + 4, top / 2 + .5);
    }
  }
  g.strokeStyle = c.dim; g.globalAlpha = .55; g.beginPath(); g.moveTo(0, Math.round(mid) + .5); g.lineTo(w, Math.round(mid) + .5); g.stroke(); g.globalAlpha = 1;
  if (!editor || !peaks.length) {
    g.fillStyle = c.dim; g.textAlign = 'center'; g.font = '700 14px ' + MONO;
    g.fillText('NO SAMPLE LOADED', w / 2, mid); return;
  }
  const range = selection(), n = peaks.length, bw = Math.max(1 / scale, w / n);
  const sx = range ? range.start / editor.frames * w : 0, ex = range ? range.end / editor.frames * w : 0;
  if (range) { g.fillStyle = c.band; g.fillRect(sx, top + 1, ex - sx, h - top - 1); }
  for (const [lit, color] of [[false, c.dim], [true, c.ink]]) {
    g.fillStyle = color; g.beginPath();
    for (let i = 0; i < n; i++) {
      const x = i * w / n, inside = !!range && x + bw / 2 >= sx && x + bw / 2 <= ex;
      if (inside !== lit) continue;
      const [lo, hi] = peaks[i], y = mid - hi * amp;
      g.rect(x, y, bw, Math.max(1.2, (hi - lo) * amp));
    }
    g.fill();
  }
  if (range) {
    g.fillStyle = c.handle; g.fillRect(Math.max(0, sx - 1), top + 1, 2, h - top - 1); g.fillRect(Math.min(w - 2, ex - 1), top + 1, 2, h - top - 1);
    flag(g, Math.max(0, sx), 1, mid, c); flag(g, Math.min(w, ex), -1, mid, c);
  }
}
function relayout() {
  layoutFrame = 0; fit(); draw();
  if (!editor) return;
  clearTimeout(peaksTimer);
  peaksTimer = setTimeout(() => { if (editor && Math.abs(columns() - peaksColumns) > 8) { loadPeaks(); draw(); } }, 160);
}
new ResizeObserver(() => { if (!layoutFrame) layoutFrame = requestAnimationFrame(relayout); }).observe($('wave'));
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
  loadPeaks(); setSelection(0,editor.frames);
}
$('file').addEventListener('change',async event=>{
  const file=event.target.files[0]; event.target.value='';
  if (!file||busy) return;
  const project = /\.daewaeb-edit$/i.test(file.name);
  // Every adopted WAV must remain representable by portable projects and local
  // recovery. Reject before reading or interrupting the current editor state.
  if (!project && !validEditorProjectName(file.name)) {
    feedback('Unsupported WAV name. Use 1–512 UTF-16 code units without control characters. Existing audio retained.');
    return;
  }
  cancelDrag(); busy=true; $('file').disabled=true; $('controls').disabled=true; stop();
  try {
    if(file.size<44||file.size>(project?MAX_EDITOR_PROJECT_BYTES:MEDIA_LIMITS.maxFileBytes)) throw new Error('File size is outside supported limits.');
    const bytes=await file.arrayBuffer();
    if(bytes.byteLength!==file.size) throw new Error('Incomplete WAV read.');
    const next=project?decodeEditorProject(bytes):{editor:new TrimEditor(bytes),name:file.name};
    // Saved local recovery is no reason to skip the question: it holds the current project only.
    if (editor && !inFile() && !confirm('Replace the current editor project? Save a portable project first.')) return;
    editor=next.editor; filename=next.name; refresh(); markDirty(); fileVersion=editVersion;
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
// A lost window or changed waveform geometry ends the gesture. A late pointer-up
// must not commit a selection using the old grab point or the new pixel scale.
window.addEventListener('blur',cancelDrag);
window.addEventListener('resize',cancelDrag);
function frameAt(e) { const rect=wave.getBoundingClientRect(); return Math.max(0,Math.min(editor.frames,Math.round((e.clientX-rect.left)/rect.width*editor.frames))); }
// Trim handles: a press within reach of a selection edge (22 px each side on touch/pen = a 44 px target, 9 px for a
// mouse) grabs that edge and keeps the other edge as the anchor; anywhere else starts a new selection as before.
function edgeAt(e) {
  const range=selection(); if(!editor||!range)return null;
  const rect=wave.getBoundingClientRect(), x=e.clientX-rect.left, reach=e.pointerType==='mouse'?9:22;
  const start=range.start/editor.frames*rect.width, end=range.end/editor.frames*rect.width;
  const ds=Math.abs(x-start), de=Math.abs(x-end);
  if(Math.min(ds,de)>reach)return null;
  return ds<=de?{anchor:range.end,edge:range.start}:{anchor:range.start,edge:range.end};
}
function dragFrame(e) { return Math.max(0,Math.min(editor.frames,frameAt(e)+drag.offset)); }
wave.addEventListener('pointerdown',e=>{
  if(!editor||busy||drag||!e.isPrimary||e.button!==0)return;
  const grab=edgeAt(e);
  try { wave.setPointerCapture(e.pointerId); } catch { return; }
  stop(); drag={id:e.pointerId,start:grab?grab.anchor:frameAt(e),offset:grab?grab.edge-frameAt(e):0,previousStart:$('start').value,previousEnd:$('end').value};
});
wave.addEventListener('pointermove',e=>{
  if(drag?.id!==e.pointerId){
    if(!drag&&e.pointerType==='mouse')wave.style.cursor=edgeAt(e)?'ew-resize':'';
    return;
  }
  const end=dragFrame(e); setSelection(Math.min(drag.start,end),Math.max(drag.start,end));
});
for(const type of ['pointerup','pointercancel','lostpointercapture']) wave.addEventListener(type,e=>{
  if(drag?.id!==e.pointerId)return;
  if(type!=='pointerup'){cancelDrag();return;}
  const end=dragFrame(e); setSelection(Math.min(drag.start,end),Math.max(drag.start,end));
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
    fileVersion=editVersion;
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
let flushed=false; // The rack has requested a save and not asked again yet.
onFlushRequest(window,()=>{
  if(!recoveryReady||!dirty||!editor)return null;
  flushed=true;return flushRecovery();
});
// Leaving loses only what is in neither local recovery nor a file. A scheduled or running save counts as unsaved, so
// that the rack waits for it.
const unsaved=()=>dirty&&(checkpointTimer!==null||checkpointRun!==null||!inFile());
// To close a close-up the rack asks with a scripted event, requests a save on yes and asks again. Its first question also
// counts a project in a file whose last recovery save failed: without the save, recovery would keep an older version. The
// second counts only work in no file, also while a slow save still runs. The browser's own question saves nothing.
function guarded(byRack){
  if(!byRack)return unsaved();
  const again=flushed;flushed=false;
  return dirty&&(again?!inFile():recoveryReady||unsaved());
}
window.addEventListener('beforeunload',event=>{if(guarded(!event.isTrusted)){event.preventDefault();event.returnValue='';}});
window.addEventListener('pagehide',()=>{cancelDrag();stop();context?.close().catch(()=>{});context=null;});
draw();
restoreRecovery();
