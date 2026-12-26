import { appendMediaFiles } from './core/media-import.js';
import { MEDIA_LIMITS } from './core/media.js';
import { renderArrangement, encodeArrangement, readArrangement, clipBounds, trimArrangementClip, splitArrangementClip, uniqueArrangementAssets } from './core/arrangement.js';
import { encodeWav } from './core/synthesis.js';
import { resumePreviewContext } from './core/media-preview.js';
import { ArrangementRecoveryStore } from './core/arranger-recovery.js';
import { isTransientRecoveryError, onFlushRequest } from './core/recovery-retry.js';
import { ArrangementHistory } from './core/arrangement-history.js';
import { timelineViewport, selectedClipViewport, pcmRangePeaks, dragStartFrame } from './core/arrangement-view.js';
import { createClipSelection } from './arranger-selection.js';
const history=new ArrangementHistory();

const $=id=>document.getElementById(id);
let mix={name:'Arrangement',masterGain:1,tracks:[]},starts=[],busy=true,restoring=true,dirty=false;
const recovery=new ArrangementRecoveryStore();
let recoveryToken=null,knownBaseline=false,saving=null,revision=0;
// The revision last written to or opened from a portable file; null when this page knows of none. Undo and redo count as
// changes too: opening another file drops what redo still holds.
let fileRevision=null;
const inFile=()=>fileRevision===revision;
let context=null,source=null,generation=0;
let drag=null,currentView=null;
const selection=createClipSelection(()=>({tracks:mix.tracks,revision,busy}));
const clipViews=new Map();
let renderEpoch=0;
function feedback(message){$('arr-feedback').textContent=message;}
function controls(){
  $('arr-controls').disabled=busy;
  for(const id of ['arr-save','arr-export','arr-play'])$(id).disabled=busy||!mix.tracks.length;
  $('arr-stop').disabled=!context;
  $('arr-undo').disabled=busy||!history.canUndo;
  $('arr-redo').disabled=busy||!history.canRedo;
  $('arr-clear-selection').disabled=busy||selection.id===null;
  $('arr-zoom-selection').disabled=busy||selection.id===null;
  $('arr-view-selection').disabled=busy||selection.id===null;
}
function restoreClipDrafts(){
  for(const view of clipViews.values())for(const restore of view.restores)restore();
}
function syncInspector(){
  selection.reconcile();
  const host=$('arr-inspector-controls');
  for(const [id,view] of clipViews){
    const selected=id===selection.id;
    view.row.dataset.selected=String(selected);view.button.setAttribute('aria-pressed',String(selected));
    const destination=selected?host:view.row;
    for(const group of view.groups)if(group.parentElement!==destination)destination.append(group);
  }
  const index=mix.tracks.findIndex(track=>track.id===selection.id),track=mix.tracks[index];
  $('arr-inspector-title').textContent=track?'Selected clip: '+track.name:'Clip inspector';
  if(track){
    const [from,to]=clipBounds(track),rate=track.audio.sampleRate;
    $('arr-inspector-summary').textContent='Start '+starts[index]+' frames · length '+(to-from)+' frames ('+((to-from)/rate).toFixed(3)+' s). Source: '+track.audio.channels.length+' channel(s), '+rate+' Hz, '+track.audio.channels[0].length+' frames. Editing one clip only.';
  }else $('arr-inspector-summary').textContent='No clip selected. Select a clip to inspect its source and edit its existing controls here. Single-clip selection; '+mix.tracks.length+' clip(s) in this arrangement.';
  controls();
}
function selectClip(id){
  if(busy||id===selection.id)return;
  cancelDrag();restoreClipDrafts();
  if(!selection.select(id))return;
  syncInspector();
  if($('arr-view').value==='selection')geometry();
  feedback('Clip selection changed. Unapplied clip values restored; saved audio and history are unchanged.');
}
$('arr-clear-selection').onclick=()=>{
  const previous=selection.id;selectClip(null);
  (clipViews.get(previous)?.button??$('arr-import')).focus();
};
// A field's unfinished gesture belongs to its original clip, project revision
// and selection. Retired DOM nodes can never edit a new clip at an old index.
function clipIntent(control,id,created){
  let origin=null,canceled=false;
  const begin=()=>{origin=selection.capture(id);canceled=false;};
  control.addEventListener('focus',()=>{if(!origin&&!canceled)begin();});
  control.addEventListener('pointerdown',event=>{if(event.button===0&&event.isPrimary!==false)begin();});
  for(const type of ['paste','cut'])control.addEventListener(type,begin);
  control.addEventListener('keydown',event=>{
    if(!event.repeat&&!event.isComposing&&!event.ctrlKey&&!event.metaKey&&!event.altKey&&
      (/^[0-9.+-]$/.test(event.key)||['Backspace','Delete','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown'].includes(event.key)||
        control.tagName==='BUTTON'&&[' ','Enter'].includes(event.key)))begin();
  });
  control.addEventListener('input',()=>{
    if(canceled||origin&&selection.resolve(origin)<0){canceled=true;restoreClipDrafts();return;}
    origin??=selection.capture(id);
  });
  const take=()=>{
    const intent=origin??selection.capture(id);
    const index=!canceled&&created===renderEpoch?selection.resolve(intent):-1;
    origin=intent;
    if(index<0){canceled=true;restoreClipDrafts();feedback('Clip or selection changed. Stale edit refused; retry in the current clip.');}
    return index;
  };
  // Refresh our own revision after a synchronous commit, while retaining the
  // gesture's selection epoch. A trailing event cannot adopt a different one.
  take.complete=()=>{
    const current=selection.capture(id);
    if(!canceled&&created===renderEpoch&&origin?.epoch===current.epoch)origin=current;
  };
  return take;
}
function stop(){
  generation++;
  if(source){source.onended=null;try{source.stop();}catch{}source.disconnect();source=null;}
  const old=context;context=null;
  if(old){old.onstatechange=null;old.close().catch(()=>{});}
  $('arr-state').textContent='Stopped';controls();
}
function recoveryStatus(message){$('arr-recovery').textContent=message;}
function checkpoint(){
  if(saving||!dirty)return saving;
  if(!knownBaseline){recoveryStatus('Local recovery unavailable. Download a portable backup; stored work was not overwritten.');return null;}
  return saving=saveCheckpoint();
}
async function saveCheckpoint(){
  recoveryStatus('Saving local recovery…');
  try{
    // Save one immutable snapshot at a time; coalesce edits made while a transaction is pending.
    while(dirty){
      const captured=revision;
      try{
        recoveryToken=await recovery.save({mix,starts},recoveryToken);
        if(captured===revision)dirty=false;
      }catch(error){
        knownBaseline=isTransientRecoveryError(error);
        // After a failure only an edit made meanwhile starts another attempt; a full disk is not retried in a loop.
        if(knownBaseline&&captured!==revision)continue;
        recoveryStatus('Recovery not saved: '+error.message+(knownBaseline?' The next edit will try again. Keep a portable backup.':''));
        return;
      }
    }
    recoveryStatus('Local recovery saved. Keep a separate portable backup.');
  }finally{saving=null;}
}
async function flushRecovery(){
  if(saving)await saving;
  if(knownBaseline)await checkpoint();
}
function changed(){
  cancelDrag();
  dirty=true;revision++;stop();
  feedback('Arrangement updated. Keep a portable backup.');
  void checkpoint();
  restoreClipDrafts();syncInspector();
}
async function restore(){
  controls();
  try{
    const result=await recovery.read();
    recoveryToken=result.token;knownBaseline=true;
    if(result.project){
      ({mix,starts}=result.project);
      recoveryStatus(result.recoveredPrevious?'Recovered previous valid arrangement; latest snapshot was invalid.':'Recovered local arrangement.');
    }else recoveryStatus('No local arrangement saved yet.');
  }catch(error){recoveryStatus('Local recovery unavailable: '+error.message+' Open or save portable backups manually.');}
  finally{busy=restoring=false;render();}
}
// Visual only: the bar-ruler labels and the vertical graticule behind every lane follow the visible window.
// Nothing here touches the arrangement, history or audio; it only reads the viewport that geometry() already computed.
const TICK_STEPS=[.001,.002,.005,.01,.02,.05,.1,.25,.5,1,2,5,10,15,30,60];
function paintTimeline(view,rate){
  const scale=document.querySelector('#arr-ruler .arr-ruler-scale'),lanes=$('arr-lanes');
  if(!scale||!view)return;
  const span=view.span/rate,start=view.start/rate,room=Math.max(3,Math.floor((scale.clientWidth||320)/70));
  const step=TICK_STEPS.find(t=>span/t<=room)??60;
  const ticks=[];
  for(let t=Math.ceil(start/step-1e-9)*step;t<=start+span+1e-9&&ticks.length<80;t+=step)ticks.push(t);
  const pct=t=>(t-start)/span*100;
  scale.replaceChildren(...ticks.filter(t=>pct(t)<88).map(t=>{
    const mark=document.createElement('span');mark.style.left=pct(t)+'%';mark.textContent=String(+t.toFixed(3))+'s';return mark;
  }));
  const line=t=>'transparent calc('+pct(t)+'% - .5px),var(--arr-line,rgba(255,176,46,.2)) calc('+pct(t)+'% - .5px) calc('+pct(t)+'% + .5px),transparent calc('+pct(t)+'% + .5px)';
  if(ticks.length)lanes.style.setProperty('--arr-grid','linear-gradient(90deg,'+ticks.map(line).join(',')+')');
  else lanes.style.removeProperty('--arr-grid');
}
{
  const scale=document.querySelector('#arr-ruler .arr-ruler-scale');
  if(scale&&globalThis.ResizeObserver)new ResizeObserver(()=>paintTimeline(currentView,mix.tracks[0]?.audio.sampleRate||8000)).observe(scale);
}
function geometry(){
  cancelDrag();
  const rate=mix.tracks[0]?.audio.sampleRate;
  const end=mix.tracks.reduce((n,t,i)=>{const [from,to]=clipBounds(t);return Math.max(n,starts[i]+to-from);},0);
  $('arr-info').textContent=rate?mix.tracks.length+' clip(s) · '+rate+' Hz · '+end+' frames · '+(end/rate).toFixed(3)+' s':'Import audio to begin.';
  let mode=$('arr-view').value;
  const pan=$('arr-view-start'),selected=mix.tracks.findIndex(track=>track.id===selection.id);
  if(mode==='selection'&&selected<0){mode='fit';$('arr-view').value='fit';}
  const range=mode==='selection'?clipBounds(mix.tracks[selected]):null;
  const view=currentView=range?selectedClipViewport(rate,starts[selected],starts[selected]+range[1]-range[0]):timelineViewport(rate||8000,end,mode,Number(pan.value));
  pan.max=String(view.maxOffsetSeconds);pan.disabled=mode==='fit'||mode==='selection'||view.maxOffsetSeconds===0;
  pan.value=String(view.start/(rate||8000));
  $('arr-view-status').textContent='Visible timeline: '+(view.start/(rate||8000)).toFixed(3)+'–'+(view.end/(rate||8000)).toFixed(3)+' s';
  paintTimeline(view,rate||8000);
  for(const [i,t] of mix.tracks.entries()){
    const clip=$('arr-clip-'+i);
    if(clip){const [from,to]=clipBounds(t);clip.style.left=((starts[i]-view.start)/view.span*100)+'%';clip.style.width=((to-from)/view.span*100)+'%';}
  }
}
// Each path summarizes the selected source range, not the whole original asset.
// Zoom and timeline moves update geometry only, without rescanning PCM.
function waveform(track){
  const [from,to]=clipBounds(track),peaks=pcmRangePeaks(track.audio.channels,from,to);
  const ns='http://www.w3.org/2000/svg';
  const svg=document.createElementNS(ns,'svg');svg.classList.add('arr-wave');
  svg.setAttribute('viewBox','0 0 '+peaks.length+' 100');svg.setAttribute('preserveAspectRatio','none');
  svg.dataset.from=String(from);svg.dataset.to=String(to);
  const mid=document.createElementNS(ns,'path');mid.setAttribute('d','M0 50 H'+peaks.length);mid.setAttribute('class','arr-wave-mid');
  const path=document.createElementNS(ns,'path');path.setAttribute('class','arr-wave-peaks');
  path.setAttribute('d',peaks.map(([lo,hi],i)=>'M'+(i+.5)+' '+((1-hi)*50)+'V'+((1-lo)*50)).join(' '));
  svg.append(mid,path);return svg;
}
$('arr-view').addEventListener('change',geometry);
$('arr-view-start').addEventListener('input',geometry);
$('arr-zoom-selection').onclick=()=>{
  if(busy||selection.id===null)return;
  $('arr-view').value='selection';geometry();
};
// A pointer gesture previews geometry only. One successful release is one edit.
function cancelDrag(){
  const d=drag;if(!d)return;
  drag=null;
  d.clip.style.left=d.left;d.clip.classList.remove('arr-dragging');
  if(d.clip.hasPointerCapture(d.pointer))d.clip.releasePointerCapture(d.pointer);
}
function setClipStart(i,value){
  if(busy||value===starts[i])return;
  const next=starts.map((start,j)=>i===j?value:start);
  history.record({mix,starts},{mix,starts:next});starts=next;changed();geometry();
}
function bindClipDrag(clip,track,input,i){
  clip.addEventListener('pointerdown',e=>{
    if(busy||drag||!e.isPrimary||e.button!==0||!currentView||track.clientWidth<=0)return;
    if($('arr-clip-'+i)!==clip)return;
    // Preserve typed drafts: the numeric field remains the accessible alternative.
    if(input.valueAsNumber!==starts[i])return;
    try{clip.setPointerCapture(e.pointerId);}catch{return;}
    e.preventDefault();
    drag={clip,track,pointer:e.pointerId,x:e.clientX,width:track.clientWidth,view:currentView,
      start:starts[i],max:Number(input.max),left:clip.style.left,revision};
    clip.classList.add('arr-dragging');
  });
  function position(e){
    const d=drag;
    if(!d||d.clip!==clip||d.pointer!==e.pointerId)return null;
    if(busy||d.revision!==revision||d.view!==currentView||d.width!==track.clientWidth){
      cancelDrag();return null;
    }
    const delta=e.clientX-d.x;
    return Math.abs(delta)<3?d.start:dragStartFrame(d.start,delta,d.width,d.view.span,d.max);
  }
  clip.addEventListener('pointermove',e=>{
    const value=position(e);if(value===null)return;
    clip.style.left=((value-drag.view.start)/drag.view.span*100)+'%';
  });
  clip.addEventListener('pointerup',e=>{
    const value=position(e);if(value===null)return;
    cancelDrag();input.value=String(value);setClipStart(i,value);
    input.focus({preventScroll:true});
  });
  for(const type of ['pointercancel','lostpointercapture'])clip.addEventListener(type,e=>{
    if(drag?.clip===clip&&drag.pointer===e.pointerId)cancelDrag();
  });
}
window.addEventListener('blur',cancelDrag);
window.addEventListener('resize',cancelDrag);
window.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&drag){e.preventDefault();cancelDrag();}
});
function clipMixControls(index, track,created,restores) {
  const group = document.createElement('div');
  group.className = 'editor-row arr-mix';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Mix ' + track.name);

  function edit(index,field, value) {
    if(index<0)return;
    const current = mix.tracks[index];
    if (busy || current[field] === value) return;
    const tracks = [...mix.tracks];
    tracks[index] = {...current, [field]: value};
    const next = {...mix, tracks};
    history.record({mix, starts}, {mix: next, starts});
    mix = next;
    changed();
  }

  for (const [field, name, minimum] of [['gain', 'Gain', 0], ['pan', 'Pan', -100]]) {
    const label = document.createElement('label');
    label.className = 'field';
    const caption = document.createElement('span');
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.id = 'arr-' + field + '-' + index;
    slider.min = String(minimum);
    slider.max = '100';
    slider.step = '1';
    slider.value = String(Math.round(track[field] * 100));
    slider.setAttribute('aria-label', name + ' for ' + track.name);
    function showValue() {
      const percent = slider.valueAsNumber;
      const value = field === 'gain' ? percent + '%' : percent === 0 ? 'Centre'
        : Math.abs(percent) + '% ' + (percent < 0 ? 'left' : 'right');
      slider.setAttribute('aria-valuetext', value);
      caption.textContent = name + ' · ' + value;
    }
    showValue();
    slider.addEventListener('input', showValue);
    const take=clipIntent(slider,track.id,created);
    restores.push(()=>{
      const current=mix.tracks.find(t=>t.id===track.id);if(!current)return;
      slider.value=String(Math.round(current[field]*100));showValue();
    });
    slider.addEventListener('change', () => {const value=slider.valueAsNumber/100;edit(take(),field,value);take.complete();});
    label.append(caption, slider);
    group.append(label);
  }
  for (const [field, name] of [['mute', 'Mute'], ['solo', 'Solo']]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = name;
    button.id = 'arr-' + field + '-' + index;
    button.setAttribute('aria-label', name + ' ' + track.name);
    button.setAttribute('aria-pressed', String(track[field]));
    const take=clipIntent(button,track.id,created);
    restores.push(()=>{const current=mix.tracks.find(t=>t.id===track.id);if(current)button.setAttribute('aria-pressed',String(current[field]));});
    button.addEventListener('click', () => {
      const target=take();if(target<0)return;
      edit(target,field, !mix.tracks[target][field]);
      take.complete();
    });
    group.append(button);
  }
  return group;
}

