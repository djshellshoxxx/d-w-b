import {MEDIA_LIMITS,readPcm16Wav} from './core/media.js';

export const SAMPLE_BROWSER_LIMIT=64;
export function sampleAuditionAllowed({search='',framed=false}={}){
  const query=new URLSearchParams(search);
  return !framed&&!query.has('session')&&query.get('embed')!=='1';
}
const nameOf=file=>String(file.name||'WAV sample').replace(/[\u0000-\u001f\u007f-\u009f]/gu,'').slice(0,80)||'WAV sample';

// The browser is ephemeral: file handles and one decoded cache never enter a
// project/recovery schema. An import callback alone may adopt a selected file.
export class SampleBrowser{
  constructor({read=readPcm16Wav,play,stop,place,getRevision,getBusy=()=>false,allowed=true,onChange=()=>{}}){
    Object.assign(this,{read,play,stopAudio:stop,placeFile:place,getRevision,getBusy,allowed,onChange});
    this.files=[];this.index=-1;this.armed=false;this.intent=0;this.cache=null;this.reading=null;this.placing=false;this.closed=false;this.phase='idle';
    this.message=allowed?'Choose local WAV files. Audition follows selection only after you enable it.':'Audition is unavailable in linked or embedded tools until the Bridge can own it. Placement remains available.';
  }
  refresh(){if(!this.closed)this.onChange(this);}
  get selected(){return this.files[this.index]??null;}
  valid(token,file){return !this.closed&&token===this.intent&&this.selected===file;}
  stop(){if(this.closed)return;this.intent++;this.armed=false;this.stopAudio();this.phase='idle';this.message=this.placing?'Placement canceled.':'Audition stopped.';this.refresh();}
  fail(error){this.stop();this.cache=null;this.phase='error';this.message=error?.message||String(error);this.refresh();}
  setFiles(files){
    if(this.closed)return false;
    this.stop();
    try{
      const list=Array.from(files);
      if(list.length>SAMPLE_BROWSER_LIMIT)throw new TypeError('Choose at most 64 local WAV files.');
      if(list.some(file=>!file||typeof file.arrayBuffer!=='function'||!Number.isSafeInteger(file.size)||file.size<44||file.size>MEDIA_LIMITS.maxFileBytes))throw new TypeError('Choose WAV files of at most 16 MiB each.');
      this.files=list;this.index=list.length?0:-1;this.cache=null;this.message=list.length?'Select a sample, enable audition or place it at a start frame.':'No samples selected.';this.refresh();return true;
    }catch(error){this.fail(error);return false;}
  }
  select(index){
    if(this.closed||!Number.isInteger(index)||index<0||index>=this.files.length||index===this.index)return;
    this.index=index;this.intent++;
    if(this.armed)void this.audition();else this.refresh();
  }
  setAudition(on){
    if(!on){this.stop();return;}
    if(this.closed||this.placing||this.getBusy()||!this.selected)return;
    if(!this.allowed){this.message='Audition is unavailable in linked or embedded tools until the Bridge can own it.';this.refresh();return;}
    this.armed=true;void this.audition();
  }
  async decoded(file,token){
    // Every waiter rechecks intent after the single read drains. A selection
    // burst therefore reads the old file and the final file, never the queue.
    while(this.reading){try{await this.reading;}catch{}if(!this.valid(token,file))return null;}
    if(!this.valid(token,file))return null;
    if(this.cache?.file===file)return this.cache.audio;
    const work=Promise.resolve().then(()=>this.read(file));this.reading=work;
    try{const audio=await work;if(!this.valid(token,file))return null;this.cache={file,audio};return audio;}
    finally{if(this.reading===work)this.reading=null;}
  }
  async audition(){
    if(this.closed||!this.armed||!this.allowed||!this.selected||this.placing||this.getBusy())return;
    const file=this.selected,token=++this.intent;
    this.phase='loading';this.message='Audition: '+nameOf(file);this.refresh();
    try{
      const playing=await this.play(()=>this.decoded(file,token),{sample:true});
      if(!this.valid(token,file))return;
      this.phase=playing?'playing':'idle';if(!playing)this.armed=false;this.refresh();
    }catch(error){if(this.valid(token,file))this.fail(error);}
  }
  ended(){if(this.armed){this.phase='idle';this.message='Preview ended. Select another sample to audition it.';this.refresh();}}
  async place(frame){
    if(this.closed||this.placing||this.getBusy()||!this.selected)return;
    if(!Number.isSafeInteger(frame)||frame<0){this.message='Choose a whole nonnegative start frame.';this.refresh();return;}
    this.stop();const file=this.selected,token=++this.intent,revision=this.getRevision();
    this.placing=true;this.phase='placing';this.message='Placing selected sample…';this.refresh();
    try{
      // File.arrayBuffer cannot be aborted. Drain the one audition read before
      // the existing import pipeline reads this file; never add a second read.
      if(this.reading){try{await this.reading;}catch{}}
      if(!this.valid(token,file))return;
      if(this.getBusy()||this.getRevision()!==revision)throw new Error('Arrangement changed. Retry placement.');
      await this.placeFile(file,frame,{revision,valid:()=>this.valid(token,file)});
      if(this.valid(token,file)){this.message='Sample placed. Undo and portable backups use the arrangement history.';this.phase='idle';}
    }
    catch(error){if(this.valid(token,file)){this.message=error.message;this.phase='error';}}
    finally{this.placing=false;this.refresh();}
  }
  close(){this.stop();this.closed=true;this.files=[];this.cache=null;this.onChange=()=>{};}
}

