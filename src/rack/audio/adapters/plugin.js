// Plugin adapter shim: hosts any object satisfying the PluginInstance contract
// (RACK_ARCHITECTURE.md section 5, src/plugins/host-contract.md) supplied by
// services.loadPlugin(descriptor, {context, midi, deviceId, signal}) (sync or
// Promise). WebCLAP/WAM hosts plug in here; nothing in this file knows about
// either format.
//
// Behaviour: the jack pair exists immediately and never changes, so cables stay
// put while the plugin behind them comes, goes or is swapped. While the plugin
// is loading, missing or failed, the unit is a placeholder: effects pass audio
// straight through (dry path), instruments are silent. Bypass = dry path;
// closing the editor, bypassing, unplugging and removing are four separate
// things.
//
// Saved state: the ORIGINAL blob is kept, and returned by saveState(), until a
// real state has been loaded into (or explicitly adopted from) a running plugin.
// A placeholder, a plugin that refuses or cannot take the blob, or a loadState()
// that throws never overwrite it. saveState() stays synchronous and returns the
// cache; refreshState() is the async "make the cache current" step (it awaits
// instance.refreshState() with a time limit and never touches the audio thread).
//
// The rack is the authority for that blob: restoreState(text) hands a state the
// rack now holds (undo, redo, an import, another page) to the plugin, however far
// its loading has got; the newest one wins and nothing is captured from the plugin
// until it has taken it. `rackState` is the text the rack was last known to hold
// and `unsavedState` what the plugin holds beyond it, so a caller can store edits
// without ever writing an older state over a newer one.
//
// A PlaceholderInstance (status.state 'placeholder') is surfaced in `status`
// (state/code/reason) and retry() resolves a NEW instance and swaps it in:
// the new one is state-restored and wired before the old one is unwired and
// disposed, pending params are replayed, retries are single-flight, and
// dispose() aborts an in-flight load/retry through the AbortSignal. MIT.
import { createGate, dbToGain, paramTable, slew } from './common.js';
import { base64ToBytes, bytesToBase64, createMeter, createPortNode, dict, endsNotes, safeDisconnect } from '../util.js';

/** Longest the async state refresh waits for a plugin's own state round trip. */
const REFRESH_TIMEOUT_MS = 3000;
const MAX_PENDING_PARAMS = 512;

/**
 * Check an object against the PluginInstance contract. Only what the runtime
 * calls is required; optional members are guarded at the call sites.
 * @param {unknown} instance
 * @returns {string|null} a problem description, or null when acceptable
 */
export function checkPluginInstance(instance) {
  if (instance === null || typeof instance !== 'object') return 'Plugin did not return an instance object.';
  if (typeof instance.dispose !== 'function') return 'Plugin instance has no dispose().';
  const node = instance.node;
  if (node !== null && node !== undefined && typeof node.connect !== 'function') return 'Plugin node is not an AudioNode.';
  for (const name of ['setParam', 'getParam', 'saveState', 'refreshState', 'loadState', 'createGui', 'destroyGui', 'send', 'noteOn', 'noteOff', 'retry', 'on']) {
    if (instance[name] !== undefined && typeof instance[name] !== 'function') return `Plugin instance ${name} is not a function.`;
  }
  return null;
}

/** True for a PlaceholderInstance (or anything that says it is one). */
const isPlaceholder = instance => Boolean(instance) && (instance.placeholder === true || instance.status?.state === 'placeholder');

const messageOf = error => String(error?.message ?? error).slice(0, 200);

/** Dispose without ever throwing or leaving a rejected promise behind. */
function disposeQuietly(instance) {
  if (!instance || typeof instance.dispose !== 'function') return;
  try {
    const result = instance.dispose();
    if (result && typeof result.then === 'function') result.then(undefined, () => {});
  } catch { /* Best effort. */ }
}

