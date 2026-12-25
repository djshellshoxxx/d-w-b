// A fake OfflineAudioContext for the offline-export tests: the rack-audio FakeContext (graph recording, no DSP) plus the
// offline lifecycle that matters here: suspend(t) stops (quantised up to the 128-frame render quantum, a duplicate stop is
// refused like a browser does), resume(), startRendering() that walks the stops in order and ends 'closed', and a result buffer
// whose samples come from an optional `fill(channel, frame)` function. Not a DSP simulator. MIT.
import { FakeContext } from './rack-audio-fake.js';

const QUANTUM = 128;

export class FakeOfflineContext extends FakeContext {
  /**
   * @param {number} channels
   * @param {number} length frames
   * @param {number} sampleRate
   * @param {{fill?:(channel:number, frame:number)=>number, onStop?:(info:{time:number, frame:number})=>void}} [options]
   */
  constructor(channels, length, sampleRate, options = {}) {
    super();
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.state = 'suspended';
    this.options = options;
    this.stops = [];
    this.log = [];
    this.started = false;
    this._resumes = 0;
    this._waiting = null;
  }

  /** Oscillators remember the times they were told to start at (`startCalls`), for the scheduling tests. */
  createOscillator() {
    const node = super.createOscillator();
    node.startCalls = [];
    node.start = when => { node.started = true; node.startCalls.push(when); };
    return node;
  }

  suspend(time) {
    if (this.started && time <= this.currentTime) return Promise.reject(new DOMException('suspend time is in the past', 'InvalidStateError'));
    const frame = Math.ceil(Math.max(0, time) * this.sampleRate / QUANTUM) * QUANTUM;
    if (frame >= this.length) return Promise.reject(new DOMException('suspend time is beyond the end', 'InvalidStateError'));
    if (this.stops.some(stop => stop.frame === frame)) return Promise.reject(new DOMException('a suspend at that time is already scheduled', 'InvalidStateError'));
    return new Promise(resolve => { this.stops.push({ frame, resolve }); });
  }

  resume() {
    this.log.push(['resume', this.currentTime]);
    if (this.state === 'closed') return Promise.reject(new DOMException('closed', 'InvalidStateError'));
    if (!this.started) return Promise.reject(new DOMException('resume() before startRendering()', 'InvalidStateError'));
    this._resumes++;
    this.state = 'running';
    this._waiting?.();
    return Promise.resolve();
  }

  async startRendering() {
    if (this.started) throw new DOMException('startRendering() was already called', 'InvalidStateError');
    this.started = true;
    this.state = 'running';
    for (const stop of [...this.stops].sort((a, b) => a.frame - b.frame)) {
      this.currentTime = stop.frame / this.sampleRate;
      this.state = 'suspended';
      this.log.push(['suspend', this.currentTime]);
      this.options.onStop?.({ time: this.currentTime, frame: stop.frame });
      stop.resolve();
      if (this._resumes === 0) await new Promise(resolve => { this._waiting = resolve; });
      this._resumes = Math.max(0, this._resumes - 1);
      this._waiting = null;
    }
    this.currentTime = this.length / this.sampleRate;
    this.state = 'closed';
    this.log.push(['closed', this.currentTime]);
    const fill = this.options.fill ?? (() => 0);
    const data = Array.from({ length: this.numberOfChannels }, (_, channel) => {
      const samples = new Float32Array(this.length);
      for (let frame = 0; frame < this.length; frame++) samples[frame] = fill(channel, frame);
      return samples;
    });
    return { numberOfChannels: this.numberOfChannels, length: this.length, sampleRate: this.sampleRate, duration: this.length / this.sampleRate, getChannelData: index => data[index] };
  }
}

/** A context factory for renderRackOffline that remembers the contexts it made. */
export function offlineFactory(options = {}) {
  const made = [];
  const create = (channels, length, sampleRate) => { const context = new FakeOfflineContext(channels, length, sampleRate, options); made.push(context); return context; };
  create.made = made;
  return create;
}

/** Every recorded node (except the destination) has no outgoing connection left: nothing stays wired after a render. */
export function disconnected(context) {
  return context.nodes.filter(node => node !== context.destination && node.out.size > 0);
}
