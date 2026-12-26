// Tiny, defensive ustar reader + capped gunzip for `.wclap.tar.gz` bundles. Regular files only; every size, count and path is bounded;
// bundles never touch a filesystem (files stay in memory), so path traversal can only be a rejected name. No dependencies. MIT.
import { LIMITS, PluginError } from './limits.js';

const BLOCK = 512;
const decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8', { fatal: true }) : null;

function field(buf, start, length) {
  let end = start;
  const stop = start + length;
  while (end < stop && buf[end] !== 0) end++;
  const slice = buf.subarray(start, end);
  try { return decoder ? decoder.decode(slice) : String.fromCharCode(...slice); } catch { throw new PluginError('bad-bundle', 'tar entry name is not valid UTF-8.'); }
}

function octal(buf, start, length, what) {
  // GNU base-256 (high bit set) is far beyond our caps: reject instead of parsing.
  if (buf[start] & 0x80) throw new PluginError('bad-bundle', `tar ${what} uses an unsupported encoding.`);
  let text = '';
  for (let i = start; i < start + length; i++) { const c = buf[i]; if (c === 0 || c === 32) { if (text) break; continue; } text += String.fromCharCode(c); }
  if (!/^[0-7]{1,12}$/.test(text)) throw new PluginError('bad-bundle', `tar ${what} is not a valid octal number.`);
  return parseInt(text, 8);
}

function checksumOk(buf, offset) {
  const expected = octal(buf, offset + 148, 8, 'checksum');
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : buf[offset + i];
  return sum === expected;
}

/**
 * Normalise and vet an entry name. Rejects absolute paths, drive letters, backslashes, NUL, `..` segments, over-long names.
 * @param {string} raw
 * @returns {string|null} normalised relative path, or null for the archive root (`./`)
 */
export function safeTarPath(raw, maxLength = LIMITS.maxTarPathLength) {
  if (typeof raw !== 'string' || raw.length > maxLength) throw new PluginError('bad-bundle', 'tar entry name is too long.');
  if (raw.includes('\0') || raw.includes('\\')) throw new PluginError('bad-bundle', 'tar entry name contains a forbidden character.');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw new PluginError('bad-bundle', 'tar entry name is absolute.');
  const parts = [];
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') throw new PluginError('bad-bundle', 'tar entry name escapes the bundle (..).');
    parts.push(part);
  }
  return parts.length ? parts.join('/') : null;
}

/**
 * Parse an uncompressed tar archive held in memory.
 * @param {Uint8Array} buf
 * @param {{maxEntries?: number, maxFileBytes?: number, maxTotalBytes?: number}} [caps]
 * @returns {Map<string, Uint8Array>} relative path -> file bytes (copies)
 */
