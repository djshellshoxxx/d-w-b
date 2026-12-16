// PlaceholderInstance: what a rack device holds when a plugin is missing, corrupt, unsupported, untrusted, still not allowed, or timed out.
// It satisfies the whole PluginInstance contract so the rack never special-cases it:
//   effects  -> unity pass-through node, instruments -> silent node (gain 0)
//   saveState() returns the ORIGINAL saved bytes unchanged (loadState() keeps whatever the host hands it), so saving a project with a missing
//   plugin never loses that plugin's data
//   status explains why; retry() runs the load again and resolves with a fresh instance (the host swaps it in)
// Nothing here can throw into the audio thread: it owns at most one GainNode. MIT.
import { BaseInstance, checkStateBytes } from './instance.js';
import { LIMITS, PluginError, asPluginError } from './limits.js';

/** base64 -> bytes; null for anything that is not valid base64 or exceeds the cap (never throws). */
export function decodeBase64(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > Math.ceil(LIMITS.maxStateBytes * 4 / 3) + 4) return null;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) return null;
  try {
    const raw = atob(text), out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  } catch { return null; }
}

/** bytes -> base64 (chunked, no stack overflow on large state). */
export function encodeBase64(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export class PlaceholderInstance extends BaseInstance {
  #node = null; #state; #retry; #context;
  /**
   * @param {object} o
   * @param {{adapter?: string, pluginId?: string, state?: string}} [o.descriptor] the rack device's plugin descriptor
   * @param {object|null} [o.entry] registry entry when known
   * @param {BaseAudioContext|null} [o.context]
   * @param {unknown} o.error why (anything thrown; normalised to a PluginError)
   * @param {Uint8Array|null} [o.savedState] overrides descriptor.state
   * @param {(() => Promise<object>)|null} [o.retry]
   */
  constructor({ descriptor = {}, entry = null, context = null, error, savedState = null, retry = null }) {
    const cause = asPluginError(error ?? new PluginError('failed', 'plugin unavailable'));
    const kind = entry?.kind ?? (descriptor.kind === 'instrument' ? 'instrument' : 'effect');
    super({ format: entry?.adapter ?? (descriptor.adapter === 'wam' ? 'wam' : 'wclap'), id: String(entry?.id ?? descriptor.pluginId ?? 'unknown').slice(0, 128), name: entry?.name ?? String(descriptor.pluginId ?? 'Missing plugin').slice(0, 80), kind, vendor: entry?.vendor ?? '', version: entry?.version ?? String(descriptor.version ?? '') });
    this.placeholder = true;
    this.error = cause;
    this.params = Object.freeze([]);
    this.hasGui = false; this.hasNativeGui = false;
    this.#context = context; this.#retry = retry;
    this.#state = savedState instanceof Uint8Array ? savedState.slice() : (decodeBase64(descriptor.state) ?? new Uint8Array(0));
    this.#node = makeNode(context, kind);
    this.node = this.#node;
    this.inputs = Object.freeze(kind === 'effect' && this.#node ? { in: this.#node } : {});
    this.outputs = Object.freeze(this.#node ? { out: this.#node } : {});
    this.latencySamples = 0;
    this.setStatus('placeholder', cause.message, cause.code);
  }
  /** True when retry() can be attempted. */
  get retryable() { return typeof this.#retry === 'function' && !this.disposed; }
  /** Human-readable one-liner for a faceplate label. */
  get label() { return `${this.name}: ${this.status.reason}`.slice(0, 200); }
  async retry() {
    if (!this.retryable) throw new PluginError('unsupported', 'This placeholder cannot retry.');
    return this.#retry();
  }
  setParam() { return false; }
  getParam() { return NaN; }
  noteOn() { return false; }
  noteOff() { return false; }
  send() { return false; }
  allNotesOff() { return false; }
  async parameterPanel() { return { kind: 'parameters', title: this.name, controls: [] }; }
  /** The saved bytes, unchanged (a copy, so callers cannot mutate the stored original). */
  saveState() { return this.#state.slice(); }
  async refreshState() { return this.saveState(); }
  /** Keeps the blob the host restores into us: it is what saveState() returns next. Always succeeds, never interprets the bytes. */
  async loadState(bytes) { this.#state = checkStateBytes(bytes).slice(); return true; }
  async refreshParams() { return []; }
  async createGui(container) {
    const doc = container?.ownerDocument;
    if (!doc) return null;
    const box = doc.createElement('div');
    box.className = 'plugin-placeholder'; box.setAttribute('role', 'status');
    box.style.cssText = 'padding:12px;font:13px/1.4 system-ui,sans-serif;opacity:.9';
    const title = doc.createElement('strong'); title.textContent = `${this.name} is not running`;
    const why = doc.createElement('div'); why.textContent = this.status.reason;
    const keep = doc.createElement('div'); keep.textContent = `Its saved state (${this.#state.length} bytes) is kept and will be restored when the plugin is available.`;
    box.append(title, why, keep);
    container.appendChild(box);
    this.#box = box;
    return { kind: 'placeholder', element: box, destroy: () => this.destroyGui() };
  }
  #box = null;
  destroyGui() { this.#box?.remove(); this.#box = null; }
  async release() {
    this.destroyGui();
    try { this.#node?.disconnect(); } catch { /* not connected */ }
    this.#node = null; this.node = null; this.#retry = null; this.#context = null;
  }
}

function makeNode(context, kind) {
  try {
    if (!context || typeof context.createGain !== 'function') return null;
    const gain = context.createGain();
    gain.gain.value = kind === 'instrument' ? 0 : 1;
    return gain;
  } catch { return null; }
}
