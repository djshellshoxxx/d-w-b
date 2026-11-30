// Nondestructive PCM16 editor: history contains only frame ranges, not audio copies.
import { decodePcm16Wav } from './media.js';

export class TrimEditor {
  #audio;
  #range;
  #undo = [];
  #redo = [];
  constructor(bytes) {
    this.#audio = decodePcm16Wav(bytes);
    this.#range = { start: 0, end: this.#audio.channels[0].length };
  }
  get sampleRate() { return this.#audio.sampleRate; }
  get channelCount() { return this.#audio.channels.length; }
  get originalFrames() { return this.#audio.channels[0].length; }
  get frames() { return this.#range.end - this.#range.start; }
  get canUndo() { return this.#undo.length > 0; }
  get canRedo() { return this.#redo.length > 0; }
  get edited() { return this.frames !== this.originalFrames; }
  #selection(start, end) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end <= start || end > this.frames) throw new RangeError('Select a nonempty range inside the current audio.');
    return { start: this.#range.start + start, end: this.#range.start + end };
  }
  trim(start, end) {
    const next = this.#selection(start, end);
    if (start === 0 && end === this.frames) return false;
    this.#undo.push(this.#range);
    if (this.#undo.length > 64) this.#undo.shift();
    this.#range = next;
    this.#redo = [];
    return true;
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
    return this.#audio.channels.map(channel => channel.slice(range.start, range.end));
  }
  // Per-pixel extrema retain brief transients; work is bounded by import limits.
  peaks(columns) {
    if (!Number.isSafeInteger(columns) || columns < 1 || columns > 2048) throw new RangeError('Invalid waveform resolution.');
    const count = Math.min(columns, this.frames);
    return Array.from({ length: count }, (_, i) => {
      const start = this.#range.start + Math.floor(i * this.frames / count);
      const end = this.#range.start + Math.floor((i + 1) * this.frames / count);
      let low = 1, high = -1;
      for (const channel of this.#audio.channels) {
        for (let j = start; j < end; j++) {
          low = Math.min(low, channel[j]); high = Math.max(high, channel[j]);
        }
      }
      return [low, high];
    });
  }
  // Original PCM16 is exactly representable as n/32768. Preserve sample codes
  // through trim/export, including positive full scale and mono channel count.
  exportWav() {
    const channels = this.channelCount, frames = this.frames;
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
    for (let i = this.#range.start; i < this.#range.end; i++) {
      for (const channel of this.#audio.channels) {
        view.setInt16(offset, Math.round(channel[i] * 32768), true); offset += 2;
      }
    }
    return bytes;
  }
}
