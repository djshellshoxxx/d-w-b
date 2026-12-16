// Plugin host limits and the one error type every plugin-side failure uses. No DOM, no Node APIs: runs in Node, a Worker and an AudioWorkletGlobalScope. MIT.

/**
 * Hard caps. Every size that comes from a plugin, a bundle, a user file or a project is checked against one of these.
 * @type {Readonly<Record<string, number>>}
 */
export const LIMITS = Object.freeze({
  maxWasmBytes: 16 * 1024 * 1024,        // one WebAssembly module
  maxDownloadBytes: 32 * 1024 * 1024,    // one fetched asset (wasm, tar.gz, js)
  maxJsBytes: 8 * 1024 * 1024,           // one WAM script
  maxTarEntries: 256,
  maxTarFileBytes: 16 * 1024 * 1024,
  maxTarTotalBytes: 32 * 1024 * 1024,    // decompressed (gzip bomb guard)
  maxTarPathLength: 200,
  maxMemoryPages: 2048,                  // 128 MiB: ceiling for a plugin's linear memory (declared maximum is clamped to it)
  maxStateBytes: 1024 * 1024,            // saved plugin state
  maxParams: 512,
  maxPluginsPerModule: 64,
  maxEventQueue: 4096,                   // scheduled-but-not-yet-due events inside one processor
  maxEventsPerMessage: 1024,
  maxEventsInFlight: 16384,              // main thread: events posted and not yet consumed by the processor
  maxOutEventsPerBlock: 64,
  maxWebviewMessageBytes: 1024 * 1024,
  maxWebviewMessagesPerSecond: 400,
  maxFrames: 1024,                       // plugin activate() max_frames_count (the processor chunks bigger render quanta)
  loadTimeoutMs: 20000,
  inspectTimeoutMs: 8000,
  maxStringBytes: 4096,                  // plugin-supplied C strings
  outputClamp: 256                       // |sample| ceiling written to the audio graph (non-finite becomes 0)
});

/** Every plugin-side failure carries a short machine-readable `code`. */
export class PluginError extends Error {
  /**
   * @param {string} code one of: bad-descriptor, not-found, unsupported, hash-mismatch, fetch-failed, too-large, bad-module, bad-bundle,
   *   untrusted, timeout, aborted, bad-state, failed, disposed, needs-isolation, unavailable
   * @param {string} message human-readable
   * @param {{cause?: unknown}} [options]
   */
  constructor(code, message, options) {
    super(message, options);
    this.name = code === 'aborted' ? 'AbortError' : 'PluginError';
    this.code = code;
  }
}

/** Normalise anything thrown into a PluginError (never returns a non-Error). */
export function asPluginError(error, fallbackCode = 'failed') {
  if (error instanceof PluginError) return error;
  if (error && typeof error === 'object' && error.name === 'AbortError') return new PluginError('aborted', String(error.message || 'aborted'), { cause: error });
  const message = error instanceof Error ? error.message : String(error);
  return new PluginError(fallbackCode, message.slice(0, 400) || 'unknown error', { cause: error });
}

/** Clamp a finite number into [lo, hi]; non-finite becomes `fallback`. */
export function clampNumber(value, lo, hi, fallback = lo) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(hi, Math.max(lo, value)) : fallback;
}
