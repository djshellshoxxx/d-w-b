// Bundled plugin catalogue: strict validation of registry.json, lookup, and prefix-safe URL resolution (relative to this module, so the
// site works at / and under /d-w-b/). Hostile or malformed registry data is rejected with PluginError('bad-descriptor'), never partially
// accepted. Works in Node (file: URLs) and browsers (fetch). No dependencies. MIT.
import { LIMITS, PluginError } from './limits.js';

export const ADAPTERS = Object.freeze(['wclap', 'wam']);
export const KINDS = Object.freeze(['instrument', 'effect']);
export const STATUSES = Object.freeze(['ok', 'unsupported', 'dev-only']);
export const LICENSE_EVIDENCE = Object.freeze(['file', 'package-metadata', 'unverified']);

const ID = /^[A-Za-z0-9._:/@+-]{1,128}$/;
const VERSION = /^[A-Za-z0-9._+-]{1,32}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const REL_PATH = /^(?!.*(?:^|\/)\.\.?(?:\/|$))(?!\/)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const SPDX = /^[A-Za-z0-9.+() -]{1,80}$/;
const ENTRY_KEYS = new Set(['id', 'adapter', 'kind', 'name', 'vendor', 'version', 'url', 'sha256', 'bytes', 'license', 'licenseEvidence', 'ports', 'hasGui',
  'source', 'status', 'reason', 'offlineRender', 'offlineReason', 'needsIsolation', 'files', 'note']);
const REQUIRED = ['id', 'adapter', 'kind', 'name', 'vendor', 'version', 'url', 'sha256', 'bytes', 'license', 'licenseEvidence', 'ports', 'hasGui', 'source', 'status'];

const fail = (message) => new PluginError('bad-descriptor', `registry: ${message}`);
const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const text = (value, max, what) => { if (typeof value !== 'string' || value.length < 1 || value.length > max || /[\u0000-\u001f<>]/.test(value)) throw fail(`${what} must be 1-${max} plain characters`); return value; };
const integer = (value, lo, hi, what) => { if (!Number.isInteger(value) || value < lo || value > hi) throw fail(`${what} must be an integer in ${lo}..${hi}`); return value; };

function checkKeys(object, allowed, what) {
  if (!isPlain(object)) throw fail(`${what} must be an object`);
  for (const key of Object.keys(object)) if (!allowed.has(key)) throw fail(`${what} has unknown key "${String(key).slice(0, 40)}"`);
}

function validateAsset(asset, what, { ext }) {
  const url = text(asset.url, 200, `${what}.url`);
  if (!REL_PATH.test(url)) throw fail(`${what}.url must be a relative path without "..", schemes or leading slash`);
  if (!ext.some(e => url.endsWith(e))) throw fail(`${what}.url must end with ${ext.join(' or ')}`);
  if (typeof asset.sha256 !== 'string' || !SHA256.test(asset.sha256)) throw fail(`${what}.sha256 must be 64 lower-case hex characters`);
  integer(asset.bytes, 1, LIMITS.maxDownloadBytes, `${what}.bytes`);
}

