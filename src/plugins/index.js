// Plugin host entry: loadPlugin(descriptor, options) -> Promise<PluginInstance> for WebCLAP ('wclap') and WAM 2 ('wam') plugins, plus the bundled
// catalogue (listPlugins / getPluginInfo). See host-contract.md for the full contract. MIT.
//
//   import { loadPlugin, createPluginLoader, listPlugins } from './plugins/index.js';
//   const runtime = new RackRuntime({ context, services: { loadPlugin: createPluginLoader({ confirm }) } });
//
// Failure model: loadPlugin resolves with a PlaceholderInstance (pass-through effect / silent instrument, original saved state kept, status says
// why, retry() available) for every failure except a caller abort (AbortError). Nothing here throws into the audio thread.
import { LIMITS, PluginError, asPluginError } from './limits.js';
import { deadline, fetchBytes, fetchVerified, raceAbort, sha256Hex } from './hash.js';
import { PlaceholderInstance, decodeBase64, encodeBase64 } from './placeholder.js';
import { PluginRegistry, getRegistry, validateRegistry, resolveAssetUrl } from './registry.js';
import { checkUserUrl, decideTrust, enforceTrust, wamWarning } from './trust.js';
import { getHostStats, normalizeMidi } from './instance.js';
import { buildParameterPanel, mountParameterPanel } from './panel.js';
import { cachedModule, createWclapInstance, prepareModule, clearModuleCache } from './wclap/wclap-host.js';
import { createWamInstance, clearWamCaches } from './wam/wam-host.js';
import { inspectWclap } from './wclap/wclap-node.mjs';

export { LIMITS, PluginError, PlaceholderInstance, PluginRegistry, getRegistry, validateRegistry, resolveAssetUrl, decideTrust, enforceTrust, wamWarning, getHostStats, normalizeMidi,
  buildParameterPanel, mountParameterPanel, decodeBase64, encodeBase64, sha256Hex };

const ADAPTERS = new Set(['wclap', 'wam']);

/** Bundled catalogue entries (dev-only entries are excluded unless asked for). @param {{adapter?: string, kind?: string, includeDevOnly?: boolean, includeUnsupported?: boolean}} [filter] */
export async function listPlugins(filter = {}) {
  const registry = await getRegistry();
  return registry.list(filter).map(entry => ({ ...entry, assetUrl: registry.assetUrl(entry) }));
}

/** One catalogue entry (with its resolved `assetUrl`) or null. @param {string} id */
export async function getPluginInfo(id) {
  const registry = await getRegistry();
  const entry = registry.get(id);
  return entry ? { ...entry, assetUrl: registry.assetUrl(entry) } : null;
}

/** Drop every compiled module and imported SDK (tests, memory pressure). Running instances are unaffected. */
export function clearPluginCaches() { clearModuleCache(); clearWamCaches(); }

function checkDescriptor(descriptor) {
  if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) throw new PluginError('bad-descriptor', 'The plugin descriptor must be an object.');
  if (!ADAPTERS.has(descriptor.adapter)) throw new PluginError('bad-descriptor', `Unknown plugin format "${String(descriptor.adapter).slice(0, 20)}" (expected wclap or wam).`);
  const hasSource = descriptor.url !== undefined || descriptor.file !== undefined;
  if (!hasSource && (typeof descriptor.pluginId !== 'string' || descriptor.pluginId.length < 1 || descriptor.pluginId.length > 128)) throw new PluginError('bad-descriptor', 'The plugin descriptor has no pluginId.');
  if (descriptor.url !== undefined && (typeof descriptor.url !== 'string' || descriptor.url.length > 2048)) throw new PluginError('bad-descriptor', 'The plugin url is invalid.');
  if (descriptor.file !== undefined && !(descriptor.file && descriptor.file.bytes instanceof Uint8Array)) throw new PluginError('bad-descriptor', 'The plugin file must be { name, bytes: Uint8Array }.');
  if (descriptor.state !== undefined && typeof descriptor.state !== 'string') throw new PluginError('bad-descriptor', 'The plugin state must be a base64 string.');
}

