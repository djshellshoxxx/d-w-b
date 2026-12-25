// Test doubles for the WS-C2 device fronts, shared by the node unit tests and the browser gallery:
// `sampleLive` builds a plausible live snapshot (clearly synthetic, used only by tests and the gallery),
// `FakeInstance` / `fakeLoader` / `FakeRuntime` / `makeRig` stand in for src/plugins instances and the audio
// runtime so the plugin controller and the host fronts can be exercised without any wasm or network. Nothing here ships. MIT licence.
import { bytesToBase64 } from '../src/rack/audio/util.js';
import { createDefaultRack, RackHistory } from '../src/rack/core/rack-state.js';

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
      case 'plugin-wam': if (o.host) live.status[d.id] = hostStatus(d.kind, o.host); break;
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

/** Catalogue the fake loader serves (shape of src/plugins/index.js `listPlugins` entries). */
export const FAKE_CATALOGUE = Object.freeze([
  { id: 'fake-clap-reverb', adapter: 'wclap', name: 'Fake Reverb', vendor: 'test', version: '1.0.0', sha256: 'a'.repeat(64), kind: 'effect', status: 'ready' },
  { id: 'fake-clap-synth', adapter: 'wclap', name: 'Fake Synth', vendor: 'test', version: '2.1.0', sha256: 'b'.repeat(64), kind: 'instrument', status: 'ready' },
  { id: 'fake-clap-nogo', adapter: 'wclap', name: 'Fake Dev Only', vendor: 'test', version: '0.1.0', sha256: 'c'.repeat(64), kind: 'effect', status: 'dev-only', reason: 'Only enabled in development builds.' },
  { id: 'fake-wam-dist', adapter: 'wam', name: 'Fake Distortion', vendor: 'test', version: '1.0.0', sha256: 'd'.repeat(64), kind: 'effect', status: 'ready' }
]);

/**
 * Fake plugin instance with the BaseInstance surface the controller uses (sync `saveState`, async
 * `refreshState`, `createGui` / `destroyGui`). Every call is recorded in `log`.
 */
export class FakeInstance {
  /**
   * @param {object} [o] `status`, `params`, `gui` (createGui returns a handle), `stateBytes`, `failGui`, `placeholder`, `name`, `hasNativeGui`, `guiDelay` (ms)
   */
  constructor(o = {}) {
    this.log = [];
    this.id = o.id ?? 'fake';
    this.name = o.name ?? 'Fake Plugin';
    this.vendor = o.vendor ?? 'test';
    this.version = o.version ?? '1.0.0';
    this.placeholder = o.placeholder === true;
    this.status = o.status ?? (this.placeholder ? { state: 'placeholder', reason: o.reason ?? 'missing', code: o.code ?? 'not-found' } : { state: 'ready', reason: '', code: '', warnings: [] });
    this.params = this.placeholder ? [] : o.params ?? [{ id: 'gain', name: 'Gain', min: 0, max: 1, default: 0.5, unit: '' }];
    this.values = new Map(this.params.map(p => [p.id, p.default]));
    this.hasGui = o.gui !== false;
    this.hasNativeGui = o.hasNativeGui !== false;
    this.latencySamples = o.latencySamples ?? 64;
    this.gui = o.gui !== false;
    this.failGui = o.failGui === true;
    this.guiDelay = o.guiDelay ?? 0;
    this.stateBytes = o.stateBytes ?? new Uint8Array([1, 2, 3]);
    this.listeners = new Map();
    this.disposed = false;
    this.guiSeq = 0;
    this.liveGuis = 0;
  }
  on(type, fn) { const set = this.listeners.get(type) ?? new Set(); set.add(fn); this.listeners.set(type, set); return () => set.delete(fn); }
  emit(type, payload) { for (const fn of this.listeners.get(type) ?? []) fn(payload); }
  getParam(id) { return this.values.get(id); }
  setParam(id, v) { this.log.push(`setParam:${id}`); this.values.set(id, v); }
  saveState() { this.log.push('saveState'); return this.stateBytes.slice(); }
  async refreshState() { this.log.push('refreshState'); return this.saveState(); }
  async loadState(bytes) { this.log.push('loadState'); this.stateBytes = bytes; return true; }
  async createGui(container, size) {
    this.log.push('createGui');
    if (this.guiDelay) await new Promise(res => setTimeout(res, this.guiDelay));
    if (this.failGui) throw new Error('gui failed');
    if (!this.gui) return null;
    const doc = container?.ownerDocument;
    if (doc) {
      // a clearly labelled stand-in so the gallery shows an editor area; it is NOT a real plugin editor
      const box = doc.createElement('div');
      box.dataset.testDouble = '1';
      box.style.cssText = 'position:absolute;inset:0;display:grid;place-items:center;text:center;color:#9fd;font:700 14px/1.4 monospace;letter-spacing:.08em;text-align:center;background:repeating-linear-gradient(45deg,#0c1418 0 12px,#101c22 12px 24px)';
      box.textContent = `TEST DOUBLE EDITOR\n${this.name} (${this.params.length} params)`;
      box.style.whiteSpace = 'pre-line';
      container.append(box);
    }
    this.liveGuis++;
    return { id: ++this.guiSeq, container, size };
  }
  destroyGui(handle) { this.log.push(`destroyGui:${handle?.id ?? 'none'}`); this.liveGuis = Math.max(0, this.liveGuis - 1); }
  dispose() { this.log.push('dispose'); this.disposed = true; this.status = { ...this.status, state: 'disposed' }; this.emit('status', this.status); }
}