function validateEntry(raw, index) {
  const what = `plugins[${index}]`;
  checkKeys(raw, ENTRY_KEYS, what);
  for (const key of REQUIRED) if (!Object.hasOwn(raw, key)) throw fail(`${what} is missing "${key}"`);
  if (typeof raw.id !== 'string' || !ID.test(raw.id)) throw fail(`${what}.id is invalid`);
  if (!ADAPTERS.includes(raw.adapter)) throw fail(`${what}.adapter must be one of ${ADAPTERS.join(', ')}`);
  if (!KINDS.includes(raw.kind)) throw fail(`${what}.kind must be one of ${KINDS.join(', ')}`);
  text(raw.name, 80, `${what}.name`); text(raw.vendor, 80, `${what}.vendor`);
  if (typeof raw.version !== 'string' || !VERSION.test(raw.version)) throw fail(`${what}.version is invalid`);
  validateAsset(raw, what, { ext: raw.adapter === 'wclap' ? ['.wasm', '.wclap.tar.gz', '.tar.gz'] : ['.js', '.mjs'] });
  if (typeof raw.license !== 'string' || !SPDX.test(raw.license)) throw fail(`${what}.license must be an SPDX expression`);
  if (!LICENSE_EVIDENCE.includes(raw.licenseEvidence)) throw fail(`${what}.licenseEvidence must be one of ${LICENSE_EVIDENCE.join(', ')}`);
  checkKeys(raw.ports, new Set(['audioIn', 'audioOut', 'midiIn']), `${what}.ports`);
  integer(raw.ports.audioIn, 0, 8, `${what}.ports.audioIn`); integer(raw.ports.audioOut, 0, 8, `${what}.ports.audioOut`);
  if (typeof raw.ports.midiIn !== 'boolean') throw fail(`${what}.ports.midiIn must be a boolean`);
  if (typeof raw.hasGui !== 'boolean') throw fail(`${what}.hasGui must be a boolean`);
  checkKeys(raw.source, new Set(['url', 'commit', 'note']), `${what}.source`);
  text(raw.source.url, 300, `${what}.source.url`);
  if (raw.source.commit !== undefined && !/^[0-9a-f]{40}$/.test(raw.source.commit)) throw fail(`${what}.source.commit must be a 40-character commit id`);
  if (raw.source.note !== undefined) text(raw.source.note, 300, `${what}.source.note`);
  if (!STATUSES.includes(raw.status)) throw fail(`${what}.status must be one of ${STATUSES.join(', ')}`);
  if (raw.status !== 'ok') text(raw.reason, 400, `${what}.reason`);
  else if (raw.status === 'ok') {
    if (raw.kind === 'effect' && (raw.ports.audioIn < 1 || raw.ports.audioOut < 1)) throw fail(`${what}: an effect needs audio in and out`);
    if (raw.kind === 'instrument' && (raw.ports.audioIn !== 0 || raw.ports.audioOut < 1 || !raw.ports.midiIn)) throw fail(`${what}: an instrument has audio out only and a note input`);
  }
  for (const flag of ['offlineRender', 'needsIsolation']) if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') throw fail(`${what}.${flag} must be a boolean`);
  if (raw.offlineReason !== undefined) text(raw.offlineReason, 400, `${what}.offlineReason`);
  if (raw.note !== undefined) text(raw.note, 400, `${what}.note`);
  if (raw.files !== undefined) {
    if (raw.adapter !== 'wam') throw fail(`${what}.files is only for WAM plugins`);
    if (!Array.isArray(raw.files) || raw.files.length > 16) throw fail(`${what}.files must be an array of at most 16 entries`);
    const seen = new Set();
    raw.files.forEach((file, i) => {
      checkKeys(file, new Set(['path', 'sha256', 'bytes']), `${what}.files[${i}]`);
      if (typeof file.path !== 'string' || !REL_PATH.test(file.path) || file.path.includes('/')) throw fail(`${what}.files[${i}].path must be a plain file name next to the plugin`);
      if (seen.has(file.path)) throw fail(`${what}.files has a duplicate path`);
      seen.add(file.path);
      if (typeof file.sha256 !== 'string' || !SHA256.test(file.sha256)) throw fail(`${what}.files[${i}].sha256 is invalid`);
      integer(file.bytes, 1, LIMITS.maxJsBytes, `${what}.files[${i}].bytes`);
    });
  }
  return raw;
}

/**
 * Validate parsed registry data. Returns a frozen, normalised copy; throws PluginError('bad-descriptor') on the first problem.
 * @param {unknown} data
 */