/**
 * Load a plugin. Resolves with a PluginInstance (see host-contract.md) or a PlaceholderInstance; rejects only with an AbortError when `signal` aborts.
 * @param {{adapter: 'wclap'|'wam', pluginId?: string, version?: string, assetSha256?: string, state?: string, url?: string, file?: {name?: string, bytes: Uint8Array}, kind?: string}} descriptor
 *   a rack device `plugin` object; `url`/`file` mark a user-supplied plugin (not representable in rack state v1)
 * @param {object} [options]
 * @param {BaseAudioContext} options.context the rack's AudioContext (or an OfflineAudioContext)
 * @param {object} [options.midi] ignored (accepted so the rack can pass its MIDI service)
 * @param {string} [options.deviceId] ignored apart from diagnostics
 * @param {AbortSignal} [options.signal] abort a load in progress (rejects with AbortError and releases everything created so far)
 * @param {(warning: string, details: object) => boolean|Promise<boolean>} [options.confirm] must resolve true before a user-supplied WAM runs
 * @param {number} [options.timeoutMs] load deadline (default 20 s) -> placeholder with code 'timeout'
 * @param {PluginRegistry} [options.registry] alternate catalogue (tests)
 * @param {typeof fetch} [options.fetch] fetch implementation (tests)
 * @param {(url: string) => Promise<object>} [options.importer] dynamic import hook (tests)
 * @param {boolean} [options.allowDevOnly] also load registry entries marked dev-only
 * @param {{maxFrames?: number, chunkFrames?: number}} [options.hostOptions] WCLAP block-size test hooks
 * @returns {Promise<object>} PluginInstance | PlaceholderInstance
 */
export async function loadPlugin(descriptor, options = {}) {
  const { context = null, signal, confirm, timeoutMs = LIMITS.loadTimeoutMs } = options ?? {};
  let entry = null;
  const placeholder = error => new PlaceholderInstance({ descriptor: descriptor && typeof descriptor === 'object' ? descriptor : {}, entry, context, error, retry: () => loadPlugin(descriptor, options) });
  let guard = null;
  try {
    if (signal?.aborted) throw new PluginError('aborted', 'load aborted');
    checkDescriptor(descriptor);
    if (!context || typeof context.createGain !== 'function') throw new PluginError('unavailable', 'No AudioContext was provided.');
    guard = deadline(signal, timeoutMs);
    const registry = options.registry ?? await raceAbort(getRegistry(), guard.signal);
    const origin = descriptor.file ? 'user-file' : descriptor.url ? 'user-url' : 'bundled';
    if (origin === 'bundled') {
      // A plugin the user brought (URL or file) is saved as `url:<name>` / `file:<name>`; the project keeps neither the address nor the bytes,
      // so after a reload it cannot be found in the catalogue. Say that, instead of calling it "not part of this build".
      if (/^(url|file):/.test(String(descriptor.pluginId))) throw new PluginError('user-plugin', `"${String(descriptor.pluginId).slice(0, 80)}" came from your own ${descriptor.pluginId.startsWith('url:') ? 'URL' : 'file'}, which the project does not keep. Load it again with the ${descriptor.pluginId.startsWith('url:') ? 'URL' : 'File'} key to use it; its saved settings are kept.`);
      entry = registry.get(descriptor.pluginId);
      if (!entry) throw new PluginError('not-found', `The plugin "${String(descriptor.pluginId).slice(0, 80)}" is not part of this build's plugin catalogue.`);
      if (entry.adapter !== descriptor.adapter) throw new PluginError('bad-descriptor', `The plugin "${entry.id}" is a ${entry.adapter} plugin, not ${descriptor.adapter}.`);
      if (entry.status === 'unsupported' || (entry.status === 'dev-only' && !options.allowDevOnly)) throw new PluginError('unsupported', entry.reason ?? 'This plugin is not enabled in this build.');
      if (typeof descriptor.assetSha256 === 'string' && descriptor.assetSha256 !== '' && descriptor.assetSha256 !== entry.sha256) throw new PluginError('hash-mismatch', `This project was saved with a different build of ${entry.name} (asset ${descriptor.assetSha256.slice(0, 12)}..., bundled ${entry.sha256.slice(0, 12)}...). The bundled build was not substituted.`);
      if (entry.needsIsolation && !globalThis.crossOriginIsolated) throw new PluginError('needs-isolation', `${entry.name} needs cross-origin isolation, which this page does not have.`);
    }
    const instance = descriptor.adapter === 'wam'
      ? await loadWam({ descriptor, entry, origin, registry, context, options, signal: guard.signal, confirm })
      : await loadWclap({ descriptor, entry, origin, registry, context, options, signal: guard.signal, timeoutMs });
    if (signal?.aborted) { instance.dispose(); throw new PluginError('aborted', 'load aborted'); }
    return instance;
  } catch (error) {
    const err = asPluginError(error);
    // a timeout from our own deadline is a placeholder; an abort the caller asked for is an AbortError
    if (err.code === 'aborted' || (signal?.aborted && !(err.code === 'timeout'))) throw err.code === 'aborted' ? err : new PluginError('aborted', 'load aborted', { cause: err });
    return placeholder(err);
  } finally { guard?.cleanup(); }
}

