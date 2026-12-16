// Shared helpers for tests/plugin-*.test.js: asset loading, a tar/wasm builder, a seeded PRNG and a fake AudioWorkletGlobalScope that runs the REAL
// wclap-processor.js (with the real vendored wasm) in Node, block by block. MIT.
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

export const ROOT = new URL('../', import.meta.url);
export const PLUGINS = new URL('src/plugins/', ROOT);
export const readAsset = async rel => new Uint8Array(await readFile(new URL(rel, PLUGINS)));
export const readJson = async rel => JSON.parse(await readFile(new URL(rel, PLUGINS), 'utf8'));

/** Seeded xorshift32: the same seed gives the same sequence on every machine. */
export function rng(seed) {
  let s = (seed >>> 0) || 0x9e3779b9;
  const next = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  next.int = (n) => Math.floor(next() * n);
  next.pick = list => list[Math.floor(next() * list.length)];
  return next;
}

/** True when `fn` throws an Error (never a bare string/number), within the allowed time. */
export async function rejectsCleanly(fn, label = '') {
  try { await fn(); return { threw: false }; }
  catch (error) {
    if (!(error instanceof Error)) throw new Error(`${label}: threw a non-Error value (${typeof error}: ${String(error).slice(0, 80)})`);
    return { threw: true, error };
  }
}