export function validateRegistry(data) {
  checkKeys(data, new Set(['version', 'note', 'runtime', 'plugins']), 'registry');
  if (data.version !== 1) throw fail('version must be 1');
  if (!Array.isArray(data.plugins) || data.plugins.length > 256) throw fail('plugins must be an array of at most 256 entries');
  const ids = new Set();
  const plugins = data.plugins.map((raw, i) => {
    const entry = validateEntry(raw, i);
    if (ids.has(entry.id)) throw fail(`duplicate plugin id ${entry.id}`);
    ids.add(entry.id);
    return entry;
  });
  let runtime = {};
  if (data.runtime !== undefined) {
    checkKeys(data.runtime, new Set(['wamSdk']), 'runtime');
    if (data.runtime.wamSdk !== undefined) {
      checkKeys(data.runtime.wamSdk, new Set(['url', 'sha256', 'bytes', 'license', 'version']), 'runtime.wamSdk');
      validateAsset(data.runtime.wamSdk, 'runtime.wamSdk', { ext: ['.js', '.mjs'] });
      runtime = { wamSdk: data.runtime.wamSdk };
    }
  }
  if (plugins.some(p => p.adapter === 'wam') && !runtime.wamSdk) throw fail('WAM plugins need runtime.wamSdk');
  return deepFreeze({ version: 1, runtime: structuredCloneSafe(runtime), plugins: structuredCloneSafe(plugins) });
}

function structuredCloneSafe(value) { return JSON.parse(JSON.stringify(value)); }
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const key of Object.keys(value)) deepFreeze(value[key]); }
  return value;
}

/**
 * Resolve a registry-relative path against `base` (default: this module's URL, so it follows the page under any path prefix) and make
 * sure the result stays inside base's directory.
 * @param {string} relative
 * @param {string|URL} [base]
 * @returns {string} absolute URL
 */
export function resolveAssetUrl(relative, base = import.meta.url) {
  if (typeof relative !== 'string' || relative.length > 200 || !REL_PATH.test(relative)) throw new PluginError('bad-descriptor', 'asset path must be a safe relative path.');
  const baseUrl = new URL(base);
  const dir = new URL('./', baseUrl);
  const url = new URL(relative, dir);
  if (url.origin !== dir.origin || !url.pathname.startsWith(dir.pathname)) throw new PluginError('bad-descriptor', 'asset path escapes the plugin directory.');
  return url.href;
}

/** A queryable registry over validated data. */
export class PluginRegistry {
  /** @param {unknown} data raw registry data (validated here) @param {string|URL} [base] URL the relative asset paths resolve against */
  constructor(data, base = import.meta.url) {
    this.data = validateRegistry(data);
    this.base = String(base);
    this.byId = new Map(this.data.plugins.map(p => [p.id, p]));
  }
  /** @returns {object|null} the entry (frozen) or null */
  get(id) { return typeof id === 'string' ? this.byId.get(id) ?? null : null; }
  /** Entries (frozen). dev-only entries are excluded unless asked for. */
  list({ adapter, kind, includeDevOnly = false, includeUnsupported = true } = {}) {
    return this.data.plugins.filter(p => (!adapter || p.adapter === adapter) && (!kind || p.kind === kind)
      && (includeDevOnly || p.status !== 'dev-only') && (includeUnsupported || p.status === 'ok'));
  }
  /** Absolute URL of the plugin's primary asset. */
  assetUrl(entry) { return resolveAssetUrl(entry.url, this.base); }
  /** Absolute URL of a file next to a WAM entry (`files[]`). */
  siblingUrl(entry, path) { return new URL(path, this.assetUrl(entry)).href; }
  get wamSdk() { return this.data.runtime.wamSdk ? { ...this.data.runtime.wamSdk, assetUrl: resolveAssetUrl(this.data.runtime.wamSdk.url, this.base) } : null; }
}

async function readRegistryJson() {
  const url = new URL('./registry.json', import.meta.url);
  if (url.protocol === 'file:') {
    const { readFile } = await import('node:fs/promises');
    return JSON.parse(await readFile(url, 'utf8'));
  }
  const response = await fetch(url, { credentials: 'omit' });
  if (!response.ok) throw new PluginError('fetch-failed', `registry.json: HTTP ${response.status}`);
  return JSON.parse(await response.text());
}

let defaultRegistry = null;
/** The bundled registry (loaded once; a failed load is not cached). @returns {Promise<PluginRegistry>} */
export function getRegistry() {
  if (!defaultRegistry) {
    defaultRegistry = readRegistryJson().then(data => new PluginRegistry(data)).catch(error => { defaultRegistry = null; throw error instanceof PluginError ? error : new PluginError('bad-descriptor', `registry.json is unreadable: ${error?.message ?? error}`, { cause: error }); });
  }
  return defaultRegistry;
}
