// WAM 2 PluginInstance: loads a Web Audio Module through the vendored @webaudiomodules/sdk (initializeWamHost once per context, createInstance per
// instance) and exposes it through the same contract as WCLAP plugins. Main thread only.
//
// Lifecycle (PLUGIN_CRT_SPEC): createGui() awaits wam.createGui() and returns the element in a handle; destroyGui() calls wam.destroyGui(element) and
// removes it. Neither touches the processor: node.destroy() runs only from dispose() (device removal). Timing: parameters and MIDI are sent as
// wam-automation / wam-midi events through node.scheduleEvents with absolute AudioContext times; setParameterValues() is never used for timing.
// Trust: bundled plugins are fetched and sha256-verified (script, siblings, SDK) before they are imported; user URLs/files need confirm() === true. MIT.
import { BaseInstance, NoteTracker, SerialQueue, bytesEqual, checkStateBytes, normalizeMidi } from '../instance.js';
import { LIMITS, PluginError, asPluginError, clampNumber } from '../limits.js';
import { fetchVerified, raceAbort, sha256Hex, throwIfAborted } from '../hash.js';
import { buildParameterPanel, mountParameterPanel } from '../panel.js';
import { checkUserUrl, enforceTrust } from '../trust.js';

const RPC_TIMEOUT_MS = 5000;
const FUTURE_EVENT_CAP = 4096;
const sdkCache = new Map();      // verified SDK url -> Promise<module>
const hostCache = new WeakMap(); // AudioContext -> Promise<[groupId, groupKey]>

const defaultImporter = url => import(/* webpackIgnore: true */ url);
const withTimeout = (promise, label, ms = RPC_TIMEOUT_MS) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new PluginError('timeout', `${label} did not answer within ${ms} ms`)), ms);
  promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
});

/** Verify the vendored SDK against the registry hash, then import it (once per page). */
export async function loadWamSdk(registry, { fetch: fetchImpl, signal, importer = defaultImporter } = {}) {
  const sdk = registry.wamSdk;
  if (!sdk) throw new PluginError('unsupported', 'This registry has no WAM SDK.');
  let promise = sdkCache.get(sdk.assetUrl + sdk.sha256);
  if (!promise) {
    promise = (async () => {
      await fetchVerified(sdk.assetUrl, sdk.sha256, { maxBytes: LIMITS.maxJsBytes, fetch: fetchImpl, signal });
      const mod = await importer(sdk.assetUrl);
      if (typeof mod?.initializeWamHost !== 'function') throw new PluginError('bad-module', 'The WAM SDK did not export initializeWamHost.');
      return mod;
    })();
    sdkCache.set(sdk.assetUrl + sdk.sha256, promise);
    promise.catch(() => sdkCache.delete(sdk.assetUrl + sdk.sha256));
  }
  return raceAbort(promise, signal);
}
export function clearWamCaches() { sdkCache.clear(); }

/**
 * A WAM's own destroy() is plugin code, and not all of it stops the Web Audio nodes it started: the bundled Burns Synth-101 never stops its
 * oscillators, noise source and constant source, so after "unload" they kept running (and kept their whole graph alive) for the life of the
 * page, one more copy per load. Stop and disconnect every node the plugin object holds (own fields, arrays and plain objects, a few levels
 * deep; duck-typed so it needs no AudioNode global). Never throws.
 * @param {object} root the plugin's audio node (left alone itself: the caller destroys and disconnects it)
 * @returns {number} how many nodes were released
 */
export function releasePluginNodes(root) {
  const seen = new Set([root]);
  let released = 0;
  const isNode = v => v !== null && typeof v === 'object' && typeof v.connect === 'function' && typeof v.disconnect === 'function';
  const visit = (value, depth) => {
    if (value === null || typeof value !== 'object' || seen.has(value) || seen.size > 400) return;
    seen.add(value);
    if (isNode(value)) {
      if (typeof value.start === 'function' && typeof value.stop === 'function') { try { value.stop(); } catch { /* never started, or already stopped */ } }
      try { value.disconnect(); released++; } catch { /* not connected */ }
      return; // do not walk into a node's own properties
    }
    if (depth >= 3) return;
    const plain = Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype;
    if (!plain) return; // a context, a view, a class instance the plugin owns: not ours to take apart
    for (const key of Object.keys(value)) { let child; try { child = value[key]; } catch { continue; } visit(child, depth + 1); }
  };
  try { for (const key of Object.keys(root)) { let child; try { child = root[key]; } catch { continue; } visit(child, 1); } } catch { /* a hostile getter */ }
  return released;
}