export function parseTar(buf, { maxEntries = LIMITS.maxTarEntries, maxFileBytes = LIMITS.maxTarFileBytes, maxTotalBytes = LIMITS.maxTarTotalBytes } = {}) {
  if (!(buf instanceof Uint8Array)) throw new PluginError('bad-bundle', 'tar input must be bytes.');
  const files = new Map();
  let total = 0;
  let entries = 0;
  let longName = null;
  let offset = 0;
  while (offset + BLOCK <= buf.length) {
    if (buf.subarray(offset, offset + BLOCK).every(b => b === 0)) break; // end-of-archive marker
    if (!checksumOk(buf, offset)) throw new PluginError('bad-bundle', 'tar header checksum mismatch (corrupt or truncated bundle).');
    const size = octal(buf, offset + 124, 12, 'size');
    const type = buf[offset + 156] === 0 ? '0' : String.fromCharCode(buf[offset + 156]);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (size > maxTotalBytes || dataEnd > buf.length) throw new PluginError('bad-bundle', 'tar entry extends past the end of the archive (truncated bundle).');
    const next = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    if (++entries > maxEntries + 8) throw new PluginError('bad-bundle', `tar has more than ${maxEntries} entries.`);
    if (type === 'x' || type === 'g') { offset = next; continue; } // pax extended headers: metadata only, skipped
    if (type === 'L') { // GNU long name for the next entry
      if (size > LIMITS.maxTarPathLength + 1) throw new PluginError('bad-bundle', 'tar long name is too long.');
      longName = field(buf, dataStart, size);
      offset = next; continue;
    }
    if (type === '5') { longName = null; offset = next; continue; } // directory
    if (type !== '0' && type !== '7') throw new PluginError('bad-bundle', `tar entry type '${type}' (link, device or special file) is not allowed.`);
    let name = field(buf, offset, 100);
    const prefix = field(buf, offset + 345, 155);
    if (prefix) name = `${prefix}/${name}`;
    if (longName !== null) { name = longName; longName = null; }
    const path = safeTarPath(name);
    if (path === null) { offset = next; continue; }
    if (files.size >= maxEntries) throw new PluginError('bad-bundle', `tar has more than ${maxEntries} files.`);
    if (size > maxFileBytes) throw new PluginError('too-large', `tar entry ${path.slice(0, 80)} is ${size} bytes (limit ${maxFileBytes}).`);
    total += size;
    if (total > maxTotalBytes) throw new PluginError('too-large', `tar contents exceed ${maxTotalBytes} bytes.`);
    if (files.has(path)) throw new PluginError('bad-bundle', `tar has a duplicate entry: ${path.slice(0, 80)}.`);
    files.set(path, buf.slice(dataStart, dataEnd));
    offset = next;
  }
  return files;
}

/**
 * Gunzip with an output cap, reading chunk by chunk and aborting as soon as the cap is crossed (gzip bombs never fully inflate).
 * @param {Uint8Array} bytes
 * @param {number} [maxOut]
 * @param {AbortSignal} [signal]
 * @returns {Promise<Uint8Array>}
 */
export async function gunzipCapped(bytes, maxOut = LIMITS.maxTarTotalBytes + 64 * 1024, signal) {
  if (typeof DecompressionStream === 'undefined') throw new PluginError('unavailable', 'DecompressionStream is not available in this browser, so .tar.gz bundles cannot be opened.');
  if (!(bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b)) throw new PluginError('bad-bundle', 'bundle is not gzip data.');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw new PluginError('aborted', 'load aborted');
      let step;
      try { step = await reader.read(); } catch (error) { throw new PluginError('bad-bundle', `bundle is not valid gzip: ${error?.message ?? error}`, { cause: error }); }
      if (step.done) break;
      total += step.value.length;
      if (total > maxOut) throw new PluginError('too-large', `bundle inflates past ${maxOut} bytes.`);
      chunks.push(step.value);
    }
  } finally {
    try { await reader.cancel(); } catch { /* already finished */ }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

/**
 * Open a `.wclap.tar.gz`: gunzip (capped) + tar parse (capped).
 * @param {Uint8Array} bytes
 * @param {{signal?: AbortSignal} & Parameters<typeof parseTar>[1]} [options]
 * @returns {Promise<{wasm: Uint8Array, files: Map<string, Uint8Array>}>} `wasm` is `module.wasm` (or the only *.wasm at the top level)
 */
export async function readBundle(bytes, { signal, ...caps } = {}) {
  const tar = await gunzipCapped(bytes, (caps.maxTotalBytes ?? LIMITS.maxTarTotalBytes) + 64 * 1024, signal);
  const files = parseTar(tar, caps);
  let wasm = files.get('module.wasm');
  if (!wasm) {
    const tops = [...files.keys()].filter(name => !name.includes('/') && name.endsWith('.wasm'));
    if (tops.length === 1) wasm = files.get(tops[0]);
  }
  if (!wasm) throw new PluginError('bad-bundle', 'bundle has no module.wasm.');
  return { wasm, files };
}
