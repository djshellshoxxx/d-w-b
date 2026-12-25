// Bounds-checked WebAssembly binary scanner: reads only the section table, imports, memories, tables and exports, with every count and
// length checked against the remaining bytes. Hostile or fuzzed input can only produce a PluginError('bad-module'), never a hang, a huge
// allocation or a non-Error throw. It does not validate code (WebAssembly.compile does that); it decides what we are willing to compile.
// Written from the WebAssembly core spec binary format. No dependencies. MIT.
import { LIMITS, PluginError } from './limits.js';

/** wasi_snapshot_preview1 functions the host provides (see makeWasiStubs in wclap/wclap-core.mjs). Anything else is refused up front. */
export const WASI_ALLOWED = Object.freeze(new Set([
  'args_sizes_get', 'args_get', 'environ_sizes_get', 'environ_get', 'clock_time_get', 'fd_close', 'fd_fdstat_get', 'fd_prestat_get',
  'fd_prestat_dir_name', 'fd_read', 'fd_seek', 'fd_write', 'proc_exit', 'sched_yield', 'random_get'
]));

const KIND = ['func', 'table', 'memory', 'global', 'tag'];
const utf8 = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8', { fatal: true }) : null;
const MAX_NAME = 256;
const MAX_ENTRIES = 100000;
const bad = message => new PluginError('bad-module', message);

class Reader {
  constructor(bytes, start, end) { this.b = bytes; this.p = start; this.end = end; }
  u8() { if (this.p >= this.end) throw bad('unexpected end of module'); return this.b[this.p++]; }
  /** unsigned LEB128, at most 5 bytes (u32) */
  u32() {
    let result = 0;
    for (let shift = 0, i = 0; i < 5; i++, shift += 7) {
      const byte = this.u8();
      result += (byte & 0x7f) * 2 ** shift;
      if (!(byte & 0x80)) { if (result > 0xffffffff) throw bad('LEB128 value exceeds 32 bits'); return result; }
    }
    throw bad('LEB128 value is too long');
  }
  count() { const n = this.u32(); if (n > MAX_ENTRIES || n > this.end - this.p + 1) throw bad(`implausible entry count ${n}`); return n; }
  name() {
    const length = this.u32();
    if (length > MAX_NAME || this.p + length > this.end) throw bad('name is too long or out of bounds');
    const slice = this.b.subarray(this.p, this.p + length);
    this.p += length;
    if (utf8) { try { return utf8.decode(slice); } catch { throw bad('name is not valid UTF-8'); } }
    let text = ''; for (const byte of slice) text += String.fromCharCode(byte); return text;
  }
  limits() {
    const flags = this.u8();
    if (flags & ~7) throw bad(`unknown limits flags 0x${flags.toString(16)}`);
    if (flags & 4) throw bad('64-bit memories (wasm64) are not supported');
    const initial = this.u32();
    const maximum = flags & 1 ? this.u32() : undefined;
    return { initial, maximum, shared: !!(flags & 2) };
  }
}

/**
 * Scan a module. Throws PluginError('bad-module' | 'too-large').
 * @param {Uint8Array|ArrayBuffer} input
 * @param {{maxBytes?: number}} [options]
 */
export function scanWasm(input, { maxBytes = LIMITS.maxWasmBytes } = {}) {
  if (!(input instanceof Uint8Array)) {
    if (input instanceof ArrayBuffer) input = new Uint8Array(input);
    else throw bad('module must be bytes');
  }
  if (input.length > maxBytes) throw new PluginError('too-large', `module is ${input.length} bytes (limit ${maxBytes}).`);
  if (input.length < 8 || input[0] !== 0 || input[1] !== 0x61 || input[2] !== 0x73 || input[3] !== 0x6d) throw bad('not a WebAssembly module (bad magic)');
  if (input[4] !== 1 || input[5] !== 0 || input[6] !== 0 || input[7] !== 0) throw bad('unsupported WebAssembly version');
  const out = { sections: [], imports: [], importedMemory: null, definedMemory: null, memoryCount: 0, tableCount: 0, exports: [], hasStart: false };
  const seen = new Set();
  let pos = 8;
  while (pos < input.length) {
    const head = new Reader(input, pos, input.length);
    const id = head.u8();
    const size = head.u32();
    const start = head.p;
    const end = start + size;
    if (end > input.length) throw bad('section extends past the end of the module');
    if (id > 13) throw bad(`unknown section id ${id}`);
    if (id !== 0) { if (seen.has(id)) throw bad(`duplicate section ${id}`); seen.add(id); }
    out.sections.push(id);
    const r = new Reader(input, start, end);
    if (id === 2) {
      const n = r.count();
      for (let i = 0; i < n; i++) {
        const module = r.name(), name = r.name(), kindByte = r.u8();
        const kind = KIND[kindByte];
        if (!kind) throw bad(`unknown import kind ${kindByte}`);
        const entry = { module, name, kind };
        if (kind === 'func') r.u32();
        else if (kind === 'table') { r.u8(); r.limits(); out.tableCount++; }
        else if (kind === 'memory') { const l = r.limits(); entry.limits = l; out.memoryCount++; if (!out.importedMemory) out.importedMemory = { module, name, ...l }; }
        else if (kind === 'global') { r.u8(); r.u8(); }
        else { r.u8(); r.u32(); }
        out.imports.push(entry);
      }
    } else if (id === 4) {
      const n = r.count();
      for (let i = 0; i < n; i++) { r.u8(); r.limits(); out.tableCount++; }
    } else if (id === 5) {
      const n = r.count();
      for (let i = 0; i < n; i++) { const l = r.limits(); out.memoryCount++; if (!out.definedMemory) out.definedMemory = l; }
    } else if (id === 7) {
      const n = r.count();
      for (let i = 0; i < n; i++) {
        const name = r.name(), kindByte = r.u8();
        const kind = KIND[kindByte];
        if (!kind) throw bad(`unknown export kind ${kindByte}`);
        r.u32();
        out.exports.push({ name, kind });
      }
    } else if (id === 8) {
      out.hasStart = true;
    }
    pos = end;
  }
  if (out.memoryCount > 1) throw bad('multiple memories are not supported');
  return out;
}