export function mountSampleBrowser(root,options){
  const doc=root.ownerDocument,el=(tag,text)=>{const node=doc.createElement(tag);if(text!==undefined)node.textContent=text;return node;};
  root.classList.add('arr-sample-browser');
  const heading=el('h2','Local sample browser'),label=el('label','Choose local WAV samples'),picker=el('input');picker.type='file';picker.multiple=true;picker.accept='.wav,audio/wav';picker.id='sample-files';label.append(picker);
  const list=el('select');list.size=5;list.id='sample-list';list.setAttribute('aria-label','Local WAV samples');
  const actions=el('div'),audition=el('button','Audition selection'),stop=el('button','Stop audition'),place=el('button','Place selected sample');
  for(const button of [audition,stop,place])button.type='button';audition.id='sample-audition';stop.id='sample-stop';place.id='sample-place';
  const frameLabel=el('label','Start frame (0 places at the beginning)'),frame=el('input');frame.type='number';frame.min='0';frame.step='1';frame.value='0';frame.id='sample-start';frameLabel.append(frame);
  const status=el('p');status.id='sample-status';status.setAttribute('role','status');
  actions.append(audition,stop,frameLabel,place);root.append(heading,label,list,actions,status);
  let shown=[];
  const browser=new SampleBrowser({...options,onChange:model=>{
    if(shown!==model.files){shown=model.files;list.replaceChildren(...shown.map((file,i)=>{const option=el('option',nameOf(file));option.value=String(i);return option;}));}
    list.selectedIndex=model.index;
    const busy=model.getBusy()||model.placing;
    picker.disabled=list.disabled=frame.disabled=place.disabled=busy;
    place.disabled=busy||!model.selected;audition.disabled=busy||!model.selected||!model.allowed;stop.disabled=!model.armed;
    audition.setAttribute('aria-pressed',String(model.armed));
    if(!model.allowed)audition.title='The Bridge does not yet mediate sample audition. Use standalone Arranger without a session link.';
    status.textContent=(!model.allowed?'Audition unavailable in linked/embedded tools. ':'')+model.message;
  }});
  picker.addEventListener('change',()=>{browser.setFiles(picker.files);picker.value='';});
  list.addEventListener('change',()=>browser.select(list.selectedIndex));
  list.addEventListener('keydown',event=>{
    if(event.repeat||event.isComposing||event.ctrlKey||event.altKey||event.metaKey)return;
    const index={Home:0,End:browser.files.length-1,ArrowUp:Math.max(0,browser.index-1),ArrowDown:Math.min(browser.files.length-1,browser.index+1)}[event.key];
    if(index!==undefined){event.preventDefault();browser.select(index);}
  });
  audition.addEventListener('click',()=>browser.setAudition(!browser.armed));stop.addEventListener('click',()=>browser.stop());
  place.addEventListener('click',()=>browser.place(frame.value.trim()?Number(frame.value):NaN));
  browser.refresh();return browser;
}
