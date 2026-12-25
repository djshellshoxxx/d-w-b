// WCLAP PluginInstance: wraps one WclapNode (one AudioWorklet processor = one plugin instance = one wasm instance). Main thread.
//
// Timing: setParam/send/noteOn/noteOff post events with absolute AudioContext-clock times; the processor places them at that sample.
// State: the worklet is asynchronous, so saveState() returns the last known state synchronously (refreshed after load, after every parameter change
// and whenever the plugin marks its state dirty); `await refreshState()` forces a fresh round trip when exactness matters (the rack shim calls it before saving).
// Editors: clap.webview/3 in a sandboxed iframe; plugins without one expose `parameterPanel()` so the UI can build knobs. Closing the editor never
// touches the processor. MIT.
import { BaseInstance, NoteTracker, SerialQueue, bytesEqual, checkStateBytes, normalizeMidi, unitFromText } from '../instance.js';
import { LIMITS, PluginError, asPluginError, clampNumber } from '../limits.js';
import { buildParameterPanel, mountParameterPanel } from '../panel.js';
import { validateWclapBytes } from '../wasm-scan.js';
import { readBundle } from '../tar.js';
import { WclapNode } from './wclap-node.mjs';
import { createWebviewEditor } from './wclap-gui.js';

const MODULE_CACHE_MAX = 16;
const moduleCache = new Map(); // sha256 -> Promise<{module, info, files, bytes}>

/**
 * Compile a verified WCLAP asset once per page (WebAssembly.Module objects are shareable across contexts and processors).
 * @param {Uint8Array} assetBytes the exact bytes that were hash-verified (or size-checked for user files)
 * @param {string} sha256 their digest (the cache key)
 * @param {{bundle?: boolean, signal?: AbortSignal}} [options] bundle: assetBytes is a .tar.gz
 * @returns {Promise<{module: WebAssembly.Module, info: object, files: Map<string, Uint8Array>|null, unboundedMemory: boolean}>}
 */
export function prepareModule(assetBytes, sha256, { bundle = false, signal } = {}) {
  let promise = moduleCache.get(sha256);
  if (promise) { moduleCache.delete(sha256); moduleCache.set(sha256, promise); return promise; } // LRU touch
  promise = (async () => {
    let wasm = assetBytes, files = null;
    if (bundle) { const opened = await readBundle(assetBytes, { signal }); wasm = opened.wasm; files = opened.files; }
    const checked = validateWclapBytes(wasm);
    let module;
    try { module = await WebAssembly.compile(wasm); } catch (error) { throw new PluginError('bad-module', `WebAssembly rejected the module: ${error?.message ?? error}`, { cause: error }); }
    return { module, info: { memory: checked.memory, wasi: checked.wasi, imports: checked.imports }, files, unboundedMemory: checked.unboundedMemory };
  })();
  moduleCache.set(sha256, promise);
  promise.catch(() => { if (moduleCache.get(sha256) === promise) moduleCache.delete(sha256); });
  while (moduleCache.size > MODULE_CACHE_MAX) moduleCache.delete(moduleCache.keys().next().value);
  return promise;
}
/** Cached compile result for a digest, or null (so a bundled plugin that was loaded before needs no download). */
export function cachedModule(sha256) { return moduleCache.get(sha256) ?? null; }
/** Forget compiled modules (tests, memory pressure). */
export function clearModuleCache() { moduleCache.clear(); }

/**
 * Create one running WCLAP plugin instance.
 * @param {object} o
 * @param {BaseAudioContext} o.context
 * @param {{module: WebAssembly.Module, info: object, files?: Map<string, Uint8Array>|null}} o.prepared result of prepareModule()
 * @param {string} o.pluginId CLAP plugin id inside the module
 * @param {'instrument'|'effect'} o.kind
 * @param {{name?: string, vendor?: string, version?: string, hasGui?: boolean}} [o.entry] catalogue facts (names are shown, ports come from the plugin)
 * @param {AbortSignal} [o.signal]
 * @param {number} [o.timeoutMs]
 * @param {{maxFrames?: number, chunkFrames?: number}} [o.hostOptions] test hooks: activate() max frames and processing chunk size
 */
