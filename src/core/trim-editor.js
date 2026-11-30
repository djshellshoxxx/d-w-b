// Nondestructive PCM16 editor: history stores ranges and bounded gain envelopes, never audio copies.
import { decodePcm16Wav } from './media.js';

const MAX_EFFECTS = 16;
const effects = range => range.effects ?? [];
const copyRange = r => ({start:r.start,end:r.end,...(effects(r).length ? {effects:effects(r).map(e=>({...e}))} : {})});
const validEffect = (e, frames) => e && Object.keys(e).length === 4 &&
  Number.isSafeInteger(e.start) && Number.isSafeInteger(e.end) &&
  e.start >= 0 && e.end > e.start && e.end <= frames &&
  (e.kind === 'gain' ? typeof e.value === 'number' && Number.isFinite(e.value) && e.value >= 0 && e.value <= 4 && e.value !== 1 :
    (e.kind === 'fade-in' || e.kind === 'fade-out') && e.end-e.start >= 2 && e.value === 0);
const sameEffects = (a,b) => a.length === b.length && a.every((e,i) =>
  e.kind===b[i].kind && e.start===b[i].start && e.end===b[i].end && e.value===b[i].value);
export class TrimEditor {
  #audio;
  #original;
  #range;
  #undo = [];
  #redo = [];
  constructor(bytes) {
    this.#audio = decodePcm16Wav(bytes);
    this.#original = bytes.slice(0);
    this.#range = { start: 0, end: this.#audio.channels[0].length };
  }
  get sampleRate() { return this.#audio.sampleRate; }
  get channelCount() { return this.#audio.channels.length; }
  get originalFrames() { return this.#audio.channels[0].length; }
  get frames() { return this.#range.end - this.#range.start; }
  get canUndo() { return this.#undo.length > 0; }
  get canRedo() { return this.#redo.length > 0; }
  get edited() { return this.frames !== this.originalFrames || effects(this.#range).length > 0; }
  // The redo stack may contain work even when the current range is the original.
  get hasHistory() { return this.edited || this.canUndo || this.canRedo; }
  originalBytes() { return this.#original.slice(0); }
  snapshot() {
    return { range: copyRange(this.#range), undo: this.#undo.map(copyRange), redo: this.#redo.map(copyRange) };
  }
  static restore(bytes, state) {
    const editor = new TrimEditor(bytes);
    const valid = r => r && Number.isSafeInteger(r.start) && Number.isSafeInteger(r.end) &&
      r.start >= 0 && r.end > r.start && r.end <= editor.originalFrames &&
      (!Object.hasOwn(r,'effects') || Array.isArray(r.effects) && r.effects.length <= MAX_EFFECTS && r.effects.every(e=>validEffect(e,editor.originalFrames)));
    if (!state || !Array.isArray(state.undo) || !Array.isArray(state.redo) ||
        state.undo.length + state.redo.length > 64 || !valid(state.range) ||
        !state.undo.every(valid) || !state.redo.every(valid)) throw new TypeError('Invalid editor history.');
    const chain = [...state.undo, state.range, ...state.redo.slice().reverse()];
    for (let i = 1; i < chain.length; i++) {
      const a = chain[i-1], b = chain[i];
      const ae=effects(a), be=effects(b);
      const sameRange=a.start===b.start && a.end===b.end;
      const trim = !sameRange && b.start>=a.start && b.end<=a.end && sameEffects(ae,be);
      const last=be.at(-1);
      const append = sameRange && be.length===ae.length+1 &&
        sameEffects(ae,be.slice(0,-1)) && last.start>=a.start && last.end<=a.end;
      if (!trim && !append) throw new TypeError('Invalid nested editor history.');
    }
    editor.#range = copyRange(state.range);
    editor.#undo = state.undo.map(copyRange);
    editor.#redo = state.redo.map(copyRange);
    return editor;
  }
  #selection(start, end) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end <= start || end > this.frames) throw new RangeError('Select a nonempty range inside the current audio.');
    return { start: this.#range.start + start, end: this.#range.start + end };
  }
  trim(start, end) {
    const next = this.#selection(start, end);
    if (start === 0 && end === this.frames) return false;
    return this.#commit({...this.#range,...next});
  }
  // Independent project branch: keep original WAV and current undo ancestry.
  // Trimming the fork discards its redo branch, not the parent editor's redo.
  forkRange(start, end) {
    this.#selection(start, end);
    const fork = TrimEditor.restore(this.#original, this.snapshot());
    fork.trim(start, end);
    return fork;
  }
  #commit(next) {
    this.#undo.push(this.#range);
    if (this.#undo.length > 64) this.#undo.shift();
    this.#range = next;
    this.#redo = [];
    return true;
  }
  gain(start,end,value) {
    const range=this.#selection(start,end);
    if(typeof value!=='number' || !Number.isFinite(value) || value<0 || value>4) throw new RangeError('Gain must be between 0 and 400%.');
    if(value===1) return false;
    return this.#addEffect({...range,kind:'gain',value});
  }
  fade(start,end,kind) {
    const range=this.#selection(start,end);
    if((kind!=='fade-in' && kind!=='fade-out') || end-start<2) throw new RangeError('Select at least two frames for a fade.');
    return this.#addEffect({...range,kind,value:0});
  }
  #addEffect(effect) {
    if(effects(this.#range).length>=MAX_EFFECTS) throw new RangeError('16 gain/fade operations reached. Undo an operation or export a new WAV before continuing.');
    return this.#commit({...this.#range,effects:[...effects(this.#range),effect]});
  }
  undo() {
    if (!this.canUndo) return false;
    this.#redo.push(this.#range);
    this.#range = this.#undo.pop();
    return true;
  }
  redo() {
    if (!this.canRedo) return false;
    this.#undo.push(this.#range);
    this.#range = this.#redo.pop();
    return true;
  }
  // Copy the selected samples; callers cannot mutate the source.
  render(start = 0, end = this.frames) {
    const range = this.#selection(start, end);
    const result=this.#audio.channels.map(channel=>channel.slice(range.start,range.end));
    // Effects use original frame coordinates: later trims cannot shift fade endpoints.
    for(const effect of effects(this.#range)) {
      const lo=Math.max(range.start,effect.start), hi=Math.min(range.end,effect.end);
      for(let frame=lo;frame<hi;frame++) {
        const fraction=(frame-effect.start)/Math.max(1,effect.end-effect.start-1);
        const factor=effect.kind==='gain'?effect.value:effect.kind==='fade-in'?fraction:1-fraction;
        for(const channel of result) channel[frame-range.start]*=factor;
      }
    }
    // Bound preview and export identically. Intermediate gain has headroom.
    if(effects(this.#range).length) for(const channel of result) for(let i=0;i<channel.length;i++) {
      const sample=Math.max(-1,Math.min(32767/32768,channel[i]));
      // PCM silence has one representation, including negative inputs faded to zero.
      channel[i]=sample===0?0:sample;
    }
    return result;
  }
  // Per-pixel extrema retain brief transients; work is bounded by import limits.
  peaks(columns) {
    if (!Number.isSafeInteger(columns) || columns < 1 || columns > 2048) throw new RangeError('Invalid waveform resolution.');
    const count = Math.min(columns, this.frames);
    const processed=effects(this.#range).length>0;
    const channels=processed?this.render():this.#audio.channels;
    const offset=processed?0:this.#range.start;
    return Array.from({ length: count }, (_, i) => {
      const start = offset + Math.floor(i * this.frames / count);
      const end = offset + Math.floor((i + 1) * this.frames / count);
      let low = 1, high = -1;
      for (const channel of channels) {
        for (let j = start; j < end; j++) {
          low = Math.min(low, channel[j]); high = Math.max(high, channel[j]);
        }
      }
      return [low, high];
    });
  }
  // Original PCM16 is exactly representable as n/32768. Preserve sample codes
  // through trim/export, including positive full scale and mono channel count.
  exportWav(start = 0, end = this.frames) {
    const range = this.#selection(start, end);
    const channels = this.channelCount, frames = end - start;
    const size = frames * channels * 2;
    const bytes = new ArrayBuffer(44 + size), view = new DataView(bytes);
    const tag = (offset, value) => [...value].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
    tag(0, 'RIFF'); view.setUint32(4, 36 + size, true); tag(8, 'WAVE');
    tag(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, channels, true); view.setUint32(24, this.sampleRate, true);
    view.setUint32(28, this.sampleRate * channels * 2, true);
    view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true);
    tag(36, 'data'); view.setUint32(40, size, true);
    let offset = 44;
    const processed=effects(this.#range).length>0;
    const data=processed?this.render(start,end):this.#audio.channels;
    const offsetFrame=processed?0:range.start;
    for (let i = offsetFrame; i < offsetFrame+frames; i++) {
      for (const channel of data) {
        view.setInt16(offset, Math.round(channel[i] * 32768), true); offset += 2;
      }
    }
    return bytes;
  }
}
