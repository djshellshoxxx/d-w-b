// Capture only: never route input samples to speakers.
class LocalRecorder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.remaining = options.processorOptions.maxFrames;
    this.used=0; this.chunk=null; this.done=false;
    this.port.onmessage=e=>{if(e.data==='stop')this.end('stopped');};
  }
  flush() {
    if (!this.used) return;
    const channels=this.chunk.map(c=>c.slice(0,this.used));
    this.port.postMessage({type:'pcm',channels},channels.map(c=>c.buffer));
    this.used=0;
  }
  end(reason) {
    if(this.done)return;
    this.done=true; this.flush(); this.port.postMessage({type:'end',reason});
  }
  process(inputs,outputs) {
    for(const c of outputs[0]||[])c.fill(0);
    if(this.done)return false;
    const input=inputs[0];
    if(!input?.length)return true;
    if(![1,2].includes(input.length)||(this.chunk&&this.chunk.length!==input.length)||
       input.some(c=>c.length!==input[0].length)) {
      this.end('channel-change');return false;
    }
    this.chunk??=input.map(()=>new Float32Array(2048));
    const n=Math.min(this.remaining,input[0].length);
    for(let i=0;i<n;i++){
      // Validate the entire frame before copying any channel. Flush only the
      // preceding finite prefix so one bad sample cannot poison a PCM chunk.
      for(let c=0;c<input.length;c++){
        if(!Number.isFinite(input[c][i])){this.end('invalid-sample');return false;}
      }
      for(let c=0;c<input.length;c++)this.chunk[c][this.used]=input[c][i];
      this.used++; this.remaining--;
      if(this.used===2048)this.flush();
    }
    if(!this.remaining){this.end('limit');return false;}
    return true;
  }
}
registerProcessor('local-recorder',LocalRecorder);