/** Bind defaults (confirm, registry, ...) once; the result has the `services.loadPlugin(descriptor, {context, midi, deviceId})` shape the rack runtime calls. */
export function createPluginLoader(defaults = {}) {
  return (descriptor, options = {}) => loadPlugin(descriptor, { ...defaults, ...options });
}

async function loadWclap({ descriptor, entry, origin, registry, context, options, signal, timeoutMs }) {
  const fetchImpl = options.fetch;
  let prepared, pluginId, kind, info = entry;
  if (origin === 'bundled') {
    prepared = cachedModule(entry.sha256);
    if (!prepared) {
      const bytes = await fetchVerified(registry.assetUrl(entry), entry.sha256, { maxBytes: LIMITS.maxDownloadBytes, fetch: fetchImpl, signal });
      prepared = prepareModule(bytes, entry.sha256, { bundle: entry.url.endsWith('.tar.gz'), signal });
    }
    prepared = await raceAbort(prepared, signal);
    pluginId = entry.id; kind = entry.kind;
  } else {
    await enforceTrust({ adapter: 'wclap', origin }, undefined); // WCLAP: allowed without confirmation (sandboxed wasm, caps below)
    let bytes;
    if (origin === 'user-file') bytes = descriptor.file.bytes;
    else bytes = await fetchBytes(checkUserUrl(descriptor.url).href, { maxBytes: LIMITS.maxDownloadBytes, fetch: fetchImpl, signal });
    if (bytes.length < 8 || bytes.length > LIMITS.maxDownloadBytes) throw new PluginError('too-large', `The plugin file must be 8..${LIMITS.maxDownloadBytes} bytes.`);
    const isGzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
    const isWasm = bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d;
    if (!isGzip && !isWasm) throw new PluginError('bad-module', 'The file is neither a .wasm module nor a .wclap.tar.gz bundle.');
    const digest = await sha256Hex(bytes);
    prepared = await raceAbort(prepareModule(bytes, digest, { bundle: isGzip, signal }), signal);
    // Run the plugin's init code in a throwaway Worker first: a module that never returns is killed there, not in the page or the audio thread.
    const inspected = await raceAbort(inspectWclap(null, { module: prepared.module, info: prepared.info, timeoutMs: LIMITS.inspectTimeoutMs }), signal);
    const wanted = descriptor.pluginId ? inspected.plugins.find(p => p.descriptor.id === descriptor.pluginId) : inspected.plugins.length === 1 ? inspected.plugins[0] : null;
    if (!wanted) throw new PluginError('not-found', descriptor.pluginId ? `The module has no plugin "${String(descriptor.pluginId).slice(0, 80)}".` : `The module contains ${inspected.plugins.length} plugins; the descriptor must name one (pluginId).`);
    pluginId = wanted.descriptor.id;
    const isInstrument = wanted.descriptor.features.includes('instrument') || (wanted.audio.inputs.length === 0 && wanted.audio.outputs.length > 0);
    kind = descriptor.kind === 'instrument' || descriptor.kind === 'effect' ? descriptor.kind : isInstrument ? 'instrument' : 'effect';
    if (wanted.audio.outputs.length === 0) throw new PluginError('unsupported', 'This plugin has no audio output (a note-only plugin), which the rack cannot route.');
    info = { name: wanted.descriptor.name, vendor: wanted.descriptor.vendor, version: wanted.descriptor.version };
  }
  const instance = await createWclapInstance({ context, prepared, pluginId, kind, entry: info ?? {}, signal, timeoutMs, hostOptions: options.hostOptions });
  if (entry) {
    const want = entry.ports, got = instance.channels;
    if ((entry.kind === 'effect' && got.in !== want.audioIn) || got.out !== want.audioOut) instance.addWarning(`The registry lists ${want.audioIn} in / ${want.audioOut} out channels but the plugin reports ${got.in} / ${got.out}.`);
  }
  return instance;
}

async function loadWam({ descriptor, entry, origin, registry, context, options, signal, confirm }) {
  const source = origin === 'bundled' ? { origin } : origin === 'user-url' ? { origin, url: descriptor.url } : { origin, file: descriptor.file };
  const hint = { kind: descriptor.kind === 'instrument' ? 'instrument' : 'effect' };
  return createWamInstance({ context, entry, registry, source, confirm, signal, fetch: options.fetch, importer: options.importer, hint });
}
