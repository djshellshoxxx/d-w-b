// Plugin state persistence for the rack page. A plugin's own state is asynchronous (a worklet round trip), but the
// rack state is written out synchronously, so the page has to make the stored blobs current BEFORE it saves, exports or
// flushes the rack:
//   * `persist()` (async): every plugin adapter awaits its instance's `refreshState()` (time limited, never rejects),
//     then the PluginController stores the blobs (`persistAll`, which refreshes the instances itself and skips a device
//     whose editor is open), then whatever is left (an open editor) is stored from the freshly refreshed adapter caches;
//   * `persistSync()`: no awaiting, for `visibilitychange` and `pagehide`/`beforeunload` time. It stores the adapters'
//     cached blobs (`runtime.snapshotPluginStates()`); the cache is never older than the last `persist()` or the last
//     `saveState()` call, so a periodic `persist()` bounds how stale a page that is closed abruptly can be.
// Every store is a `setPlugin` command with `silent: true`: it is saved but it is not an undo step and does not change
// the undo domain. The module takes everything it touches as callbacks, so node tests drive it with fakes. MIT licence.
import { RACK_LIMITS } from '../core/device-kinds.js';

/** How often the page refreshes plugin blobs while it runs (ms): the bound on what an abrupt close can lose. */
export const PERSIST_INTERVAL_MS = 10000;

/**
 * @param {object} deps
 * @param {()=>object|null} deps.getRuntime the RackRuntime (null before audio started or when this page is a viewer)
 * @param {()=>object|null} deps.getPlugins the PluginController (null when plug-in hosting is unavailable)
 * @param {()=>object|null} deps.getState the stored rack state
 * @param {(command:object, meta:object)=>any} deps.dispatch run a rack command (the page's own dispatcher)
 * @param {()=>boolean} deps.canWrite true while this page owns the session and may change the rack
 * @param {(refusal:{id:string, code:'too-large'|'over-cap', message:string})=>void} [deps.notify] told when a blob cannot be stored
 *   (over the per-plugin cap, or the rack as a whole would exceed its size limit), so the page can say so instead of losing it silently
 * @returns {{persist:()=>Promise<number>, persistSync:()=>number}} both resolve to how many stored blobs changed
 */
export function createPluginPersistence({ getRuntime, getPlugins, getState, dispatch, canWrite, notify = () => {} }) {
  let running = null;

  const pluginDevices = () => (getState()?.devices ?? []).filter(device => device?.plugin);

  const refuse = (device, code) => {
    const name = String(device.name ?? device.id).slice(0, 40);
    const message = code === 'over-cap'
      ? `${name}: the plug-in state is over ${Math.floor(RACK_LIMITS.maxPluginState / 1024)} KB and cannot be stored in the rack. It stays in memory until the page closes; export the plug-in's own preset.`
      : `${name}: the rack file would pass its ${Math.floor(RACK_LIMITS.maxBytes / 1024)} KiB limit with this plug-in state, so it was not stored. It stays in memory until the page closes.`;
    try { notify({ id: device.id, code, message }); } catch { /* a notifier must not break saving */ }
  };

  /** Store the adapters' cached blobs that differ from the stored ones. No awaiting. */
  const storeCached = () => {
    const runtime = getRuntime();
    if (!runtime || !canWrite()) return 0;
    let blobs;
    try { blobs = runtime.snapshotPluginStates(); } catch { return 0; }
    let changed = 0;
    for (const device of pluginDevices()) {
      const text = blobs?.[device.id];
      if (typeof text !== 'string' || text === '' || text === device.plugin.state) continue;
      if (text.length > RACK_LIMITS.maxPluginState) { refuse(device, 'over-cap'); continue; }
      try {
        dispatch({ type: 'setPlugin', id: device.id, plugin: { ...device.plugin, state: text } },
          { label: 'Store plugin state', coalesce: `plugin-state:${device.id}`, silent: true });
        changed++;
      } catch (error) {
        // Read-only page, or the rack changed under us: the next pass tries again. A rack that would be over its size limit
        // never fits, so that one is reported.
        if (error?.code === 'too-large') refuse(device, 'too-large');
      }
    }
    return changed;
  };

  const run = async () => {
    const runtime = getRuntime();
    if (!runtime || !canWrite()) return 0;
    // 1. Every plugin adapter makes its cached blob current (time limited, never rejects on a broken plugin).
    await Promise.allSettled(pluginDevices().map(async device => runtime.getAdapter?.(device.id)?.refreshState?.()));
    if (!canWrite()) return 0;
    // 2. The controller stores what it may (it refreshes each instance itself and leaves open editors alone).
    let changed = 0;
    const plugins = getPlugins();
    if (plugins) { try { changed += Number(await plugins.persistAll()) || 0; } catch { /* stored from the cache below */ } }
    // 3. Anything still different (a device whose editor is open) comes from the freshly refreshed caches.
    return changed + storeCached();
  };

  // One pass at a time. A caller that arrives while a pass is already waiting on the plugins must not share it: the plugin
  // may have changed after that pass asked for its state, so the caller gets one follow-up pass (shared by every caller that
  // arrives meanwhile). Callers in the same synchronous turn as the start share it, nothing can have changed in between.
  let joinable = false;
  let queued = null;
  const start = () => {
    const pass = run().catch(() => 0).finally(() => { if (running === pass) running = null; });
    running = pass;
    joinable = true;
    queueMicrotask(() => { joinable = false; });
    return pass;
  };

  return {
    /** Make every plugin blob current and store it in the rack state. Resolves to how many stored blobs changed. */
    persist() {
      if (!running) return start();
      if (joinable) return running;
      if (!queued) queued = running.then(() => { queued = null; return running ?? start(); });
      return queued;
    },
    /** Store the cached blobs now, without waiting for the plugins. */
    persistSync: storeCached
  };
}