// ---------------------------------------------------------------- tar / gzip builders
const enc = new TextEncoder();
function octal(value, width) { return value.toString(8).padStart(width - 1, '0') + '\0'; }
function field(buf, at, text, width) { buf.set(enc.encode(text).subarray(0, width), at); }
/** One ustar entry: header block + padded data. `type` '0' file, '2' symlink, '5' dir, 'L' GNU long name... */
export function tarEntry(name, data = new Uint8Array(0), { type = '0', linkname = '', badChecksum = false, size = data.length } = {}) {
  const header = new Uint8Array(512);
  field(header, 0, name, 100); field(header, 100, octal(0o644, 8), 8); field(header, 108, octal(0, 8), 8); field(header, 116, octal(0, 8), 8);
  field(header, 124, octal(size, 12), 12); field(header, 136, octal(0, 12), 12);
  header.fill(0x20, 148, 156); header[156] = type.charCodeAt(0); field(header, 157, linkname, 100); field(header, 257, 'ustar\0', 6); field(header, 263, '00', 2);
  let sum = 0; for (const b of header) sum += b;
  field(header, 148, octal(badChecksum ? sum + 1 : sum, 7).slice(0, 6) + '\0 ', 8);
  const padded = new Uint8Array(Math.ceil(data.length / 512) * 512); padded.set(data);
  const out = new Uint8Array(512 + padded.length); out.set(header); out.set(padded, 512);
  return out;
}
export function tar(entries, { end = true } = {}) {
  const parts = entries.map(e => (e instanceof Uint8Array ? e : tarEntry(e.name, e.data, e)));
  if (end) parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
export const gzip = bytes => new Uint8Array(gzipSync(bytes));

// ---------------------------------------------------------------- tiny wasm builder (for scanner tests and fuzz seeds)
const u32 = n => { const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; };
const str = s => { const b = [...enc.encode(s)]; return [...u32(b.length), ...b]; };
const section = (id, body) => [id, ...u32(body.length), ...body];
/**
 * Build a small module. imports: [{module,name,kind:'func'|'memory'|'table'|'global'}], memory: {initial,maximum?}|null (defined),
 * exports: [{name,kind:'func'|'table'|'memory'|'global',index}].
 */
export function wasm({ imports = [], memory = null, tables = 1, globals = 1, funcs = 1, exports = [] } = {}) {
  const KIND = { func: 0, table: 1, memory: 2, global: 3 };
  const out = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
  out.push(...section(1, [1, 0x60, 0, 0])); // one type: () -> ()
  if (imports.length) {
    const body = [...u32(imports.length)];
    for (const imp of imports) {
      body.push(...str(imp.module), ...str(imp.name), KIND[imp.kind]);
      if (imp.kind === 'func') body.push(0);
      else if (imp.kind === 'memory') body.push(...(imp.maximum === undefined ? [0, ...u32(imp.initial ?? 1)] : [1, ...u32(imp.initial ?? 1), ...u32(imp.maximum)]));
      else if (imp.kind === 'table') body.push(0x70, 0, 0);
      else body.push(0x7f, 0);
    }
    out.push(...section(2, body));
  }
  if (funcs) out.push(...section(3, [...u32(funcs), ...Array(funcs).fill(0)]));
  if (tables) out.push(...section(4, [...u32(tables), ...Array(tables).fill(null).flatMap(() => [0x70, 0, 1])]));
  if (memory) out.push(...section(5, [1, ...(memory.maximum === undefined ? [0, ...u32(memory.initial)] : [1, ...u32(memory.initial), ...u32(memory.maximum)])]));
  if (globals) out.push(...section(6, [...u32(globals), ...Array(globals).fill(null).flatMap(() => [0x7f, 0, 0x41, 0, 0x0b])]));
  if (exports.length) {
    const body = [...u32(exports.length)];
    for (const e of exports) body.push(...str(e.name), KIND[e.kind], ...u32(e.index ?? 0));
    out.push(...section(7, body));
  }
  if (funcs) out.push(...section(10, [...u32(funcs), ...Array(funcs).fill(null).flatMap(() => [2, 0, 0x0b])]));
  return new Uint8Array(out);
}
/** A structurally valid WCLAP skeleton (never instantiated). */
export const validWclap = (extra = {}) => wasm({ memory: { initial: 2 }, exports: [{ name: 'memory', kind: 'memory' }, { name: 'clap_entry', kind: 'global' }, { name: 'malloc', kind: 'func' }, { name: '__indirect_function_table', kind: 'table' }], ...extra });

// ---------------------------------------------------------------- fake AudioWorkletGlobalScope
class FakePort {
  constructor() { this.sent = []; this.onmessage = null; }
  postMessage(message) { this.sent.push(message); }
  take(type) { const hit = this.sent.filter(m => m && m.type === type); this.sent = this.sent.filter(m => !(m && m.type === type)); return hit; }
}
let ProcessorClass = null;
export async function loadProcessorClass() {
  if (ProcessorClass) return ProcessorClass;
  globalThis.AudioWorkletProcessor = class { constructor() { this.port = new FakePort(); } };
  globalThis.registerProcessor = (name, cls) => { if (name === 'wclap-processor') ProcessorClass = cls; };
  globalThis.sampleRate = 48000; globalThis.currentFrame = 0; globalThis.currentTime = 0;
  await import('../src/plugins/wclap/wclap-processor.js');
  if (!ProcessorClass) throw new Error('wclap-processor did not register');
  return ProcessorClass;
}

/**
 * Create a processor around a real vendored plugin.
 * @param {{rel: string, bundle?: boolean, pluginId: string, sr?: number, options?: object}} o
 */
export async function createProcessor({ rel, bundle = false, pluginId, sr = 48000, options = {} }) {
  const { readBundle } = await import('../src/plugins/tar.js');
  const { validateWclapBytes } = await import('../src/plugins/wasm-scan.js');
  const raw = await readAsset(rel);
  const bytes = bundle ? (await readBundle(raw)).wasm : raw;
  const checked = validateWclapBytes(bytes);
  const module = await WebAssembly.compile(bytes);
  const Cls = await loadProcessorClass();
  globalThis.sampleRate = sr; globalThis.currentFrame = 0; globalThis.currentTime = 0;
  const proc = new Cls({ processorOptions: { module, info: { memory: checked.memory, wasi: checked.wasi, imports: checked.imports }, pluginId, ...options } });
  proc.port.sent = proc.port.sent ?? [];
  return proc;
}

/** Drive process() for `frames` frames in render quanta of `quantum`, feeding `input(frame, channel)` (or silence). Returns {out: Float32Array[2], frame}. */
export function run(proc, frames, { quantum = 128, input = null, startFrame = null, channels = 2, inChannels = 2 } = {}) {
  if (startFrame !== null) globalThis.currentFrame = startFrame;
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let done = 0; done < frames;) {
    const n = Math.min(quantum, frames - done);
    globalThis.currentTime = globalThis.currentFrame / globalThis.sampleRate;
    const inputs = input ? [Array.from({ length: inChannels }, (_, c) => Float32Array.from({ length: n }, (_, i) => input(globalThis.currentFrame + i, c)))] : [[]];
    const outputs = [Array.from({ length: channels }, () => new Float32Array(n))];
    const keep = proc.process(inputs, outputs);
    if (keep === false) return { out, frame: globalThis.currentFrame, stopped: true };
    for (let c = 0; c < channels; c++) out[c].set(outputs[0][c], done);
    done += n; globalThis.currentFrame += n;
  }
  return { out, frame: globalThis.currentFrame, stopped: false };
}
/** Request/reply over the fake port: sends `{type, reqId, ...}` and returns the reply message. */
export function rpc(proc, message) {
  const reqId = (rpc.n = (rpc.n ?? 0) + 1);
  proc.onMessage({ ...message, reqId });
  const at = proc.port.sent.findIndex(m => m && m.reqId === reqId);
  if (at < 0) throw new Error(`no reply to ${message.type}`);
  return proc.port.sent.splice(at, 1)[0];
}
export const rmsOf = (a, from = 0, to = a.length) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, to - from)); };
export const sameFloats = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
