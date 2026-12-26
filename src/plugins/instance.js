// Shared pieces of every PluginInstance (WCLAP, WAM, placeholder): the event emitter, lifecycle/status bookkeeping, host-wide live-instance
// statistics (leak checks), MIDI normalisation and the single-flight GUI helper. No DOM, no AudioWorklet: Node-testable. MIT.
import { LIMITS, PluginError } from './limits.js';

/** Counters for leak checks: `live` must be empty after every instance is disposed. */
export const hostStats = { created: 0, disposed: 0, live: new Set() };

/** Snapshot for diagnostics and QA. */
export function getHostStats() { return { created: hostStats.created, disposed: hostStats.disposed, live: hostStats.live.size, liveIds: [...hostStats.live].map(i => `${i.format}:${i.id}`) }; }

/** Contract version of the PluginInstance surface implemented here. */
export const CONTRACT_VERSION = 1;

/** Base class: emitter + status + dispose-once. Subclasses add the audio and GUI members. */
export class BaseInstance {
  #listeners = new Map(); #status = { state: 'loading', reason: '', code: '', warnings: [] }; #disposing = null;
  /** @param {{format: string, id: string, name: string, kind: 'instrument'|'effect', vendor?: string, version?: string}} meta */
  constructor({ format, id, name, kind, vendor = '', version = '' }) {
    this.contract = CONTRACT_VERSION; this.format = format; this.id = id; this.name = name; this.kind = kind; this.vendor = vendor; this.version = version;
    this.disposed = false;
    hostStats.created++; hostStats.live.add(this);
  }
  /** Subscribe to 'status' | 'params' | 'state' | 'latency' | 'gui' | 'error'. Returns an unsubscribe function. */
  on(type, fn) {
    if (typeof fn !== 'function') return () => {};
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type).add(fn);
    return () => this.off(type, fn);
  }
  off(type, fn) { this.#listeners.get(type)?.delete(fn); }
  emit(type, detail) { for (const fn of [...(this.#listeners.get(type) ?? [])]) { try { fn(detail); } catch { /* a listener must never break audio or the host */ } } }
  /** `{state: 'ready'|'placeholder'|'failed'|'disposed', reason, code, warnings}`: always explains why when it is not ready. */
  get status() { return this.#status; }
  setStatus(state, reason = '', code = '', warnings) {
    this.#status = Object.freeze({ state, reason: String(reason).slice(0, 400), code, warnings: warnings ?? this.#status.warnings });
    this.emit('status', this.#status);
  }
  addWarning(text) { if (this.#status.warnings.length < 8) this.setStatus(this.#status.state, this.#status.reason, this.#status.code, [...this.#status.warnings, String(text).slice(0, 300)]); }
  /** Idempotent. Runs `release()` once, then forgets listeners. Returns the same promise on every call. */
  dispose() {
    if (this.#disposing) return this.#disposing;
    this.disposed = true;
    this.#disposing = (async () => {
      try { await this.release(); } catch { /* best effort: dispose never throws */ }
      this.setStatus('disposed', 'disposed');
      this.#listeners.clear();
      hostStats.live.delete(this); hostStats.disposed++;
    })();
    return this.#disposing;
  }
  /**
   * Barrier: resolves once everything posted to the plugin so far (events, parameter changes) has been RECEIVED by its audio-thread half.
   * Needed on an OfflineAudioContext, where messages posted before startRendering() can arrive after block 0 (or after the render): call it
   * from a ctx.suspend() callback, then resume. A live AudioContext never needs it. Placeholders resolve immediately.
   */
  async sync() {}
  /** Subclass hook: stop audio, free the plugin. May be async. */
  async release() {}
}

/**
 * Normalise the MIDI shapes the rack and other callers use into `{status, d1, d2}` or null:
 * `[status, d1, d2]`, `{status, d1, d2}`, `{key, velocity (0..1), channel}` (note on) and a bare key number.
 */
export function normalizeMidi(arg, defaults = {}) {
  if (Array.isArray(arg) || ArrayBuffer.isView(arg)) {
    if (arg.length < 1 || arg.length > 3) return null;
    const [status, d1 = 0, d2 = 0] = arg;
    return midiParts(status, d1, d2);
  }
  if (typeof arg === 'number') return midiParts(0x90 | (defaults.channel ?? 0), arg, Math.round((defaults.velocity ?? 0.8) * 127));
  if (arg && typeof arg === 'object') {
    if (arg.status !== undefined) return midiParts(arg.status, arg.d1 ?? 0, arg.d2 ?? 0);
    if (arg.key !== undefined) {
      const velocity = Number.isFinite(arg.velocity) ? Math.min(1, Math.max(0, arg.velocity)) : (defaults.velocity ?? 0.8);
      return midiParts((defaults.off ? 0x80 : 0x90) | (arg.channel ?? defaults.channel ?? 0), arg.key, Math.round(velocity * 127));
    }
  }
  return null;
}
function midiParts(status, d1, d2) {
  if (![status, d1, d2].every(Number.isInteger) || status < 0x80 || status > 0xef || d1 < 0 || d1 > 127 || d2 < 0 || d2 > 127) return null;
  return { status, d1, d2 };
}

/**
 * Which notes this host started and when each one ends, so "all notes off" / "all sound off" (CC 123/120) can release every sounding note even in
 * plugins that only understand CLAP note events. A release can be sent ahead of its time; the note counts until then.
 */
export class NoteTracker {
  #ends = new Map(); // channel << 8 | key -> context time of its release (Infinity: none sent yet)
  noteOn(channel, key) { this.#ends.set((channel << 8) | key, Infinity); }
  noteOff(channel, key, time) { const code = (channel << 8) | key; if (this.#ends.has(code)) this.#ends.set(code, time); }
  /** @returns {Array<{channel: number, key: number}>} the notes of `channel` (null: every channel) that have not ended before `time`; they end then */
  drain(channel, time) {
    const out = [];
    for (const [code, end] of this.#ends) {
      const ch = code >> 8;
      if (end < time - 0.001 || (channel !== null && ch !== channel)) continue; // 1 ms: both times may fall on one sample frame
      out.push({ channel: ch, key: code & 0xff });
      this.#ends.set(code, time);
    }
    return out;
  }
}

/** Serialises async operations (GUI create/destroy) so they can never interleave. */
export class SerialQueue {
  #tail = Promise.resolve();
  run(task) { const result = this.#tail.then(task, task); this.#tail = result.catch(() => {}); return result; }
}

/** Throw PluginError('bad-state') unless `bytes` is a Uint8Array within the state cap. */
export function checkStateBytes(bytes, label = 'state') {
  if (!(bytes instanceof Uint8Array)) throw new PluginError('bad-state', `${label} must be a Uint8Array.`);
  if (bytes.length > LIMITS.maxStateBytes) throw new PluginError('bad-state', `${label} is ${bytes.length} bytes (limit ${LIMITS.maxStateBytes}).`);
  return bytes;
}

/** Byte-wise equality. */
export function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Parse the unit out of a CLAP value text such as "-6.0 dB" or "8000 Hz" (best effort, '' when none). */
export function unitFromText(text) {
  const match = typeof text === 'string' ? /^[-+]?\d[\d.,]*\s*([^\d\s].{0,11})$/.exec(text.trim()) : null;
  return match ? match[1].trim() : '';
}
