// Audio host: creates the page's single AudioContext and the RackRuntime, only in the session owner page and only after
// a user gesture. Viewer pages never make sound and never create a context. Everything the browser needs is injected
// (context factory, module loader, media devices), so the lifecycle is testable in node with fakes. MIT licence.

/** Phases of the audio host. */
export const AUDIO_PHASES = Object.freeze(['none', 'starting', 'ready', 'failed', 'unavailable', 'disposed']);

const MIC_KINDS = new Set(['recorder', 'input']);

/**
 * Default context factory: one interactive AudioContext, or null when the browser has none.
 * @returns {AudioContext|null}
 */
export function createBrowserContext() {
  const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
  return Context ? new Context({ latencyHint: 'interactive' }) : null;
}

/**
 * Owner-only audio lifecycle. Events: `change` (phase, microphone status or runtime changed) and `error`
 * (`detail: Error`).
 */
export class AudioHost extends EventTarget {
  #opts;
  #phase = 'none';
  #context = null;
  #runtime = null;
  #starting = null;
  #mic = new Map();
  #error = null;
  #disposed = false;
  #ownsContext = false;
  #generation = 0;
  #offContext = null;
  #closeContext = null;
  #closing = false;

  /**
   * @param {object} options
   * @param {()=>object} options.getEngine the session's AudioEngine (resolved lazily; the controller owns it)
   * @param {()=>object|null} options.getState rack state to play (overlaid with the project values)
   * @param {()=>boolean} options.isOwner true while this page owns the session
   * @param {()=>object} [options.services] RackRuntime services (setTrack, setMaster, setInstrument, loadPlugin ...)
   * @param {()=>AudioContext|null} [options.createContext] context factory (default: the browser's AudioContext)
   * @param {()=>Promise<{RackRuntime:Function}>} [options.loadRuntime] module loader (default: `../audio/index.js`)
   */
  constructor(options) {
    super();
    this.#opts = {
      createContext: createBrowserContext,
      loadRuntime: () => import('../audio/index.js'),
      services: () => ({}),
      ...options
    };
  }

  #emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  #set(phase, error = null) {
    this.#phase = phase;
    this.#error = error;
    this.#emit('change');
  }

  /** Where the lifecycle is. */
  get phase() { return this.#phase; }
  get context() { return this.#context; }
  get runtime() { return this.#runtime; }
  get error() { return this.#error; }

  /** The AudioContext state, or null before one exists. */
  get contextState() { return this.#context?.state ?? null; }

  /** Microphone status by device id (`idle|arming|live|denied|unsupported|error`), real values only. */
  micStatus() { return Object.fromEntries(this.#mic); }

  /**
   * Services handed to the runtime: the app's services plus microphone status tracking and the real
   * `navigator.mediaDevices`.
   * @returns {object}
   */
  #services() {
    const base = this.#opts.services();
    return {
      mediaDevices: globalThis.navigator?.mediaDevices,
      ...base,
      onStatus: info => {
        if (info && MIC_KINDS.has(info.kind) && typeof info.device === 'string' && typeof info.status === 'string') {
          this.#mic.set(info.device, info.status);
          this.#emit('change');
        }
        try { base.onStatus?.(info); } catch { /* A host callback must not break audio. */ }
      }
    };
  }

  /**
   * Create the context and runtime (idempotent). Must be called from a user gesture handler: the context is
   * created and resumed synchronously, before the first await. Non-owners get `false` and nothing is created.
   * @returns {Promise<boolean>} true when the runtime is ready. The context may still be resuming: the engine waits
   *   for it and reports a device that never wakes.
   */
  ensure() {
    if (this.#disposed || !this.checkOwnership()) return Promise.resolve(false);
    // Claimed back before the lost context finished closing: the engine still holds that context, and building on it
    // would play in silence. Refuse this press; one after the close starts afresh.
    if (this.#closing) return Promise.resolve(false);
    if (this.#phase === 'ready') {
      void this.resume();
      return Promise.resolve(true);
    }
    if (this.#phase === 'failed' || this.#phase === 'unavailable') return Promise.resolve(false);
    if (!this.#starting) this.#starting = this.#start().finally(() => { this.#starting = null; });
    return this.#starting;
  }

  async #start() {
    const generation = this.#generation;
    const engine = this.#opts.getEngine();
    let context = engine?.context ?? null;
    if (!context) {
      try { context = this.#opts.createContext(); } catch (error) { context = null; this.#error = error; }
      if (!context) { this.#set('unavailable', this.#error ?? new Error('Web Audio is unavailable in this browser.')); return false; }
      this.#ownsContext = true;
      let closing = null;
      const owned = context;
      this.#closeContext = () => {
        if (!closing) {
          try { closing = Promise.resolve(owned.state === 'closed' ? undefined : owned.close?.()); }
          catch (error) { closing = Promise.reject(error); }
          // The engine observes this same rejection in its terminal ownership drain.
          closing.catch(() => {});
        }
        return closing;
      };
    }
    this.#context = context;
    this.#set('starting');
    // The resume call must stay inside the gesture: no await before it.
    void this.resume();
    try {
      if (this.#ownsContext && typeof engine?.adoptContext === 'function') {
        // Register before the import yields: terminal close must drain even an
        // unused context, and a concurrent Play cannot allocate a second one.
        engine.attachRouting?.();
        engine.adoptContext(context, { close: this.#closeContext });
      }
      const { RackRuntime } = await this.#opts.loadRuntime();
      if (this.#disposed || generation !== this.#generation || !this.checkOwnership()) return false;
      const state = this.#opts.getState();
      if (!state) throw new Error('The rack has not loaded yet.');
      this.#runtime = new RackRuntime({ context, engine, state, services: this.#services() });
      if (this.#disposed || generation !== this.#generation || !this.checkOwnership()) { this.#runtime?.dispose(); this.#runtime = null; return false; }
      const changed = () => this.#emit('change');
      context.addEventListener?.('statechange', changed);
      this.#offContext = () => context.removeEventListener?.('statechange', changed);
      this.#set('ready');
      return true;
    } catch (error) {
      if (this.#disposed || generation !== this.#generation) return false;
      this.#release();
      this.#set('failed', error instanceof Error ? error : new Error(String(error)));
      this.#emit('error', error);
      return false;
    }
  }

  /**
   * Resume a suspended context (needs a gesture or earlier user activation). Never throws.
   * @returns {Promise<void>}
   */
  async resume() {
    const context = this.#context;
    if (!this.checkOwnership() || !context || context.state === 'running' || context.state === 'closed') return;
    try { await context.resume(); } catch { /* Autoplay policy: the next gesture tries again. */ }
  }

  /**
   * Make the runtime match a rack state.
   * @param {object} state
   * @returns {boolean} false when there is no runtime or the state was rejected
   */
  apply(state) {
    if (!this.checkOwnership() || !this.#runtime) return false;
    try { this.#runtime.apply(state); return true; } catch (error) { this.#emit('error', error); return false; }
  }

  /**
   * Per-device peaks, or null when audio is not running (no meter motion without a running context).
   * @returns {Record<string,{peak:number,rms?:number}>|null}
   */
  readMeters() {
    if (!this.checkOwnership() || !this.#runtime || this.#context?.state !== 'running') return null;
    try { return this.#runtime.readMeters(); } catch { return null; }
  }

  /**
   * Ask for the microphone of a recorder or input unit (call from a gesture handler).
   * @param {string} deviceId
   * @returns {Promise<string>} the adapter's final status
   */
  async armInput(deviceId) {
    if (!(await this.ensure()) && !this.#runtime) return 'unsupported';
    return this.#runtime.armInput(deviceId);
  }

  /**
   * Stop microphone capture of a recorder or input unit.
   * @param {string} deviceId
   */
  releaseInput(deviceId) {
    const adapter = this.#runtime?.getAdapter?.(deviceId);
    try { adapter?.release?.(); } catch { /* Already released. */ }
    this.#mic.set(deviceId, 'idle');
    this.#emit('change');
  }

  /**
   * Runtime report for QA (`unresolved`, `errors`, `audioCables`, ...), or null before audio started.
   * @returns {object|null}
   */
  report() {
    return this.#runtime ? this.#runtime.getReport() : null;
  }

  /** Fence pending startup and silence the old runtime immediately after ownership is lost. */
  checkOwnership() {
    if (this.#disposed) return false;
    if (this.#opts.isOwner()) return true;
    if (this.#context || this.#runtime || this.#phase === 'starting') {
      this.#release();
      this.#set('none');
    }
    return false;
  }

  #release() {
    this.#generation++;
    try { this.#runtime?.dispose(); } catch { /* Continue releasing the owner context. */ }
    this.#runtime = null;
    this.#offContext?.();
    this.#offContext = null;
    const close = this.#closeContext;
    const owned = this.#ownsContext;
    const context = this.#context;
    this.#ownsContext = false;
    this.#context = null;
    this.#closeContext = null;
    this.#mic.clear();
    if (owned && close) {
      // A page that may own the session again needs an engine without the closed context. A disposed page keeps the
      // adoption, so the terminal ownership drain can still wait for this close.
      this.#closing = true;
      close().then(() => { if (!this.#disposed) this.#opts.getEngine()?.releaseContext?.(context); })
        .catch(error => { this.#error = error; this.#emit('error', error); })
        .finally(() => { this.#closing = false; });
    }
  }

  /** Release everything. Safe to call twice. */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#release();
    this.#phase = 'disposed';
  }
}