/** initializeWamHost(context) exactly once per context (concurrent callers share the result; a failure is retried next time). */
export function ensureWamHost(context, sdk) {
  let promise = hostCache.get(context);
  if (!promise) {
    promise = Promise.resolve().then(() => sdk.initializeWamHost(context)).catch(error => { hostCache.delete(context); throw new PluginError('failed', `initializeWamHost failed: ${error?.message ?? error}`, { cause: error }); });
    hostCache.set(context, promise);
  }
  return promise;
}

/**
 * Create a WAM instance.
 * @param {object} o
 * @param {BaseAudioContext} o.context
 * @param {object|null} o.entry bundled registry entry (null for user-supplied)
 * @param {object} o.registry PluginRegistry (SDK + sibling URLs)
 * @param {{origin: 'bundled'|'user-url'|'user-file', url?: string, file?: {name?: string, bytes: Uint8Array}}} o.source
 * @param {(message: string, details: object) => boolean|Promise<boolean>} [o.confirm]
 * @param {AbortSignal} [o.signal]
 * @param {typeof fetch} [o.fetch]
 * @param {(url: string) => Promise<object>} [o.importer] dynamic-import hook (tests)
 * @param {{kind?: 'instrument'|'effect'}} [o.hint] kind for user-supplied plugins
 */
export async function createWamInstance({ context, entry, registry, source, confirm, signal, fetch: fetchImpl, importer = defaultImporter, hint = {} }) {
  const cleanups = [];
  let moduleUrl, sha = entry?.sha256 ?? null;
  try {
    if (source.origin === 'bundled') {
      if (!entry) throw new PluginError('not-found', 'Unknown bundled WAM.');
      moduleUrl = registry.assetUrl(entry);
      await Promise.all([
        fetchVerified(moduleUrl, entry.sha256, { maxBytes: LIMITS.maxJsBytes, fetch: fetchImpl, signal }),
        ...(entry.files ?? []).map(file => fetchVerified(registry.siblingUrl(entry, file.path), file.sha256, { maxBytes: LIMITS.maxJsBytes, fetch: fetchImpl, signal }))
      ]);
    } else if (source.origin === 'user-url') {
      const url = checkUserUrl(source.url);
      await enforceTrust({ adapter: 'wam', origin: 'user-url', url: url.href }, confirm);
      moduleUrl = url.href;
    } else if (source.origin === 'user-file') {
      const bytes = source.file?.bytes;
      if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > LIMITS.maxJsBytes) throw new PluginError('too-large', `The plugin file must be 1..${LIMITS.maxJsBytes} bytes.`);
      sha = await sha256Hex(bytes);
      await enforceTrust({ adapter: 'wam', origin: 'user-file', name: source.file.name, sha256: sha }, confirm);
      if (typeof URL.createObjectURL !== 'function') throw new PluginError('unavailable', 'Blob URLs are not available.');
      moduleUrl = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
      cleanups.push(() => URL.revokeObjectURL(moduleUrl));
    } else throw new PluginError('untrusted', 'Unknown plugin origin.');
    throwIfAborted(signal);

    const sdk = await loadWamSdk(registry, { fetch: fetchImpl, signal, importer });
    const [groupId] = await raceAbort(ensureWamHost(context, sdk), signal);
    const mod = await raceAbort(importer(moduleUrl), signal);
    const Wam = mod?.default;
    if (typeof Wam?.createInstance !== 'function') throw new PluginError('bad-module', 'The module does not export a WAM class with createInstance().');
    let abandoned = false;
    const pending = Wam.createInstance(groupId, context);
    // If the caller gives up (timeout/abort) while the module is still creating its node, destroy it when it arrives.
    pending.then(late => { if (abandoned) { try { late.audioNode?.destroy?.(); } catch { /* ignore */ } } }, () => {});
    let wam;
    try { wam = await raceAbort(pending, signal); } catch (error) { abandoned = true; throw error; }
    const instance = new WamInstance({ wam, context, entry, kind: entry?.kind ?? hint.kind, sha256: sha });
    try { await raceAbort(instance.settle(), signal); } catch (error) { instance.dispose(); throw error; }
    return instance;
  } catch (error) { throw asPluginError(error); }
  finally { for (const fn of cleanups) { try { setTimeout(fn, 5000); } catch { /* ignore */ } } }
}

