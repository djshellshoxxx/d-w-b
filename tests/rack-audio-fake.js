// Fake AudioContext for rack audio tests: records every node, connection and
// AudioParam automation so tests can assert graph edges (and steady-state
// audibility) without a browser. Not a DSP simulator. MIT.

export class FakeParam {
  constructor(value = 0) {
    this.value = value;
    this.events = [];
  }
  setValueAtTime(value, time) { this.events.push(['set', value, time]); this.value = value; return this; }
  linearRampToValueAtTime(value, time) { this.events.push(['ramp', value, time]); this.value = value; return this; }
  exponentialRampToValueAtTime(value, time) { this.events.push(['expramp', value, time]); this.value = value; return this; }
  setTargetAtTime(value, time) { this.events.push(['target', value, time]); this.value = value; return this; }
  cancelScheduledValues(time) { this.events.push(['cancel', time]); return this; }
  cancelAndHoldAtTime(time) { this.events.push(['hold', time]); return this; }
}

const PARAMS = {
  gain: ['gain'],
  panner: ['pan'],
  biquad: ['frequency', 'Q', 'gain', 'detune'],
  compressor: ['threshold', 'knee', 'ratio', 'attack', 'release', 'reduction'],
  delay: ['delayTime'],
  oscillator: ['frequency', 'detune'],
  source: ['playbackRate'],
};

let counter = 0;

export class FakeNode extends EventTarget {
  constructor(context, kind, extra = {}) {
    super();
    this.context = context;
    this.kind = kind;
    this.uid = ++counter;
    this.out = new Map(); // destination -> count
    this.inputs = new Set();
    this.disposed = false;
    this.fill = 0;
    Object.assign(this, extra);
    for (const name of PARAMS[kind] ?? []) this[name] = new FakeParam(name === 'gain' && kind === 'gain' ? 1 : 0);
    this.numberOfInputs = kind === 'oscillator' || kind === 'source' ? 0 : 1;
    context.nodes.push(this);
  }
  connect(destination, output = 0, input = 0) {
    if (!destination || !(destination instanceof FakeNode)) throw new TypeError('connect needs a node');
    this.out.set(destination, (this.out.get(destination) ?? 0) + 1);
    destination.inputs.add(this);
    this.context.connectCalls.push([this, destination, output, input]);
    return destination;
  }
  disconnect(destination) {
    if (destination === undefined) {
      for (const d of this.out.keys()) d.inputs.delete(this);
      this.out.clear();
      return;
    }
    if (!this.out.has(destination)) throw new DOMException('not connected', 'InvalidAccessError');
    this.out.delete(destination);
    destination.inputs.delete(this);
  }
  getFloatTimeDomainData(array) { array.fill(this.fill); }
  start() { this.started = true; }
  stop() { this.stopped = true; }
}

export class FakeContext extends EventTarget {
  constructor() {
    super();
    this.currentTime = 0;
    this.state = 'running';
    this.sampleRate = 48000;
    this.baseLatency = 0.01;
    this.outputLatency = 0.02;
    this.nodes = [];
    this.connectCalls = [];
    this.destination = new FakeNode(this, 'destination');
  }
  createGain() { return new FakeNode(this, 'gain'); }
  createStereoPanner() { return new FakeNode(this, 'panner'); }
  createAnalyser() { return new FakeNode(this, 'analyser', { fftSize: 2048, smoothingTimeConstant: 0.8 }); }
  createBiquadFilter() { return new FakeNode(this, 'biquad', { type: 'lowpass' }); }
  createDynamicsCompressor() { return new FakeNode(this, 'compressor'); }
  createDelay(max) { return new FakeNode(this, 'delay', { maxDelay: max }); }
  createChannelSplitter(n) { return new FakeNode(this, 'splitter', { channels: n }); }
  createChannelMerger(n) { return new FakeNode(this, 'merger', { channels: n }); }
  createOscillator() { return new FakeNode(this, 'oscillator', { waveform: 'sine' }); }
  createBufferSource() { return new FakeNode(this, 'source'); }
  createScriptProcessor(size, inputs, outputs) { return new FakeNode(this, 'script', { bufferSize: size, inputChannels: inputs, outputChannels: outputs, onaudioprocess: null }); }
  createMediaStreamSource(stream) { return new FakeNode(this, 'mediastream', { stream }); }
  createBuffer(_c, length) { return { getChannelData: () => new Float32Array(length) }; }
  async resume() { this.state = 'running'; }
  async close() { this.state = 'closed'; }
}

/** Manual timers: nothing fires until flush(). */
export function createManualTimers() {
  let next = 1;
  const jobs = new Map();
  return {
    setTimeout(fn, ms) { const id = next++; jobs.set(id, { fn, ms }); return id; },
    clearTimeout(id) { jobs.delete(id); },
    get size() { return jobs.size; },
    flush() { for (const [id, job] of [...jobs]) { jobs.delete(id); job.fn(); } },
  };
}

/**
 * Is there an audible path from `from` to `to`? Traversal passes through gain
 * nodes only while their steady-state gain is above zero (ramps record their
 * end value). `passThrough(node)` may veto traversal of a node.
 */
export function audible(from, to, { passThrough = () => true } = {}) {
  const seen = new Set([from]);
  const queue = [from];
  while (queue.length) {
    const node = queue.shift();
    if (node === to) return true;
    if (node.kind === 'gain' && node !== from && !(node.gain.value > 0)) continue;
    if (!passThrough(node)) continue;
    for (const next of node.out.keys()) {
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }
  return false;
}

/** Structural reachability only (gain values ignored). */
export function wired(from, to) {
  const seen = new Set([from]);
  const queue = [from];
  while (queue.length) {
    const node = queue.shift();
    if (node === to) return true;
    for (const next of node.out.keys()) {
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }
  return false;
}

/** Tiny deterministic xorshift32 PRNG for seeded fuzz tests. */
export function xorshift(seed) {
  let s = (seed >>> 0) || 0x9e3779b9;
  const next = () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
  return {
    next,
    int: n => Math.floor(next() * n),
    pick: list => list[Math.floor(next() * list.length)],
    bool: (p = 0.5) => next() < p,
  };
}
