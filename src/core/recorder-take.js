import { MEDIA_LIMITS } from './media.js';
import { encodeWav } from './synthesis.js';

// Bounded planar PCM from the worklet. Validate each complete chunk before mutation.
export class RecorderTake {
  constructor(sampleRate) {
    if (!Number.isInteger(sampleRate) || sampleRate < MEDIA_LIMITS.minSampleRate ||
        sampleRate > MEDIA_LIMITS.maxSampleRate) throw new Error('Unsupported recording sample rate (8–48 kHz required).');
    this.sampleRate = sampleRate;
    this.limit = sampleRate * MEDIA_LIMITS.maxSeconds;
    this.frames = 0;
    this.channels = [];
    this.peak = 0;
  }
  append(chunk) {
    if (!Array.isArray(chunk) || ![1,2].includes(chunk.length) ||
        (this.channels.length && this.channels.length !== chunk.length))
      throw new Error('Unsupported or changed recording channel count.');
    const n = chunk[0]?.length;
    if (!Number.isInteger(n) || n < 1 || n > 2048 || this.frames+n > this.limit ||
        chunk.some(c => !(c instanceof Float32Array) || c.length !== n))
      throw new Error('Invalid recording frame count.');
    let peak = 0;
    for (const c of chunk) for (const x of c) {
      if (!Number.isFinite(x)) throw new Error('Invalid recording sample.');
      peak = Math.max(peak, Math.min(1,Math.abs(x)));
    }
    if (!this.channels.length) this.channels = chunk.map(() => new Float32Array(this.limit));
    for (let i=0;i<chunk.length;i++) {
      const target=this.channels[i], source=chunk[i];
      for(let j=0;j<n;j++) target[this.frames+j]=Math.max(-1,Math.min(1,source[j]));
    }
    this.frames += n; this.peak=peak;
  }
  // Encode directly from the captured prefix. encodeWav is synchronous and creates
  // an independent Blob; no live PCM views escape and no channel copies are retained.
  checkpoint() {
    if (!this.frames) throw new Error('No audio was captured.');
    const frames=this.frames;
    const buffer={sampleRate:this.sampleRate,numberOfChannels:this.channels.length,length:frames,
      getChannelData:i=>this.channels[i].subarray(0,frames)};
    return {sampleRate:this.sampleRate,frames,wav:encodeWav(buffer)};
  }
  finish() {
    if (!this.frames) throw new Error('No audio was captured.');
    const channels=this.channels.map(c=>c.slice(0,this.frames));
    const buffer={sampleRate:this.sampleRate,numberOfChannels:channels.length,length:this.frames,getChannelData:i=>channels[i]};
    return {sampleRate:this.sampleRate,channels,frames:this.frames,wav:encodeWav(buffer)};
  }
}
