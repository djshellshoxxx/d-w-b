// Export host: the page-side job runner behind the Export unit's RENDER and CANCEL keys. It renders the RACK, that is the
// project played through the rack's cables, effect units, patchbay and plug-in hosts into a PCM16 WAV (the pure render lives in
// audio/offline.js; this module only gathers the inputs from the page, tracks the job, and hands the file to the browser).
// The Studio dialog's "Export WAV" and the standalone Export page keep rendering the project alone (one engine, no rack).
//
// One job at a time. `render()` resolves when the file is handed over (or the job failed or was cancelled; it never throws for
// those). `cancel()` is immediate for the user: the state goes to 'cancelled' at once while the render drains in the background
// (a WebAudio OfflineAudioContext cannot be aborted, it is silenced and runs out), and a new render waits for that drain.
// Every input is a dependency, so the whole module is node-testable with a fake renderer. MIT licence.

/** Largest filename stem kept from the project name. */
const STEM_MAX = 60;
/** Format label shown on the Export unit's display (24 columns: "FORMAT " + label). */
export const FORMAT_LABEL = 'WAV 16-BIT STEREO';
const STATES = Object.freeze(['idle', 'rendering', 'done', 'error', 'cancelled']);

/** `<project name>-rack-mix.wav`, safe for every file system. */
export function exportFilename(name) {
  const stem = String(name ?? '').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, STEM_MAX);
  return `${stem || 'daewaeb'}-rack-mix.wav`;
}

/** The live context's rate when the offline renderer accepts it, else undefined (the renderer's default). */
const usableRate = rate => (Number.isFinite(rate) && rate >= 8000 && rate <= 96000 ? rate : undefined);
const message = error => String(error?.message ?? error ?? 'unknown error').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 300);
const isAbort = error => error?.name === 'AbortError';

/**
 * @param {object} deps
 * @param {() => object} deps.getState the rack state to render (the committed rack, not an undo preview)
 * @param {() => ({project:object, mediaBytes?:ArrayBuffer|null, name?:string})} deps.getSource the project (and attached mix) to play; throws when it cannot be had
 * @param {() => (string|null)} [deps.blocked] a reason this page cannot export (a viewer, no project), else null
 * @param {() => Promise<unknown>} [deps.persist] refresh plug-in state blobs before the rack is read (the render uses the saved descriptors)
 * @param {(message:string, severity?:string, code?:string) => void} [deps.notice] user-visible message line (`code` names a tray entry that stays until dismissed or cleared)
 * @param {(code:string) => void} [deps.clearNotices] removes the tray entries of a code (the warnings of the previous export)
 * @param {() => void} [deps.changed] called whenever `info` changes (the page repaints the Export unit)
 * @param {(blob:Blob, filename:string) => void} deps.download hands the file to the browser
 * @param {() => Promise<object>} [deps.loadRenderer] module with the offline renderer (default: audio/offline.js, imported on demand)
 * @param {() => Promise<{createPluginLoader:Function, getPluginInfo:Function}>} [deps.loadPlugins] the plug-in catalogue and loader (default: plugins/index.js)
 * @param {(bytes:ArrayBuffer) => ({length:number, sampleRate:number, getChannelData:Function})} [deps.decodeMedia] attached mix bytes to mixed PCM (default: core media modules)
 * @param {() => (number|undefined)} [deps.sampleRate] sample rate to render at (the live context's, so file and speakers agree); default 44100
 * @param {Function} [deps.getKind] device descriptor lookup for `scope()` (default: core/device-kinds.js `getKind`)
 * @param {Function} [deps.createContext] OfflineAudioContext factory `(channels, frames, rate)`
 */
