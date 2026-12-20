// WCLAP editors: the clap.webview/3 bridge (sandboxed iframe, validated + rate-limited messages) and the automatic parameter panel used when a
// plugin has no webview. Pure helpers are exported separately so they can be tested without a DOM. MIT.
//
// Iframe policy: `sandbox="allow-scripts"` only (no allow-same-origin: the plugin UI gets an opaque origin and cannot touch this page, its
// storage or its cookies), `srcdoc` built from the plugin's own bundle files with every external reference inlined, and a CSP meta that
// forbids all network access (connect/img/font/frame only from data:). Messages are accepted only from that iframe's window, only as
// ArrayBuffer / typed arrays, at most LIMITS.maxWebviewMessageBytes each and LIMITS.maxWebviewMessagesPerSecond per second.
import { LIMITS, PluginError } from '../limits.js';
export { buildParameterPanel, mountParameterPanel } from '../panel.js';

export const WEBVIEW_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";
export const WEBVIEW_SANDBOX = 'allow-scripts';

/** Only `file:///plugin/<path>` start addresses are served from the bundle. Returns the bundle-relative path or null (http(s), data:, traversal ... are refused). */
export function webviewPathFromUri(uri) {
  if (typeof uri !== 'string' || uri.length > 1024) return null;
  const match = /^file:\/\/\/plugin\/([^?#]*)(?:[?#].*)?$/.exec(uri);
  if (!match) return null;
  let path;
  try { path = decodeURIComponent(match[1]); } catch { return null; }
  if (!path || path.includes('\\') || path.includes('\0') || path.startsWith('/') || path.split('/').some(part => part === '..' || part === '')) return null;
  return path;
}

/** Resolve a reference found inside the page at `dir` (bundle-relative, with trailing slash or empty) against the bundle root. Returns null when it escapes or is external. */
export function resolveBundleRef(dir, href) {
  if (typeof href !== 'string' || !href || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('#')) return null;
  const clean = href.replace(/[?#].*$/, '');
  const out = [];
  for (const part of (clean.startsWith('/') ? clean.slice(1) : dir + clean).split('/')) {
    if (part === '..') { if (!out.length) return null; out.pop(); } else if (part && part !== '.') out.push(part);
  }
  return out.length ? out.join('/') : null;
}

const MIME = { js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', woff2: 'font/woff2', woff: 'font/woff' };
const mimeOf = path => MIME[String(path).split('.').pop().toLowerCase()] ?? 'application/octet-stream';
const decode = bytes => new TextDecoder().decode(bytes);
function dataUrl(path, bytes) { let text = ''; for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return `data:${mimeOf(path)};base64,${btoa(text)}`; }
const bundleFile = (files, path) => (files instanceof Map ? files.get(path) : Object.hasOwn(files, path) ? files[path] : undefined);

/**
 * Build the iframe `srcdoc` for a plugin UI. `readFile(path)` returns the bytes of a bundle file (or null); it may be async (bundle first, then the plugin's own
 * clap.webview get_resource). Needs DOMParser (browsers). Throws PluginError when the start page cannot be read.
 * @param {string} uri file:///plugin/... start address
 * @param {(path: string) => Promise<Uint8Array|null>|Uint8Array|null} readFile
 */
export async function buildSrcdoc(uri, readFile) {
  const path = webviewPathFromUri(uri);
  if (!path) throw new PluginError('unsupported', 'The plugin editor address is not a bundled page (only file:///plugin/... pages are shown).');
  const page = await readFile(path);
  if (!page || page.length > LIMITS.maxJsBytes) throw new PluginError('unsupported', 'The plugin editor page could not be read from the plugin.');
  if (typeof DOMParser === 'undefined') throw new PluginError('unavailable', 'DOMParser is not available.');
  const doc = new DOMParser().parseFromString(decode(page), 'text/html');
  const dir = path.includes('/') ? path.replace(/[^/]*$/, '') : '';
  const csp = doc.createElement('meta');
  csp.setAttribute('http-equiv', 'Content-Security-Policy'); csp.setAttribute('content', WEBVIEW_CSP);
  doc.head.insertBefore(csp, doc.head.firstChild);
  let budget = LIMITS.maxTarTotalBytes;
  const take = async ref => { const target = resolveBundleRef(dir, ref); const bytes = target ? await readFile(target) : null; if (bytes) { budget -= bytes.length; if (budget < 0) throw new PluginError('too-large', 'The plugin editor is too large.'); } return bytes ? { target, bytes } : null; };
  for (const el of [...doc.querySelectorAll('script[src]')]) {
    const file = await take(el.getAttribute('src')); el.removeAttribute('src');
    el.textContent = file ? decode(file.bytes).replace(/<\/script/gi, '<\\/script') : '';
  }
  for (const el of [...doc.querySelectorAll('link[rel~=stylesheet][href]')]) {
    const file = await take(el.getAttribute('href'));
    if (!file) { el.remove(); continue; }
    const style = doc.createElement('style'); style.textContent = decode(file.bytes); el.replaceWith(style);
  }
  for (const el of [...doc.querySelectorAll('img[src], source[src], image[href]')]) {
    const attr = el.hasAttribute('src') ? 'src' : 'href', ref = el.getAttribute(attr);
    if (/^data:/i.test(ref)) continue;
    const file = await take(ref);
    if (file) el.setAttribute(attr, dataUrl(file.target, file.bytes)); else el.removeAttribute(attr);
  }
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

/** Sync compat helper for pre-extracted file maps (research harness). `files`: object or Map of path -> bytes. */
export function bundleToSrcdoc(files, uri) {
  // buildSrcdoc is async only because readFile may be; with an in-memory map every await resolves immediately, so run it to completion synchronously is impossible:
  // return the promise (callers in the harness already `await` page.evaluate results).
  return buildSrcdoc(uri, path => bundleFile(files, path) ?? null);
}

/** Token bucket: `take()` is true for at most `perSecond` calls per rolling second. */
export class RateLimiter {
  constructor(perSecond = LIMITS.maxWebviewMessagesPerSecond, now = () => Date.now()) { this.perSecond = perSecond; this.now = now; this.tokens = perSecond; this.last = now(); this.dropped = 0; }
  take() {
    const t = this.now();
    this.tokens = Math.min(this.perSecond, this.tokens + ((t - this.last) / 1000) * this.perSecond); this.last = t;
    if (this.tokens < 1) { this.dropped++; return false; }
    this.tokens -= 1; return true;
  }
}

/** Accept ArrayBuffer / typed-array payloads up to the cap; everything else (strings, objects, blobs, oversized buffers) is refused. Returns bytes or null. */
export function validateWebviewMessage(data, maxBytes = LIMITS.maxWebviewMessageBytes) {
  if (data instanceof ArrayBuffer) return data.byteLength <= maxBytes ? new Uint8Array(data) : null;
  if (ArrayBuffer.isView(data) && !(data instanceof DataView)) return data.byteLength <= maxBytes ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
  return null;
}

/**
 * Show a plugin's own editor in a sandboxed iframe. Resolves to `null` when the plugin has no usable webview (callers fall back to the parameter panel).
 * @param {object} o
 * @param {HTMLElement} o.container where the iframe goes
 * @param {object} o.node WclapNode (openWebview, closeWebview, webviewSend, webviewResource, onWebviewMessage)
 * @param {Map<string, Uint8Array>|object} [o.files] bundle files (preferred over the plugin's get_resource)
 * @param {{width?: number, height?: number}} [o.size]
 * @returns {Promise<{element: HTMLIFrameElement, destroy: () => void, kind: 'webview'}|null>}
 */
export async function createWebviewEditor({ container, node, files, size = {}, document: doc = globalThis.document, window: win = globalThis.window, shouldAbort = () => false }) {
  const uri = await node.openWebview();
  if (!uri) { node.closeWebview(); return null; }
  let srcdoc;
  try {
    srcdoc = await buildSrcdoc(uri, async path => {
      const own = files ? bundleFile(files, path) : undefined;
      if (own) return own;
      const res = await node.webviewResource(path);
      return res?.bytes ?? null;
    });
  } catch (error) { node.closeWebview(); if (error instanceof PluginError && error.code === 'unsupported') return null; throw error; }
  if (shouldAbort()) { node.closeWebview(); return null; }
  const frame = doc.createElement('iframe');
  frame.setAttribute('sandbox', WEBVIEW_SANDBOX);
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.setAttribute('allow', '');
  frame.setAttribute('title', 'Plugin editor');
  frame.setAttribute('csp', WEBVIEW_CSP); // Chromium enforces this on the frame itself, in addition to the meta CSP inside srcdoc
  frame.style.cssText = `border:0;display:block;width:${Math.max(120, Math.min(4096, Math.round(size.width ?? 480)))}px;height:${Math.max(80, Math.min(4096, Math.round(size.height ?? 320)))}px;max-width:100%;background:transparent`;
  const limiter = new RateLimiter();
  const onMessage = event => {
    if (event.source !== frame.contentWindow || event.origin !== 'null') return;
    const bytes = validateWebviewMessage(event.data);
    if (!bytes || !limiter.take()) return;
    node.webviewSend(bytes);
  };
  win.addEventListener('message', onMessage);
  node.onWebviewMessage = bytes => {
    const target = frame.contentWindow;
    if (!target) return;
    const copy = bytes.buffer.byteLength === bytes.length ? bytes.buffer : bytes.slice().buffer;
    try { target.postMessage(copy, '*', [copy]); } catch { /* frame gone */ }
  };
  frame.srcdoc = srcdoc;
  container.appendChild(frame);
  let destroyed = false;
  return {
    kind: 'webview', element: frame, limiter,
    destroy() {
      if (destroyed) return; destroyed = true;
      win.removeEventListener('message', onMessage);
      node.onWebviewMessage = null;
      try { node.closeWebview(); } catch { /* node gone */ }
      frame.remove(); frame.srcdoc = '';
    }
  };
}
