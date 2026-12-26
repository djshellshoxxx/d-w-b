// Main-thread side of the WCLAP host: registers the AudioWorklet processor once per context and wraps ONE plugin instance as an
// AudioWorkletNode (WclapNode). The class is created lazily from globalThis.AudioWorkletNode, so this module can be imported (and tested
// with a fake worklet) where AudioWorkletNode does not exist. Timing contract: every event carries an absolute AudioContext-clock time;
// the processor places it at that sample (past times land at the next block start). MIT.
import { inspectImports, WclapModule } from './wclap-core.mjs';
import { LIMITS, PluginError, asPluginError } from '../limits.js';
import { fetchBytes } from '../hash.js';
import { readBundle } from '../tar.js';
import { validateWclapBytes } from '../wasm-scan.js';
import { bundleToSrcdoc as inlineBundle } from './wclap-gui.js';

export { inspectImports };

const processorReady = new WeakMap(); // AudioContext -> Promise (addModule runs once per context, even for concurrent loads)

/** Register `wclap-processor` on a context exactly once (concurrent callers share the same promise; a failure is retried next time). */
export function ensureProcessor(context) {
  let promise = processorReady.get(context);
  if (!promise) {
    if (!context?.audioWorklet || typeof context.audioWorklet.addModule !== 'function') return Promise.reject(new PluginError('unavailable', 'This browser has no AudioWorklet, so WebCLAP plugins cannot run.'));
    promise = Promise.resolve(context.audioWorklet.addModule(new URL('./wclap-processor.js', import.meta.url).href))
      .catch(error => { processorReady.delete(context); throw new PluginError('failed', `could not register the WCLAP audio processor: ${error?.message ?? error}`, { cause: error }); });
    processorReady.set(context, promise);
  }
  return promise;
}

/** Fetch a bare .wasm (size-capped). */
export async function fetchWasm(url, options = {}) { return fetchBytes(url, { maxBytes: LIMITS.maxWasmBytes, ...options }); }

/** Fetch a .wclap.tar.gz and open it (capped). Returns { wasm, files } with files as a plain object (path -> bytes). */
export async function fetchBundle(url, options = {}) {
  const bundle = await readBundle(await fetchBytes(url, { maxBytes: LIMITS.maxDownloadBytes, ...options }), options);
  return { wasm: bundle.wasm, files: Object.fromEntries(bundle.files) };
}

/** Compat wrapper (sync, object map): see wclap-gui.js for the async resolver version. */
export function bundleToSrcdoc(files, uri) { return inlineBundle(files, uri); }

/**
 * Descriptors + ports + params for every plugin in a module. Runs the plugin's own init code, so it runs in a throwaway Worker that is
 * terminated on timeout (a hostile module that loops in init cannot freeze the page). Falls back to the calling thread where Workers
 * (or module Workers) are unavailable, e.g. Node.
 * @param {Uint8Array|null} bytes wasm bytes (may be null when `module` and `info` are given)
 * @param {{timeoutMs?: number, inline?: boolean, maximumMemoryPages?: number, module?: WebAssembly.Module, info?: object}} [options]
 */
export async function inspectWclap(bytes, { timeoutMs = LIMITS.inspectTimeoutMs, inline = false, maximumMemoryPages = LIMITS.maxMemoryPages, module, info } = {}) {
  if (!module || !info) {
    const checked = validateWclapBytes(bytes);
    info = { memory: checked.memory, wasi: checked.wasi, imports: checked.imports };
    module ??= await WebAssembly.compile(bytes);
  }
  if (inline || typeof Worker !== 'function') return inspectCompiled(module, info, maximumMemoryPages);
  return new Promise((resolve, reject) => {
    let worker;
    try { worker = new Worker(new URL('./wclap-inspect-worker.js', import.meta.url), { type: 'module' }); }
    catch { resolve(inspectCompiled(module, info, maximumMemoryPages)); return; }
    const finish = (fn, value) => { clearTimeout(timer); worker.terminate(); fn(value); };
    const timer = setTimeout(() => finish(reject, new PluginError('timeout', `plugin initialisation did not finish within ${timeoutMs / 1000} s (it may loop forever); it was stopped.`)), timeoutMs);
    worker.onmessage = ({ data }) => (data?.ok ? finish(resolve, data.result) : finish(reject, new PluginError('bad-module', String(data?.error ?? 'inspection failed').slice(0, 400))));
    worker.onerror = event => finish(reject, new PluginError('bad-module', `inspection worker failed: ${String(event?.message ?? 'error').slice(0, 300)}`));
    worker.postMessage({ module, info, maximumMemoryPages });
  });
}

