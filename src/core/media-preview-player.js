import {resumePreviewContext} from './media-preview.js';

// One local preview voice. It never creates or claims a project/session owner.
// A sample switch may reuse this player's context, but always retires its source.
export class MediaPreviewPlayer{
  constructor({createContext=()=>{const Audio=globalThis.AudioContext||globalThis.webkitAudioContext;if(!Audio)throw new Error('AudioContext unavailable.');return new Audio();},resume=resumePreviewContext,onState=()=>{},onError=()=>{},onEnded=()=>{}}={}){
    Object.assign(this,{createContext,resume,onState,onError,onEnded});
    this.context=null;this.source=null;this.generation=0;this.sample=false;this.ready=null;
  }
  get active(){return this.context!==null;}
  stop({keepContext=false}={}){
    this.generation++;
    if(this.source){this.source.onended=null;try{this.source.stop();}catch{}this.source.disconnect();this.source=null;}
    if(this.context)this.context.onstatechange=null;
    if(!keepContext){const old=this.context;this.context=null;this.ready=null;if(old)old.close().catch(()=>{});}
    this.onState('Stopped');
  }
  async play(load,{sample=false}={}){
    this.stop({keepContext:sample&&this.sample&&this.context!==null});
    const token=this.generation;this.sample=sample;
    try{
      const c=this.context??=this.createContext();
      this.onState('Starting preview…');
      this.ready??=this.resume(c);
      await this.ready;
      if(token!==this.generation)return false;
      if(c.state!=='running')throw new Error('Audio preview is interrupted. Press Play again when the device is available.');
      c.onstatechange=()=>{
        if(token!==this.generation||this.context!==c||c.state==='running')return;
        const error=new Error('Audio preview interrupted. Press Play again when the device is available.');this.stop();this.onError(error);
      };
      const audio=await load();
      if(token!==this.generation)return false;
      if(!audio){this.stop();return false;}
      const channels=audio.channels??Array.from({length:audio.numberOfChannels},(_,i)=>audio.getChannelData(i));
      const length=audio.length??channels[0]?.length;
      if(![1,2].includes(channels.length)||!Number.isSafeInteger(length)||length<=0||channels.some(channel=>!(channel instanceof Float32Array)||channel.length!==length))throw new TypeError('Invalid preview audio.');
      const buffer=c.createBuffer(channels.length,length,audio.sampleRate);
      for(let i=0;i<channels.length;i++){
        const copy=new Float32Array(length);
        for(let j=0;j<length;j++){if(!Number.isFinite(channels[i][j]))throw new TypeError('Invalid preview sample.');copy[j]=Math.max(-1,Math.min(1,channels[i][j]));}
        buffer.copyToChannel(copy,i);
      }
      const node=this.source=c.createBufferSource();node.buffer=buffer;node.connect(c.destination);
      node.onended=()=>{if(token===this.generation){this.stop();this.onEnded();}};
      node.start();this.onState('Playing');
      if(c.state!=='running')c.onstatechange();
      return token===this.generation;
    }catch(error){if(token!==this.generation)return false;this.stop();throw error;}
  }
}
