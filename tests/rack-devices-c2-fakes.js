// Test doubles for the WS-C2 device fronts, shared by the node unit tests and the browser gallery:
// `sampleLive` builds a plausible live snapshot (clearly synthetic, used only by tests and the gallery),
// `FakeInstance` / `fakeLoader` stand in for src/plugins instances so the plugin controller and the host
// fronts can be exercised without any wasm or network. Nothing here ships. MIT licence.

const wave = (n, seed = 1) => Array.from({ length: n }, (_, i) => {
  const env = Math.min(1, i / 6) * Math.exp(-i / (n * 0.7)) * (0.55 + 0.45 * Math.abs(Math.sin(i * 0.37 * seed)));
  const amp = Math.min(0.98, env * (0.5 + 0.5 * Math.abs(Math.sin(i * 1.7 + seed))));
  return [-amp * (0.8 + 0.2 * Math.sin(i)), amp];
});

/** Arranger clips used by the gallery / tests. */
export const SAMPLE_CLIPS = Object.freeze([
  { track: 0, start: 0, length: 16, name: 'Drums A' }, { track: 0, start: 16, length: 16, name: 'Drums B' }, { track: 0, start: 40, length: 24, name: 'Drums C' },
  { track: 1, start: 4, length: 28, name: 'Bass' }, { track: 1, start: 36, length: 20, name: 'Bass 2' },
  { track: 2, start: 8, length: 12, name: 'Keys' }, { track: 2, start: 24, length: 8, name: 'Keys 2' }, { track: 2, start: 44, length: 18, name: 'Keys 3' },
  { track: 3, start: 32, length: 30, name: 'Vox' }
]);

/**
 * A synthetic live snapshot for the C2 kinds (gallery and tests only).
 * @param {{devices:Array<{id:string,kind:string}>}} state rack state
 * @param {{host?:string|null, tick?:number}} [o] `host` picks the plugin-host status story
 * @returns {{meters:object,status:object,telemetry:object}}
 */
export function sampleLive(state, o = {}) {
  const live = { meters: {}, status: {}, telemetry: {} };
  const tick = o.tick ?? 0;
  const peak = (id, base = 0.45) => Math.min(0.95, base + 0.2 * Math.sin(tick * 0.05 + id.length));
  for (const d of state.devices) {
    live.meters[d.id] = { peak: peak(d.id), rms: peak(d.id) * 0.6 };
    switch (d.kind) {
      case 'contour-eq': live.telemetry[d.id] = { peak: peak(d.id), peakIn: peak(d.id, 0.5) }; break;
      case 'press-compressor': live.telemetry[d.id] = { gainReduction: 6.5, peakIn: peak(d.id, 0.7), peakOut: peak(d.id, 0.5) }; break;
      case 'drift-delay': live.telemetry[d.id] = { timeMs: 420, peakIn: peak(d.id, 0.5), peakOut: peak(d.id, 0.35) }; break;
      case 'audio-editor': live.telemetry[d.id] = { waveform: wave(160, 2), playhead: 0.31, durationSec: 12.4, name: 'take_03', sampleRate: 48000, channels: 2, status: 'ready' }; break;
      case 'arranger': live.telemetry[d.id] = { clips: SAMPLE_CLIPS.map(c => ({ ...c })), tracks: 4, playheadSec: 22, durationSec: 64, status: 'ready' }; break;
      case 'export': live.telemetry[d.id] = { state: 'rendering', progress: 0.42, format: 'WAV 24 BIT', filename: 'mixdown.wav', bytes: 18_400_000 }; break;
      case 'patchbay': live.telemetry[d.id] = { patched: 3 }; break;
      case 'plugin-wclap':
      case 'plugin-wam': live.status[d.id] = hostStatus(d.kind, o.host ?? 'ready'); break;
      default: break;
    }
  }
  return live;
}

/**
 * A plugin-host status record as the PluginController publishes it (see plugin-controller.js `getStatus`).
 * @param {string} kind
 * @param {string} story empty | loading | ready | failed | unsupported | suspended
 * @returns {object}
 */
