// WCLAP core: load a CLAP-in-WebAssembly module and drive its plugins from plain JS. No dependencies, no DOM, no Node APIs:
// runs unchanged in Node, a Worker and an AudioWorkletGlobalScope. All struct offsets are wasm32 layouts, proven at build time by
// src/plugins/sources/daewaeb-clap/layout-check.c (clang --target=wasm32 static asserts against CLAP 1.2.11 headers).
// ABI source: https://github.com/WebCLAP/.github/blob/main/profile/README.md ("A WCLAP is a CLAP module compiled to WebAssembly").
// Written from the CLAP headers and the WCLAP spec text; no code copied from wclap-host-js / browser-test-host (they ship no LICENSE file).
// Hardening (WS-E2): bounds-checked import scan, capped params/strings/state/webview messages, malloc fallback via cabi_realloc, memory growth guard.
import { LIMITS } from '../limits.js';
import { inspectImports, WASI_ALLOWED } from '../wasm-scan.js';
export { inspectImports, WASI_ALLOWED };

// AudioWorkletGlobalScope exposes neither TextEncoder nor TextDecoder (verified in Chromium): minimal UTF-8 fallbacks.
const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : { encode: s => { const o = []; for (const ch of s) { let c = ch.codePointAt(0);
  if (c < 0x80) o.push(c); else if (c < 0x800) o.push(0xc0 | c >> 6, 0x80 | c & 63); else if (c < 0x10000) o.push(0xe0 | c >> 12, 0x80 | c >> 6 & 63, 0x80 | c & 63); else o.push(0xf0 | c >> 18, 0x80 | c >> 12 & 63, 0x80 | c >> 6 & 63, 0x80 | c & 63); } return Uint8Array.from(o); } };
const textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : { decode: b => { let s = '', i = 0; while (i < b.length) { const c = b[i++]; let cp;
  if (c < 0x80) cp = c; else if (c < 0xe0) cp = (c & 31) << 6 | b[i++] & 63; else if (c < 0xf0) { cp = (c & 15) << 12 | (b[i++] & 63) << 6; cp |= b[i++] & 63; } else { cp = (c & 7) << 18 | (b[i++] & 63) << 12; cp |= (b[i++] & 63) << 6; cp |= b[i++] & 63; } s += String.fromCodePoint(cp); } return s; } };
const nowMs = () => typeof performance !== 'undefined' ? performance.now() : Date.now(); // no performance object in AudioWorkletGlobalScope

/** Builds a wasm module that re-exports JS callbacks as real wasm functions (Table.set only accepts those).
 *  sigs: strings "R:PPP" with i=i32 I=i64 f=f32 d=f64; R may be empty for void. Returns a function table-ready exports object. */
function forwardingExports(sigs, callbacks) {
  const vt = { i: 0x7f, I: 0x7e, f: 0x7d, d: 0x7c };
  const u = n => { const o = []; do { let b = n & 127; n >>>= 7; if (n) b |= 128; o.push(b); } while (n); return o; };
  const str = s => [...u(s.length), ...textEncoder.encode(s)];
  const sec = (id, body) => [id, ...u(body.length), ...body];
  const types = [], imports = [], exportsB = [];
  sigs.forEach((sig, i) => {
    const [r, p] = sig.split(':');
    types.push(0x60, ...u(p.length), ...[...p].map(c => vt[c]), ...u(r.length), ...[...r].map(c => vt[c]));
    imports.push(...str('h'), ...str('f' + i), 0x00, ...u(i));
    exportsB.push(...str('f' + i), 0x00, ...u(i));
  });
  const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...sec(1, [...u(sigs.length), ...types]), ...sec(2, [...u(sigs.length), ...imports]), ...sec(7, [...u(sigs.length), ...exportsB])]);
  const imp = {}; callbacks.forEach((cb, i) => { imp['f' + i] = cb; });
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), { h: imp }).exports;
}