/**
 * Loader double (stands in for src/plugins/index.js): `loadPlugin(descriptor, opts)` resolves a FakeInstance after
 * `delay` ms (or when `release()` is called), can fail, honours `signal`. Records calls.
 * @param {{delay?:number, hold?:boolean, fail?:Set<string>|string[], failWith?:string, make?:(descriptor:object)=>FakeInstance, catalogue?:object[]}} [o]
 * @returns {{loadPlugin:Function, listPlugins:Function, getPluginInfo:Function, calls:object[], instances:FakeInstance[], release:(n?:number)=>void, pending:()=>number}}
 */
export function fakeLoader(o = {}) {
  const calls = [];
  const instances = [];
  const waiting = [];
  const fail = new Set(o.fail ?? []);
  const catalogue = o.catalogue ?? FAKE_CATALOGUE;
  const api = {
    calls, instances,
    pending: () => waiting.length,
    release(n = waiting.length) { for (const w of waiting.splice(0, n)) w(); },
    async listPlugins(filter = {}) { return catalogue.filter(p => !filter.adapter || p.adapter === filter.adapter); },
    async getPluginInfo(id) { return catalogue.find(p => p.id === id) ?? null; },
    async loadPlugin(descriptor, opts = {}) {
      calls.push({ descriptor, opts });
      const gate = o.hold ? new Promise(res => waiting.push(res)) : o.delay ? new Promise(res => setTimeout(res, o.delay)) : Promise.resolve();
      await gate;
      if (opts.signal?.aborted) { const e = new Error('aborted'); e.code = 'aborted'; throw e; }
      const key = descriptor?.pluginId ?? descriptor?.url ?? descriptor?.file?.name;
      if (fail.has(key)) { const e = new Error(o.failWith ?? 'load failed'); e.code = 'fetch-failed'; throw e; }
      const inst = o.make ? o.make(descriptor) : new FakeInstance({ id: key });
      instances.push(inst);
      return inst;
    }
  };
  return api;
}

/** Minimal AudioContext double: `state`, `resume()`, statechange events. */
export class FakeContext {
  constructor(state = 'running') { this.state = state; this.listeners = new Set(); }
  addEventListener(type, fn) { if (type === 'statechange') this.listeners.add(fn); }
  removeEventListener(type, fn) { this.listeners.delete(fn); }
  async resume() { this.state = 'running'; for (const fn of this.listeners) fn(); }
  suspend() { this.state = 'suspended'; for (const fn of this.listeners) fn(); }
}

/**
 * RackRuntime double for plugin hosts: `apply(state)` is synchronous like the real one and builds one adapter per
 * device with a `plugin`, which loads through `services.loadPlugin` (the controller's) and exposes
 * `status`, `instance`, `whenSettled()`, `saveState()`, `createGui()`, `destroyGui()`, `setParam()`.
 */