/** Shared by the inspect worker and the in-thread fallback. */
export function inspectCompiled(module, info, maximumMemoryPages = LIMITS.maxMemoryPages) {
  const m = WclapModule.fromCompiled({ module, info, maximumMemoryPages });
  try {
    const plugins = [];
    for (const d of m.plugins()) {
      const p = m.createPlugin(d.id);
      try { plugins.push({ descriptor: d, audio: p.audioPorts(), notes: p.notePorts(), params: p.params(), hasWebview: !!p.ext['clap.webview/3'], hasGui: !!p.ext['clap.gui'] }); } finally { p.destroy(); }
    }
    return { plugins, info: { imports: m.info.imports, sharedMemory: m.shared, clapVersion: m.clapVersion } };
  } finally { m.deinit(); }
}

let NodeClass = null;
function nodeClass() {
  if (NodeClass) return NodeClass;
  const Base = globalThis.AudioWorkletNode;
  if (typeof Base !== 'function') throw new PluginError('unavailable', 'AudioWorkletNode is not available in this browser.');
  NodeClass = class WclapNodeImpl extends Base {
    #pending = new Map(); #req = 1; #resolveReady; #rejectReady; #disposePromise = null; #sent = 0; #consumed = 0; #dropped = 0;
    ready = null; meta = null; errors = []; outEvents = []; logs = []; disposed = false; failed = null; droppedLocal = 0; lastTick = null;
    /** Called for webview/params/state notifications. Assign handlers on the node. */
    onWebviewMessage = null; onStateDirty = null; onLatency = null; onParamsRescan = null; onOutEvents = null; onError = null;

    constructor(context, name, options) { super(context, name, options); this.#init(); }

    #init() {
      this.ready = new Promise((resolve, reject) => { this.#resolveReady = resolve; this.#rejectReady = reject; });
      this.ready.catch(() => {}); // never an unhandled rejection; callers await `ready` themselves
      this.port.onmessage = event => this.#onMessage(event.data);
      this.addEventListener('processorerror', () => this.#fail('the audio processor crashed'));
    }

    #fail(message) {
      if (this.failed) return;
      this.failed = String(message).slice(0, 600); this.errors.push(this.failed);
      this.#rejectReady(new PluginError('failed', this.failed));
      for (const [, entry] of this.#pending) entry.reject(new PluginError('failed', this.failed));
      this.#pending.clear();
      try { this.onError?.(this.failed); } catch { /* handler errors must not break the port */ }
      try { this.dispatchEvent(Object.assign(new Event('wclap-error'), { message: this.failed })); } catch { /* ignore */ }
    }

    #onMessage(m) {
      if (!m || typeof m !== 'object') return;
      switch (m.type) {
        case 'ready': this.meta = m; this.#resolveReady(m); return;
        case 'error': this.#fail(m.message); return;
        case 'tick': this.#consumed = m.consumed | 0; this.#dropped = m.dropped | 0; this.lastTick = m; return;
        case 'out-events': if (Array.isArray(m.events)) { this.outEvents.push(...m.events.slice(0, LIMITS.maxOutEventsPerBlock)); if (this.outEvents.length > 256) this.outEvents.splice(0, this.outEvents.length - 256); this.onOutEvents?.(m.events); } return;
        case 'webview-message': if (m.bytes instanceof Uint8Array && m.bytes.length <= LIMITS.maxWebviewMessageBytes) this.onWebviewMessage?.(m.bytes); return;
        case 'state-dirty': this.onStateDirty?.(); return;
        case 'latency': this.onLatency?.(m.samples >>> 0); return;
        case 'params-rescan': this.onParamsRescan?.(m.flags); return;
        case 'log': if (this.logs.length < 32) this.logs.push(String(m.text).slice(0, 512)); return;
        default: break;
      }
      if (m.reqId) { const entry = this.#pending.get(m.reqId); if (entry) { this.#pending.delete(m.reqId); clearTimeout(entry.timer); if (m.error && m.type !== 'state') entry.reject(new PluginError('failed', String(m.error).slice(0, 400))); else entry.resolve(m); } }
    }

    #rpc(msg, transfer, timeoutMs = 5000) {
      if (this.failed) return Promise.reject(new PluginError('failed', this.failed));
      if (this.disposed && msg.type !== 'dispose') return Promise.reject(new PluginError('disposed', 'plugin instance is disposed'));
      const reqId = this.#req++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.#pending.delete(reqId); reject(new PluginError('timeout', `plugin did not answer ${msg.type} within ${timeoutMs} ms`)); }, timeoutMs);
        this.#pending.set(reqId, { resolve, reject, timer });
        try { this.port.postMessage({ ...msg, reqId }, transfer || []); } catch (error) { clearTimeout(timer); this.#pending.delete(reqId); reject(asPluginError(error)); }
      });
    }

    /** Resolves when the processor created the plugin ({type:'ready', params, audio, ...}); rejects on failure or timeout. */
    awaitReady(timeoutMs = LIMITS.loadTimeoutMs, signal) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new PluginError('timeout', `the plugin did not start within ${timeoutMs / 1000} s`)), timeoutMs);
        const onAbort = () => reject(signal.reason instanceof PluginError ? signal.reason : new PluginError('aborted', 'load aborted'));
        signal?.addEventListener('abort', onAbort, { once: true });
        this.ready.then(resolve, reject).finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); });
      });
    }

    /** Events carry absolute AudioContext-clock seconds in `time` (null/past = next block): { type:'note_on'|'note_off'|'param'|'midi', time, key, velocity, channel, id, value, bytes }. { type:'cancel', time, channel|null } takes back the notes waiting for `time` or later. */
    schedule(...events) {
      if (this.disposed || this.failed || !events.length) return 0;
      const room = LIMITS.maxEventsInFlight - (this.#sent - this.#consumed - this.#dropped);
      if (room <= 0) { this.droppedLocal += events.length; return 0; }
      const send = events.length > room ? events.slice(0, room) : events;
      this.droppedLocal += events.length - send.length;
      for (let i = 0; i < send.length; i += LIMITS.maxEventsPerMessage) this.port.postMessage({ type: 'events', events: send.slice(i, i + LIMITS.maxEventsPerMessage) });
      this.#sent += send.length;
      return send.length;
    }
    /** Raw plugin state (null when the plugin has no state or it exceeded the cap). */
    async saveState() { const r = await this.#rpc({ type: 'save' }); return r.bytes ?? null; }
    async loadState(bytes, maxChunk) {
      if (!(bytes instanceof Uint8Array) || bytes.length > LIMITS.maxStateBytes) throw new PluginError('bad-state', `state must be at most ${LIMITS.maxStateBytes} bytes`);
      const copy = bytes.slice();
      return (await this.#rpc({ type: 'load', bytes: copy, maxChunk }, [copy.buffer])).ok === true;
    }
    async params() { return (await this.#rpc({ type: 'params' })).params; }
    async diag() { return this.#rpc({ type: 'diag' }); }
    /** value_to_text for up to 64 [paramId, value] pairs (used to label stepped parameters). */
    async paramTexts(items) { return (await this.#rpc({ type: 'texts', items })).texts; }
    /** clap.webview/3: tell the plugin its UI is open and get the start URI (null if the plugin has no webview). */
    async openWebview() { return (await this.#rpc({ type: 'webview-open', open: true })).uri; }
    closeWebview() { if (!this.disposed && !this.failed) this.port.postMessage({ type: 'webview-open', open: false, reqId: 0 }); }
    async webviewResource(path) { const r = await this.#rpc({ type: 'webview-resource', path: String(path) }); return r.ok ? { mime: r.mime, bytes: r.bytes } : null; }
    /** UI -> plugin bytes (ArrayBuffer/TypedArray from window.parent.postMessage in the webview). */
    webviewSend(data) {
      if (this.disposed || this.failed) return false;
      let bytes;
      if (data instanceof ArrayBuffer) bytes = new Uint8Array(data); else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength); else return false;
      if (bytes.length > LIMITS.maxWebviewMessageBytes) return false;
      const copy = bytes.slice();
      this.port.postMessage({ type: 'webview-receive', bytes: copy }, [copy.buffer]);
      return true;
    }
    /** Stop audio immediately, free the plugin (stop_processing, destroy, deinit), close the port. Idempotent; resolves when everything is released. */
    dispose() {
      if (this.#disposePromise) return this.#disposePromise;
      this.#disposePromise = (async () => {
        try { this.disconnect(); } catch { /* not connected */ }
        const wasFailed = !!this.failed;
        try { if (!wasFailed) await this.#rpc({ type: 'dispose' }, [], 1500); else this.port.postMessage({ type: 'dispose', reqId: 0 }); } catch { /* processor already gone */ }
        this.disposed = true;
        for (const [, entry] of this.#pending) { clearTimeout(entry.timer); entry.reject(new PluginError('disposed', 'plugin instance is disposed')); }
        this.#pending.clear();
        this.port.onmessage = null; this.onWebviewMessage = this.onStateDirty = this.onLatency = this.onParamsRescan = this.onOutEvents = this.onError = null;
        try { this.port.close(); } catch { /* already closed */ }
      })();
      this.disposed = true;
      return this.#disposePromise;
    }
  };
  return NodeClass;
}

/** Facade kept for the research harness: `WclapNode.create(ctx, opts)`; also `WclapNode.cls()` for instanceof checks. */
export const WclapNode = {
  cls: nodeClass,
  /**
   * @param {BaseAudioContext} ctx
   * @param {{bytes?: Uint8Array, module?: WebAssembly.Module, info?: object, pluginId: string, hasInput?: boolean, initialEvents?: object[], path?: string,
   *   maximumMemoryPages?: number, maxFrames?: number, chunkFrames?: number}} options
   */
  async create(ctx, { bytes, module, info, pluginId, hasInput, initialEvents, path, maximumMemoryPages = LIMITS.maxMemoryPages, maxFrames, chunkFrames }) {
    const Cls = nodeClass();
    await ensureProcessor(ctx);
    let meta = null;
    if (!module || !info) {
      if (!bytes) throw new PluginError('bad-module', 'WclapNode.create needs bytes or a compiled module.');
      const checked = validateWclapBytes(bytes);
      info = { memory: checked.memory, wasi: checked.wasi, imports: checked.imports };
      module = await WebAssembly.compile(bytes);
    }
    if (hasInput === undefined) {
      meta = (await inspectWclap(bytes, { module })).plugins.find(p => p.descriptor.id === pluginId);
      if (!meta) throw new PluginError('not-found', 'plugin not in module: ' + pluginId);
      hasInput = meta.audio.inputs.length > 0;
    }
    const node = new Cls(ctx, 'wclap-processor', {
      numberOfInputs: hasInput ? 1 : 0, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
      processorOptions: { module, info, pluginId, initialEvents, path, maximumMemoryPages, maxFrames, chunkFrames }
    });
    if (meta) node.inspected = meta;
    return node;
  }
};