/** Minimal wasi_snapshot_preview1 for reactor-style WCLAPs (libc init only: no files, no sockets). Enough for the Signalsmith builds. */
export function makeWasiStubs(getMemory, { onWrite = () => {}, maxWrite = 4096 } = {}) {
  const dv = () => new DataView(getMemory().buffer);
  let seed = 0x9e3779b9;
  return {
    args_sizes_get: (a, b) => { dv().setUint32(a, 0, true); dv().setUint32(b, 0, true); return 0; },
    args_get: () => 0,
    environ_sizes_get: (a, b) => { dv().setUint32(a, 0, true); dv().setUint32(b, 0, true); return 0; },
    environ_get: () => 0,
    clock_time_get: (_id, _prec, out) => { dv().setBigUint64(out, BigInt(Math.floor(nowMs() * 1e6)), true); return 0; },
    fd_close: () => 0,
    fd_fdstat_get: (fd, out) => { if (fd > 2) return 8; const v = dv(); for (let i = 0; i < 24; i++) v.setUint8(out + i, 0); v.setUint8(out, 2); return 0; },
    fd_prestat_get: () => 8, fd_prestat_dir_name: () => 8,
    fd_read: () => 52, fd_seek: () => 70,
    fd_write: (fd, iovs, n, nwritten) => {
      const v = dv(); let total = 0, text = '';
      if (n > 1024) return 28; // EINVAL: absurd iovec count
      for (let i = 0; i < n; i++) { const p = v.getUint32(iovs + i * 8, true), l = v.getUint32(iovs + i * 8 + 4, true); total += l; if (text.length < maxWrite) text += textDecoder.decode(new Uint8Array(getMemory().buffer, p, Math.min(l, maxWrite)).slice() /* VIEW.slice() copies to non-shared memory; TextDecoder rejects SharedArrayBuffer views */); }
      onWrite(fd, text); v.setUint32(nwritten, total, true); return 0;
    },
    proc_exit: code => { throw new Error('WCLAP called proc_exit(' + code + ')'); },
    sched_yield: () => 0,
    random_get: (p, n) => { if (n > 1 << 20) return 28; const b = new Uint8Array(getMemory().buffer, p, n); for (let i = 0; i < n; i++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; b[i] = seed & 255; } return 0; },
  };
}

/* ---------- host callback table (one set per WclapModule; per-instance state is found via the ctx / host_data integer) ---------- */
const HOST_FNS = [ // [name, signature]
  ['host_get_extension', 'i:ii'], ['host_request_restart', ':i'], ['host_request_process', ':i'], ['host_request_callback', ':i'],
  ['params_rescan', ':ii'], ['params_clear', ':iii'], ['params_request_flush', ':i'],
  ['state_mark_dirty', ':i'], ['latency_changed', ':i'], ['log_log', ':iii'], ['webview_send', 'i:iii'],
  ['ievents_size', 'i:i'], ['ievents_get', 'i:ii'], ['oevents_try_push', 'i:ii'],
  ['istream_read', 'I:iiI'], ['ostream_write', 'I:iiI'],
];

const EV = { NOTE_ON: 0, NOTE_OFF: 1, NOTE_CHOKE: 2, NOTE_END: 3, PARAM_VALUE: 5, MIDI: 10 };
const NOTE_NAMES = { 0: 'note_on', 1: 'note_off', 2: 'note_choke', 3: 'note_end' };