export function createExportHost(deps) {
  const { getState, getSource, download } = deps;
  if (typeof getState !== 'function' || typeof getSource !== 'function' || typeof download !== 'function') throw new TypeError('createExportHost needs getState, getSource and download.');
  const notice = deps.notice ?? (() => {});
  /** Warnings of one export keep their own tray code so they stay readable (a shared notice slot would show only the last one). */
  const WARNING_CODE = 'export-warning';
  const changed = () => { try { deps.changed?.(); } catch { /* A repaint hook must not break a render. */ } };
  const loadRenderer = deps.loadRenderer ?? (() => import('../audio/offline.js'));
  const loadPlugins = deps.loadPlugins ?? (() => import('../../plugins/index.js'));

  const info = { state: 'idle', progress: 0, filename: '', bytes: 0, format: FORMAT_LABEL, warnings: [], error: null, report: null };
  let job = null; // { controller, done: Promise }
  let disposed = false;
  let runs = 0;

  const set = patch => { Object.assign(info, patch); changed(); };
  const snapshot = () => ({
    state: info.state, progress: info.progress, filename: info.filename, bytes: info.bytes, format: info.format,
    warnings: info.warnings.map(w => ({ ...w })), error: info.error, report: info.report ? { ...info.report } : null, busy: Boolean(job)
  });

  async function deps_decodeMedia(bytes) {
    if (deps.decodeMedia) return deps.decodeMedia(bytes);
    const [{ decodeMediaMix }, { mixPcmTracks }] = await Promise.all([import('../../core/media-mix.js'), import('../../core/media.js')]);
    const decoded = decodeMediaMix(bytes);
    return mixPcmTracks(decoded.tracks, decoded.masterGain);
  }

  /** Which plug-ins can render offline, from the catalogue; null when the catalogue is unreachable (the render then reports each plug-in as unknown). */
  async function catalogue() {
    try {
      const plugins = await loadPlugins();
      const loader = plugins.createPluginLoader({ confirm: async () => false }); // no trust prompt during an export: an unconfirmed plug-in is a reported placeholder
      return { loadPlugin: loader, pluginInfo: id => plugins.getPluginInfo(id) };
    } catch {
      return { loadPlugin: undefined, pluginInfo: undefined };
    }
  }

  async function run(controller) {
    const blocked = deps.blocked?.() ?? null;
    if (blocked) throw Object.assign(new Error(blocked), { code: 'blocked' });
    await deps.persist?.();
    if (controller.signal.aborted) return null;
    const renderer = await loadRenderer();
    const source = getSource();
    const state = getState();
    const media = source.mediaBytes ? await deps_decodeMedia(source.mediaBytes) : null;
    const { loadPlugin, pluginInfo } = await catalogue();
    if (controller.signal.aborted) return null;
    const result = await renderer.renderRackWav({
      state, project: source.project, media, loadPlugin, pluginInfo, signal: controller.signal,
      sampleRate: usableRate(deps.sampleRate?.()), createContext: deps.createContext,
      onProgress: p => { if (!controller.signal.aborted && info.state === 'rendering') set({ progress: Math.max(0, Math.min(1, p)) }); }
    });
    return { result, name: source.name ?? source.project?.name };
  }

  return {
    /** Snapshot of the job: `{state, progress, filename, bytes, format, warnings, error, report, busy}`. */
    get info() { return snapshot(); },

    /** True while a job is running or draining after a cancel. */
    get busy() { return Boolean(job); },

    /**
     * What the file will hold and leave out for the rack as it is now (see `describeRackExport`), plus plug-in verdicts from the
     * catalogue. Never starts a render. Resolves to null when the renderer cannot be loaded.
     * @returns {Promise<object|null>}
     */
    async scope() {
      try {
        const renderer = await loadRenderer();
        const { pluginInfo } = await catalogue();
        const state = getState();
        const catalog = new Map();
        for (const device of state.devices ?? []) {
          const id = device?.plugin?.pluginId;
          if (id && !catalog.has(id)) { try { catalog.set(id, (await pluginInfo?.(id)) ?? null); } catch { catalog.set(id, null); } }
        }
        let hasMedia = false;
        try { hasMedia = Boolean(getSource().mediaBytes); } catch { hasMedia = false; }
        return renderer.describeRackExport(state, { getKind: deps.getKind ?? (await import('../core/device-kinds.js')).getKind, pluginInfo: id => catalog.get(id) ?? null, hasMedia });
      } catch {
        return null;
      }
    },

    /**
     * Render the rack now and download the WAV. Resolves `{ok, state, filename?, bytes?, warnings?, error?}`; it never rejects for
     * a failed, blocked or cancelled job (those are states of the Export unit and a message in the tray).
     */
    async render() {
      if (disposed) return { ok: false, state: info.state, error: 'disposed' };
      if (job && info.state === 'rendering') { notice('An export is already running.', 'info'); return { ok: false, state: 'rendering', error: 'busy' }; }
      if (job) await job.done.catch(() => {}); // a cancelled render is still draining: wait, never run two contexts
      if (disposed) return { ok: false, state: info.state, error: 'disposed' };
      const controller = new AbortController();
      const id = ++runs;
      try { deps.clearNotices?.(WARNING_CODE); } catch { /* A tray hook must not stop an export. */ }
      set({ state: 'rendering', progress: 0, filename: '', bytes: 0, warnings: [], error: null, report: null });
      let outcome;
      const done = (async () => {
        try {
          const finished = await run(controller);
          if (!finished || controller.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          const { result, name } = finished;
          const filename = exportFilename(name);
          if (id === runs && !controller.signal.aborted) {
            download(result.blob, filename);
            const warnings = (result.report.warnings ?? []).map(({ code, message: text, device }) => ({ code, message: text, ...(device ? { device } : {}) }));
            set({
              state: 'done', progress: 1, filename, bytes: result.blob.size, warnings, report: {
                sampleRate: result.sampleRate, seconds: result.seconds, peak: result.peak, rms: result.rms, frames: result.frames,
                clippedSamples: result.report.clippedSamples, plugins: result.report.plugins, tailSeconds: result.report.tail?.seconds ?? 0
              }
            });
            notice(`Rack mix exported: ${filename} (${result.seconds.toFixed(1)} s, ${(result.blob.size / 1048576).toFixed(1)} MB).`, 'info');
            for (const warning of warnings) notice(warning.message, 'warning', WARNING_CODE);
            outcome = { ok: true, state: 'done', filename, bytes: result.blob.size, warnings };
          }
        } catch (error) {
          if (isAbort(error) || controller.signal.aborted) {
            if (id === runs && info.state !== 'cancelled') set({ state: 'cancelled' });
            outcome = { ok: false, state: 'cancelled' };
          } else {
            const text = error?.code === 'blocked' ? message(error) : `The rack export failed: ${message(error)}`;
            if (id === runs) set({ state: 'error', error: text });
            notice(text, error?.code === 'blocked' ? 'warning' : 'error');
            outcome = { ok: false, state: 'error', error: text };
          }
        }
      })();
      job = { controller, done };
      try { await done; } finally { if (job?.controller === controller) job = null; changed(); }
      return outcome ?? { ok: false, state: info.state };
    },

    /**
     * Stop the running render. The Export unit shows CANCELLED at once; the render drains in the background.
     * @returns {boolean} true when a render was running
     */
    cancel() {
      if (!job || info.state !== 'rendering') { notice('There is no export to cancel.', 'info'); return false; }
      job.controller.abort();
      set({ state: 'cancelled', progress: info.progress });
      notice('Export cancelled.', 'info');
      return true;
    },

    /** Page is going away: cancel the job silently and refuse new ones. */
    dispose() {
      disposed = true;
      job?.controller.abort();
    },

    /** The states the Export unit can show. */
    states: STATES
  };
}