export class FakeRuntime {
  /** @param {{services?:object, context?:FakeContext}} [o] */
  constructor(o = {}) {
    this.services = o.services ?? {};
    this.context = o.context ?? new FakeContext();
    this.adapters = new Map();
    this.applied = 0;
  }
  getAdapter(id) { return this.adapters.get(id) ?? null; }
  apply(state) {
    this.applied++;
    const wanted = new Map(state.devices.filter(d => d.plugin).map(d => [d.id, d.plugin]));
    for (const [id, a] of [...this.adapters]) {
      const next = wanted.get(id);
      if (!next || `${a.plugin.adapter}|${a.plugin.pluginId}|${a.plugin.version}|${a.plugin.assetSha256}` !== `${next.adapter}|${next.pluginId}|${next.version}|${next.assetSha256}`) {
        a.dispose();
        this.adapters.delete(id);
      } else a.plugin = next;
    }
    for (const [id, plugin] of wanted) if (!this.adapters.has(id)) this.adapters.set(id, this.#build(id, plugin));
  }
  #build(id, plugin) {
    const rt = this;
    const a = {
      plugin, status: { state: 'loading', error: '' }, instance: null, handle: null, disposed: false,
      settled: null, listeners: new Map(),
      on(type, fn) { const set = a.listeners.get(type) ?? new Set(); set.add(fn); a.listeners.set(type, set); return () => set.delete(fn); },
      emit(type, detail) { for (const fn of [...(a.listeners.get(type) ?? [])]) fn(detail); },
      whenSettled() { return a.settled; },
      saveState() { return a.instance?.saveState ? bytesToBase64(a.instance.saveState()) : null; },
      async createGui(container, size) { a.handle = await a.instance.createGui(container, size); return a.handle; },
      destroyGui() { if (a.handle) { a.instance.destroyGui(a.handle); a.handle = null; } },
      setParam(pid, v) { a.instance?.setParam(pid, v); },
      dispose() { a.disposed = true; a.destroyGui(); a.instance?.dispose?.(); }
    };
    a.settled = (async () => {
      try {
        const inst = await rt.services.loadPlugin(plugin, { context: rt.context, deviceId: id });
        if (a.disposed) { inst?.dispose?.(); return; }
        a.instance = inst;
        a.status = { state: 'ready', error: '' };
        a.emit('status', a.status);
        a.emit('instance', inst);
      } catch (error) {
        a.status = { state: 'failed', error: String(error?.message ?? error) };
        a.emit('status', a.status);
      }
    })();
    return a;
  }
}

/**
 * A fake view (the object a host front hands to `controller.attach`): records container/release/status calls.
 * @param {Document|null} [doc] document to create editor containers in (null: plain objects)
 * @returns {object}
 */
export function fakeView(doc = null) {
  const view = {
    containers: [], released: [], statuses: [], catalogue: null,
    container() { const c = doc ? doc.createElement('div') : { fake: true }; view.containers.push(c); return c; },
    release(c) { view.released.push(c); },
    size() { return { width: 640, height: 400 }; },
    setStatus(s) { view.statuses.push(s); },
    setCatalogue(list) { view.catalogue = list; },
    get status() { return view.statuses[view.statuses.length - 1] ?? null; }
  };
  return view;
}

/**
 * Wire a PluginController to a fake runtime, a fake loader and a rack state holding one WebCLAP host (id `wclap`)
 * and one WAM host (id `wam`) (the default rack's). Everything the controller tests need in one call.
 * @param {{PluginController:Function, loader?:object, loaderOptions?:object, services?:object, runtime?:boolean}} o
 * @returns {{history:RackHistory, controller:object, runtime:FakeRuntime|null, loader:object, state:()=>object, dispatched:object[]}}
 */
export function makeRig(o) {
  const loader = o.loader ?? fakeLoader(o.loaderOptions);
  const history = new RackHistory(createDefaultRack());
  const dispatched = [];
  const runtime = o.runtime === false ? null : new FakeRuntime({ services: {} });
  const controller = new o.PluginController({
    runtime, getState: () => history.state, loader,
    dispatch: (cmd, meta) => { dispatched.push({ cmd, meta }); return history.apply(cmd, meta); },
    services: { confirm: async () => true, ...(o.services ?? {}) }
  });
  if (runtime) runtime.services.loadPlugin = controller.loadPlugin;
  return { history, controller, runtime, loader, state: () => history.state, dispatched };
}