export class WamInstance extends BaseInstance {
  #wam; #node; #context; #byId = new Map(); #values = new Map(); #state = new Uint8Array(0); #latency = 0; #gui = null; #guiGen = 0; #guiQueue = new SerialQueue();
  #notes = new NoteTracker(); #ignoredDelay = false; #refreshTimer = null; #restoreTimer = null; #refreshing = null; #future = []; #choices = new Map();

  constructor({ wam, context, entry, kind, sha256 }) {
    const node = wam.audioNode;
    const desc = wam.descriptor ?? {};
    super({ format: 'wam', id: entry?.id ?? String(desc.identifier ?? 'wam'), name: entry?.name ?? String(desc.name ?? 'WAM plugin').slice(0, 80), kind: kind ?? (desc.isInstrument ? 'instrument' : 'effect'), vendor: entry?.vendor ?? String(desc.vendor ?? ''), version: entry?.version ?? String(desc.version ?? '') });
    this.#wam = wam; this.#node = node; this.#context = context;
    this.sha256 = sha256 ?? null;
    this.node = node;
    const hasIn = (node.numberOfInputs ?? 0) > 0;
    this.inputs = Object.freeze(hasIn ? { in: node } : {});
    this.outputs = Object.freeze({ out: node });
    this.params = Object.freeze([]);
    this.hasNativeGui = typeof wam.createGui === 'function'; this.hasGui = true;
    this.hasState = typeof node.getState === 'function' && typeof node.setState === 'function';
    this.setStatus('ready');
  }

  /** Read parameter info, state and compensation delay once so every synchronous getter is meaningful from the start. */
  async settle() {
    const node = this.#node;
    const info = await withTimeout(node.getParameterInfo(), 'getParameterInfo').catch(() => ({}));
    const entries = Object.entries(info && typeof info === 'object' ? info : {}).slice(0, LIMITS.maxParams);
    if (Object.keys(info ?? {}).length > LIMITS.maxParams) this.addWarning(`Only the first ${LIMITS.maxParams} parameters are exposed.`);
    const params = [];
    for (const [rawId, p] of entries) {
      if (!p || typeof p !== 'object') continue;
      const id = String(p.id ?? rawId).slice(0, 128);
      const min = Number.isFinite(p.minValue) ? p.minValue : 0, max = Number.isFinite(p.maxValue) ? p.maxValue : 1;
      const stepped = p.type === 'int' || p.type === 'boolean' || p.type === 'choice';
      const param = Object.freeze({ id, name: String(p.label ?? id).slice(0, 80), group: '', min, max: Math.max(min, max), default: Number.isFinite(p.defaultValue) ? p.defaultValue : min, unit: String(p.units ?? '').slice(0, 16), stepped, wamType: String(p.type ?? 'float'), exponent: p.exponent });
      this.#byId.set(id, param); this.#values.set(id, param.default); params.push(param);
      if (p.type === 'choice' && Array.isArray(p.choices)) this.#choices.set(id, p.choices.slice(0, 64).map((label, value) => ({ value, label: String(label).slice(0, 40) })));
      else if (p.type === 'boolean') this.#choices.set(id, [{ value: 0, label: 'Off' }, { value: 1, label: 'On' }]);
    }
    this.params = Object.freeze(params);
    await this.refreshParams().catch(() => {});
    await this.refreshLatency().catch(() => {});
    if (this.hasState) await this.refreshState().catch(() => {});
  }