/**
 * Decide whether a scanned module may run as a WCLAP. This is the "no host imports beyond the ones we provide" assertion: the only
 * imports allowed are one `env.memory` and wasi_snapshot_preview1 functions from WASI_ALLOWED (which have no file or network access).
 * @param {ReturnType<typeof scanWasm>} scan
 * @param {{maxMemoryPages?: number}} [options]
 * @returns {{memory: object|null, wasi: boolean, imports: string[], unboundedMemory: boolean}}
 */
export function checkWclapModule(scan, { maxMemoryPages = LIMITS.maxMemoryPages } = {}) {
  let wasi = false;
  for (const imp of scan.imports) {
    const label = `${imp.module}.${imp.name}`;
    if (imp.module === 'env' && imp.name === 'memory' && imp.kind === 'memory') continue;
    if (imp.module === 'wasi_snapshot_preview1' && imp.kind === 'func') {
      if (!WASI_ALLOWED.has(imp.name)) throw new PluginError('unsupported', `module imports ${label}, which this host does not provide (no file or network access is available to plugins).`);
      wasi = true; continue;
    }
    throw new PluginError('unsupported', `module imports ${label} (${imp.kind}); only env.memory and a small set of WASI functions are provided.`);
  }
  const memory = scan.importedMemory ?? scan.definedMemory;
  if (!memory) throw bad('module has neither an imported nor a defined memory');
  if (memory.initial > maxMemoryPages) throw new PluginError('too-large', `module wants ${memory.initial} initial memory pages (limit ${maxMemoryPages}).`);
  if (memory.maximum !== undefined && memory.maximum < memory.initial) throw bad('memory maximum is below its minimum');
  const tableExports = scan.exports.filter(e => e.kind === 'table').length;
  if (tableExports !== 1) throw bad(`a WCLAP exports exactly one function table (module exports ${tableExports})`);
  const names = new Map(scan.exports.map(e => [e.name, e.kind]));
  if (names.get('clap_entry') !== 'global') throw bad('module does not export clap_entry (global)');
  if (names.get('malloc') !== 'func' && names.get('cabi_realloc') !== 'func') throw bad('module exports neither malloc nor cabi_realloc');
  if (!scan.importedMemory && names.get('memory') !== 'memory') throw bad('module defines a memory but does not export it');
  // An imported memory is created by the host with the clamped maximum; a defined memory's growth is not limited by the host before
  // the engine allocates, so it is only monitored (after every process call) when it declares no usable maximum.
  const unboundedMemory = !scan.importedMemory && (memory.maximum === undefined || memory.maximum > maxMemoryPages);
  return { memory: scan.importedMemory ? { ...scan.importedMemory } : null, wasi, imports: scan.imports.map(i => `${i.module}.${i.name}`), unboundedMemory };
}

/**
 * Scan + check a candidate WCLAP binary. Returns the `info` object the processor needs (same shape the original inspectImports produced).
 * @param {Uint8Array} bytes
 * @param {Parameters<typeof scanWasm>[1] & Parameters<typeof checkWclapModule>[1]} [options]
 */
export function validateWclapBytes(bytes, options = {}) {
  const scan = scanWasm(bytes, options);
  const info = checkWclapModule(scan, options);
  return { ...info, scan };
}

/**
 * Back-compat for wclap-core: the import section summary, now bounds-checked. Returns { memory, wasi, imports } and never throws a non-Error.
 * @param {Uint8Array|ArrayBuffer} bytes
 */
export function inspectImports(bytes) {
  const scan = scanWasm(bytes, { maxBytes: Number.MAX_SAFE_INTEGER });
  return {
    memory: scan.importedMemory ? { ...scan.importedMemory, is64: false } : null,
    wasi: scan.imports.some(i => /^wasi/.test(i.module)),
    imports: scan.imports.map(i => `${i.module}.${i.name}`)
  };
}
