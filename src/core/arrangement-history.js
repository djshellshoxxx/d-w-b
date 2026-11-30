// Session-local undo/redo. Media objects are treated as immutable by the arranger;
// offsets and track-list containers are copied, never PCM buffers.
export class ArrangementHistory {
  constructor(limit=50, byteLimit=128*1024*1024) {
    this.limit=limit; this.byteLimit=byteLimit; this.past=[]; this.future=[];
  }
  snapshot({mix,starts}) { return {mix:{...mix,tracks:[...mix.tracks]},starts:[...starts]}; }
  get canUndo(){return this.past.length>0;}
  get canRedo(){return this.future.length>0;}
  trim(current){
    const currentTracks=new Set(current.mix.tracks);
    const bytes=()=>{
      const seen=new Set(currentTracks);let total=0;
      for(const state of [...this.past,...this.future])for(const track of state.mix.tracks){
        if(seen.has(track))continue;
        seen.add(track);
        total+=track.bytes.byteLength;
        for(const channel of track.audio.channels)total+=channel.byteLength;
      }
      return total;
    };
    while(this.past.length+this.future.length>this.limit || bytes()>this.byteLimit){
      if(this.past.length)this.past.shift();
      else if(this.future.length)this.future.shift();
      else break;
    }
  }
  record(previous,next){
    this.past.push(this.snapshot(previous));this.future=[];this.trim(next);
  }
  undo(current){
    if(!this.canUndo)return null;
    const next=this.past.pop();this.future.push(this.snapshot(current));this.trim(next);
    return this.snapshot(next);
  }
  redo(current){
    if(!this.canRedo)return null;
    const next=this.future.pop();this.past.push(this.snapshot(current));this.trim(next);
    return this.snapshot(next);
  }
}