  get latencySamples() { return this.#latency; }
  /** Compensation delay is a developer-provided HINT in seconds (WAM API), reported here in samples. Never a measurement. */
  async refreshLatency() {
    const seconds = await withTimeout(this.#node.getCompensationDelay(), 'getCompensationDelay');
    // The WAM SDK documents seconds, but a plugin can return anything (both bundled Burns plugins return 128, a sample-count-looking number). A hint over
    // one second is not a believable latency, so it is ignored with a warning instead of delaying the rack by minutes.
    let samples = 0;
    if (Number.isFinite(seconds) && seconds > 0) {
      if (seconds <= 1) samples = Math.round(seconds * this.#context.sampleRate);
      else if (!this.#ignoredDelay) { this.#ignoredDelay = true; this.addWarning(`Ignored an implausible compensation delay hint (${seconds}; seconds expected, 1 s maximum).`); }
    }
    if (samples !== this.#latency) { this.#latency = samples; this.emit('latency', samples); }
    return samples;
  }

  /* ----- parameters ----- */
  #futureRoom(time) {
    const now = this.#context.currentTime;
    if (this.#future.length) { this.#future = this.#future.filter(t => t > now); }
    if (this.#future.length >= FUTURE_EVENT_CAP) return false;
    if (time > now) this.#future.push(time);
    return true;
  }
  /**
   * Automation at an absolute AudioContext time (omit: immediately). Values are clamped to the parameter range; NaN and unknown ids are refused.
   * The WAM SDK's parameter manager interpolates TO a stamped value from the previous event on that parameter, so a lone future event would be a long ramp.
   * By default a step is wanted ("change at this sample"), so a future change is preceded by an anchor event one sample earlier that holds the old value;
   * pass `{ramp: true}` to get the SDK's interpolation toward the stamped value instead.
   */
  setParam(id, value, t, { ramp = false } = {}) {
    const p = this.#byId.get(String(id));
    if (!p || this.disposed || typeof value !== 'number' || !Number.isFinite(value)) return false;
    let v = clampNumber(value, p.min, p.max, p.default);
    if (p.stepped) v = Math.round(v);
    const now = this.#context.currentTime;
    const time = Math.max(typeof t === 'number' && Number.isFinite(t) ? t : 0, now);
    if (!this.#futureRoom(time)) return false;
    const previous = this.#values.get(p.id);
    this.#values.set(p.id, v);
    const events = [];
    const oneSample = 1 / this.#context.sampleRate;
    if (!ramp && time - now > 2 * oneSample && Number.isFinite(previous)) events.push({ type: 'wam-automation', data: { id: p.id, value: previous, normalized: false }, time: time - oneSample });
    events.push({ type: 'wam-automation', data: { id: p.id, value: v, normalized: false }, time });
    this.#node.scheduleEvents(...events);
    this.#scheduleRefresh(Math.min(5000, (time - now) * 1000 + 80));
    return true;
  }
  async sync() { if (!this.disposed) await withTimeout(this.#node.getParameterValues(false), 'sync'); }
  getParam(id) { const v = this.#values.get(String(id)); return v === undefined ? NaN : v; }
  async refreshParams() {
    const values = await withTimeout(this.#node.getParameterValues(false), 'getParameterValues');
    for (const [key, entry] of Object.entries(values && typeof values === 'object' ? values : {})) { const id = String(entry?.id ?? key); if (this.#byId.has(id) && Number.isFinite(entry?.value)) this.#values.set(id, entry.value); }
    this.emit('params', null);
    return this.params.map(p => ({ id: p.id, value: this.#values.get(p.id) }));
  }
  async parameterPanel() { return buildParameterPanel(this.params, { title: this.name, values: this.#values, choices: this.#choices }); }

  /* ----- notes / MIDI ----- */
  /** Raw MIDI bytes at an absolute AudioContext time (omit: immediately). */
  send(bytes, t) {
    const m = normalizeMidi(bytes);
    if (!m || this.disposed) return false;
    const time = Math.max(typeof t === 'number' && Number.isFinite(t) ? t : 0, this.#context.currentTime);
    if (!this.#futureRoom(time)) return false;
    const type = m.status & 0xf0, channel = m.status & 15, events = [];
    const ev = status => ({ type: 'wam-midi', data: { bytes: [status.status, status.d1, status.d2] }, time });
    if (type === 0x90 && m.d2 > 0) this.#notes.noteOn(channel, m.d1);
    else if (type === 0x80 || type === 0x90) this.#notes.noteOff(channel, m.d1);
    else if (type === 0xb0 && (m.d1 === 123 || m.d1 === 120)) for (const n of this.#notes.drain(channel)) events.push(ev({ status: 0x80 | n.channel, d1: n.key, d2: 0 }));
    events.push(ev(m));
    this.#node.scheduleEvents(...events);
    return true;
  }
  noteOn(arg, t) { const m = normalizeMidi(arg); return m ? this.send([0x90 | (m.status & 15), m.d1, m.d2 || 100], t) : false; }
  noteOff(arg, t) { const m = normalizeMidi(arg, { off: true }); return m ? this.send([0x80 | (m.status & 15), m.d1, m.d2], t) : false; }
  /** Release every sounding note on every channel (note-offs for what this host started, then CC123 on each channel involved). */
  allNotesOff(t) {
    if (this.disposed) return false;
    const time = Math.max(typeof t === 'number' && Number.isFinite(t) ? t : 0, this.#context.currentTime);
    if (!this.#futureRoom(time)) return false;
    const events = this.#notes.drain(null).map(n => ({ type: 'wam-midi', data: { bytes: [0x80 | n.channel, n.key, 0] }, time }));
    for (const channel of new Set([0, ...events.map(e => e.data.bytes[0] & 15)])) events.push({ type: 'wam-midi', data: { bytes: [0xb0 | channel, 123, 0] }, time });
    this.#node.scheduleEvents(...events);
    return true;
  }

  /* ----- state (UTF-8 JSON of node.getState()) ----- */
  saveState() { return this.#state.slice(); }
  async refreshState() {
    if (!this.hasState || this.disposed) return this.saveState();
    if (this.#refreshing) return this.#refreshing;
    this.#refreshing = (async () => {
      try {
        const state = await withTimeout(this.#node.getState(), 'getState');
        const json = JSON.stringify(state ?? null);
        const bytes = new TextEncoder().encode(json);
        if (bytes.length <= LIMITS.maxStateBytes) { const changed = !bytesEqual(bytes, this.#state); this.#state = bytes; if (changed) this.emit('state', bytes.length); }
        else this.addWarning('plugin state exceeds the 1 MiB limit and was not saved');
      } catch (error) { if (!this.disposed) this.addWarning(`state save failed: ${error?.message ?? error}`); }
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
  async loadState(bytes) {
    checkStateBytes(bytes);
    if (!this.hasState || bytes.length === 0) return false;
    let state;
    try { state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new PluginError('bad-state', 'The saved state is not valid WAM state (JSON).'); }
    await withTimeout(this.#node.setState(state), 'setState');
    this.#state = bytes.slice();
    await this.refreshParams().catch(() => {});
    await this.refreshState();
    // The processor applies a restored state a few render quanta after setState resolves, so the values read above can still be the old
    // ones (a faceplate would show the default while the plugin runs the saved value): read them once more when it has caught up.
    clearTimeout(this.#restoreTimer);
    this.#restoreTimer = setTimeout(() => { this.#restoreTimer = null; if (!this.disposed) this.refreshParams().catch(() => {}); }, 300);
    return true;
  }

  /* ----- editor ----- */
  /**
   * Await wam.createGui() and mount the element. Opening/closing never touches the processor; call destroyGui() when the editor closes.
   * @param {HTMLElement} container
   */
  createGui(container) {
    if (this.disposed || !container) return Promise.resolve(null);
    const generation = ++this.#guiGen;
    return this.#guiQueue.run(async () => {
      this.#destroyGuiNow();
      if (generation !== this.#guiGen || this.disposed) return null;
      let element = null;
      if (this.hasNativeGui) {
        try { element = await withTimeout(this.#wam.createGui(), 'createGui', 15000); }
        catch (error) { this.addWarning(`editor failed: ${error?.message ?? error}`); }
      }
      if (generation !== this.#guiGen || this.disposed) { if (element) { try { this.#wam.destroyGui(element); } catch { /* ignore */ } } return null; }
      if (!element) {
        // No native editor (or it failed): the generic parameter panel keeps every parameter reachable.
        this.#gui = mountParameterPanel(container, this, { panel: await this.parameterPanel() });
        this.emit('gui', 'open');
        return this.#gui;
      }
      container.appendChild(element);
      this.#gui = { kind: 'wam', element, destroy: () => { if (this.#gui?.element === element) this.destroyGui(); } };
      this.emit('gui', 'open');
      return this.#gui;
    });
  }
  #destroyGuiNow() {
    const gui = this.#gui;
    if (!gui) return;
    this.#gui = null;
    if (gui.kind === 'wam') {
      try { gui.element.remove?.(); } catch { /* ignore */ }
      try { this.#wam.destroyGui(gui.element); } catch { /* the plugin may already have torn it down */ }
    } else { try { gui.destroy(); } catch { /* ignore */ } }
    this.emit('gui', 'closed');
  }
  /** Close the editor only (wam.destroyGui). The audio node, parameters and state are untouched. */
  destroyGui() { this.#guiGen++; this.#destroyGuiNow(); }
  mountPanel(container, options) { return mountParameterPanel(container, this, options); }

  async release() {
    clearTimeout(this.#refreshTimer); this.#refreshTimer = null;
    clearTimeout(this.#restoreTimer); this.#restoreTimer = null;
    this.#guiGen++; this.#destroyGuiNow();
    const node = this.#node;
    try { node.destroy?.(); } catch { /* ignore */ }
    try { node.disconnect(); } catch { /* not connected */ }
    releasePluginNodes(node);
    this.inputs = Object.freeze({}); this.outputs = Object.freeze({});
    this.#node = null; this.node = null; this.#wam = null; this.#context = null; this.#future.length = 0;
  }
}

