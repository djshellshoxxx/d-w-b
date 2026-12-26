// SHA-256 + capped, abortable fetching for plugin assets. Everything fetched for a plugin goes through here and is hashed
// with crypto.subtle BEFORE it is compiled, imported or executed. No dependencies. MIT.
import { LIMITS, PluginError, asPluginError } from './limits.js';

const HEX = '0123456789abcdef';

/** Lower-case hex of a byte array. */
export function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];
  return out;
}

/**
 * SHA-256 (hex) of a byte buffer through crypto.subtle (secure contexts only: https or localhost).
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {Promise<string>}
 */
export async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new PluginError('unavailable', 'crypto.subtle is not available (a secure context, https or localhost, is required to verify plugins).');
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return toHex(new Uint8Array(await subtle.digest('SHA-256', view)));
}

/**
 * Combine a caller signal and a timeout into one signal. `cleanup()` must always be called.
 * @param {AbortSignal|undefined} signal
 * @param {number} timeoutMs
 * @returns {{signal: AbortSignal, cleanup: () => void, timedOut: () => boolean}}
 */
export function deadline(signal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = Number.isFinite(timeoutMs) && timeoutMs > 0 ? setTimeout(() => { timedOut = true; controller.abort(new PluginError('timeout', `timed out after ${timeoutMs} ms`)); }, timeoutMs) : null;
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => { if (timer !== null) clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
  };
}

/** Throw the right PluginError when `signal` is aborted (timeout vs caller abort). */
export function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof PluginError) throw reason;
  throw new PluginError('aborted', 'load aborted');
}

/** Resolve `promise` or reject as soon as `signal` aborts (the underlying work keeps running; callers must clean up late results). */
export function raceAbort(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const fail = () => { try { throwIfAborted(signal); } catch (error) { reject(error); } };
    if (signal.aborted) { fail(); return; }
    signal.addEventListener('abort', fail, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', fail); resolve(value); },
      error => { signal.removeEventListener('abort', fail); reject(error); }
    );
  });
}

/**
 * Fetch a URL into a byte array without ever holding more than `maxBytes`.
 * @param {string|URL} url
 * @param {{maxBytes?: number, signal?: AbortSignal, fetch?: typeof fetch, timeoutMs?: number}} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function fetchBytes(url, { maxBytes = LIMITS.maxDownloadBytes, signal, fetch: fetchImpl = globalThis.fetch, timeoutMs = LIMITS.loadTimeoutMs } = {}) {
  if (typeof fetchImpl !== 'function') throw new PluginError('unavailable', 'fetch is not available.');
  const guard = deadline(signal, timeoutMs);
  const label = String(url).slice(0, 200);
  try {
    let response;
    try { response = await fetchImpl(String(url), { signal: guard.signal, credentials: 'omit', redirect: 'follow' }); }
    catch (error) { throwIfAborted(guard.signal); throw new PluginError('fetch-failed', `${label}: ${error?.message ?? error}`, { cause: error }); }
    if (!response.ok) throw new PluginError('fetch-failed', `${label}: HTTP ${response.status}`);
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) { try { await response.body?.cancel(); } catch { /* best effort */ } throw new PluginError('too-large', `${label}: ${declared} bytes exceeds the ${maxBytes} byte limit.`); }
    if (!response.body || typeof response.body.getReader !== 'function') {
      const whole = new Uint8Array(await response.arrayBuffer());
      if (whole.length > maxBytes) throw new PluginError('too-large', `${label}: ${whole.length} bytes exceeds the ${maxBytes} byte limit.`);
      return whole;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      let step;
      try { step = await reader.read(); } catch (error) { throwIfAborted(guard.signal); throw new PluginError('fetch-failed', `${label}: ${error?.message ?? error}`, { cause: error }); }
      if (step.done) break;
      total += step.value.length;
      if (total > maxBytes) { try { await reader.cancel(); } catch { /* best effort */ } throw new PluginError('too-large', `${label}: more than ${maxBytes} bytes.`); }
      chunks.push(step.value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
    return out;
  } catch (error) {
    throw asPluginError(error, 'fetch-failed');
  } finally {
    guard.cleanup();
  }
}

/**
 * Fetch + verify. Rejects with code `hash-mismatch` (and returns nothing) when the digest differs, so callers cannot run unverified bytes.
 * @param {string|URL} url
 * @param {string} expectedSha256 64 lower-case hex characters
 * @param {Parameters<typeof fetchBytes>[1]} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function fetchVerified(url, expectedSha256, options = {}) {
  if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha256)) throw new PluginError('bad-descriptor', 'a 64-character lower-case sha256 is required to verify a plugin asset.');
  const bytes = await fetchBytes(url, options);
  await verifyBytes(bytes, expectedSha256, String(url));
  return bytes;
}

/** Throw `hash-mismatch` unless sha256(bytes) equals `expectedSha256`. */
export async function verifyBytes(bytes, expectedSha256, label = 'asset') {
  const actual = await sha256Hex(bytes);
  if (actual !== expectedSha256) throw new PluginError('hash-mismatch', `${String(label).slice(0, 200)}: sha256 mismatch (expected ${expectedSha256.slice(0, 16)}..., got ${actual.slice(0, 16)}...). The asset was not run.`);
  return actual;
}