export function hostStatus(kind, story) {
  const wam = kind === 'plugin-wam';
  const base = { state: 'empty', editor: 'closed', audio: 'running', params: [], hasGui: false };
  const info = { name: wam ? 'Burns Audio Distortion' : 'Clap Reverb', vendor: wam ? 'Burns Audio' : 'dæwæb', version: '1.2.0', format: wam ? 'WAM 2' : 'WebCLAP', hasGui: true };
  const params = [{ id: 'a', name: wam ? 'Drive' : 'Size', value: 0.62, min: 0, max: 1, def: 0.5 }, { id: 'b', name: wam ? 'Tone' : 'Decay', value: 0.35, min: 0, max: 1, def: 0.5 },
    { id: 'c', name: wam ? 'Mix' : 'Damp', value: 0.8, min: 0, max: 1, def: 0.5 }, { id: 'd', name: wam ? 'Level' : 'Mix', value: 0.5, min: 0, max: 1, def: 0.5 }];
  switch (story) {
    case 'empty': return base;
    case 'loading': return { ...base, ...info, state: 'loading', hasGui: false };
    case 'failed': return { ...base, ...info, state: 'failed', code: 'fetch-failed', reason: 'The plugin file could not be downloaded.' };
    case 'unsupported': return { ...base, ...info, state: 'unsupported', code: 'needs-isolation', reason: 'This plugin needs cross-origin isolation, which this page does not have.' };
    case 'suspended': return { ...base, ...info, state: 'ready', audio: 'suspended', params, latencySamples: 128 };
    case 'editor': return { ...base, ...info, state: 'ready', editor: 'open', params, latencySamples: 128 };
    case 'params': return { ...base, ...info, hasGui: false, state: 'ready', editor: 'params', params, latencySamples: 0 };
    default: return { ...base, ...info, state: 'ready', params, latencySamples: 128, presetName: 'Init' };
  }
}

/**
 * Fake plugin instance with the BaseInstance surface the controller uses. Every call is recorded in `log`.
 */
export class FakeInstance {
  /**
   * @param {object} [o] `status` initial status, `params`, `gui` (createGui result), `stateBytes`, `failGui`
   */
  constructor(o = {}) {
    this.log = [];
    this.status = o.status ?? { state: 'ready', reason: '', code: '', warnings: [] };
    this.params = o.params ?? [{ id: 'gain', name: 'Gain', min: 0, max: 1, default: 0.5, unit: '' }];
    this.values = new Map(this.params.map(p => [p.id, p.default]));
    this.gui = o.gui ?? null;
    this.failGui = o.failGui === true;
    this.stateBytes = o.stateBytes ?? new Uint8Array([1, 2, 3]);
    this.listeners = new Map();
    this.disposed = false;
    this.guiSeq = 0;
  }
  on(type, fn) { const set = this.listeners.get(type) ?? new Set(); set.add(fn); this.listeners.set(type, set); return () => set.delete(fn); }
  emit(type, payload) { for (const fn of this.listeners.get(type) ?? []) fn(payload); }
  getParam(id) { return this.values.get(id); }
  setParam(id, v) { this.log.push(`setParam:${id}`); this.values.set(id, v); }
  async saveState() { this.log.push('saveState'); return this.stateBytes; }
  async loadState(bytes) { this.log.push('loadState'); this.stateBytes = bytes; }
  async createGui(container, size) {
    this.log.push('createGui');
    if (this.failGui) throw new Error('gui failed');
    if (!this.gui) return null;
    const handle = { id: ++this.guiSeq, container, size };
    return handle;
  }
  destroyGui(handle) { this.log.push(`destroyGui:${handle?.id ?? 'none'}`); }
  dispose() { this.log.push('dispose'); this.disposed = true; this.status = { ...this.status, state: 'disposed' }; this.emit('status', this.status); }
}

/**
 * Loader double: `loadPlugin(descriptor, opts)` resolves a FakeInstance after `delay` ms (or when `release()` is
 * called), can fail, honours `signal`. Records calls.
 * @param {{delay?:number, hold?:boolean, fail?:Set<string>|string[], make?:(descriptor:object)=>FakeInstance}} [o]
 * @returns {{loadPlugin:Function, calls:object[], instances:FakeInstance[], release:(n?:number)=>void, pending:()=>number}}
 */
export function fakeLoader(o = {}) {
  const calls = [];
  const instances = [];
  const waiting = [];
  const fail = new Set(o.fail ?? []);
  const api = {
    calls, instances,
    pending: () => waiting.length,
    release(n = waiting.length) { for (const w of waiting.splice(0, n)) w(); },
    async loadPlugin(descriptor, opts = {}) {
      calls.push({ descriptor, opts });
      const gate = o.hold ? new Promise(res => waiting.push(res)) : o.delay ? new Promise(res => setTimeout(res, o.delay)) : Promise.resolve();
      await gate;
      if (opts.signal?.aborted) { const e = new Error('aborted'); e.code = 'aborted'; throw e; }
      if (fail.has(descriptor?.pluginId)) { const e = new Error('load failed'); e.code = 'fetch-failed'; throw e; }
      const inst = o.make ? o.make(descriptor) : new FakeInstance({ gui: true });
      instances.push(inst);
      return inst;
    }
  };
  return api;
}
