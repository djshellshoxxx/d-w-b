// Trust policy for plugin sources. Pure functions, no I/O.
//
//   origin        WCLAP (sandboxed wasm)                         WAM 2 (arbitrary JS in the page origin)
//   bundled       allowed silently, sha256 pinned by registry    allowed silently, sha256 pinned by registry
//   user-url      allowed (size/memory/import caps)              needs confirm() === true
//   user-file     allowed (size/memory/import caps)              needs confirm() === true
//   anything else denied
//
// "bundled" means: the plugin id is in the shipped registry, the descriptor carries no url/file of its own, and the asset hash matches the
// registry (checked by the loader). A project can never promote a url to "bundled" by quoting a hash: only registry membership counts.
import { PluginError } from './limits.js';

export const ORIGINS = Object.freeze(['bundled', 'user-url', 'user-file']);

/**
 * @param {{adapter: string, origin: string}} source
 * @returns {{allow: boolean, needsConfirm: boolean, reason: string}}
 */
export function decideTrust({ adapter, origin }) {
  if (adapter !== 'wclap' && adapter !== 'wam') return { allow: false, needsConfirm: false, reason: `unknown plugin format "${String(adapter).slice(0, 20)}"` };
  if (!ORIGINS.includes(origin)) return { allow: false, needsConfirm: false, reason: 'unknown plugin origin' };
  if (origin === 'bundled') return { allow: true, needsConfirm: false, reason: 'bundled, hash-pinned' };
  if (adapter === 'wclap') return { allow: true, needsConfirm: false, reason: 'WebAssembly sandbox: no host imports beyond memory and a no-I/O WASI subset' };
  return { allow: true, needsConfirm: true, reason: 'WAM 2 plugins are JavaScript and run with this page\'s full privileges' };
}

/** The warning shown through the confirm() callback before user-supplied WAM code is imported. */
export function wamWarning({ name, url, sha256, origin }) {
  const where = origin === 'user-file' ? `the file "${String(name ?? 'plugin.js').slice(0, 80)}"` : String(url ?? '').slice(0, 200);
  return [
    'Run this Web Audio Module?',
    `Source: ${where}`,
    sha256 ? `SHA-256: ${sha256}` : '',
    'A WAM 2 plugin is JavaScript. Once loaded it runs with the same privileges as this page: it can read and change your projects, recordings and settings stored in this browser, and it can use the network. Only continue if you trust its author.'
  ].filter(Boolean).join('\n');
}

/**
 * Apply the policy, asking `confirm` when needed. Throws PluginError('untrusted') when the user (or the missing callback) says no.
 * @param {{adapter: string, origin: string, name?: string, url?: string, sha256?: string}} source
 * @param {((message: string, details: object) => boolean|Promise<boolean>)|undefined} confirm
 */
export async function enforceTrust(source, confirm) {
  const verdict = decideTrust(source);
  if (!verdict.allow) throw new PluginError('untrusted', `Plugin not loaded: ${verdict.reason}.`);
  if (!verdict.needsConfirm) return verdict;
  if (typeof confirm !== 'function') throw new PluginError('untrusted', 'This WAM plugin comes from a URL or file you supplied. It is JavaScript that would run with full page privileges, so it needs your explicit confirmation, and none was available.');
  let answer;
  try { answer = await confirm(wamWarning(source), { ...source, adapter: 'wam' }); }
  catch (error) { throw new PluginError('untrusted', `Confirmation failed: ${error?.message ?? error}`, { cause: error }); }
  if (answer !== true) throw new PluginError('untrusted', 'You did not allow this WAM plugin to run.');
  return verdict;
}

/** Only https, http on loopback, and blob URLs may be fetched for user-supplied plugins (no data:, file:, javascript:, ftp:). */
export function checkUserUrl(raw, base) {
  let url;
  try { url = new URL(String(raw), base); } catch { throw new PluginError('bad-descriptor', 'The plugin URL is not valid.'); }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol === 'https:' || url.protocol === 'blob:' || (url.protocol === 'http:' && loopback)) return url;
  throw new PluginError('bad-descriptor', `Plugin URLs must use https (or http on localhost), not ${url.protocol}`);
}
