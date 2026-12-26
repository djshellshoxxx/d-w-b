// Bounded read-only timeline and waveform helpers. No project edits or sample copies.
const modes=["fit","60","30","10","5"];
export function timelineViewport(rate,endFrame,mode,offsetSeconds=0){
  if(!Number.isSafeInteger(rate)||rate<8000||rate>48000||
    !Number.isSafeInteger(endFrame)||endFrame<0||endFrame>rate*60||
    !modes.includes(mode)||!Number.isFinite(offsetSeconds))throw new RangeError('Invalid timeline viewport.');
  const span=mode==='fit'?(endFrame||rate*60):Number(mode)*rate;
  const maxStart=rate*60-span;
  const start=mode==='fit'?0:Math.max(0,Math.min(maxStart,Math.round(offsetSeconds*rate)));
  return {start,end:start+span,span,maxOffsetSeconds:mode==='fit'?0:maxStart/rate};
}

// A read-only frame viewport for one selected clip (or a point). Keep useful
// margins without leaving the existing 60-second arrangement bounds.
export function selectedClipViewport(rate,from,to){
  if(!Number.isSafeInteger(rate)||rate<8000||rate>48000||
    !Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<0||to<from||to>rate*60)
    throw new RangeError('Invalid selected clip viewport.');
  const limit=rate*60,length=to-from;
  const padding=Math.max(1,Math.ceil(rate/40),Math.ceil(length/10));
  const span=Math.min(limit,Math.max(Math.ceil(rate/10),length+2*padding));
  const start=Math.max(0,Math.min(limit-span,Math.floor((from+to-span)/2)));
  return {start,end:start+span,span,maxOffsetSeconds:(limit-span)/rate};
}

export function pcmRangePeaks(channels,from,to,columns=512){
  const length=channels?.[0]?.length;
  if(!Array.isArray(channels)||(channels.length!==1&&channels.length!==2)||
    !channels.every(c=>c instanceof Float32Array&&c.length===length)||
    !Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<0||from>=to||to>length||
    !Number.isSafeInteger(columns)||columns<1||columns>512)throw new RangeError('Invalid waveform range.');
  const frames=to-from,count=Math.min(columns,frames);
  return Array.from({length:count},(_,i)=>{
    const first=from+Math.floor(i*frames/count),end=from+Math.floor((i+1)*frames/count);
    let low=1,high=-1;
    for(const channel of channels)for(let j=first;j<end;j++){
      const value=channel[j];
      if(!Number.isFinite(value)||value< -1||value>1)throw new RangeError('Invalid waveform PCM.');
      low=Math.min(low,value);high=Math.max(high,value);
    }
    return [low,high];
  });
}

// Convert displacement to integer source-independent timeline frames. The
 // viewport and pixel width are captured at pointer-down, not recomputed mid-drag.
export function dragStartFrame(start,deltaPixels,width,span,maxStart){
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(maxStart)||maxStart<0||start<0||start>maxStart||
    !Number.isSafeInteger(span)||span<1||!Number.isFinite(width)||width<=0||!Number.isFinite(deltaPixels))
    throw new RangeError('Invalid clip drag geometry.');
  return Math.max(0,Math.min(maxStart,start+Math.round(deltaPixels/width*span)));
}
