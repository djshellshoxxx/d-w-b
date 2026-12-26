// PluginController: the app-side half of the HX-C (WebCLAP) and HX-W (WAM 2) plugin host fronts. One
// controller serves every plugin-host device in a rack. It owns the things a faceplate must not:
//   * load / replace / unload a plugin per device (a rack-state change through the `setPlugin` command, so the
//     runtime builds the adapter, which calls back into `controller.loadPlugin`), with a per-device epoch so a
//     newer request always wins a race and a stale completion is dropped;
//   * the editor (GUI) lifecycle: create the editor inside the front's screen only when asked, destroy it on
//     close / detach / unload / removal, never touch the processor when only the editor closes, and never open
//     two editors for one device;
//   * plugin state: every change to a running plugin (an encoder, its editor) is written back into the rack state
//     with `setPlugin` a moment later, editor open or not (the chassis keeps the face when only `plugin.state`
//     changed), and also on unload, on explicit save, before an export or undo (`persistAll`) and when the page goes
//     away (`persistNow`, `dispose`). One gesture is one undo step. A rack state that is newer than the plugin
//     (undo, redo, an import, another page) is never overwritten: the runtime hands it to the plugin instead. A page
//     that may not write (`services.canStore`) never tries;
//   * honest status for the front: loading / ready / failed / unsupported (a placeholder instance is shown as
//     failed or unsupported, with its reason and a retry), editor state, audio suspended, parameters.
// A front attaches itself through the action protocol (`plugin-attach` / `plugin-detach` with its `view`), and
// user actions arrive through `handleAction(deviceId, name, payload)`. No DOM is touched here: the view creates
// and releases the editor container. `loadPlugin` is the function to pass as `services.loadPlugin` to the
// RackRuntime. MIT licence.
import { bytesToBase64 } from '../audio/util.js';

const MAX_DEVICES = 64;
const MAX_PARAMS = 16;
const MAX_STATE_CHARS = 128 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** Autosave: this long after the last change, but at least this often while changes keep coming. */
const STORE_DELAY_MS = 250;
const STORE_MAX_WAIT_MS = 1000;
/** Stores closer together than this belong to one gesture and share one undo step. */
const GESTURE_GAP_MS = 1500;
/** A parameter reaches the plugin with its next audio blocks; asking for its state any sooner returns the old one. */
const LANDING_MS = 120;
/** A plugin's own editor may change its state without telling anyone: look this often while one is open. */
const EDITOR_POLL_MS = 2000;
const KEPT_NOTICE = 'The plugin did not accept its stored settings. They are kept; Store replaces them with the current ones.';
const TOO_LARGE_NOTICE = 'The plugin state is too large to store in the rack (over 128 KB); it stays in memory only.';
/** Notices about the plugin that is loaded; they go when it goes. */
const STATE_NOTICES = new Set([KEPT_NOTICE, TOO_LARGE_NOTICE]);
const UNSUPPORTED_CODES = new Set(['unsupported', 'needs-isolation', 'unavailable']);
const FORMAT_LABEL = Object.freeze({ wclap: 'WebCLAP', wam: 'WAM 2' });
const ID_SAFE = /[^A-Za-z0-9._:/@+-]/g;

/** @typedef {'empty'|'loading'|'ready'|'failed'|'unsupported'} HostState */
/** @typedef {'closed'|'opening'|'open'|'params'|'error'} EditorState */

/**
 * @typedef {object} HostStatus
 * @property {HostState} state
 * @property {string} reason human-readable why (empty when fine)
 * @property {string} code PluginError code, if any
 * @property {string} name plugin name ('' when none)
 * @property {string} vendor
 * @property {string} version
 * @property {string} format 'WebCLAP' | 'WAM 2'
 * @property {boolean} hasGui
 * @property {EditorState} editor
 * @property {string} editorNote explanation when the editor did not open
 * @property {'running'|'suspended'|'unknown'} audio
 * @property {Array<{id:string,name:string,value:number|null,min:number,max:number,def:number,unit:string}>} params
 * @property {number|null} latencySamples
 * @property {number|null} stateBytes size of the stored state, null when none
 * @property {boolean} retryable
 * @property {''|'bundled'|'user-file'|'user-url'} origin
 * @property {boolean} busy a load is in flight
 * @property {string} notice last non-blocking problem (a refused replacement, a state too big to store)
 */

/**
 * Plugin error code to host state: unsupported builds are not "failures", they will never work here.
 * @param {string|undefined} code
 * @returns {'unsupported'|'failed'}
 */
export function classifyFailure(code) { return UNSUPPORTED_CODES.has(code) ? 'unsupported' : 'failed'; }

/**
 * Rack-state `plugin` descriptor for a catalogue entry.
 * @param {{id:string,adapter:string,version:string,sha256:string}} info catalogue entry
 * @returns {{adapter:string,pluginId:string,version:string,assetSha256:string}}
 */
export function bundledDescriptor(info) {
  return { adapter: info.adapter, pluginId: info.id, version: info.version, assetSha256: info.sha256 };
}

/**
 * Stable identity string of a descriptor (what the runtime compares to decide whether to rebuild an adapter).
 * @param {{adapter?:string,pluginId?:string,version?:string,assetSha256?:string}} d
 * @returns {string}
 */
export function descriptorKey(d) { return `${d?.adapter}|${d?.pluginId}|${d?.version}|${d?.assetSha256}`; }

/**
 * Make a string legal for a rack-state plugin id or version (the characters rack-state accepts, bounded).
 * @param {string} text
 * @param {number} max
 * @param {string} [fallback]
 * @returns {string}
 */
export function safeId(text, max, fallback = 'plugin') {
  const clean = String(text ?? '').replace(ID_SAFE, '-').replace(/-+/g, '-').slice(0, max);
  return clean || fallback;
}

/**
 * SHA-256 of bytes as lowercase hex, from the platform crypto (secure contexts and node).
 * @param {Uint8Array} bytes
 * @returns {Promise<string>}
 */
