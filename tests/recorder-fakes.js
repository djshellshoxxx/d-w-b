// Fake browser pieces for the recorder core and rack recorder host tests: an AudioContext, nodes with a worklet port,
// media tracks and streams, a manual clock, and in-memory recovery/draft stores with the real compare-and-swap contract.
// Not a test file (no tests run here). MIT licence.

export class FakePort {
  constructor() { this.onmessage = null; this.posted = []; this.closed = false; this.failPost = false; }
  postMessage(message) { if (this.failPost) throw new Error('port closed'); this.posted.push(message); }
  close() { this.closed = true; }
  /** Deliver a worklet message to the page. */
  emit(data) { this.onmessage?.({ data }); }
}

export class FakeNode {
  constructor(name = 'node') { this.name = name; this.port = new FakePort(); this.targets = new Set(); this.disconnectAll = 0; this.onprocessorerror = null; }
  connect(target) { this.targets.add(target); return target; }
  disconnect(target) { if (target) this.targets.delete(target); else { this.targets.clear(); this.disconnectAll++; } }
}

export class FakeTrack {
  constructor() { this.readyState = 'live'; this.stopped = false; this.handlers = []; }
  addEventListener(type, handler) { if (type === 'ended') this.handlers.push(handler); }
  stop() { this.readyState = 'ended'; this.stopped = true; }
  /** A real device removal: the track ends and says so. */
  unplug() { this.readyState = 'ended'; for (const handler of this.handlers.splice(0)) handler(); }
}

export class FakeStream {
  constructor(tracks = [new FakeTrack()]) { this.tracks = tracks; }
  getAudioTracks() { return [...this.tracks]; }
  getTracks() { return [...this.tracks]; }
}

export class FakeContext {
  constructor({ sampleRate = 48000, state = 'running' } = {}) {
    this.sampleRate = sampleRate; this.state = state; this.destination = new FakeNode('destination'); this.closed = false;
    this.onstatechange = null; this.listeners = new Set(); this.sources = [];
  }
  createMediaStreamSource(stream) { const node = new FakeNode('mediastream'); node.stream = stream; this.sources.push(node); return node; }
  addEventListener(type, handler) { if (type === 'statechange') this.listeners.add(handler); }
  removeEventListener(type, handler) { if (type === 'statechange') this.listeners.delete(handler); }
  close() { this.closed = true; this.state = 'closed'; return Promise.resolve(); }
  /** Change the context state the way a browser does (suspend on device loss, interruption). */
  setState(state) {
    this.state = state;
    this.onstatechange?.();
    for (const handler of [...this.listeners]) handler();
  }
}

/** Manual timers: nothing runs until `advance`. */
export class FakeClock {
  constructor() { this.now = 0; this.next = 1; this.jobs = new Map(); }
  setTimeout = (fn, ms) => { const id = this.next++; this.jobs.set(id, { fn, at: this.now + ms, every: 0 }); return id; };
  setInterval = (fn, ms) => { const id = this.next++; this.jobs.set(id, { fn, at: this.now + ms, every: ms }); return id; };
  clearTimeout = id => { this.jobs.delete(id); };
  clearInterval = id => { this.jobs.delete(id); };
  /** Move time forward, running due jobs in order. */
  advance(ms) {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.jobs.entries()].filter(([, job]) => job.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, job] = due;
      this.now = job.at;
      if (job.every) job.at += job.every; else this.jobs.delete(id);
      job.fn();
    }
    this.now = end;
  }
  get pending() { return this.jobs.size; }
}

/**
 * A capture environment. `world` exposes what the code under test did: contexts, nodes, streams, constraints.
 * @param {object} [options]
 * @param {FakeContext} [options.context] context to hand out (default: a new running 48 kHz one)
 * @param {boolean} [options.supported]
 * @param {()=>Promise<FakeStream>} [options.getUserMedia]
 * @param {(context:FakeContext)=>Promise<void>} [options.addWorklet]
 */
export function fakeEnv(options = {}) {
  const clock = new FakeClock();
  const world = { contexts: [], nodes: [], streams: [], constraints: [], workletOptions: [], resumed: 0, clock };
  const env = {
    supported: () => options.supported !== false,
    createContext: () => { const context = options.context ?? new FakeContext(); world.contexts.push(context); return context; },
    resume: async () => { world.resumed++; },
    getUserMedia: async constraints => {
      world.constraints.push(constraints);
      if (options.getUserMedia) return options.getUserMedia(constraints);
      const stream = new FakeStream();
      world.streams.push(stream);
      return stream;
    },
    addWorklet: async context => { await options.addWorklet?.(context); },
    createNode: (context, workletOptions) => { const node = new FakeNode('worklet'); world.nodes.push(node); world.workletOptions.push(workletOptions); return node; },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setInterval: clock.setInterval, clearInterval: clock.clearInterval
  };
  return { env, world, clock };
}

/** One PCM chunk (mono or stereo) as the worklet posts it. */
export const chunk = (frames = 2048, value = 0.25, channels = 2) => Array.from({ length: channels }, () => new Float32Array(frames).fill(value));

/** Let pending promise callbacks run (a few turns). */
export async function settle(turns = 6) { for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve)); }

/**
 * In-memory stores with the contract the IndexedDB ones have: a token that must match on save, a conflict error
 * otherwise, and switchable failures.
 */
export function memoryStores() {
  let n = 0;
  const token = () => (++n).toString(16).padStart(32, '0');
  const recovery = {
    token: null, bytes: null, previous: null, failRead: null, failSave: null, saves: 0,
    async read() {
      if (recovery.failRead) throw recovery.failRead;
      return { token: recovery.token, take: recovery.bytes ? { frames: 1, wav: new Blob([recovery.bytes]) } : null, recoveredPrevious: false };
    },
    async save(bytes, expected) {
      if (recovery.failSave) throw recovery.failSave;
      if (expected !== recovery.token) throw Object.assign(new Error('Another page changed recorder recovery. Download your take before leaving.'), { code: 'conflict' });
      recovery.previous = recovery.bytes;
      recovery.bytes = bytes.slice(0);
      recovery.saves++;
      return (recovery.token = token());
    }
  };
  const drafts = {
    token: null, bytes: null, failRead: null, failSave: null, failDiscard: null, saves: 0, discards: 0,
    async read() {
      if (drafts.failRead) throw drafts.failRead;
      return { token: drafts.token, take: drafts.bytes ? { frames: 1, wav: new Blob([drafts.bytes]) } : null };
    },
    async save(bytes, expected) {
      if (drafts.failSave) throw drafts.failSave;
      if (expected !== drafts.token) throw new Error('Another page changed active recorder recovery.');
      drafts.bytes = bytes.slice(0);
      drafts.saves++;
      return (drafts.token = token());
    },
    async discard(expected) {
      if (drafts.failDiscard) throw drafts.failDiscard;
      if (expected !== drafts.token) throw new Error('Another page changed active recorder recovery.');
      drafts.bytes = null;
      drafts.discards++;
      return (drafts.token = token());
    }
  };
  return { recovery, drafts };
}

/** The capture's device-health poll interval (src/recorder-core.js CAPTURE_LIMITS.watchMs). */
export const CAPTURE_WATCH = 100;
