// Main-thread side: compile a WCLAP once, inspect it, and wrap one plugin instance as an AudioWorkletNode.
import { WclapModule, inspectImports } from './wclap-core.mjs';

const added = new WeakSet();
export async function fetchWasm(url) { const r = await fetch(url); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`); return new Uint8Array(await r.arrayBuffer()); }

/** .wclap.tar.gz bundle -> { wasm: Uint8Array (module.wasm), files: {relativePath: Uint8Array} }. gzip via DecompressionStream, ustar parsed by hand (pax 'x'/'g' records skipped). */
export async function fetchBundle(url) {
  const r = await fetch(url); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const buf = new Uint8Array(await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()), files = {}, dec = new TextDecoder();
  for (let o = 0; o + 512 <= buf.length && buf[o];) {
    const field = (a, n) => dec.decode(buf.subarray(o + a, o + a + n)).replace(/\0.*$/s, ''), size = parseInt(field(124, 12), 8), type = String.fromCharCode(buf[o + 156] || 48);
    let name = field(0, 100); const prefix = field(345, 155); if (prefix) name = prefix + '/' + name;
    if (type === '0') files[name.replace(/^(\.\/)+/, '')] = buf.slice(o + 512, o + 512 + size);
    o += 512 + Math.ceil(size / 512) * 512;
  }
  const wasmPath = Object.keys(files).find(f => /(^|\/)module\.wasm$/.test(f)); if (!wasmPath) throw new Error('bundle has no module.wasm');
  return { wasm: files[wasmPath], files };
}

/** Descriptors + ports + params from a throwaway main-thread instance (like browser-test-host's plugins()). */
export async function inspectWclap(bytes) {
  const m = await WclapModule.load({ bytes }), out = [];
  for (const d of m.plugins()) { const p = m.createPlugin(d.id); out.push({ descriptor: d, audio: p.audioPorts(), notes: p.notePorts(), params: p.params(), hasWebview: !!p.ext['clap.webview/3'] }); p.destroy(); }
  const info = { imports: m.info.imports, sharedMemory: m.shared, clapVersion: m.clapVersion };
  m.deinit(); return { plugins: out, info };
}

export class WclapNode extends AudioWorkletNode {
  static async create(ctx, { bytes, pluginId, initialEvents, path, maximumMemoryPages }) {
    if (!added.has(ctx)) { await ctx.audioWorklet.addModule(new URL('./wclap-processor.js', import.meta.url)); added.add(ctx); }
    const module = await WebAssembly.compile(bytes), info = inspectImports(bytes);
    const meta = (await inspectWclap(bytes)).plugins.find(p => p.descriptor.id === pluginId);
    if (!meta) throw new Error('plugin not in module: ' + pluginId);
    const hasIn = meta.audio.inputs.length > 0;
    const node = new WclapNode(ctx, 'wclap-processor', { numberOfInputs: hasIn ? 1 : 0, numberOfOutputs: 1, outputChannelCount: [2],
      processorOptions: { module, info, pluginId, initialEvents, path, maximumMemoryPages } });
    node.meta = meta; node.errors = []; node.#init();
    return node;
  }
  #pending = new Map(); #req = 1; ready = null; outEvents = [];
  #init() {
    this.ready = new Promise((res, rej) => { this.#resolveReady = res; this.#rejectReady = rej; });
    this.port.onmessage = e => { const m = e.data;
      if (m.type === 'ready') this.#resolveReady(m); else if (m.type === 'error') { this.errors.push(m.message); this.#rejectReady(new Error(m.message)); this.dispatchEvent(Object.assign(new Event('wclap-error'), { message: m.message })); }
      else if (m.type === 'out-events') this.outEvents.push(...m.events);
      else if (m.type === 'webview-message') this.onWebviewMessage?.(m.bytes);
      else if (m.reqId) { this.#pending.get(m.reqId)?.(m); this.#pending.delete(m.reqId); } };
  }
  #resolveReady; #rejectReady;
  #rpc(msg, transfer) { const reqId = this.#req++; return new Promise(r => { this.#pending.set(reqId, r); this.port.postMessage({ ...msg, reqId }, transfer || []); }); }
  /** Events carry absolute AudioContext-clock seconds in `time`: { type:'note_on'|'note_off'|'param'|'midi', time, key, velocity, channel, id, value, bytes } */
  schedule(...events) { this.port.postMessage({ type: 'events', events }); }
  async saveState() { return (await this.#rpc({ type: 'save' })).bytes; }
  async loadState(bytes) { return (await this.#rpc({ type: 'load', bytes }, [bytes.buffer])).ok; }
  async params() { return (await this.#rpc({ type: 'params' })).params; }
  /** clap.webview/3: tell the plugin its UI is open and get the start URI (null if the plugin has no webview). */
  async openWebview() { return (await this.#rpc({ type: 'webview-open', open: true })).uri; }
  closeWebview() { this.port.postMessage({ type: 'webview-open', open: false, reqId: 0 }); }
  /** UI -> plugin bytes (ArrayBuffer/TypedArray from window.parent.postMessage in the webview). */
  webviewSend(data) { const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength); const copy = bytes.slice(); this.port.postMessage({ type: 'webview-receive', bytes: copy }, [copy.buffer]); }
  async dispose() { await this.#rpc({ type: 'dispose' }); this.disconnect(); }
}

/** Turns a bundle's `file:///plugin/<path>` start page into a self-contained srcdoc: relative <script src>/<link href>/<img src> are inlined or turned into data: URLs,
 *  so no service worker or file server is needed. Mount it in `<iframe sandbox="allow-scripts">` (opaque origin: plugin UI code cannot touch the host page). */
export function bundleToSrcdoc(files, uri) {
  const rel = decodeURIComponent(uri.replace(/^file:\/\/\/plugin\//, '').replace(/[?#].*/, '')), dir = rel.includes('/') ? rel.replace(/[^/]*$/, '') : '';
  const doc = new DOMParser().parseFromString(new TextDecoder().decode(files[rel]), 'text/html');
  const resolve = href => { const parts = (dir + href).split('/'), out = []; for (const x of parts) { if (x === '..') out.pop(); else if (x && x !== '.') out.push(x); } return out.join('/'); };
  const mime = f => /\.js$/.test(f) ? 'text/javascript' : /\.css$/.test(f) ? 'text/css' : /\.svg$/.test(f) ? 'image/svg+xml' : /\.png$/.test(f) ? 'image/png' : /\.woff2$/.test(f) ? 'font/woff2' : 'application/octet-stream';
  const dataUrl = f => { let b = ''; for (const x of files[f]) b += String.fromCharCode(x); return `data:${mime(f)};base64,${btoa(b)}`; };
  for (const el of doc.querySelectorAll('script[src]')) { const f = resolve(el.getAttribute('src')); if (!files[f]) continue; el.removeAttribute('src'); el.textContent = new TextDecoder().decode(files[f]).replace(/<\/script/gi, '<\\/script'); }
  for (const el of doc.querySelectorAll('link[rel=stylesheet][href]')) { const f = resolve(el.getAttribute('href')); if (!files[f]) continue; const st = doc.createElement('style'); st.textContent = new TextDecoder().decode(files[f]); el.replaceWith(st); }
  for (const el of doc.querySelectorAll('img[src]')) { const f = resolve(el.getAttribute('src')); if (files[f]) el.setAttribute('src', dataUrl(f)); }
  return '<!doctype html>' + doc.documentElement.outerHTML;
}