/** Resolve when `promise` settles or after `ms`, whichever is first; never rejects. */
function settleWithin(promise, ms) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(resolve, ms); });
  return Promise.race([Promise.resolve(promise).then(undefined, () => {}), timeout]).finally(() => clearTimeout(timer));
}

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export function createPluginAdapter(context, device, services = {}) {
  const input = createPortNode(context, 2);
  const sidechain = createPortNode(context, 2);
  const out = createPortNode(context, 2);
  const dry = createGate(context, true);
  const wet = createGate(context, false);
  const trim = context.createGain();
  input.connect(dry.node);
  dry.node.connect(out);
  wet.node.connect(trim);
  trim.connect(out);
  const metering = createMeter(context, out);
  const aborter = typeof AbortController === 'function' ? new AbortController() : null;
  /** Resolves when dispose() runs: a plugin whose loadState() never answers must not leave retry()/whenSettled() pending forever. */
  let onDisposed = () => {};
  const disposal = new Promise(resolve => { onDisposed = resolve; });
  /** The running instance: a real plugin or a PlaceholderInstance. Swapped atomically by install(). */
  let instance = null;
  let status = Object.freeze({ state: 'empty', error: '', reason: '', code: '', warnings: Object.freeze([]), retrying: false, stateKept: false });
  let bypassed = false;
  let disposed = false;
  /** The blob last handed to or taken from a plugin; the project's original while `stateLive` is false. */
  let savedState = typeof device?.plugin?.state === 'string' ? device.plugin.state : '';
  /** False while the original blob must be kept (placeholder, refused or unrestorable state). */
  let stateLive = true;
  let stateNote = '';
  /** The text the rack holds for this plugin, as far as this adapter was told. */
  let rackState = savedState;
  /** What the running plugin reported when it and the rack last agreed (a plugin may word a state it restored differently); null when they do not. */
  let syncedState = null;
  /** The running instance's state before anything was restored into it: what a rack without a state means. */
  let initialState = '';
  /** `{live, task}` while a running plugin is being given a newer state. */
  let restoring = null;
  let retryFlag = false;
  let retrying = null;
  let refreshing = null;
  let refreshingFor = null;
  let offInstance = null;
  let guiHandle = null;
  let guiRequest = null;
  const pendingParams = new Map();
  /** Loaded but not yet adopted instances; dispose() releases them at once. */
  const candidates = new Set();
  const listeners = new Map();

  const emit = (type, detail) => {
    for (const fn of [...(listeners.get(type) ?? [])]) { try { fn(detail); } catch { /* A listener must not break audio. */ } }
  };
  const sameStatus = (a, b) => a.state === b.state && a.error === b.error && a.code === b.code && a.retrying === b.retrying
    && a.stateKept === b.stateKept && a.warnings.length === b.warnings.length && a.warnings.every((w, i) => w === b.warnings[i]);
  const setStatus = (state, error = '', code = '', warnings = []) => {
    const next = Object.freeze({
      state, error, reason: error, code,
      warnings: Object.freeze((Array.isArray(warnings) ? warnings : []).slice(0, 8).map(w => String(w).slice(0, 300))),
      retrying: retryFlag, stateKept: !stateLive && Boolean(savedState),
    });
    if (sameStatus(status, next)) return;
    status = next;
    emit('status', status);
    try { services.onStatus?.({ device: device?.id, kind: 'plugin', status: state, detail: error, code, reason: error }); } catch { /* A host callback must not break audio. */ }
  };
  /** Mirror the running instance's own status (ready / placeholder / failed) into the adapter's. */
  const syncStatus = () => {
    if (disposed || !instance) return;
    const own = instance.status ?? {};
    const warnings = Array.isArray(own.warnings) ? own.warnings : [];
    if (isPlaceholder(instance)) setStatus('placeholder', String(own.reason || 'The plugin is not running.').slice(0, 400), String(own.code || 'failed'), warnings);
    else if (own.state === 'failed') setStatus('failed', String(own.reason || 'The plugin stopped working.').slice(0, 400), String(own.code || 'failed'), warnings);
    else setStatus('ready', stateNote, stateNote ? 'bad-state' : '', warnings);
  };

  const route = () => {
    const live = Boolean(instance?.node) && !bypassed;
    wet.set(live);
    dry.set(!live);
  };
  const wire = ready => {
    const node = ready.node;
    if (!node) return;
    if ((node.numberOfInputs ?? 1) > 0) input.connect(node);
    if ((node.numberOfInputs ?? 1) > 1) sidechain.connect(node, 0, 1);
    node.connect(wet.node);
  };
  const unwire = old => {
    const node = old?.node;
    if (!node) return;
    safeDisconnect(input, node);
    safeDisconnect(sidechain, node);
    safeDisconnect(node, wet.node);
  };
  /** Take an adopted instance out of the graph and dispose it (its editor first). */
  const retire = old => {
    if (offInstance) { try { offInstance(); } catch { /* Best effort. */ } offInstance = null; }
    unwire(old);
    try { old.destroyGui?.(); } catch { /* Best effort. */ }
    disposeQuietly(old);
  };

  /** The state `target` reports right now as base64, '' when it has none to give. */
  const stateOf = target => {
    try {
      const bytes = target.saveState?.();
      return bytes instanceof Uint8Array && bytes.length ? bytesToBase64(bytes) : '';
    } catch { return ''; }
  };
  /** The adapter's own copy of the plugin's current state; never replaces the original blob unless the state is live. */
  const capture = live => {
    if (!stateLive || restoring?.live === live) return;
    savedState = stateOf(live) || savedState; // Nothing reported: keep the last good state.
  };
  /** One async state round trip at a time per instance; resolves (never rejects) within the time limit. */
  const refreshInstance = live => {
    if (typeof live.refreshState !== 'function') return Promise.resolve();
    if (refreshing && refreshingFor === live) return refreshing;
    const task = settleWithin(Promise.resolve().then(() => live.refreshState()), REFRESH_TIMEOUT_MS).finally(() => {
      if (refreshing === task) { refreshing = null; refreshingFor = null; }
    });
    refreshing = task;
    refreshingFor = live;
    return task;
  };

  /** Hand one blob to a plugin; `live` is false when the plugin does not hold it afterwards, `note` says why. */
  const give = async (target, text) => {
    const bytes = base64ToBytes(text);
    if (!bytes || !bytes.length) return { live: false, note: 'The saved plugin state could not be read; the original is kept.' };
    if (typeof target.loadState !== 'function') return { live: false, note: 'This plugin cannot restore saved state; the original is kept.' };
    try {
      // dispose() wins the race: it has already released this plugin, so a loadState() that never answers cannot hang the caller.
      if ((await Promise.race([target.loadState(bytes), disposal])) === false) return { live: false, note: 'The plugin did not accept its saved state; the original is kept.' };
    } catch (error) { return { live: false, note: messageOf(error) }; }
    return { live: true, note: '' };
  };
  /**
   * Give `target` the saved state as it is now, or `initial` (the target's own first state) when nothing is saved. `held` is the text that was given:
   * the caller repeats this until `held` is still the saved state when it looks, so a state that arrives meanwhile follows and the last one wins.
   */
  const pour = async (target, initial) => {
    const held = savedState;
    return { live: true, note: '', ...(held || initial ? await give(target, held || initial) : {}), held };
  };

  const loadOptions = () => ({ context, midi: services.midi ?? null, deviceId: device.id, ...(aborter ? { signal: aborter.signal } : {}) });
  const canLoad = () => typeof services.loadPlugin === 'function' && Boolean(device?.plugin);
  const canRetry = () => {
    if (disposed) return false;
    if (!instance) return status.state === 'failed' && canLoad();
    if (isPlaceholder(instance)) return (typeof instance.retry === 'function' && instance.retryable !== false) || canLoad();
    return instance.status?.state === 'failed' && canLoad();
  };

  /**
   * Adopt a freshly loaded instance: validate it, restore the saved state, wire it, then swap it for the previous
   * instance (unwire, destroy its editor, dispose it) in one synchronous step, replay held parameters, route.
   * @returns {Promise<{ok: boolean, problem?: string}>}
   */
  const install = async loaded => {
    const problem = checkPluginInstance(loaded);
    if (disposed || problem) {
      disposeQuietly(loaded);
      return { ok: false, problem: disposed ? '' : problem };
    }
    // A loader that hands back the instance that is already running (a memoising loader): nothing to swap, and it must not be disposed.
    if (loaded === instance) { syncStatus(); return { ok: true }; }
    candidates.add(loaded);
    const real = !isPlaceholder(loaded);
    const initial = real ? stateOf(loaded) : '';
    let state = { live: true, note: '', held: '' };
    while (real && !disposed && state.held !== savedState) state = await pour(loaded, initial);
    // dispose() releases every candidate itself, so a candidate that is no longer in the set has already been disposed.
    if (!candidates.delete(loaded)) return { ok: false };
    try { wire(loaded); } catch (error) {
      unwire(loaded);
      disposeQuietly(loaded);
      return { ok: false, problem: messageOf(error) };
    }
    const previous = instance;
    instance = loaded;
    stateLive = real && (state.live || !savedState); // Nothing saved: there is no original to keep.
    stateNote = state.note;
    initialState = initial;
    syncedState = stateLive && savedState === rackState ? stateOf(loaded) : null;
    retryFlag = false;
    if (previous) retire(previous);
    if (typeof loaded.on === 'function') {
      try { const off = loaded.on('status', () => { if (loaded === instance) syncStatus(); }); offInstance = typeof off === 'function' ? off : null; } catch { offInstance = null; }
    }
    for (const [id, value] of pendingParams) {
      try { loaded.setParam?.(id, value); } catch { /* One bad parameter must not unload the plugin. */ }
    }
    route();
    syncStatus();
    emit('instance', loaded);
    // An editor that was open on the previous instance moves to the new one (a placeholder's panel becomes the real editor).
    if (previous && guiRequest && typeof loaded.createGui === 'function') {
      const request = guiRequest;
      guiHandle = null;
      Promise.resolve().then(() => loaded.createGui(request.container, request.size)).then(handle => {
        // Stale (closed, reopened or swapped again meanwhile): tear down only THIS handle. loaded.destroyGui() would also close an editor
        // the user opened after this remount began, because an instance has one editor slot.
        if (disposed || loaded !== instance || guiRequest !== request) { try { handle?.destroy?.(); } catch { /* Best effort. */ } return; }
        guiHandle = handle ?? null;
        emit('gui', guiHandle);
      }).then(undefined, () => {});
    }
    return { ok: true };
  };

  const attach = async () => {
    if (!canLoad()) {
      setStatus('empty', device?.plugin ? 'No plugin loader is available.' : '');
      return;
    }
    setStatus('loading');
    let loaded;
    try {
      loaded = await services.loadPlugin(device.plugin, loadOptions());
    } catch (error) {
      if (!disposed) setStatus('failed', messageOf(error), typeof error?.code === 'string' ? error.code : 'failed');
      return;
    }
    const result = await install(loaded);
    if (!result.ok && !disposed && result.problem) setStatus('failed', result.problem, 'failed');
  };
  const loading = attach().catch(error => { if (!disposed) setStatus('failed', messageOf(error), 'failed'); });

  /** Replace a running plugin that will not go back to its own defaults by a fresh one. */
  const startOver = async () => {
    let fresh;
    try { fresh = await services.loadPlugin(device.plugin, loadOptions()); } catch { return false; }
    if (disposed || isPlaceholder(fresh)) { disposeQuietly(fresh); return false; } // The one that runs is better than none.
    return (await install(fresh)).ok;
  };
  const restore = async job => {
    const { live } = job;
    let state;
    do state = await pour(live, initialState); while (!disposed && live === instance && state.held !== savedState);
    if (restoring === job) restoring = null; // From here on a new state starts a new restore.
    if (disposed || live !== instance) return false;
    if (!state.live && !savedState && canLoad() && await startOver()) return true;
    if (disposed || live !== instance || restoring) return false;
    stateLive = state.live || !savedState;
    stateNote = savedState ? state.note : state.live ? '' : 'The plugin could not be put back to its initial settings.';
    syncedState = stateLive && savedState === rackState ? stateOf(live) : null;
    syncStatus();
    return state.live;
  };

  const doRetry = async () => {
    await loading;
    if (disposed) return false;
    if (!canRetry()) return status.state === 'ready';
    const previous = instance;
    // A plugin that failed at runtime still holds its last state: take it before it is replaced, so the retry restores that, not an older capture.
    if (previous && !isPlaceholder(previous)) capture(previous);
    if (!retryFlag) { retryFlag = true; setStatus(status.state, status.error, status.code, status.warnings); }
    let next;
    try {
      next = previous && isPlaceholder(previous) && typeof previous.retry === 'function' && previous.retryable !== false
        ? await previous.retry()
        : await services.loadPlugin(device.plugin, loadOptions());
    } catch (error) {
      retryFlag = false;
      if (!disposed) setStatus(status.state, messageOf(error), typeof error?.code === 'string' ? error.code : status.code || 'failed', status.warnings);
      return false;
    }
    if (disposed) { retryFlag = false; disposeQuietly(next); return false; }
    const result = await install(next);
    retryFlag = false;
    if (!result.ok) {
      if (!disposed) setStatus(status.state === 'loading' ? 'failed' : status.state, result.problem ?? status.error, 'failed', status.warnings);
      return false;
    }
    return status.state === 'ready';
  };

  return {
    inputs: Object.assign(dict(), { in: input, sidechain }),
    outputs: Object.assign(dict(), { out }),
    params: paramTable({ gain: v => slew(context, trim.gain, dbToGain(Number(v))) }),
    meter: metering.analyser,
    portOrder: { in: ['in', 'sidechain'], out: ['out'] },
    /** Resolves when the load attempt (and any retry in flight) has finished (ready, placeholder or failed). */
    whenSettled: () => Promise.all([loading, retrying]).then(() => undefined),
    /** {state:'empty'|'loading'|'ready'|'placeholder'|'failed', error, reason, code, warnings, retrying, stateKept}; a new frozen object per change. */
    get status() { return status; },
    get instance() { return instance; },
    /** True while a PlaceholderInstance (or a failed one) can be replaced by retry(). */
    get retryable() { return canRetry(); },
    /** True while the project's original state blob is being kept (saveState() returns it unchanged). */
    get stateKept() { return !stateLive && Boolean(savedState); },
    /** The state text the rack holds, as far as this adapter was told ('' for none). A rack that holds another one is ahead of the plugin. */
    get rackState() { return rackState; },
    /** The running plugin's state when it differs from the rack's, else null (also while loading or restoring, for a placeholder and for a kept original). Synchronous. */
    get unsavedState() {
      const live = instance;
      if (!live || !stateLive || isPlaceholder(live) || restoring?.live === live) return null;
      const text = stateOf(live);
      return text && text !== syncedState && text !== rackState ? text : null;
    },
    /** Kind of the editor that is mounted ('webview' | 'wam' | 'parameters' | 'placeholder' | ''). */
    get guiKind() { return typeof guiHandle?.kind === 'string' ? guiHandle.kind : ''; },
    get latencySamples() { return Number.isFinite(instance?.latencySamples) ? instance.latencySamples : 0; },
    /** Subscribe to 'status' (new status object), 'instance' (the instance that was swapped in) and 'gui' (editor re-mounted after a swap). */
    on(type, fn) {
      if (typeof type !== 'string' || typeof fn !== 'function') return () => {};
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => listeners.get(type)?.delete(fn);
    },
    off(type, fn) { listeners.get(type)?.delete(fn); },
    setBypassed(value) { bypassed = value === true; route(); },
    /**
     * Plugin-native parameter (ids from instance.params); the latest value per id is held until the plugin is ready
     * and replayed after a swap. With `time` (context seconds) the call is timestamped: instance.setParam(id, value, time).
     * @returns {boolean} true when a running plugin took it
     */
    setParam(id, value, time) {
      if (typeof id !== 'string' || id.length > 64 || id === '__proto__' || typeof value !== 'number' || !Number.isFinite(value)) return false;
      if (pendingParams.size < MAX_PENDING_PARAMS || pendingParams.has(id)) pendingParams.set(id, value);
      const live = instance;
      if (!live || typeof live.setParam !== 'function') return false;
      try {
        if (typeof time === 'number' && Number.isFinite(time)) return live.setParam(id, value, Math.max(0, time)) !== false;
        return live.setParam(id, value) !== false;
      } catch { return false; /* Ignore a faulty plugin parameter. */ }
    },
    get midiAhead() { return instance?.midiAhead === true; },
    /** Deliver a timestamped MIDI message ({t,status,d1,d2}) to the plugin. While bypassed it still gets releases: a note it holds would come back otherwise. */
    midi(message) {
      if (!instance || !message || (bypassed && !endsNotes(message))) return;
      const bytes = [message.status, message.d1, message.d2];
      try {
        if (typeof instance.send === 'function') instance.send(bytes, message.t);
        else if ((message.status & 0xf0) === 0x90 && message.d2 > 0 && typeof instance.noteOn === 'function') instance.noteOn(bytes, message.t);
        else if (((message.status & 0xf0) === 0x80 || (message.status & 0xf0) === 0x90) && typeof instance.noteOff === 'function') instance.noteOff(bytes, message.t);
      } catch { /* A faulty plugin must not break the scheduler. */ }
    },
    /**
     * Mount the plugin's editor in `container` and resolve its handle ({kind, size, destroy()}) whatever the kind:
     * 'webview', 'wam', 'parameters' (the automatic panel of a plugin without a GUI) or a placeholder's recovery panel.
     * Waits for a load in progress; null when there is no plugin or it has no editor. Closing it never changes audio routing.
     */
    async createGui(container, size) {
      if (disposed || container === null || typeof container !== 'object') return null;
      const request = { container, size };
      guiRequest = request;
      await loading;
      const live = instance;
      if (disposed || guiRequest !== request || !live || typeof live.createGui !== 'function') return null;
      let handle;
      try { handle = await live.createGui(container, size); } catch (error) {
        if (guiRequest === request) guiRequest = null;
        throw error;
      }
      if (disposed || live !== instance || guiRequest !== request) {
        // Destroy only this request's handle: a broad instance.destroyGui()
        // could close the editor the user opened after cancelling this one.
        try { handle?.destroy?.(); } catch { /* Best effort. */ }
        return null;
      }
      guiHandle = handle ?? null;
      if (!guiHandle && guiRequest === request) guiRequest = null;
      return handle ?? null;
    },
    destroyGui() {
      guiRequest = null;
      const handle = guiHandle;
      guiHandle = null;
      try {
        if (typeof instance?.destroyGui === 'function') instance.destroyGui();
        else handle?.destroy?.();
      } catch { /* Best effort. */ }
    },
    /** Current state as base64; the original blob while the plugin is not running or its state is not live. Synchronous. */
    saveState() {
      const live = instance;
      if (live && stateLive && !isPlaceholder(live)) {
        capture(live);
        // Best effort, off the audio thread: make the NEXT call current.
        if (typeof live.refreshState === 'function') {
          refreshInstance(live).then(() => { if (!disposed && live === instance) capture(live); });
        }
      }
      return savedState;
    },
    /** Make the cached state current (awaits instance.refreshState(), time limited), then resolve it as base64. Call before saving the project. */
    async refreshState() {
      const live = instance;
      if (live && stateLive && !isPlaceholder(live)) {
        await refreshInstance(live);
        if (!disposed && live === instance) capture(live);
      }
      return savedState;
    },
    /**
     * The rack now holds `text` ('' for no state). Text that came from this adapter is only noted; any other is given to the running plugin,
     * or kept for the plugin that is still loading and for a placeholder's retry. Held parameters are dropped: they are older than this state.
     * @param {string} text base64
     * @returns {Promise<boolean>} true when nothing of the previous state is left; never rejects
     */
    restoreState(text) {
      const live = instance;
      const running = Boolean(live) && !isPlaceholder(live);
      rackState = typeof text === 'string' ? text : '';
      if (disposed) return Promise.resolve(false);
      if (rackState === savedState && (!live || restoring?.live !== live)) {
        if (running && stateLive) syncedState = rackState;
        return Promise.resolve(true);
      }
      savedState = rackState;
      pendingParams.clear();
      if (!running) { if (live) syncStatus(); return Promise.resolve(true); }
      if (restoring?.live !== live) {
        const job = { live, task: null };
        restoring = job;
        job.task = restore(job);
      }
      return restoring?.task ?? Promise.resolve(true);
    },
    /**
     * Let the running plugin's own state replace a kept original blob (the user chose to keep what the plugin holds now).
     * @returns {Promise<string>} the blob that saveState() returns afterwards
     */
    async adoptLiveState() {
      const live = instance;
      if (disposed || !live || isPlaceholder(live)) return savedState;
      await refreshInstance(live);
      if (disposed || live !== instance) return savedState;
      stateLive = true;
      stateNote = '';
      syncedState = null;
      capture(live);
      syncStatus();
      return savedState;
    },
    /**
     * Replace a placeholder (or a failed plugin) by a freshly loaded instance: single-flight (a call while one is running
     * joins it), atomic swap, state and held parameters re-applied, the old instance disposed, cancelled by dispose().
     * @returns {Promise<boolean>} true when a running plugin is in place afterwards
     */
    retry() {
      if (disposed) return Promise.resolve(false);
      if (!retrying) {
        // Visible at once (a faceplate can show "retrying" before the first await); doRetry/finally always clear it.
        if (canRetry() && !retryFlag) { retryFlag = true; setStatus(status.state, status.error, status.code, status.warnings); }
        const task = doRetry().then(undefined, () => false).finally(() => {
          if (retrying === task) retrying = null;
          if (retryFlag && !disposed) { retryFlag = false; setStatus(status.state, status.error, status.code, status.warnings); }
        });
        retrying = task;
      }
      return retrying;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      onDisposed();
      try { aborter?.abort(); } catch { /* Best effort. */ }
      for (const pending of candidates) disposeQuietly(pending);
      candidates.clear();
      guiRequest = null;
      guiHandle = null;
      if (instance) {
        const old = instance;
        instance = null;
        retire(old);
      }
      listeners.clear();
      for (const node of [input, sidechain, out, dry.node, wet.node, trim]) safeDisconnect(node);
      safeDisconnect(out, metering.analyser);
    },
  };
}