export async function sha256Of(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw Object.assign(new Error('crypto.subtle is not available, so the plugin cannot be identified.'), { code: 'unavailable' });
  const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const coded = (code, message) => Object.assign(new Error(message), { code });
const plainReason = error => String(error?.message ?? error ?? 'unknown error').slice(0, 300);

function emptyStatus(format) {
  return {
    state: 'empty', reason: '', code: '', name: '', vendor: '', version: '', format, hasGui: false, editor: 'closed', editorNote: '', audio: 'unknown',
    params: [], latencySamples: null, stateBytes: null, retryable: false, origin: '', busy: false, notice: ''
  };
}

/** Manages every plugin-host device of one rack. */
export class PluginController {
  #runtime = null;
  #getState;
  #dispatch;
  #services;
  #loader;
  #entries = new Map();
  #listeners = new Set();
  #disposed = false;
  #ctxOff = null;

  /**
   * @param {object} o
   * @param {{apply:Function,getAdapter:Function,context?:object}|null} [o.runtime] the RackRuntime (null: the controller loads and holds instances itself, no audio graph)
   * @param {()=>object} o.getState current rack state
   * @param {(command:object, meta?:object)=>any} o.dispatch run a rack command (through undo history)
   * @param {{context?:object, confirm?:Function, midi?:object, canStore?:()=>boolean, applyRack?:()=>void, onStored?:()=>void}} [o.services] `confirm(message, details)`
   *   must resolve true before an untrusted plugin runs; `canStore()` is false on a page that may not write the rack; `applyRack()` gives the runtime
   *   the rack as the page shows it (default: the raw rack state, which lacks values the page overlays, such as the project's mix); `onStored()` runs
   *   after a plugin state went into the rack (already debounced here, so the page can write the rack out at once)
   * @param {{loadPlugin:Function, listPlugins?:Function, getPluginInfo?:Function}|null} [o.loader] src/plugins/index.js (imported on demand when omitted)
   */
  constructor({ runtime = null, getState, dispatch, services = {}, loader = null } = {}) {
    if (typeof getState !== 'function' || typeof dispatch !== 'function') throw new TypeError('PluginController needs getState and dispatch functions.');
    this.#getState = getState;
    this.#dispatch = dispatch;
    this.#services = services ?? {};
    this.#loader = loader;
    /**
     * Pass this as `services.loadPlugin` to the RackRuntime.
     * @type {(descriptor:object, options?:object)=>Promise<object>}
     */
    this.loadPlugin = (descriptor, options) => this.#serviceLoad(descriptor, options);
    this.setRuntime(runtime);
  }

  /**
   * Point the controller at a runtime (or none).
   * @param {{apply:Function,getAdapter:Function,context?:object}|null} runtime
   */
  setRuntime(runtime) {
    const next = runtime ?? null;
    if (next === this.#runtime) return; // the app calls this on every audio event
    this.#ctxOff?.();
    this.#ctxOff = null;
    this.#runtime = next;
    const ctx = this.#runtime?.context;
    if (ctx && typeof ctx.addEventListener === 'function') {
      const onChange = () => {
        for (const e of this.#entries.values()) {
          this.#refresh(e);
          if (e.held && ctx.state === 'running') { e.held = false; this.#edited(e); } // the plugin takes the held changes now
        }
      };
      ctx.addEventListener('statechange', onChange);
      this.#ctxOff = () => ctx.removeEventListener?.('statechange', onChange);
    }
    // The faces attached (and the rack was synced) before there was an engine, or the engine went away: follow the plugins to where they are now.
    for (const e of this.#entries.values()) {
      if (!next && !e.ownsInstance) { this.#closeNow(e, { keepIntent: true }); this.#letGo(e); } // it was disposed with the runtime
      if (this.#device(e.id)?.plugin) this.#watch(e);
    }
  }

  /**
   * Subscribe to status changes: `fn(deviceId, status)`.
   * @param {'status'} type
   * @param {(deviceId:string, status:HostStatus)=>void} fn
   * @returns {()=>void} unsubscribe
   */
  on(type, fn) {
    if (type !== 'status' || typeof fn !== 'function') return () => {};
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /**
   * Current status of one device (an empty status for an unknown id).
   * @param {string} id
   * @returns {HostStatus}
   */
  getStatus(id) { return this.#entries.get(id)?.status ?? emptyStatus(FORMAT_LABEL[this.#adapterOf(id)] ?? ''); }

  /**
   * Status of every known device, for `live.status`.
   * @returns {Record<string,HostStatus>}
   */
  getAllStatus() {
    const out = Object.create(null);
    for (const [id, e] of this.#entries) out[id] = e.status;
    return out;
  }

  /**
   * Reconcile with the rack state, after the runtime was given it: forget devices that were removed (editor closed,
   * instance released), start watching devices that already hold a plugin (a loaded project) and follow a plugin that
   * undo, redo, an import or another page put in, replaced or took out.
   * @param {object} state rack state
   */
  sync(state) {
    if (this.#disposed) return;
    const ids = new Set((state?.devices ?? []).filter(d => d?.plugin).map(d => d.id));
    const present = new Set((state?.devices ?? []).map(d => d.id));
    for (const id of [...this.#entries.keys()]) if (!present.has(id)) this.#remove(id);
    for (const id of ids) {
      const e = this.#entry(id);
      if (!e || e.watching || e.status.busy) continue; // a load or retry in flight reports for itself
      const replaced = this.#runtime !== null && this.#adapter(id) !== e.adapter;
      if (replaced && e.adapter) this.#closeNow(e, { keepIntent: true });
      if (replaced || e.status.state === 'empty') this.#watch(e);
    }
    for (const e of this.#entries.values()) {
      if (ids.has(e.id) || e.status.busy || !e.plugged) continue;
      this.#closeNow(e, { keepIntent: false });
      this.#letGo(e);
      this.#refresh(e);
    }
  }

  // ------------------------------------------------------------------ views

  /**
   * A front announces itself. `view` = `{screen, container(), release(container), size?(), setStatus(status), setCatalogue(list)}`.
   * @param {string} id device id
   * @param {object} view
   * @returns {boolean}
   */
  attach(id, view) {
    const e = this.#entry(id);
    if (!e || !view) return false;
    e.view = view;
    this.#pushStatus(e);
    this.#pushCatalogue(e);
    const device = this.#device(id);
    if (device?.plugin && e.status.state === 'empty') this.#watch(e);
    if (e.wantOpen) this.openEditor(id);
    return true;
  }

  /**
   * A front went away (face rebuilt or unit removed). The editor is closed at once; the processor stays.
   * @param {string} id
   * @param {object} [view] only detach if it is still the attached view
   */
  detach(id, view) {
    const e = this.#entries.get(id);
    if (!e || (view && e.view !== view)) return;
    this.#closeNow(e, { keepIntent: true });
    e.view = null;
  }

  // ------------------------------------------------------------------ actions

  /**
   * Route a front action. Returns a promise of whether anything was done.
   * @param {string} deviceId
   * @param {string} name `plugin-attach|plugin-detach|plugin-load|plugin-load-file|plugin-load-url|plugin-unload|plugin-open|plugin-close|plugin-save|plugin-retry|plugin-param|resume-audio`
   * @param {object} [payload]
   * @returns {Promise<boolean>}
   */
  async handleAction(deviceId, name, payload = {}) {
    if (this.#disposed || typeof deviceId !== 'string') return false;
    const p = payload && typeof payload === 'object' ? payload : {};
    if (p.value === 0) return false; // a momentary key's release event
    switch (name) {
      case 'plugin-attach': return this.attach(deviceId, p.view);
      case 'plugin-detach': this.detach(deviceId, p.view); return true;
      case 'plugin-load': return this.load(deviceId, { pluginId: p.pluginId });
      case 'plugin-load-file': return this.load(deviceId, { file: p.file });
      case 'plugin-load-url': return this.load(deviceId, { url: p.url });
      case 'plugin-unload': return this.unload(deviceId);
      case 'plugin-open': return this.openEditor(deviceId);
      case 'plugin-close': return this.closeEditor(deviceId);
      case 'plugin-save': return this.saveState(deviceId);
      case 'plugin-retry': return this.retry(deviceId);
      case 'plugin-param': return this.setParam(deviceId, p.id, p.value);
      case 'resume-audio': return this.resumeAudio();
      default: return false;
    }
  }

  /**
   * Load (or replace with) a plugin: `{pluginId}` from the bundled catalogue, `{file}` a user .wasm / .wclap,
   * `{url}` a user URL. A failing replacement leaves the previous plugin untouched and only sets `notice`.
   * @param {string} id device id
   * @param {{pluginId?:string,file?:Blob,url?:string}} spec
   * @returns {Promise<boolean>} true when the new plugin is running
   */
  load(id, spec) {
    const e = this.#entry(id);
    if (!e) return Promise.resolve(false);
    const epoch = ++e.epoch;
    this.#abortInflight(e);
    this.#patch(e, { busy: true, notice: '' });
    return this.#enqueue(e, () => this.#doLoad(e, epoch, spec ?? {}));
  }

  /**
   * Remove the plugin from the device (editor closed first, state stored first, instance released by the runtime).
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  unload(id) {
    const e = this.#entry(id);
    if (!e) return Promise.resolve(false);
    const epoch = ++e.epoch;
    this.#abortInflight(e);
    e.wantOpen = false;
    this.#closeNow(e, { keepIntent: false });
    return this.#enqueue(e, () => this.#doUnload(e, epoch));
  }

  /**
   * Try again after a failure: lift the plugin out of the rack state and put the same descriptor back so the
   * runtime builds a fresh adapter.
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  retry(id) {
    const e = this.#entry(id);
    if (!e) return Promise.resolve(false);
    if (!this.#device(id)?.plugin) return Promise.resolve(false);
    const epoch = ++e.epoch;
    this.#abortInflight(e);
    this.#patch(e, { busy: true, notice: '' });
    return this.#enqueue(e, async () => {
      const stale = () => this.#gone(e) || epoch !== e.epoch;
      try {
        this.#closeNow(e, { keepIntent: true });
        this.#persist(e, { open: true }); // a plugin that stopped still reports its last settings
        const plugin = this.#device(id)?.plugin;
        if (!plugin) { this.#patch(e, { busy: false }); return false; }
        this.#dispatch({ type: 'setPlugin', id, plugin: null }, { label: 'Retry plugin', coalesce: `plugin-retry:${id}` });
        this.#applyRuntime();
        if (stale()) return false;
        this.#dispatch({ type: 'setPlugin', id, plugin }, { label: 'Retry plugin', coalesce: `plugin-retry:${id}` });
        this.#applyRuntime();
        await this.#settle(e, plugin);
        if (stale()) return false;
        this.#patch(e, { busy: false });
        this.#refresh(e);
        if (e.wantOpen) this.openEditor(id);
        return e.status.state === 'ready';
      } catch (error) {
        if (!stale()) this.#fail(e, error);
        return false;
      }
    });
  }

  /**
   * Open the editor inside the attached view. A second call while opening or open does nothing.
   * @param {string} id
   * @returns {Promise<boolean>} true when an editor is open afterwards
   */
  openEditor(id) {
    const e = this.#entry(id);
    if (!e) return Promise.resolve(false);
    e.wantOpen = true;
    return this.#enqueue(e, () => this.#openNow(e));
  }

  /**
   * Close the editor (the processor keeps running) and store the plugin state in the rack state.
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async closeEditor(id) {
    const e = this.#entries.get(id);
    if (!e) return false;
    e.wantOpen = false;
    this.#closeNow(e, { keepIntent: false });
    await this.#persistFresh(e);
    return true;
  }

  /**
   * Write the plugin's current state into the rack state (`setPlugin` with `state`). The user's explicit STORE: it also replaces stored
   * settings the plugin did not accept, which nothing else does.
   * @param {string} id
   * @returns {Promise<boolean>} true when the stored state changed
   */
  async saveState(id) {
    const e = this.#entries.get(id);
    if (!e) return false;
    const adapter = this.#adapter(id);
    if (adapter?.stateKept === true && adapter.status?.state === 'ready' && e.editor === 'closed' && this.#canStore()) await adapter.adoptLiveState?.();
    return this.#persistFresh(e, { explicit: true });
  }

  /**
   * Store every device's plugin state: call it before anything that reads the rack or moves its history (export, undo, import). Devices with an
   * open editor are skipped unless `includeOpen` is set.
   * @param {{includeOpen?:boolean}} [options]
   * @returns {Promise<number>} how many changed
   */
  async persistAll({ includeOpen = false } = {}) {
    const entries = [...this.#entries.values()].filter(e => includeOpen || e.editor === 'closed');
    const stored = await Promise.all(entries.map(e => (includeOpen ? this.#store(e) : this.#persistFresh(e))));
    return stored.filter(Boolean).length;
  }

  /**
   * Store what every plugin last reported, without waiting for anything: for `pagehide`, where nothing asynchronous is certain to run.
   * @returns {number} how many changed
   */
  persistNow() {
    let changed = 0;
    for (const e of [...this.#entries.values()]) if (this.#persist(e, { open: true })) changed++;
    return changed;
  }

  /** True while a plugin holds changes that the rack does not. Always false on a page that may not write. */
  get unsaved() { return this.#canStore() && [...this.#entries.values()].some(e => e.edits !== e.stored || e.held || typeof this.#adapter(e.id)?.unsavedState === 'string'); }

  /**
   * Set a plugin parameter by its native id.
   * @param {string} id device id
   * @param {string} paramId
   * @param {number} value
   * @returns {Promise<boolean>}
   */
  async setParam(id, paramId, value) {
    const e = this.#entries.get(id);
    if (!e || typeof paramId !== 'string' || paramId.length > 64 || paramId === '__proto__' || typeof value !== 'number' || !Number.isFinite(value)) return false;
    const adapter = this.#adapter(id);
    const inst = this.#instanceOf(e);
    let taken;
    try {
      if (typeof adapter?.setParam === 'function') taken = adapter.setParam(paramId, value);
      else if (typeof inst?.setParam === 'function') taken = inst.setParam(paramId, value);
      else return false;
    } catch { return false; }
    this.#refresh(e);
    if (taken !== false) this.#edited(e); // false: held until the plugin runs, which reports the change then
    return true;
  }

  /**
   * Resume a suspended AudioContext (must come from a user gesture).
   * @returns {Promise<boolean>}
   */
  async resumeAudio() {
    const ctx = this.#runtime?.context ?? this.#services.context;
    if (!ctx || typeof ctx.resume !== 'function') return false;
    try { await ctx.resume(); } catch { return false; }
    for (const e of this.#entries.values()) this.#refresh(e);
    return true;
  }

  /** Release everything: editors closed, state stored, own instances disposed, listeners dropped. */
  dispose() {
    if (this.#disposed) return;
    this.persistNow();
    for (const id of [...this.#entries.keys()]) this.#remove(id);
    this.#disposed = true;
    this.#ctxOff?.();
    this.#ctxOff = null;
    this.#listeners.clear();
  }

  // ------------------------------------------------------------------ plumbing

  #adapterOf(id) { return this.#getState()?.devices?.find(d => d.id === id)?.kind === 'plugin-wam' ? 'wam' : 'wclap'; }
  #device(id) { return this.#getState()?.devices?.find(d => d.id === id) ?? null; }
  #adapter(id) { return this.#runtime?.getAdapter?.(id) ?? null; }
  /** The live instance: the adapter's when a runtime owns it (never a stale one from a replaced adapter), else the one we hold. */
  #instanceOf(e) { return this.#runtime ? this.#adapter(e.id)?.instance ?? null : e.instance ?? null; }
  #gone(e) { return this.#disposed || this.#entries.get(e.id) !== e; }

  #entry(id) {
    if (this.#disposed || typeof id !== 'string' || id.length < 1 || id.length > 64) return null;
    let e = this.#entries.get(id);
    if (!e) {
      if (this.#entries.size >= MAX_DEVICES || !this.#device(id)) return null;
      e = {
        id, epoch: 0, queue: Promise.resolve(), view: null, status: emptyStatus(FORMAT_LABEL[this.#adapterOf(id)] ?? ''), signature: '',
        instance: null, ownsInstance: false, offInstance: [], abort: null, prepared: new Map(), editor: 'closed', handle: null, container: null,
        guiToken: 0, wantOpen: false, watching: false, watchToken: 0, released: new WeakSet(),
        plugged: false, adapter: null, offAdapter: [], // a plugin was here when last seen, and the runtime adapter this entry reports on
        edits: 0, stored: 0, editedAt: 0, held: false, // changes made, the count the rack was last brought up to, and "made while no audio ran"
        storeTimer: null, storeBy: 0, pollTimer: null, gesture: 0, storedAt: 0
      };
      this.#entries.set(id, e);
    }
    return e;
  }

  /** Give an editor container back to the view exactly once (a close racing an open must not release it twice). */
  #release(e, container, view = e.view) {
    if (!container) return;
    if (typeof container === 'object') { if (e.released.has(container)) return; e.released.add(container); }
    try { view?.release?.(container); } catch { /* a view must not break the controller */ }
  }

  #enqueue(e, fn) {
    const run = e.queue.then(() => (this.#gone(e) ? false : fn()));
    e.queue = run.catch(() => false);
    return run.catch(() => false);
  }

  #abortInflight(e) {
    try { e.abort?.abort(); } catch { /* ignore */ }
    e.abort = null;
  }

  #applyRuntime() {
    if (!this.#runtime) return;
    if (typeof this.#services.applyRack === 'function') this.#services.applyRack();
    else this.#runtime.apply(this.#getState());
  }

  #canStore() { return typeof this.#services.canStore !== 'function' || this.#services.canStore() === true; }

  async #getLoader() {
    if (!this.#loader) this.#loader = await import('../../plugins/index.js');
    return this.#loader;
  }

  #confirm = (message, details) => {
    const fn = this.#services.confirm;
    if (typeof fn === 'function') return fn(message, details);
    if (typeof globalThis.confirm === 'function') return Promise.resolve(globalThis.confirm(String(message).slice(0, 600)) === true);
    return Promise.resolve(false);
  };

  /** The `services.loadPlugin` the runtime adapter calls. */
  async #serviceLoad(descriptor, options = {}) {
    const loader = await this.#getLoader();
    const id = typeof options?.deviceId === 'string' ? options.deviceId : null;
    const e = id ? this.#entry(id) : null;
    const key = descriptorKey(descriptor);
    if (e?.prepared.has(key)) {
      const ready = e.prepared.get(key);
      e.prepared.delete(key);
      this.#adopt(e, ready, false);
      return ready;
    }
    const controller = new AbortController();
    if (e) { try { e.abort?.abort(); } catch { /* ignore */ } e.abort = controller; }
    const instance = await loader.loadPlugin(descriptor, { ...options, context: options?.context ?? this.#runtime?.context ?? this.#services.context ?? null, signal: controller.signal, confirm: this.#confirm });
    if (e && e.abort === controller) e.abort = null;
    if (e) this.#adopt(e, instance, false);
    return instance;
  }

  /** Remember an instance for a device and listen to its events (the runtime adapter owns disposal; `own` = we do). */
  #adopt(e, instance, own) {
    for (const off of e.offInstance) { try { off(); } catch { /* ignore */ } }
    e.offInstance = [];
    if (e.instance && e.instance !== instance && e.ownsInstance) { try { e.instance.dispose?.(); } catch { /* ignore */ } }
    e.instance = instance;
    e.ownsInstance = own === true;
    if (typeof instance?.on === 'function') {
      for (const type of ['status', 'params', 'latency', 'state']) {
        const off = instance.on(type, detail => {
          if (e.instance !== instance) return;
          if (type !== 'state') this.#refresh(e);
          // 'params' with events: the plugin moved them itself (its editor). A restore reports both too, but leaves nothing unsaved.
          if (type === 'state' ? this.#hasUnsaved(e) : type === 'params' && detail) this.#storeSoon(e);
        });
        if (typeof off === 'function') e.offInstance.push(off);
      }
    }
  }

  /** Report on this adapter from now on (its status covers what the instance cannot say: a swap, a state that was refused). */
  #bind(e, adapter) {
    if (e.adapter === adapter) return;
    for (const off of e.offAdapter) { try { off(); } catch { /* ignore */ } }
    e.adapter = adapter;
    e.offAdapter = typeof adapter?.on !== 'function' ? [] : ['status', 'instance'].map(type => adapter.on(type, () => { if (e.adapter === adapter) this.#refresh(e); }));
  }

  /** Forget the plugin of a device (the runtime disposes what it owns). Resolves when an instance of our own is gone. */
  async #letGo(e) {
    const own = e.ownsInstance ? e.instance : null;
    for (const off of e.offInstance) { try { off(); } catch { /* ignore */ } }
    e.offInstance = [];
    e.instance = null;
    e.ownsInstance = false;
    this.#bind(e, null);
    this.#stopStoring(e);
    try { await own?.dispose?.(); } catch { /* ignore */ }
  }

  async #catalogue(e) {
    try {
      const loader = await this.#getLoader();
      if (typeof loader.listPlugins !== 'function') return [];
      const adapter = this.#adapterOf(e.id);
      const list = await loader.listPlugins({ adapter });
      return (Array.isArray(list) ? list : []).filter(x => x && x.adapter === adapter).slice(0, 64)
        .map(x => ({ id: String(x.id), name: String(x.name ?? x.id).slice(0, 60), vendor: String(x.vendor ?? '').slice(0, 40), kind: x.kind === 'instrument' ? 'instrument' : 'effect', version: String(x.version ?? ''), hasGui: x.hasGui === true }));
    } catch { return []; }
  }

  async #pushCatalogue(e) {
    const list = await this.#catalogue(e);
    if (!this.#gone(e) && e.view) { try { e.view.setCatalogue?.(list); } catch { /* a view must not break the controller */ } }
  }

  #pushStatus(e) {
    if (e.view) { try { e.view.setStatus?.(e.status); } catch { /* ignore a faulty view */ } }
  }

  #patch(e, partial) {
    const next = { ...e.status, ...partial };
    e.editor = next.editor;
    const signature = JSON.stringify(next);
    if (signature === e.signature) return;
    e.signature = signature;
    e.status = next;
    this.#pushStatus(e);
    for (const fn of [...this.#listeners]) { try { fn(e.id, next); } catch { /* ignore a faulty listener */ } }
  }

  #fail(e, error) {
    const code = typeof error?.code === 'string' ? error.code : 'failed';
    this.#patch(e, { state: classifyFailure(code), reason: plainReason(error), code, busy: false, retryable: Boolean(this.#device(e.id)?.plugin), editor: 'closed' });
  }

  /** Rebuild the published status from the adapter / instance (cheap, idempotent). */
  #refresh(e) {
    if (this.#gone(e)) return;
    const device = this.#device(e.id);
    const adapter = this.#adapter(e.id);
    const inst = this.#instanceOf(e);
    this.#bind(e, adapter);
    const format = FORMAT_LABEL[this.#adapterOf(e.id)] ?? '';
    const ctxState = this.#runtime?.context?.state ?? this.#services.context?.state;
    const audio = ctxState === 'suspended' ? 'suspended' : ctxState === 'running' ? 'running' : 'unknown';
    e.plugged = Boolean(device?.plugin);
    if (!e.plugged) { this.#patch(e, { ...emptyStatus(format), audio, busy: e.status.busy, notice: STATE_NOTICES.has(e.status.notice) ? '' : e.status.notice }); return; }
    const base = { format, audio, stateBytes: device.plugin.state ? Math.floor(device.plugin.state.length * 3 / 4) : null, origin: e.status.origin };
    if (!inst) {
      const as = adapter?.status;
      if (as?.state === 'failed' || (as?.state === 'empty' && as.error)) {
        this.#patch(e, { ...base, state: 'failed', reason: String(as.error || 'The plugin could not be loaded.').slice(0, 300), code: 'failed', retryable: true, params: [], hasGui: false, busy: e.status.busy });
      } else {
        this.#patch(e, { ...base, state: 'loading', reason: '', code: '', params: [], retryable: false, busy: e.status.busy });
      }
      return;
    }
    const st = inst.status ?? {};
    const meta = { name: String(inst.name ?? '').slice(0, 80), vendor: String(inst.vendor ?? '').slice(0, 60), version: String(inst.version ?? '').slice(0, 32), hasGui: inst.hasGui === true };
    if (inst.placeholder === true || st.state === 'placeholder' || st.state === 'failed') {
      this.#patch(e, { ...base, ...meta, state: classifyFailure(st.code), reason: String(st.reason ?? 'The plugin is not running.').slice(0, 300), code: String(st.code ?? 'failed'), retryable: true, params: [], latencySamples: null, hasGui: false, busy: e.status.busy });
      return;
    }
    const params = (Array.isArray(inst.params) ? inst.params : []).slice(0, MAX_PARAMS).map(p => {
      let value = null;
      try { const v = inst.getParam?.(p.id); value = typeof v === 'number' && Number.isFinite(v) ? v : null; } catch { value = null; }
      return { id: String(p.id), name: String(p.name ?? p.id).slice(0, 32), value, min: Number.isFinite(p.min) ? p.min : 0, max: Number.isFinite(p.max) ? p.max : 1, def: Number.isFinite(p.default) ? p.default : 0, unit: String(p.unit ?? '').slice(0, 8) };
    });
    const kept = adapter?.stateKept === true && adapter.status?.state === 'ready';
    this.#patch(e, {
      ...base, ...meta, notice: kept ? KEPT_NOTICE : e.status.notice === KEPT_NOTICE ? '' : e.status.notice, state: st.state === 'disposed' ? 'empty' : 'ready', reason: Array.isArray(st.warnings) && st.warnings.length ? String(st.warnings[st.warnings.length - 1]).slice(0, 300) : '', code: '',
      params, latencySamples: Number.isFinite(inst.latencySamples) ? inst.latencySamples : Number.isFinite(adapter?.latencySamples) ? adapter.latencySamples : null,
      retryable: false, busy: e.status.busy
    });
  }

  /** Wait for the adapter's load attempt (runtime mode) or load directly (no runtime). */
  async #settle(e, descriptor) {
    if (this.#runtime) {
      const adapter = this.#adapter(e.id);
      if (typeof adapter?.whenSettled === 'function') await adapter.whenSettled();
      return;
    }
    const instance = await this.#serviceLoad(descriptor, { deviceId: e.id, context: this.#services.context ?? null, midi: this.#services.midi ?? null });
    this.#adopt(e, instance, true);
  }

  /** After a runtime apply: watch a device that already holds a plugin until it settles. */
  async #watch(e) {
    const token = ++e.watchToken;
    e.plugged = true;
    this.#bind(e, this.#adapter(e.id));
    if (!this.#runtime) {
      e.watching = false;
      if (!e.ownsInstance) this.#patch(e, { ...emptyStatus(e.status.format), busy: e.status.busy, notice: e.status.notice, reason: 'The stored plugin is not running yet because there is no audio engine. Audio starts with the first click or key press on the page that owns the session.' });
      return;
    }
    e.watching = true;
    const epoch = e.epoch;
    try {
      this.#patch(e, { state: 'loading', reason: '', code: '' });
      for (let adapter; adapter !== this.#adapter(e.id);) {
        adapter = this.#adapter(e.id);
        if (typeof adapter?.whenSettled === 'function') await adapter.whenSettled();
      }
    } catch { /* the refresh below reports the state */ }
    if (token !== e.watchToken) return;
    e.watching = false;
    if (this.#gone(e) || epoch !== e.epoch) return;
    this.#refresh(e);
    if (e.wantOpen) this.openEditor(e.id);
  }

  async #resolve(e, device, spec) {
    const loader = await this.#getLoader();
    const adapterName = this.#adapterOf(e.id);
    if (typeof spec.pluginId === 'string') {
      const info = typeof loader.getPluginInfo === 'function' ? await loader.getPluginInfo(spec.pluginId) : null;
      if (!info) throw coded('not-found', 'That plugin is not in this build\'s catalogue.');
      if (info.adapter !== adapterName) throw coded('bad-descriptor', `${info.name} is a ${FORMAT_LABEL[info.adapter] ?? info.adapter} plugin and this unit hosts ${FORMAT_LABEL[adapterName]} plugins.`);
      if (info.status === 'unsupported' || info.status === 'dev-only') throw coded('unsupported', info.reason || `${info.name} is not enabled in this build.`);
      const descriptor = bundledDescriptor(info);
      // replacing a running plugin: prove the new one loads first, so a failure leaves the old one untouched
      const replacing = Boolean(device?.plugin) && e.status.state === 'ready';
      return { descriptor, info, origin: 'bundled', prepared: replacing ? await this.#prepare(e, descriptor, loader) : null };
    }
    const isFile = spec.file !== undefined;
    const isUrl = typeof spec.url === 'string';
    if (!isFile && !isUrl) throw coded('bad-descriptor', 'Choose a plugin, a file or a URL to load.');
    const controller = new AbortController();
    e.abort = controller;
    let source;
    let identity;
    if (isFile) {
      const blob = spec.file;
      if (!blob || typeof blob.arrayBuffer !== 'function') throw coded('bad-descriptor', 'The chosen file could not be read.');
      if (typeof blob.size === 'number' && blob.size > MAX_FILE_BYTES) throw coded('too-large', 'The plugin file is too large.');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      source = { adapter: adapterName, file: { name: String(blob.name ?? 'plugin').slice(0, 120), bytes } };
      identity = await sha256Of(bytes);
    } else {
      source = { adapter: adapterName, url: spec.url.slice(0, 2048) };
      identity = await sha256Of(new TextEncoder().encode(source.url));
    }
    const instance = await this.#prepare(e, source, loader, controller);
    const label = isFile ? source.file.name : source.url;
    const descriptor = {
      adapter: adapterName,
      pluginId: safeId(`${isFile ? 'file' : 'url'}:${instance.id || label}`, 128),
      version: safeId(instance.version || '0', 32, '0'),
      assetSha256: identity
    };
    return { descriptor, info: null, origin: isFile ? 'user-file' : 'user-url', prepared: instance };
  }

  /** Load an instance ahead of the rack change; a placeholder counts as a failure (it is disposed and its reason thrown). */
  async #prepare(e, source, loader, controller = new AbortController()) {
    e.abort = controller;
    const context = this.#runtime?.context ?? this.#services.context ?? null;
    const instance = await loader.loadPlugin(source, { context, midi: this.#services.midi ?? null, deviceId: e.id, signal: controller.signal, confirm: this.#confirm });
    if (e.abort === controller) e.abort = null;
    const st = instance?.status ?? {};
    if (instance?.placeholder === true || st.state === 'placeholder' || st.state === 'failed') {
      try { instance?.dispose?.(); } catch { /* ignore */ }
      throw coded(String(st.code || 'failed'), String(st.reason || 'The plugin could not be loaded.'));
    }
    return instance;
  }

  async #doLoad(e, epoch, spec) {
    const stale = () => this.#gone(e) || epoch !== e.epoch;
    let resolved = null;
    try {
      this.#closeNow(e, { keepIntent: true });
      const device = this.#device(e.id);
      if (!device) throw coded('not-found', 'This device no longer exists.');
      resolved = await this.#resolve(e, device, spec);
      if (stale()) { if (resolved.prepared) await resolved.prepared.dispose?.(); return false; }
      const key = descriptorKey(resolved.descriptor);
      if (device.plugin && descriptorKey(device.plugin) === key) {
        // the same plugin re-chosen keeps its settings (those of a plugin that is not running above all); a replacement starts afresh
        await this.#store(e);
        if (stale()) { if (resolved.prepared) await resolved.prepared.dispose?.(); return false; }
        const kept = this.#device(e.id)?.plugin?.state;
        if (kept) resolved.descriptor.state = kept;
      }
      if (resolved.prepared) e.prepared.set(key, resolved.prepared);
      this.#patch(e, { state: 'loading', reason: '', code: '', name: resolved.info?.name ?? '', vendor: resolved.info?.vendor ?? '', version: resolved.info?.version ?? '', origin: resolved.origin, editor: 'closed', editorNote: '', params: [], retryable: false });
      try {
        this.#dispatch({ type: 'setPlugin', id: e.id, plugin: resolved.descriptor }, { label: 'Load plugin' });
      } catch (error) {
        e.prepared.delete(key);
        if (resolved.prepared) await resolved.prepared.dispose?.();
        throw error;
      }
      this.#applyRuntime();
      await this.#settle(e, resolved.descriptor);
      if (e.prepared.has(key)) { e.prepared.delete(key); if (this.#runtime) await resolved.prepared?.dispose?.(); }
      if (stale()) return false;
      this.#patch(e, { busy: false, origin: resolved.origin });
      this.#refresh(e);
      if (e.wantOpen) this.openEditor(e.id);
      return e.status.state === 'ready';
    } catch (error) {
      if (error?.code === 'aborted') { if (!stale()) this.#patch(e, { busy: false }); return false; }
      if (stale()) return false;
      // a refused replacement leaves whatever was running untouched: say so, do not clear the device
      const hadPlugin = Boolean(this.#device(e.id)?.plugin) && e.status.state === 'ready';
      if (hadPlugin) { this.#patch(e, { busy: false, notice: `Could not load: ${plainReason(error)}` }); return false; }
      this.#fail(e, error);
      return false;
    }
  }

  async #doUnload(e, epoch) {
    const stale = () => this.#gone(e) || epoch !== e.epoch;
    try {
      await this.#persistFresh(e);
      this.#dispatch({ type: 'setPlugin', id: e.id, plugin: null }, { label: 'Remove plugin' });
      this.#applyRuntime();
      await this.#letGo(e);
      e.prepared.clear();
      if (stale()) return false;
      this.#patch(e, { ...emptyStatus(e.status.format), audio: e.status.audio });
      return true;
    } catch (error) {
      if (!stale() && error?.code !== 'read-only') this.#fail(e, error); // read-only: the plugin is as it was, and the app has said why
      return false;
    }
  }

  async #openNow(e) {
    if (this.#gone(e)) return false;
    if (e.editor === 'open' || e.editor === 'params' || e.editor === 'opening') return e.editor !== 'opening';
    const view = e.view;
    const inst = this.#instanceOf(e);
    if (!view || typeof view.container !== 'function') return false;
    if (!inst || e.status.state !== 'ready') { this.#patch(e, { editor: 'closed', editorNote: 'There is no running plugin to open.' }); return false; }
    const token = ++e.guiToken;
    this.#patch(e, { editor: 'opening', editorNote: '' });
    let container = null;
    try {
      container = view.container();
      e.container = container;
      const adapter = this.#adapter(e.id);
      const size = typeof view.size === 'function' ? view.size() : {};
      const handle = adapter && typeof adapter.createGui === 'function' ? await adapter.createGui(container, size) : await inst.createGui?.(container, size);
      if (token !== e.guiToken || this.#gone(e)) {
        // closed, detached or replaced while the editor was being built: leave nothing behind
        try { if (adapter) adapter.destroyGui?.(); else inst.destroyGui?.(); } catch { /* ignore */ }
        this.#release(e, container, view);
        return false;
      }
      if (!handle) {
        this.#release(e, container, view);
        e.container = null;
        this.#patch(e, { editor: 'closed', editorNote: 'This plugin offers no editor.' });
        return false;
      }
      e.handle = handle;
      this.#patch(e, { editor: inst.hasNativeGui === false ? 'params' : 'open', editorNote: '' });
      if (inst.hasNativeGui !== false) { e.pollTimer = setInterval(() => { this.#store(e); }, EDITOR_POLL_MS); e.pollTimer.unref?.(); }
      return true;
    } catch (error) {
      this.#release(e, container, view);
      if (token === e.guiToken) { e.container = null; e.handle = null; this.#patch(e, { editor: 'error', editorNote: `The editor failed to open: ${plainReason(error)}` }); }
      return false;
    }
  }

  /** Close the editor right now (never waits for an open in flight: its token is invalidated). The processor is untouched. */
  #closeNow(e, { keepIntent }) {
    if (!keepIntent) e.wantOpen = false;
    const had = e.editor !== 'closed' || e.container || e.handle;
    e.guiToken++;
    if (had) {
      const adapter = this.#adapter(e.id);
      const inst = this.#instanceOf(e);
      try { if (adapter && typeof adapter.destroyGui === 'function') adapter.destroyGui(); else inst?.destroyGui?.(); } catch { /* ignore */ }
      this.#release(e, e.container);
    }
    e.container = null;
    e.handle = null;
    clearInterval(e.pollTimer);
    e.pollTimer = null;
    if (e.editor !== 'closed' || e.status.editorNote) this.#patch(e, { editor: 'closed', editorNote: '' });
    if (had && !keepIntent) this.#persist(e);
  }

  /** Something changed in the plugin: store it shortly. */
  #edited(e) {
    e.edits++;
    e.editedAt = Date.now();
    const audio = this.#runtime?.context?.state;
    if (typeof audio === 'string' && audio !== 'running') e.held = true; // the plugin takes the change when audio runs again
    this.#storeSoon(e);
  }

  /** Look at the plugin's state soon. Calls in quick succession share one look, but a long series does not put it off for ever. */
  #storeSoon(e) {
    if (this.#gone(e) || !this.#canStore()) return;
    const now = Date.now();
    if (e.storeTimer === null) e.storeBy = now + STORE_MAX_WAIT_MS;
    clearTimeout(e.storeTimer);
    e.storeTimer = setTimeout(() => { this.#store(e); }, Math.max(0, Math.min(STORE_DELAY_MS, e.storeBy - now)));
  }

  #stopStoring(e) {
    clearTimeout(e.storeTimer);
    e.storeTimer = null;
    e.stored = e.edits;
    e.held = false;
  }

  /** Store what is unsaved (nothing when nothing is), editor open or not. */
  async #store(e) {
    clearTimeout(e.storeTimer);
    e.storeTimer = null;
    if (this.#gone(e) || !this.#canStore()) return false;
    const { edits } = e;
    const changed = await this.#persistFresh(e, { open: true });
    if (edits > e.stored) e.stored = edits;
    return changed;
  }

  /** Ask the plugin for its current state first (a plugin editor can change state on its own), then store it. */
  async #persistFresh(e, options) {
    const landing = e.editedAt + LANDING_MS - Date.now();
    if (landing > 0) await sleep(Math.min(landing, LANDING_MS));
    try {
      const adapter = this.#adapter(e.id);
      if (typeof adapter?.refreshState === 'function') await adapter.refreshState(); // time limited; leaves a placeholder and a kept original alone
      else await this.#instanceOf(e)?.refreshState?.();
    } catch { /* the last known state is stored instead */ }
    return this.#persist(e, options);
  }

  /** True when the plugin holds a state that the rack does not (as last reported by the plugin). */
  #hasUnsaved(e) {
    const adapter = this.#adapter(e.id);
    if (adapter && 'unsavedState' in adapter) return adapter.unsavedState !== null;
    return Boolean(this.#instanceOf(e));
  }

  /**
   * Store the plugin's state, as it last reported it, in the rack state. Synchronous. Returns true when the stored text changed.
   * @param {object} e entry
   * @param {{open?:boolean, explicit?:boolean}} [options] `open`: also while the editor is open; `explicit`: also the untouched state of a plugin
   *   the rack has none for
   */
  #persist(e, { open = false, explicit = false } = {}) {
    if (this.#gone(e) || !this.#canStore()) return false;
    if (!open && (e.editor === 'open' || e.editor === 'params' || e.editor === 'opening')) return false;
    const device = this.#device(e.id);
    if (!device?.plugin) return false;
    const adapter = this.#adapter(e.id);
    // The rack moved on (undo, an import, another page) and the plugin has not been told yet: it is the plugin that is out of date.
    if (typeof adapter?.rackState === 'string' && adapter.rackState !== (device.plugin.state ?? '')) return false;
    if (adapter && 'unsavedState' in adapter && adapter.unsavedState === null && !(explicit && !device.plugin.state)) return false;
    let text = null;
    try {
      if (typeof adapter?.saveState === 'function') text = adapter.saveState();
      else {
        const bytes = this.#instanceOf(e)?.saveState?.();
        if (bytes instanceof Uint8Array) text = bytesToBase64(bytes);
      }
    } catch { return false; }
    if (typeof text !== 'string' || text === '' || text === device.plugin.state) return false;
    if (text.length > MAX_STATE_CHARS) { this.#patch(e, { notice: TOO_LARGE_NOTICE }); return false; }
    const now = Date.now();
    if (now - e.storedAt > GESTURE_GAP_MS) e.gesture++;
    e.storedAt = now;
    try {
      this.#dispatch({ type: 'setPlugin', id: e.id, plugin: { ...device.plugin, state: text } }, { label: 'Store plugin state', coalesce: `plugin-state:${e.id}:${e.gesture}` });
    } catch { return false; }
    adapter?.restoreState?.(text); // its own state: only noted as the one the rack holds
    try { this.#services.onStored?.(); } catch { /* the rack has it; writing it out is the page's business */ }
    if (e.status.notice === TOO_LARGE_NOTICE) this.#patch(e, { notice: '' });
    this.#refresh(e);
    return true;
  }

  #remove(id) {
    const e = this.#entries.get(id);
    if (!e) return;
    e.epoch++;
    e.wantOpen = false;
    this.#abortInflight(e);
    this.#stopStoring(e);
    clearInterval(e.pollTimer);
    const adapter = this.#adapter(id);
    this.#bind(e, null);
    try { if (e.editor !== 'closed' || e.container) { if (adapter?.destroyGui) adapter.destroyGui(); else this.#instanceOf(e)?.destroyGui?.(); } } catch { /* ignore */ }
    this.#release(e, e.container);
    for (const off of e.offInstance) { try { off(); } catch { /* ignore */ } }
    if (e.instance && e.ownsInstance) { try { e.instance.dispose?.(); } catch { /* ignore */ } }
    for (const inst of e.prepared.values()) { try { inst.dispose?.(); } catch { /* ignore */ } }
    e.prepared.clear();
    e.view = null;
    e.instance = null;
    this.#entries.delete(id);
  }
}