function render(){
  cancelDrag();
  renderEpoch++;const created=renderEpoch;
  clipViews.clear();$('arr-inspector-controls').replaceChildren();selection.reconcile();
  $('arr-lanes').replaceChildren();
  for(const [i,t] of mix.tracks.entries()){
    const row=document.createElement('section');row.className='arr-lane';
    const title=document.createElement('h3');
    const select=document.createElement('button');select.type='button';select.textContent=t.name;
    select.id='arr-select-'+i;select.setAttribute('aria-label','Inspect '+t.name);select.setAttribute('aria-controls','arr-inspector');
    select.onclick=()=>{
      if(created!==renderEpoch||busy)return;
      selectClip(t.id);$('arr-inspector-title').focus();
    };
    title.append(select);
    const track=document.createElement('div');track.className='arr-track';track.setAttribute('aria-hidden','true');
    const clip=document.createElement('div');clip.className='arr-clip';clip.id='arr-clip-'+i;clip.dataset.name=t.name;clip.append(waveform(t));track.append(clip);
    const group=document.createElement('div');group.className='editor-row arr-edit';
    const label=document.createElement('label');label.className='field';label.textContent='Start frame';
    const input=document.createElement('input');input.type='number';input.min='0';input.step='1';
    const [from,to]=clipBounds(t);
    input.max=String(t.audio.sampleRate*MEDIA_LIMITS.maxSeconds-(to-from));input.value=String(starts[i]);input.id='arr-start-'+i;
    input.setAttribute('aria-label','Start frame for '+t.name);
    input.setAttribute('aria-describedby','arr-position-help');
    const takeStart=clipIntent(input,t.id,created);
    input.addEventListener('change',()=>{
      const value=input.valueAsNumber;
      const target=takeStart();if(target<0)return;
      if(!Number.isSafeInteger(value)||value<0||value>Number(input.max)){
        input.value=String(starts[i]);feedback('Invalid start frame; previous position preserved.');return;
      }
      setClipStart(target,value);
      takeStart.complete();
    });
    label.append(input);
    bindClipDrag(clip,track,input,i);
    const rangeField=(kind,value)=>{
      const field=document.createElement('label');field.className='field';
      field.textContent=kind==='from'?'Source first frame':'Source end frame (exclusive)';
      const control=document.createElement('input');control.type='number';control.min=kind==='from'?'0':'1';
      control.max=String(t.audio.channels[0].length);control.step='1';control.value=String(value);
      control.id='arr-trim-'+kind+'-'+i;control.setAttribute('aria-label',field.textContent+' for '+t.name);
      field.append(control);return {field,control};
    };
    const first=rangeField('from',from),end=rangeField('to',to);
    const restores=[()=>{
      const index=mix.tracks.findIndex(track=>track.id===t.id);if(index<0)return;
      const range=clipBounds(mix.tracks[index]);input.value=String(starts[index]);first.control.value=String(range[0]);end.control.value=String(range[1]);
    }];
    // Capture range input intent too: clicking Apply must not adopt a stale draft.
    let rangeOrigin=null,rangeCanceled=false;
    const beginRange=()=>{rangeOrigin=selection.capture(t.id);rangeCanceled=false;};
    for(const control of [first.control,end.control]){
      control.addEventListener('focus',()=>{if(!rangeOrigin&&!rangeCanceled)beginRange();});
      control.addEventListener('pointerdown',event=>{if(event.button===0&&event.isPrimary!==false)beginRange();});
      for(const type of ['paste','cut'])control.addEventListener(type,beginRange);
      control.addEventListener('keydown',event=>{
        if(!event.repeat&&!event.isComposing&&!event.ctrlKey&&!event.metaKey&&!event.altKey&&
          (/^[0-9.+-]$/.test(event.key)||['Backspace','Delete','ArrowUp','ArrowDown','Home','End'].includes(event.key)))beginRange();
      });
      control.addEventListener('input',()=>{
        if(rangeCanceled||rangeOrigin&&selection.resolve(rangeOrigin)<0){rangeCanceled=true;restoreClipDrafts();}
        else rangeOrigin??=selection.capture(t.id);
      });
    }
    const apply=document.createElement('button');apply.type='button';apply.textContent='Apply trim';
    apply.id='arr-trim-apply-'+i;apply.setAttribute('aria-label','Apply trim to '+t.name);
    apply.onclick=()=>{
      if(busy)return;
      const target=!rangeCanceled&&created===renderEpoch?selection.resolve(rangeOrigin??selection.capture(t.id)):-1;
      if(target<0){rangeCanceled=true;restoreClipDrafts();feedback('Clip or selection changed. Stale trim refused; retry in the current clip.');return;}
      try{
        const next=trimArrangementClip(mix,starts,target,first.control.valueAsNumber,end.control.valueAsNumber);
        if(next===mix){feedback('Clip source range unchanged.');return;}
        history.record({mix,starts},{mix:next,starts});mix=next;changed();render();
        $('arr-trim-apply-'+i).focus();
        feedback('Clip trim applied. Original audio preserved; timeline start unchanged.');
      }catch(error){feedback(error.message+' Previous clip preserved.');}
    };
    const splitField=document.createElement('label');splitField.className='field';splitField.textContent='Split at source frame';
    const splitAt=document.createElement('input');splitAt.type='number';splitAt.step='1';
    splitAt.min=String(from+1);splitAt.max=String(to-1);splitAt.value=String(Math.floor((from+to)/2));
    splitAt.id='arr-split-frame-'+i;splitAt.setAttribute('aria-label','Split source frame for '+t.name);
    const split=document.createElement('button');split.type='button';split.textContent='Split clip';
    split.id='arr-split-'+i;split.setAttribute('aria-label','Split '+t.name);
    split.disabled=to-from<2||mix.tracks.length>=MEDIA_LIMITS.maxTracks;
    splitAt.disabled=split.disabled;splitField.append(splitAt);
    restores.push(()=>{
      const current=mix.tracks.find(track=>track.id===t.id);if(!current)return;
      const [a,b]=clipBounds(current);splitAt.value=String(Math.floor((a+b)/2));
    });
    const takeSplit=clipIntent(splitAt,t.id,created);
    split.onclick=()=>{
      if(busy)return;
      const target=takeSplit();if(target<0)return;
      try{
        const next=splitArrangementClip(mix,starts,target,splitAt.valueAsNumber);
        history.record({mix,starts},next);({mix,starts}=next);changed();render();
        $('arr-start-'+(i+1)).focus();
        feedback('Clip split. Both clips retain the original audio.');
      }catch(error){feedback(error.message+' Previous clip preserved.');}
    };
    const remove=document.createElement('button');remove.type='button';remove.textContent='Remove clip';remove.setAttribute('aria-label','Remove '+t.name);
    remove.id='arr-remove-'+i;
    const takeRemove=clipIntent(remove,t.id,created);
    remove.onclick=()=>{
      const target=takeRemove();if(target<0)return;
      const next={mix:{...mix,tracks:mix.tracks.filter((_,j)=>j!==target)},starts:starts.filter((_,j)=>j!==target)};
      history.record({mix,starts},next);({mix,starts}=next);changed();render();$('arr-import').focus();
    };
    const mixGroup=clipMixControls(i,t,created,restores);
    group.append(label,first.field,end.field,apply,splitField,split,remove);row.append(title,track,mixGroup,group);$('arr-lanes').append(row);
    clipViews.set(t.id,{row,button:select,groups:[mixGroup,group],restores});
  }
  geometry();syncInspector();
}
async function load(input,operation,replace){
  const files=[...input.files];input.value='';if(!files.length||busy)return;
  // Saved local recovery is no reason to skip the question: it holds the current arrangement only. An empty arrangement
  // still has work to lose while redo holds some; undo survives the opening.
  if(replace&&(mix.tracks.length||history.canRedo)&&(!inFile()||hasDraft())&&!confirm('Replace current arrangement? Save a portable backup first.'))return;
  cancelDrag();stop();busy=true;controls();
  try{
    const next=await operation(files);
    history.record({mix,starts},next);
    if(replace)selection.select(null);
    mix=next.mix;starts=next.starts;
    dirty=true;revision++;if(replace)fileRevision=revision;void checkpoint();
    render();feedback(replace?'Portable arrangement opened.':'Audio imported. Save a portable arrangement to keep your work.');
  }catch(error){feedback(error.message+' Current arrangement preserved.');}
  finally{busy=false;controls();}
}
$('arr-import').onchange=e=>load(e.target,async files=>{
  if(mix.tracks.length+files.length>MEDIA_LIMITS.maxTracks)throw new TypeError('Maximum eight clips.');
  const assets=uniqueArrangementAssets(mix.tracks);
  const next=await appendMediaFiles({...mix,tracks:assets},files);
  // Existing clip IDs/ranges and shared buffer identity survive import.
  const ids=new Set(mix.tracks.map(t=>t.id));let n=1;
  const added=next.tracks.slice(assets.length).map(t=>{
    while(ids.has('part-'+n))n++;
    const id='part-'+n++;ids.add(id);return {...t,id};
  });
  const result={mix:{...mix,tracks:[...mix.tracks,...added]},starts:[...starts,...Array(added.length).fill(0)]};
  // Validate aggregate visible PCM as well as unique source limits.
  encodeArrangement(result.mix,result.starts);
  return result;
},false);
$('arr-open').onchange=e=>load(e.target,async files=>readArrangement(files[0]),true);
function download(blob,name){
  const a=document.createElement('a'),url=URL.createObjectURL(blob);a.href=url;a.download=name;
  document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),10000);
}
$('arr-save').onclick=()=>{try{download(new Blob([encodeArrangement(mix,starts)]),'song.daewaeb-arrangement');fileRevision=revision;feedback('Portable backup download requested. Verify it before leaving.');}catch(error){feedback(error.message);}};
$('arr-export').onclick=()=>{try{download(encodeWav(renderArrangement(mix,starts)),'arrangement.wav');feedback('WAV export requested.');}catch(error){feedback(error.message);}};
$('arr-play').onclick=async()=>{
  stop();const token=generation;
  try{
    const audio=renderArrangement(mix,starts),Audio=globalThis.AudioContext||globalThis.webkitAudioContext;
    if(!Audio)throw new Error('AudioContext unavailable.');
    const c=context=new Audio();controls();$('arr-state').textContent='Starting preview…';
    await resumePreviewContext(c);
    if(token!==generation)return;
    const buffer=c.createBuffer(2,audio.length,audio.sampleRate);
    for(let i=0;i<2;i++){
      const channel=audio.getChannelData(i);
      for(let j=0;j<channel.length;j++)channel[j]=Math.max(-1,Math.min(1,channel[j]));
      buffer.copyToChannel(channel,i);
    }
    const node=source=c.createBufferSource();node.buffer=buffer;node.connect(c.destination);
    node.onended=()=>{if(token===generation)stop();};
    const checkPreviewContext=()=>{
      if(token!==generation||context!==c||c.state==='running')return;
      stop();feedback('Audio preview interrupted. Press Play again when the device is available.');
    };
    c.onstatechange=checkPreviewContext;
    node.start();$('arr-state').textContent='Playing';
    checkPreviewContext();
  }catch(error){if(token===generation){stop();feedback(error.message);}}
};
$('arr-stop').onclick=stop;
function navigateHistory(direction){
  if(busy)return;
  const next=history[direction]({mix,starts});
  if(!next)return;
  ({mix,starts}=next);changed();render();
  const other=direction==='undo'?'redo':'undo';
  const button=$('arr-'+direction);
  if(button.disabled)$('arr-'+other).focus();
  feedback(direction==='undo'?'Edit undone.':'Edit redone.');
}
$('arr-undo').onclick=()=>navigateHistory('undo');
$('arr-redo').onclick=()=>navigateHistory('redo');
function hasDraft(){
  return starts.some((start,i)=>{
    const input=$('arr-start-'+i),first=$('arr-trim-from-'+i),end=$('arr-trim-to-'+i);
    const [from,to]=clipBounds(mix.tracks[i]);
    return (input&&input.valueAsNumber!==start)||(first&&first.valueAsNumber!==from)||(end&&end.valueAsNumber!==to);
  });
}
let flushed=false; // The rack has requested a save and not asked again yet.
onFlushRequest(window,()=>{
  if(!knownBaseline||!dirty)return null;
  flushed=true;return flushRecovery();
});
// Leaving loses only what is in neither local recovery nor a portable file. A save under way counts as unsaved, so that
// the rack waits for it.
const unfinished=()=>busy&&!restoring||hasDraft();
const unsaved=()=>dirty&&(saving||!inFile())||unfinished();
// To close a close-up the rack asks with a scripted event, requests a save on yes and asks again. Its first question also
// counts an arrangement in a file whose last recovery save failed: without the save, recovery would keep an older one. The
// second counts only work in no file, also while a slow save still runs. The browser's own question saves nothing.
function guarded(byRack){
  if(!byRack)return unsaved();
  const again=flushed;flushed=false;
  return dirty&&(again?!inFile():knownBaseline)||(again?unfinished():unsaved());
}
window.addEventListener('beforeunload',e=>{if(guarded(!e.isTrusted)){e.preventDefault();e.returnValue='';}});
window.addEventListener('pagehide',()=>{cancelDrag();stop();});
void restore();