export async function createWclapInstance({ context, prepared, pluginId, kind, entry = {}, signal, timeoutMs = LIMITS.loadTimeoutMs, hostOptions = {} }) {
  const hasInput = kind === 'effect';
  const node = await WclapNode.create(context, { module: prepared.module, info: prepared.info, pluginId, hasInput, maximumMemoryPages: LIMITS.maxMemoryPages, maxFrames: hostOptions.maxFrames, chunkFrames: hostOptions.chunkFrames });
  let meta;
  try { meta = await node.awaitReady(timeoutMs, signal); }
  catch (error) { node.dispose().catch(() => {}); throw asPluginError(error); }
  const instance = new WclapInstance({ node, meta, prepared, pluginId, kind, entry, context });
  try { await instance.settle(); } catch (error) { instance.dispose(); throw asPluginError(error); }
  return instance;
}

export class WclapInstance extends BaseInstance {
  #node; #meta; #files; #context; #values = new Map(); #byId = new Map(); #state = new Uint8Array(0); #latency = 0; #gui = null; #guiGen = 0; #guiQueue = new SerialQueue();
  #notes = new NoteTracker(); #refreshTimer = null; #refreshing = null; #choices = null; #unlisten = [];

  constructor({ node, meta, prepared, pluginId, kind, entry, context }) {
    super({ format: 'wclap', id: pluginId, name: entry.name ?? meta.descriptor?.name ?? pluginId, kind, vendor: entry.vendor ?? meta.descriptor?.vendor ?? '', version: entry.version ?? meta.descriptor?.version ?? '' });
    this.#node = node; this.#meta = meta; this.#files = prepared.files ?? null; this.#context = context;
    this.node = node;
    const hasIn = kind === 'effect';
    this.inputs = Object.freeze(hasIn ? { in: node } : {});
    this.outputs = Object.freeze({ out: node });
    this.channels = { in: hasIn ? meta.inCh : 0, out: meta.outCh };
    this.params = Object.freeze(meta.params.slice(0, LIMITS.maxParams).map(p => {
      const id = String(p.id), param = Object.freeze({ id, clapId: p.id, name: p.name || id, group: p.module || '', min: p.min, max: p.max, default: p.default, unit: unitFromText(p.text), stepped: !!p.stepped, text: p.text ?? '' });
      this.#byId.set(id, param); this.#values.set(id, Number.isFinite(p.value) ? p.value : p.default);
      return param;
    }));
    this.paramsTruncated = !!meta.paramsTruncated;
    this.hasNativeGui = !!meta.hasWebview; this.hasGui = true; // a native editor, or the generated parameter panel
    this.hasState = !!meta.hasState;
    this.#latency = meta.latency >>> 0;
    this.logs = node.logs;
    const hook = (name, fn) => { node[name] = fn; this.#unlisten.push(() => { node[name] = null; }); };
    hook('onLatency', samples => { if (samples !== this.#latency) { this.#latency = samples; this.emit('latency', samples); } });
    hook('onStateDirty', () => this.#scheduleRefresh(30));
    hook('onParamsRescan', () => { this.refreshParams().catch(() => {}); });
    hook('onOutEvents', events => { for (const e of events) if (e.type === 'param') { const id = String(e.id); if (this.#byId.has(id) && Number.isFinite(e.value)) this.#values.set(id, e.value); } this.emit('params', events); });
    hook('onError', message => { if (!this.disposed) { this.setStatus('failed', `The plugin stopped: ${message}`, 'failed'); this.emit('error', message); } });
    if (this.paramsTruncated) this.addWarning(`Only the first ${LIMITS.maxParams} parameters are exposed.`);
    this.setStatus('ready');
  }

  /** Initial state snapshot so saveState() is meaningful immediately. */
  async settle() { if (this.hasState) await this.refreshState().catch(() => {}); }

  get latencySamples() { return this.#latency; }
  get files() { return this.#files; }
  get meta() { return this.#meta; }
  /** Plugin-reported counters (processed blocks, dropped events, errors, memory bytes): leak and health checks. */
  async sync() { if (this.#node) await this.#node.diag(); }
  async diag() { if (!this.#node) throw new PluginError('disposed', 'plugin instance is disposed'); return this.#node.diag(); }

  /* ----- parameters ----- */
  /**
   * Set a parameter. `t` is an absolute AudioContext time in seconds (omit/null: next block). Out-of-range values are clamped, NaN and unknown ids are refused.
   * @returns {boolean} whether the change was sent
   */
  setParam(id, value, t) {
    const p = this.#byId.get(String(id));
    if (!p || this.disposed || typeof value !== 'number' || !Number.isFinite(value)) return false;
    let v = clampNumber(value, p.min, p.max, p.default);
    if (p.stepped) v = Math.round(v);
    this.#values.set(p.id, v);
    const time = typeof t === 'number' && Number.isFinite(t) ? t : null;
    this.#node.schedule({ type: 'param', id: p.clapId, value: v, time });
    this.#scheduleRefresh(time === null ? 60 : Math.min(5000, Math.max(0, (time - this.#context.currentTime) * 1000) + 60));
    return true;
  }
  /** Last value set (or reported by the plugin); NaN for an unknown id. */
  getParam(id) { const v = this.#values.get(String(id)); return v === undefined ? NaN : v; }
  /** Pull the plugin's current values (after state load or GUI edits). */
  async refreshParams() {
    const list = await this.#node.params();
    for (const p of list) { const id = String(p.id); if (this.#byId.has(id) && Number.isFinite(p.value)) this.#values.set(id, p.value); }
    this.emit('params', null);
    return this.params.map(p => ({ id: p.id, value: this.#values.get(p.id) }));
  }
  /** Descriptor for a generic parameter panel (stepped parameters get their value labels from the plugin). */
  async parameterPanel() {
    if (!this.#choices) {
      this.#choices = new Map();
      for (const p of this.params) {
        if (!p.stepped || !(p.max - p.min >= 1) || p.max - p.min > 31) continue;
        const values = []; for (let v = Math.round(p.min); v <= Math.round(p.max); v++) values.push(v);
        const texts = await this.#node.paramTexts(values.map(v => [p.clapId, v])).catch(() => null);
        if (texts) this.#choices.set(p.id, values.map((value, i) => ({ value, label: texts[i] ?? String(value) })));
      }
    }
    return buildParameterPanel(this.params, { title: this.name, values: this.#values, choices: this.#choices });
  }

  /* ----- notes / MIDI (all times are absolute AudioContext seconds; omitted = now) ----- */
  /** Notes may be sent ahead of their time: "all notes off" takes back the ones still waiting. */
  get midiAhead() { return true; }
  /** The events that end every note of `channel` (null: every channel) at `time`: nothing waiting for then or later may start, and what was started is released. */
  #release(channel, time) {
    return [{ type: 'cancel', time, channel }, ...this.#notes.drain(channel, time).map(n => ({ type: 'note_off', time, key: n.key, velocity: 0, channel: n.channel, noteId: -1 }))];
  }
  /** Raw MIDI bytes `[status, d1, d2]`. Note on/off become CLAP note events, CC 120/123 release every sounding note, the rest goes to the plugin as MIDI. */
  send(bytes, t) {
    const m = normalizeMidi(bytes);
    if (!m || this.disposed) return false;
    const time = typeof t === 'number' && Number.isFinite(t) ? t : null;
    const type = m.status & 0xf0, channel = m.status & 15, events = [], now = this.#context.currentTime;
    if (type === 0x90 && m.d2 > 0) { this.#notes.noteOn(channel, m.d1); events.push({ type: 'note_on', time, key: m.d1, velocity: m.d2 / 127, channel, noteId: -1 }); }
    else if (type === 0x80 || type === 0x90) { this.#notes.noteOff(channel, m.d1, time ?? now); events.push({ type: 'note_off', time, key: m.d1, velocity: m.d2 / 127, channel, noteId: -1 }); }
    else if (type === 0xb0 && (m.d1 === 123 || m.d1 === 120)) events.push(...this.#release(channel, time ?? now), { type: 'midi', time: time ?? now, bytes: [m.status, m.d1, m.d2] });
    else events.push({ type: 'midi', time, bytes: [m.status, m.d1, m.d2] });
    return this.#node.schedule(...events) > 0;
  }
  noteOn(arg, t) { const m = normalizeMidi(arg); return m ? this.send([0x90 | (m.status & 15), m.d1, m.d2 || 100], t) : false; }
  noteOff(arg, t) { const m = normalizeMidi(arg, { off: true }); return m ? this.send([0x80 | (m.status & 15), m.d1, m.d2], t) : false; }
  /** Release every sounding note on every channel (note-offs for what this host started, then CC123 on each channel involved). */
  allNotesOff(t) {
    if (this.disposed) return false;
    const time = typeof t === 'number' && Number.isFinite(t) ? t : this.#context.currentTime;
    const events = this.#release(null, time);
    for (const channel of new Set([0, ...events.slice(1).map(e => e.channel)])) events.push({ type: 'midi', time, bytes: [0xb0 | channel, 123, 0] });
    return this.#node.schedule(...events) > 0;
  }

  /* ----- state ----- */
  /** Last known state (synchronous; see the file header). A plugin without state returns an empty array. */
  saveState() { return this.#state.slice(); }
  /** Fresh state from the plugin (one worklet round trip). */
  async refreshState() {
    if (!this.hasState || this.disposed) return this.saveState();
    if (this.#refreshing) return this.#refreshing;
    this.#refreshing = (async () => {
      try {
        const bytes = await this.#node.saveState();
        if (bytes && bytes.length <= LIMITS.maxStateBytes) { const changed = !bytesEqual(bytes, this.#state); this.#state = bytes; if (changed) this.emit('state', this.#state.length); }
      } catch (error) { if (!this.disposed && error?.code !== 'disposed') this.addWarning(`state save failed: ${error?.message ?? error}`); }
      finally { this.#refreshing = null; }
      return this.saveState();
    })();
    return this.#refreshing;
  }
  #scheduleRefresh(delayMs) {
    if (this.disposed || !this.hasState) return;
    clearTimeout(this.#refreshTimer);
    this.#refreshTimer = setTimeout(() => { this.#refreshTimer = null; this.refreshState().catch(() => {}); }, Math.max(0, delayMs));
  }
  /** Restore a saved state. Resolves true when the plugin accepted it; the cached state and parameter values then match the plugin. */
  async loadState(bytes) {
    checkStateBytes(bytes);
    if (!this.hasState) return false;
    const ok = await this.#node.loadState(bytes);
    if (ok) { this.#state = bytes.slice(); await this.refreshParams().catch(() => {}); await this.refreshState(); }
    return ok;
  }

  /* ----- editor ----- */
  /**
   * Open the plugin's editor: its own clap.webview/3 page in a sandboxed iframe, or (no webview, or the editor failed) the generic parameter panel,
   * so every plugin has a reachable editor. `handle.kind` is 'webview' or 'parameters'. Opening and closing never resets or reconnects the processor.
   * @param {HTMLElement} container
   * @param {{width?: number, height?: number}} [size]
   */
  createGui(container, size = {}) {
    if (this.disposed || !container) return Promise.resolve(null);
    const generation = ++this.#guiGen;
    return this.#guiQueue.run(async () => {
      this.#destroyGuiNow();
      if (generation !== this.#guiGen || this.disposed) return null;
      let handle = null;
      if (this.hasNativeGui) {
        try { handle = await createWebviewEditor({ container, node: this.#node, files: this.#files ?? undefined, size, shouldAbort: () => generation !== this.#guiGen || this.disposed }); }
        catch (error) { this.addWarning(`editor failed: ${error?.message ?? error}`); }
      }
      if (generation !== this.#guiGen || this.disposed) { handle?.destroy(); return null; }
      if (!handle) handle = mountParameterPanel(container, this, { panel: await this.parameterPanel() });
      if (generation !== this.#guiGen || this.disposed) { handle.destroy(); return null; }
      this.#gui = handle; this.emit('gui', 'open');
      return handle;
    });
  }
  #destroyGuiNow() { if (this.#gui) { try { this.#gui.destroy(); } catch { /* ignore */ } this.#gui = null; this.emit('gui', 'closed'); } }
  /** Close the editor. Audio, parameters and state are untouched. */
  destroyGui() { this.#guiGen++; this.#destroyGuiNow(); }
  /** Generic parameter panel DOM for plugins without an editor (or when the editor failed). */
  mountPanel(container, options) { return mountParameterPanel(container, this, { ...options, panel: options?.panel }); }

  async release() {
    clearTimeout(this.#refreshTimer); this.#refreshTimer = null;
    this.#guiGen++; this.#destroyGuiNow();
    for (const off of this.#unlisten) off();
    this.#unlisten.length = 0;
    const node = this.#node;
    await node.dispose();
    this.inputs = Object.freeze({}); this.outputs = Object.freeze({});
    this.#node = null; this.node = null; this.#files = null; this.#meta = null; this.#context = null;
  }
}