export class WclapModule {
  /** @param {{bytes?:ArrayBuffer|Uint8Array, module?:WebAssembly.Module, memory?:WebAssembly.Memory, maximumMemoryPages?:number, onLog?:Function, path?:string}} o */
  static async load(o) {
    const bytes = o.bytes ? (o.bytes instanceof Uint8Array ? o.bytes : new Uint8Array(o.bytes)) : null;
    const module = o.module || await WebAssembly.compile(bytes);
    const info = bytes ? inspectImports(bytes) : { memory: null, wasi: false };
    const m = new WclapModule(o, module, info);
    m.#start();
    return m;
  }
  /** Synchronous path for AudioWorkletProcessor constructors: module compiled + info inspected on the main thread, both structured-cloned over. */
  static fromCompiled(o) { const m = new WclapModule(o, o.module, o.info); m.#start(); return m; }
  #o; #module; #info; #instance; #memory; #table; #fn = {}; #hostFnBase; #plugins = new Map(); #nextId = 1; #arenaPool = []; #malloc = null; #disposed = false;
  hostExt = {}; entryPtr = 0; factoryPtr = 0; info;
  constructor(o, module, info) { this.#o = o; this.#module = module; this.#info = info; this.info = info; }

  get memory() { return this.#memory; }
  get shared() { return !!this.#info.memory?.shared; }
  u8() { return new Uint8Array(this.#memory.buffer); }
  dv() { return new DataView(this.#memory.buffer); }
  call(fnIndex, ...args) { return this.#table.get(fnIndex)(...args); }
  fnAt(ptr) { return this.dv().getUint32(ptr, true); }
  malloc(n) { if (this.#disposed) throw new Error('WCLAP module is disposed'); const p = this.#malloc(n); if (!p) throw new Error('WCLAP malloc failed (' + n + ')'); return p; }
  /** Current linear-memory size in bytes (shared or not). */
  memoryBytes() { return this.#memory ? this.#memory.buffer.byteLength : 0; }
  cstr(s) { const b = textEncoder.encode(s); const p = this.malloc(b.length + 1); this.u8().set(b, p); this.u8()[p + b.length] = 0; return p; }
  readCstr(p, max = LIMITS.maxStringBytes) { if (!p) return ''; const u = this.u8(); let e = p; while (e < p + max && u[e]) e++; return textDecoder.decode(u.slice(p, e)); }
  readCstrFixed(p, cap) { const u = this.u8(); let e = p; while (e < p + cap && u[e]) e++; return textDecoder.decode(u.slice(p, e)); }

  #start() {
    const imports = {}, mi = this.#info.memory;
    let importedMemory = null;
    if (mi) {
      const ceiling = Math.min(this.#o.maximumMemoryPages ?? LIMITS.maxMemoryPages, LIMITS.maxMemoryPages);
      const maximum = Math.min(mi.maximum ?? ceiling, ceiling);
      if (mi.initial > maximum) throw new RangeError(`WCLAP memory minimum ${mi.initial} pages exceeds ceiling ${maximum}`);
      importedMemory = this.#o.memory || new WebAssembly.Memory({ initial: mi.initial, maximum, shared: mi.shared });
      (imports[mi.module] ||= {})[mi.name] = importedMemory;
    }
    if (this.#info.wasi) imports.wasi_snapshot_preview1 = makeWasiStubs(() => this.#memory, { onWrite: this.#o.onLog || (() => {}) });
    if (this.#info.imports?.some(i => !/^(env\.memory|wasi_snapshot_preview1\.)/.test(i))) throw new Error('WCLAP imports something this host does not provide');
    this.#instance = new WebAssembly.Instance(this.#module, imports); // sync: works for any precompiled Module
    const ex = this.#instance.exports;
    this.#memory = importedMemory || ex.memory;
    if (!this.#memory) throw new Error('WCLAP has neither imported nor exported memory');
    const tables = Object.values(ex).filter(v => v instanceof WebAssembly.Table);
    if (tables.length !== 1) throw new Error(`WCLAP must export exactly one function table (found ${tables.length})`);
    this.#table = tables[0];
    if (typeof ex.malloc !== 'function' && typeof ex.cabi_realloc !== 'function') throw new Error('WCLAP must export malloc (or cabi_realloc)');
    if (!(ex.clap_entry instanceof WebAssembly.Global)) throw new Error('WCLAP must export clap_entry (a global holding the clap_plugin_entry address)');
    if (typeof ex.clap_entry.value === 'bigint') throw new Error('wasm64 WCLAPs are not supported');
    if (typeof ex._initialize === 'function') ex._initialize();
    this.#malloc = typeof ex.malloc === 'function' ? n => ex.malloc(n) : n => ex.cabi_realloc(0, 0, 8, n); // exports objects are frozen: keep the fallback here
    this.#installHostFns();
    this.entryPtr = ex.clap_entry.value;
    const dv = () => this.dv();
    // as-clap leaves clap_entry.clap_version zeroed; real hosts must not reject on it (clap_version_is_compatible would). Record only.
    this.clapVersion = [0, 4, 8].map(o => dv().getUint32(this.entryPtr + o, true)).join('.');
    this.versionSuspect = dv().getUint32(this.entryPtr, true) < 1;
    const pathPtr = this.cstr(this.#o.path || '/plugin');
    if (!this.call(this.fnAt(this.entryPtr + 12), pathPtr)) throw new Error('clap_entry.init returned false');
    const idPtr = this.cstr('clap.plugin-factory');
    this.factoryPtr = this.call(this.fnAt(this.entryPtr + 20), idPtr);
    if (!this.factoryPtr) throw new Error('module has no clap.plugin-factory');
  }

  #installHostFns() {
    const self = this, P = id => this.#plugins.get(id);
    const impl = {
      host_get_extension: (host, idp) => { const id = this.readCstr(idp); const e = this.hostExt[id]; return e || 0; },
      host_request_restart: h => P(this.#hostData(h))?.emit('restart'), host_request_process: h => P(this.#hostData(h))?.emit('process'),
      host_request_callback: h => P(this.#hostData(h))?.emit('callback'),
      params_rescan: (h, flags) => P(this.#hostData(h))?.emit('params-rescan', flags), params_clear: (h, id, flags) => P(this.#hostData(h))?.emit('params-clear', { id, flags }),
      params_request_flush: h => P(this.#hostData(h))?.emit('params-flush'),
      state_mark_dirty: h => P(this.#hostData(h))?.emit('state-dirty'), latency_changed: h => P(this.#hostData(h))?.emit('latency-changed'),
      log_log: (h, severity, msg) => P(this.#hostData(h))?.emit('log', { severity, text: this.readCstr(msg) }),
      webview_send: (h, buf, size) => { const p = P(this.#hostData(h)); if (!p || !p.webviewOpen || size > LIMITS.maxWebviewMessageBytes) return 0; p.emit('webview-message', this.u8().slice(buf, buf + size)); return 1; },
      // list/stream callbacks receive the struct pointer; its first field (ctx) carries our instance id
      ievents_size: l => P(this.#ctx(l))?.inEventPtrs.length ?? 0,
      ievents_get: (l, i) => P(this.#ctx(l))?.inEventPtrs[i] ?? 0,
      oevents_try_push: (l, ev) => { const p = P(this.#ctx(l)); if (!p) return 0; p.outEvents.push(p.decodeEvent(ev)); return 1; },
      istream_read: (st, buf, size) => { const s = P(this.#ctx(st)); if (!s?.src) return -1n; const n = Math.min(s.src.maxChunk, s.src.bytes.length - s.src.pos, Number(size)); self.u8().set(s.src.bytes.subarray(s.src.pos, s.src.pos + n), buf); s.src.pos += n; return BigInt(n); },
      ostream_write: (st, buf, size) => { const s = P(this.#ctx(st)); if (!s?.sink) return -1n; const n = Number(size); s.sinkBytes = (s.sinkBytes || 0) + n; if (n < 0 || s.sinkBytes > LIMITS.maxStateBytes) { s.sinkOverflow = true; return -1n; } s.sink.push(self.u8().slice(buf, buf + n)); return size; },
    };
    const exportsF = forwardingExports(HOST_FNS.map(([, s]) => s), HOST_FNS.map(([n]) => impl[n]));
    const base = this.#table.length;
    this.#table.grow(HOST_FNS.length); // needs a growable table: build with --growable-table (wasm-ld) or Emscripten ALLOW_TABLE_GROWTH
    HOST_FNS.forEach((_, i) => this.#table.set(base + i, exportsF['f' + i]));
    this.#hostFnBase = base;
    const idx = n => base + HOST_FNS.findIndex(([x]) => x === n);
    const struct = (...names) => { const p = this.malloc(names.length * 4); names.forEach((n, i) => this.dv().setUint32(p + i * 4, idx(n), true)); return p; };
    this.hostExt['clap.params'] = struct('params_rescan', 'params_clear', 'params_request_flush');
    this.hostExt['clap.state'] = struct('state_mark_dirty');
    this.hostExt['clap.latency'] = struct('latency_changed');
    this.hostExt['clap.webview/3'] = struct('webview_send');
    this.hostExt['clap.log'] = struct('log_log');
    this.hostIdx = idx;
  }
  #hostData(hostPtr) { return this.dv().getUint32(hostPtr + 12, true); } // clap_host.host_data
  #ctx(structPtr) { return this.dv().getUint32(structPtr, true); } // clap_input_events/output_events/istream/ostream.ctx
  _register(p) { const id = this.#nextId++; this.#plugins.set(id, p); return id; }
  _unregister(id) { this.#plugins.delete(id); }
  _arena(bytes) { const i = this.#arenaPool.findIndex(a => a.bytes >= bytes); if (i >= 0) return this.#arenaPool.splice(i, 1)[0]; return { ptr: this.malloc(bytes), bytes }; }
  _release(a) { this.#arenaPool.push(a); }

  /** Plugin descriptors from the factory. */
  plugins() {
    const out = [], count = Math.min(this.call(this.fnAt(this.factoryPtr), this.factoryPtr) >>> 0, LIMITS.maxPluginsPerModule);
    for (let i = 0; i < count; i++) {
      const d = this.call(this.fnAt(this.factoryPtr + 4), this.factoryPtr, i), dv = this.dv();
      const s = o => this.readCstr(dv.getUint32(d + o, true));
      const features = []; for (let fp = dv.getUint32(d + 44, true); fp && dv.getUint32(fp, true) && features.length < 32; fp += 4) features.push(this.readCstr(dv.getUint32(fp, true), 64));
      out.push({ id: s(12), name: s(16), vendor: s(20), url: s(24), manualUrl: s(28), supportUrl: s(32), version: s(36), description: s(40), features });
    }
    return out;
  }
  createPlugin(id) { return new WclapPlugin(this, id); }
  /** clap_entry.deinit(), then drop every reference so the instance, table and memory can be collected. Safe to call twice. */
  deinit() {
    if (this.#disposed) return;
    try { this.call(this.fnAt(this.entryPtr + 16)); } finally {
      this.#disposed = true; this.#plugins.clear(); this.#arenaPool.length = 0; this.hostExt = {};
      this.#instance = null; this.#table = null; this.#malloc = null; this.#memory = null;
    }
  }
}

export class WclapPlugin {
  #m; scratch = new Map(); trustEvents = false; listeners = {}; inEventPtrs = []; outEvents = []; src = null; sink = null; webviewOpen = false;
  constructor(m, id) {
    this.#m = m; this.id = id; this.ctx = m._register(this);
    const hp = m.malloc(48); const dv = m.dv();
    dv.setUint32(hp, 1, true); dv.setUint32(hp + 4, 2, true); dv.setUint32(hp + 8, 11, true); dv.setUint32(hp + 12, this.ctx, true);
    dv.setUint32(hp + 16, m.cstr('dæwæb'), true); dv.setUint32(hp + 20, m.cstr('dæwæb'), true); dv.setUint32(hp + 24, m.cstr('https://github.com/djshellshoxxx/d-w-b'), true); dv.setUint32(hp + 28, m.cstr('0.1.0'), true);
    dv.setUint32(hp + 32, m.hostIdx('host_get_extension'), true); dv.setUint32(hp + 36, m.hostIdx('host_request_restart'), true);
    dv.setUint32(hp + 40, m.hostIdx('host_request_process'), true); dv.setUint32(hp + 44, m.hostIdx('host_request_callback'), true);
    this.hostPtr = hp;
    this.ptr = m.call(m.fnAt(m.factoryPtr + 8), m.factoryPtr, hp, m.cstr(id));
    if (!this.ptr) throw new Error('create_plugin returned null for ' + id);
    if (!m.call(m.fnAt(this.ptr + 8), this.ptr)) throw new Error('plugin.init failed for ' + id);
    this.ext = {};
    for (const e of ['clap.audio-ports', 'clap.note-ports', 'clap.params', 'clap.state', 'clap.latency', 'clap.webview/3', 'clap.gui', 'clap.tail']) {
      const p = m.call(m.fnAt(this.ptr + 40), this.ptr, m.cstr(e)); if (p) this.ext[e] = p;
    }
    // in/out event list structs {ctx, fn, fn} + stream structs {ctx, fn}
    this.iev = m.malloc(12); this.oev = m.malloc(8); this.istream = m.malloc(8); this.ostream = m.malloc(8);
    const d2 = m.dv();
    d2.setUint32(this.iev, this.ctx, true); d2.setUint32(this.iev + 4, m.hostIdx('ievents_size'), true); d2.setUint32(this.iev + 8, m.hostIdx('ievents_get'), true);
    d2.setUint32(this.oev, this.ctx, true); d2.setUint32(this.oev + 4, m.hostIdx('oevents_try_push'), true);
    d2.setUint32(this.istream, this.ctx, true); d2.setUint32(this.istream + 4, m.hostIdx('istream_read'), true);
    d2.setUint32(this.ostream, this.ctx, true); d2.setUint32(this.ostream + 4, m.hostIdx('ostream_write'), true);
    this.descriptor = m.plugins().find(p => p.id === id);
  }
  on(name, fn) { (this.listeners[name] ||= []).push(fn); return this; }
  emit(name, arg) { (this.listeners[name] || []).forEach(f => f(arg)); }
  #ext(name, slot) { return this.#m.fnAt(this.ext[name] + slot * 4); }
  #call(name, slot, ...a) { return this.#m.call(this.#ext(name, slot), this.ptr, ...a); }

  /* ---- ports / params / state / latency ---- */
  /** Grow-only scratch buffer in plugin memory: repeated calls (param polling, UI messages) never allocate again. */
  #buf(name, size) {
    const have = this.scratch.get(name);
    if (have && have.cap >= size) return have.ptr;
    let cap = 256; while (cap < size) cap *= 2;
    const ptr = this.#m.malloc(cap); this.scratch.set(name, { ptr, cap }); return ptr;
  }
  #cstr(name, text, max = 1024) {
    const bytes = textEncoder.encode(String(text)).subarray(0, max), p = this.#buf(name, bytes.length + 1);
    const u = this.#m.u8(); u.set(bytes, p); u[p + bytes.length] = 0; return p;
  }
  audioPorts() {
    if (!this.ext['clap.audio-ports']) return { inputs: [], outputs: [] };
    const m = this.#m, info = this.#buf('ainfo', 276), res = { inputs: [], outputs: [] };
    for (const [isIn, list] of [[1, res.inputs], [0, res.outputs]]) {
      const n = Math.min(this.#call('clap.audio-ports', 0, isIn) >>> 0, 16);
      for (let i = 0; i < n; i++) if (this.#call('clap.audio-ports', 1, i, isIn, info)) { const dv = m.dv(), channels = dv.getUint32(info + 264, true);
        if (channels > 32) throw new Error(`plugin audio port with ${channels} channels is not supported`);
        list.push({ id: dv.getUint32(info, true), name: m.readCstrFixed(info + 4, 256), flags: dv.getUint32(info + 260, true), channels, type: m.readCstr(dv.getUint32(info + 268, true), 64) }); }
    }
    return res;
  }
  notePorts() {
    if (!this.ext['clap.note-ports']) return { inputs: [], outputs: [] };
    const m = this.#m, info = this.#buf('ninfo', 268), res = { inputs: [], outputs: [] };
    for (const [isIn, list] of [[1, res.inputs], [0, res.outputs]]) {
      const n = Math.min(this.#call('clap.note-ports', 0, isIn) >>> 0, 16);
      for (let i = 0; i < n; i++) if (this.#call('clap.note-ports', 1, i, isIn, info)) { const dv = m.dv();
        list.push({ id: dv.getUint32(info, true), dialects: dv.getUint32(info + 4, true), preferred: dv.getUint32(info + 8, true), name: m.readCstrFixed(info + 12, 256) }); }
    }
    return res;
  }
  params() {
    if (!this.ext['clap.params']) return [];
    const m = this.#m, info = this.#buf('pinfo', 1320), total = this.#call('clap.params', 0) >>> 0, n = Math.min(total, LIMITS.maxParams), out = [];
    this.paramsTruncated = total > LIMITS.maxParams;
    for (let i = 0; i < n; i++) if (this.#call('clap.params', 1, i, info)) { const dv = m.dv();
      const p = { id: dv.getUint32(info, true), flags: dv.getUint32(info + 4, true), name: m.readCstrFixed(info + 12, 256), module: m.readCstrFixed(info + 268, 256),
        min: dv.getFloat64(info + 1296, true), max: dv.getFloat64(info + 1304, true), default: dv.getFloat64(info + 1312, true) };
      p.stepped = !!(p.flags & 1); p.value = this.getParam(p.id); p.text = this.paramText(p.id, p.value); out.push(p); }
    return out;
  }
  getParam(id) { const o = this.#buf('dbl', 8); return this.#call('clap.params', 2, id, o) ? this.#m.dv().getFloat64(o, true) : NaN; }
  paramText(id, value) { const buf = this.#buf('text', 128); return this.#call('clap.params', 3, id, value, buf, 128) ? this.#m.readCstrFixed(buf, 128) : null; }
  paramFromText(id, text) { const o = this.#buf('dbl', 8), t = this.#cstr('str', text); return this.#call('clap.params', 4, id, t, o) ? this.#m.dv().getFloat64(o, true) : NaN; }
  latency() { return this.ext['clap.latency'] ? this.#call('clap.latency', 0) >>> 0 : 0; }
  saveState() {
    this.sink = []; this.sinkBytes = 0; this.sinkOverflow = false; const ok = this.#call('clap.state', 0, this.ostream); const chunks = this.sink; this.sink = null;
    if (this.sinkOverflow) { this.sinkOverflow = false; return null; }
    if (!ok) return null; const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0)); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; } return out;
  }
  loadState(bytes, maxChunk = 1 << 30) { if (bytes.length > LIMITS.maxStateBytes) return false; this.src = { bytes, pos: 0, maxChunk }; const ok = this.#call('clap.state', 1, this.istream); this.src = null; return !!ok; }
  /** clap.webview/3: { uri, resource(path) -> {mime, bytes} } */
  webview() {
    if (!this.ext['clap.webview/3']) return null;
    const m = this.#m, cap = 1024, buf = this.#buf('wvuri', cap);
    const n = this.#call('clap.webview/3', 0, buf, cap); if (!(n > 0)) return null;
    const uri = m.readCstrFixed(buf, cap), self = this;
    return { uri, resource(path) { const mime = self.#buf('mime', 128); self.sink = []; self.sinkBytes = 0; self.sinkOverflow = false; const ok = self.#call('clap.webview/3', 1, self.#cstr('str', path), mime, 128, self.ostream); const chunks = self.sink; self.sink = null;
      if (!ok || self.sinkOverflow) { self.sinkOverflow = false; return null; } const bytes = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0)); let o = 0; for (const c of chunks) { bytes.set(c, o); o += c.length; } return { mime: m.readCstrFixed(mime, 128), bytes }; },
      /** host -> plugin message (clap_plugin_webview.receive). Only valid while open. */
      send(bytes) { if (bytes.length > LIMITS.maxWebviewMessageBytes) return false; const b = self.#buf('wvmsg', bytes.length || 1); m.u8().set(bytes, b); return !!self.#call('clap.webview/3', 2, b, bytes.length); } };
  }

  /** Mark the webview open/closed: while closed, the plugin's host->UI sends fail (clap_host_webview.send must return false). */
  setWebviewOpen(open) { this.webviewOpen = !!open; }

  /* ---- lifecycle ---- */
  activate(sampleRate, minFrames, maxFrames) {
    const m = this.#m; this.sampleRate = sampleRate; this.maxFrames = maxFrames; this.ports = this.audioPorts();
    if (!m.call(m.fnAt(this.ptr + 16), this.ptr, sampleRate, minFrames, maxFrames)) throw new Error('activate failed'); // CLAP: min must be >=1 (browser-test-host fixed this in b42ade6)
    const chans = l => l.reduce((n, p) => n + p.channels, 0), nIn = chans(this.ports.inputs), nOut = chans(this.ports.outputs);
    const bytes = 4096 + (nIn + nOut) * maxFrames * 4 + (nIn + nOut + 4) * 16 + 65536 + 1024;
    this.arena = m._arena(bytes); let o = this.arena.ptr; const take = n => { const p = o; o += (n + 7) & ~7; return p; };
    const mkBuffers = ports => ports.map(p => { const arr = take(p.channels * 4), ch = []; for (let c = 0; c < p.channels; c++) { const f = take(maxFrames * 4); ch.push(f); m.dv().setUint32(arr + c * 4, f, true); }
      const b = take(24); const dv = m.dv(); dv.setUint32(b, arr, true); dv.setUint32(b + 4, 0, true); dv.setUint32(b + 8, p.channels, true); dv.setUint32(b + 12, 0, true); dv.setBigUint64(b + 16, 0n, true); return { ptr: b, ch }; });
    this.inBufs = mkBuffers(this.ports.inputs); this.outBufs = mkBuffers(this.ports.outputs);
    // buffer structs must be contiguous arrays: re-pack
    const pack = bufs => { if (!bufs.length) return 0; const arr = take(24 * bufs.length); bufs.forEach((b, i) => { m.u8().copyWithin(arr + i * 24, b.ptr, b.ptr + 24); }); return arr; };
    this.inArr = pack(this.inBufs); this.outArr = pack(this.outBufs);
    this.process_ = take(40); this.eventArena = take(65536); this.eventArenaEnd = o;
    this.steady = 0n; this.droppedEvents = 0;
    this.paramRange = new Map(this.ext['clap.params'] ? this.params().map(q => [q.id, { min: q.min, max: q.max, stepped: q.stepped }]) : []);
    this.active = true;
  }
  startProcessing() { const m = this.#m; return !!m.call(m.fnAt(this.ptr + 24), this.ptr); }
  stopProcessing() { const m = this.#m; m.call(m.fnAt(this.ptr + 28), this.ptr); }
  reset() { const m = this.#m; m.call(m.fnAt(this.ptr + 32), this.ptr); }
  deactivate() { const m = this.#m; if (this.active) { m.call(m.fnAt(this.ptr + 20), this.ptr); m._release(this.arena); this.active = false; } }
  destroy() { const m = this.#m; this.deactivate(); m.call(m.fnAt(this.ptr + 12), this.ptr); m._unregister(this.ctx); }

  /** Host-side hardening: a plugin must never see NaN/out-of-range params, unknown ids, bad keys or unsorted/late events (CLAP assumes a well-behaved host). Returns null to drop. */
  #sanitize(e, frames) {
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v)), int = v => Number.isFinite(v) ? Math.trunc(v) : NaN;
    const time = clamp(Number.isFinite(e.time) ? Math.trunc(e.time) : 0, 0, frames - 1);
    switch (e.type) {
      case 'param': { const r = this.paramRange.get(e.id); if (!r || !Number.isFinite(e.value)) return null; let v = clamp(e.value, r.min, r.max); if (r.stepped) v = Math.round(v); return { ...e, time, value: v }; }
      case 'note_on': case 'note_off': case 'note_choke': case 'note_end': {
        const key = int(e.key), ch = int(e.channel ?? 0); if (!(key >= -1 && key <= 127) || !(ch >= -1 && ch <= 15)) return null;
        if (e.type === 'note_on' && key < 0) return null;
        return { ...e, time, key, channel: ch, port: Math.trunc(e.port ?? 0), noteId: Math.trunc(e.noteId ?? -1), velocity: Number.isFinite(e.velocity) ? clamp(e.velocity, 0, 1) : 0 }; }
      case 'midi': { if (!Array.isArray(e.bytes) || e.bytes.length !== 3 || e.bytes.some(b => !Number.isFinite(b))) return null; return { ...e, time, bytes: [e.bytes[0] & 0xff, e.bytes[1] & 0x7f, e.bytes[2] & 0x7f] }; }
      default: return null;
    }
  }
  /** JS events -> clap_event_* structs inside plugin memory; returns pointers. Sorted by time (stable); excess events are dropped and counted, never thrown. */
  #writeEvents(events, frames) {
    const m = this.#m, dv = m.dv(); let o = this.eventArena; const ptrs = [];
    events = events.map(e => this.trustEvents ? e : this.#sanitize(e, frames)).filter(Boolean).sort((a, b) => a.time - b.time);
    for (const e of events) {
      let size, type; const t = e.type;
      if (t === 'note_on' || t === 'note_off' || t === 'note_choke' || t === 'note_end') { size = 40; type = { note_on: 0, note_off: 1, note_choke: 2, note_end: 3 }[t]; }
      else if (t === 'param') { size = 48; type = EV.PARAM_VALUE; } else if (t === 'midi') { size = 24; type = EV.MIDI; } else throw new Error('unknown event ' + t);
      if (o + size > this.eventArenaEnd) { this.droppedEvents++; continue; }
      for (let i = 0; i < size; i++) dv.setUint8(o + i, 0);
      dv.setUint32(o, size, true); dv.setUint32(o + 4, e.time | 0, true); dv.setUint16(o + 8, 0, true); dv.setUint16(o + 10, type, true); dv.setUint32(o + 12, 1, true); // CLAP_EVENT_IS_LIVE
      if (size === 40) { dv.setInt32(o + 16, e.noteId ?? -1, true); dv.setInt16(o + 20, e.port ?? 0, true); dv.setInt16(o + 22, e.channel ?? 0, true); dv.setInt16(o + 24, e.key ?? 0, true); dv.setFloat64(o + 32, e.velocity ?? 1, true); }
      else if (size === 48) { dv.setUint32(o + 16, e.id, true); dv.setUint32(o + 20, 0, true); dv.setInt32(o + 24, -1, true); dv.setInt16(o + 28, -1, true); dv.setInt16(o + 30, -1, true); dv.setInt16(o + 32, -1, true); dv.setFloat64(o + 40, e.value, true); }
      else { dv.setUint16(o + 16, e.port ?? 0, true); e.bytes.forEach((b, i) => dv.setUint8(o + 18 + i, b)); }
      ptrs.push(o); o += (size + 7) & ~7;
    }
    return ptrs;
  }
  decodeEvent(p) {
    const dv = this.#m.dv(), type = dv.getUint16(p + 10, true), time = dv.getUint32(p + 4, true);
    if (type <= 3) return { type: NOTE_NAMES[type], time, noteId: dv.getInt32(p + 16, true), port: dv.getInt16(p + 20, true), channel: dv.getInt16(p + 22, true), key: dv.getInt16(p + 24, true), velocity: dv.getFloat64(p + 32, true) };
    if (type === EV.PARAM_VALUE) return { type: 'param', time, id: dv.getUint32(p + 16, true), value: dv.getFloat64(p + 40, true) };
    return { type: 'raw', clapType: type, time };
  }
  /** One process() call. inputs/outputs: arrays (per port) of arrays (per channel) of Float32Array(frames). Returns CLAP_PROCESS_* status; outEvents in this.outEvents. */
  process({ frames, inputs = [], outputs, events = [] }) {
    const m = this.#m; if (frames > this.maxFrames) throw new Error('frames > maxFrames');
    this.outEvents = [];
    this.inEventPtrs = this.#writeEvents(events, frames);
    this.inBufs.forEach((b, pi) => b.ch.forEach((f, ci) => { const src = inputs[pi]?.[ci]; const dst = new Float32Array(m.memory.buffer, f, frames); if (src) dst.set(src.subarray(0, frames)); else dst.fill(0); }));
    this.outBufs.forEach(b => b.ch.forEach(f => new Float32Array(m.memory.buffer, f, frames).fill(0)));
    const dv = m.dv(), P = this.process_;
    dv.setBigInt64(P, this.steady, true); dv.setUint32(P + 8, frames, true); dv.setUint32(P + 12, 0, true);
    dv.setUint32(P + 16, this.inArr, true); dv.setUint32(P + 20, this.outArr, true); dv.setUint32(P + 24, this.inBufs.length, true); dv.setUint32(P + 28, this.outBufs.length, true);
    dv.setUint32(P + 32, this.iev, true); dv.setUint32(P + 36, this.oev, true);
    const status = m.call(m.fnAt(this.ptr + 36), this.ptr, P);
    this.steady += BigInt(frames);
    this.outBufs.forEach((b, pi) => b.ch.forEach((f, ci) => { const dst = outputs?.[pi]?.[ci]; if (dst) dst.set(new Float32Array(m.memory.buffer, f, frames)); }));
    return status;
  }
}
