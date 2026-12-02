// Session edits share immutable tracks and source buffers. Only the track list
// and any timeline offsets need copying.
export class MediaEditHistory {
  constructor(limit=50, byteLimit=128*1024*1024) {
    this.limit=limit; this.byteLimit=byteLimit; this.past=[]; this.future=[];
  }
  snapshot({mix, starts}) {
    const state = {mix: {...mix, tracks: [...mix.tracks]}};
    if (starts !== undefined) state.starts = [...starts];
    return state;
  }
  get canUndo(){return this.past.length>0;}
  get canRedo(){return this.future.length>0;}
  trim(current){
    const buffers=track=>[track.bytes,...track.audio.channels.map(channel=>channel.buffer)];
    const currentBuffers=new Set(current.mix.tracks.flatMap(buffers));
    const bytes=()=>{
      const seen=new Set(currentBuffers);let total=0;
      for(const state of [...this.past,...this.future])for(const track of state.mix.tracks){
        for(const buffer of buffers(track)){
          if(seen.has(buffer))continue;
          seen.add(buffer);total+=buffer.byteLength;
        }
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
