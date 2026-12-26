// AudioWorkletGlobalScope side of the WCLAP host. One processor instance = one CLAP plugin instance (own wasm instance + memory).
// Loaded with audioWorklet.addModule(); static ES imports are allowed in worklet modules. No timers, no fetch, no DOM here.
//
// Robustness (WS-E2): render quanta of any size are processed in chunks of at most `chunkFrames` (<= `maxFrames` given to activate()), events
// are split at chunk boundaries so their sample offsets stay exact, non-finite output is zeroed and |x| is clamped, a trap or a run of
// CLAP_PROCESS_ERROR turns the unit into a fail-safe (effects pass audio through, instruments are silent) and is reported once, the event
// queue and every message rate are capped, and nothing here ever throws out of process().
import { WclapModule } from './wclap-core.mjs';
import { LIMITS } from '../limits.js';

const EVENT_TYPES = new Set(['note_on', 'note_off', 'note_choke', 'param', 'midi']);
const PROCESS_ERROR = 0;
const MAX_CONSECUTIVE_ERRORS = 16;
const MAX_SPLITS = 32; // sub-block splits per render quantum
const TICK_SECONDS = 0.25;

const clampInt = (value, lo, hi, fallback) => (typeof value === 'number' && Number.isFinite(value) ? Math.min(hi, Math.max(lo, Math.trunc(value))) : fallback);

class WclapProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.queue = [];                 // [{frame, ev}] sorted by absolute audio frame
    this.failed = null; this.disposed = false; this.dirtyState = false; this.latencyDirty = false;
    this.maxFrames = clampInt(o.maxFrames, 1, 8192, LIMITS.maxFrames);
    this.chunk = clampInt(o.chunkFrames, 1, this.maxFrames, this.maxFrames);
    this.memoryCapBytes = clampInt(o.maximumMemoryPages, 1, LIMITS.maxMemoryPages, LIMITS.maxMemoryPages) * 65536;
    this.unboundedMemory = !!(o.info && !o.info.memory);
    this.stats = { blocks: 0, consumed: 0, dropped: 0, errors: 0, consecutiveErrors: 0, messagesDropped: 0, logs: 0 };
    this.budget = 200; this.budgetEpoch = 0; this.nextTick = 0;
    this.outAccum = [];
    this.inCh = 0; this.outCh = 0;
    try {
      this.mod = WclapModule.fromCompiled({ module: o.module, info: o.info, path: o.path || '/plugin', maximumMemoryPages: this.memoryCapBytes / 65536,
        onLog: (fd, text) => { if (this.stats.logs++ < 32) this.port.postMessage({ type: 'log', fd, text: String(text).slice(0, 512) }); } });
      this.plugin = this.mod.createPlugin(String(o.pluginId));
      this.plugin.on('webview-message', bytes => this.sendLimited({ type: 'webview-message', bytes }, [bytes.buffer]))
        .on('state-dirty', () => { this.dirtyState = true; }).on('params-rescan', flags => this.sendLimited({ type: 'params-rescan', flags }))
        .on('latency-changed', () => { this.latencyDirty = true; });
      this.plugin.activate(sampleRate, 1, this.maxFrames);
      if (!this.plugin.startProcessing()) throw new Error('plugin.start_processing returned false');
      this.inCh = this.plugin.ports.inputs.length ? this.plugin.ports.inputs[0].channels : 0;
      this.outCh = this.plugin.ports.outputs.length ? this.plugin.ports.outputs[0].channels : 0;
      this.scratchOut = [Array.from({ length: this.outCh }, () => new Float32Array(this.maxFrames))];
      for (const e of Array.isArray(o.initialEvents) ? o.initialEvents.slice(0, LIMITS.maxEventsPerMessage) : []) this.schedule(e);
      this.port.postMessage({ type: 'ready', sampleRate, inCh: this.inCh, outCh: this.outCh, maxFrames: this.maxFrames, chunkFrames: this.chunk, ...this.describe() });
    } catch (error) { this.fail(error); }
    this.port.onmessage = event => this.onMessage(event.data);
  }

  describe() {
    const p = this.plugin;
    return { descriptor: p.descriptor ?? null, audio: p.ports, notes: p.notePorts(), params: p.params(), paramsTruncated: !!p.paramsTruncated, latency: p.latency(),
      hasWebview: !!p.ext['clap.webview/3'], hasGui: !!p.ext['clap.gui'], hasState: !!p.ext['clap.state'], memoryBytes: this.mod.memoryBytes() };
  }

  fail(error) {
    if (this.failed) return;
    this.failed = String((error && (error.stack || error.message)) || error).slice(0, 600);
    try { this.port.postMessage({ type: 'error', message: this.failed }); } catch { /* port closed */ }
  }

  /** Message budget: at most 200 plugin-originated messages per second of audio; the rest are dropped and counted. */
  sendLimited(message, transfer) {
    if (currentFrame - this.budgetEpoch >= sampleRate) { this.budgetEpoch = currentFrame; this.budget = 200; }
    if (this.budget <= 0) { this.stats.messagesDropped++; return false; }
    this.budget--;
    try { this.port.postMessage(message, transfer || []); } catch { this.stats.messagesDropped++; return false; }
    return true;
  }

  schedule(e) { // e.time: seconds on the AudioContext clock; missing/past => next block
    if (e?.type === 'cancel') { this.cancelNotes(e); return; }
    if (!e || typeof e !== 'object' || !EVENT_TYPES.has(e.type)) { this.stats.dropped++; return; }
    if (this.queue.length >= LIMITS.maxEventQueue) { this.stats.dropped++; return; }
    const frame = typeof e.time === 'number' && Number.isFinite(e.time) ? Math.round(e.time * sampleRate) : 0;
    const item = { frame, ev: e };
    let i = this.queue.length; while (i > 0 && this.queue[i - 1].frame > frame) i--; this.queue.splice(i, 0, item);
  }

  /** Take back the note events waiting for `time` or later (channel null: every channel). They and the cancel itself count as consumed, or the page would think they are still in flight. */
  cancelNotes({ time, channel = null }) {
    const from = Number.isFinite(time) ? Math.round(time * sampleRate) : 0, before = this.queue.length;
    this.queue = this.queue.filter(({ frame, ev }) => frame < from || !ev.type.startsWith('note_') || (channel !== null && (ev.channel ?? 0) !== channel));
    this.stats.consumed += before - this.queue.length + 1;
  }

  onMessage(m) {
    if (!m || typeof m !== 'object' || typeof m.type !== 'string') return;
    if (this.disposed) { if (m.reqId) this.port.postMessage({ type: 'disposed', reqId: m.reqId }); return; }
    try {
      if (m.type === 'dispose') { this.dispose(m.reqId); return; }
      if (this.failed) { if (m.reqId) this.reply(m, { error: this.failed }); return; }
      switch (m.type) {
        case 'events': { if (Array.isArray(m.events)) { const n = Math.min(m.events.length, LIMITS.maxEventsPerMessage); this.stats.dropped += m.events.length - n; for (let i = 0; i < n; i++) this.schedule(m.events[i]); } break; }
        case 'save': { const bytes = this.plugin.saveState(); this.reply(m, { type: 'state', bytes, error: bytes ? undefined : 'plugin did not return state (or it exceeded the limit)' }, bytes ? [bytes.buffer] : []); break; }
        case 'load': { const ok = m.bytes instanceof Uint8Array && m.bytes.length <= LIMITS.maxStateBytes && this.plugin.loadState(m.bytes, clampInt(m.maxChunk, 1, 1 << 30, 1 << 30)); this.reply(m, { type: 'loaded', ok }); break; }
        case 'params': this.reply(m, { type: 'params', params: this.plugin.params(), paramsTruncated: !!this.plugin.paramsTruncated }); break;
        case 'texts': { const items = Array.isArray(m.items) ? m.items.slice(0, 64) : []; this.reply(m, { type: 'texts', texts: items.map(it => (Array.isArray(it) && Number.isFinite(it[0]) && Number.isFinite(it[1]) ? this.plugin.paramText(it[0] >>> 0, it[1]) : null)) }); break; }
        case 'diag': this.reply(m, { type: 'diag', ...this.stats, queued: this.queue.length, memoryBytes: this.mod.memoryBytes(), failed: this.failed, queueHead: this.queue.slice(0, 3).map(q => ({ frame: q.frame, type: q.ev.type, key: q.ev.key })), currentFrame }); break;
        case 'webview-open': { const wv = this.plugin.webview(); this.plugin.setWebviewOpen(!!m.open && !!wv); this.reply(m, { type: 'webview-uri', uri: wv ? wv.uri : null }); break; }
        case 'webview-receive': { const wv = this.plugin.webviewOpen ? this.plugin.webview() : null; if (wv && m.bytes instanceof Uint8Array) wv.send(m.bytes); break; }
        case 'webview-resource': { const wv = this.plugin.webview(); const r = wv && typeof m.path === 'string' && m.path.length < 512 ? wv.resource(m.path) : null; this.reply(m, { type: 'webview-resource', ok: !!r, mime: r?.mime ?? '', bytes: r?.bytes ?? null }, r ? [r.bytes.buffer] : []); break; }
        default: break;
      }
      this.checkMemory();
    } catch (error) { this.fail(error); if (m.reqId) this.reply(m, { error: this.failed }); }
  }

  reply(m, payload, transfer) { if (m.reqId) this.port.postMessage({ ...payload, reqId: m.reqId }, transfer || []); }

  checkMemory() {
    if (this.unboundedMemory && this.mod && this.mod.memoryBytes() > this.memoryCapBytes) throw new Error(`plugin memory exceeded ${this.memoryCapBytes / 1048576} MiB`);
  }

  dispose(reqId) {
    this.disposed = true;
    try { this.plugin?.stopProcessing(); } catch { /* ignore: the plugin is going away */ }
    try { this.plugin?.destroy(); } catch { /* ignore */ }
    try { this.mod?.deinit(); } catch { /* ignore */ }
    this.plugin = null; this.mod = null; this.queue.length = 0; this.scratchOut = null; this.outAccum.length = 0;
    try { this.port.postMessage({ type: 'disposed', reqId }); } catch { /* port closed */ }
  }

  /** Fail-safe audio: effects pass their input through (mono is duplicated), instruments and silence stay silent. */
  failSafe(inp, out, frames) {
    if (!inp.length || !inp[0] || !inp[0].length) return;
    for (let c = 0; c < out.length; c++) { const src = inp[Math.min(c, inp.length - 1)]; if (src && src.length === frames) out[c].set(src); }
  }

  process(inputs, outputs) {
    if (this.disposed) return false;
    const out = outputs && outputs[0];
    if (!out || !out.length) return true;
    const frames = out[0].length, inp = (inputs && inputs[0]) || [];
    if (this.failed || !this.plugin) { this.failSafe(inp, out, frames); return true; }
    const f0 = currentFrame;
    try {
      // Segments never exceed `chunk` frames and also end where the next queued event begins, so a plugin that applies every event of a call at its
      // start still lands parameter changes and notes on the exact sample. Past MAX_SPLITS the remaining events of the chunk ride in one call with offsets.
      let splits = 0;
      for (let off = 0; off < frames;) {
        const chunkEnd = Math.min(frames, off + this.chunk), base = f0 + off, events = [];
        while (this.queue.length && this.queue[0].frame <= base) { const { ev } = this.queue.shift(); events.push({ ...ev, time: 0 }); this.stats.consumed++; }
        let end = chunkEnd;
        if (this.queue.length && this.queue[0].frame < f0 + chunkEnd) {
          if (splits < MAX_SPLITS) { end = this.queue[0].frame - f0; splits++; }
          else while (this.queue.length && this.queue[0].frame < f0 + chunkEnd) { const { frame, ev } = this.queue.shift(); events.push({ ...ev, time: Math.max(0, frame - base) }); this.stats.consumed++; }
        }
        const n = end - off;
        let ins = [];
        if (this.inCh && inp.length) { const chans = []; for (let c = 0; c < this.inCh; c++) { const src = inp[Math.min(c, inp.length - 1)]; chans.push(src && src.length === frames ? src.subarray(off, off + n) : null); } ins = [chans]; }
        const status = this.plugin.process({ frames: n, inputs: ins, outputs: this.scratchOut, events });
        if (status === PROCESS_ERROR) { if (++this.stats.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) throw new Error(`plugin returned CLAP_PROCESS_ERROR ${MAX_CONSECUTIVE_ERRORS} times in a row`); this.stats.errors++; off = end; continue; }
        this.stats.consecutiveErrors = 0;
        if (this.outCh) {
          const clamp = LIMITS.outputClamp;
          for (let c = 0; c < out.length; c++) {
            const s = this.scratchOut[0][Math.min(c, this.outCh - 1)], d = out[c];
            for (let i = 0; i < n; i++) { const v = s[i]; d[off + i] = v - v === 0 ? (v > clamp ? clamp : v < -clamp ? -clamp : v) : 0; }
          }
        }
        const oe = this.plugin.outEvents;
        if (oe.length) { for (const e of oe) if ((e.type === 'param' || e.type === 'note_end') && this.outAccum.length < LIMITS.maxOutEventsPerBlock) this.outAccum.push({ ...e, time: e.time + off }); this.plugin.outEvents = []; }
        off = end;
      }
      this.stats.blocks++;
      this.checkMemory();
      if (this.outAccum.length) { this.sendLimited({ type: 'out-events', events: this.outAccum }); this.outAccum = []; }
      if (this.dirtyState) { this.dirtyState = false; this.sendLimited({ type: 'state-dirty' }); }
      if (this.latencyDirty) { this.latencyDirty = false; this.sendLimited({ type: 'latency', samples: this.plugin.latency() }); }
      if (currentTime >= this.nextTick) {
        this.nextTick = currentTime + TICK_SECONDS;
        this.port.postMessage({ type: 'tick', consumed: this.stats.consumed, dropped: this.stats.dropped, queued: this.queue.length, blocks: this.stats.blocks, errors: this.stats.errors, memoryBytes: this.mod.memoryBytes() });
      }
    } catch (error) {
      this.fail(error);
      for (let c = 0; c < out.length; c++) out[c].fill(0);
      this.failSafe(inp, out, frames);
    }
    return true; // never return false for a live plugin: the node would be dropped (CLAP_PROCESS_SLEEP is only a hint)
  }
}
registerProcessor('wclap-processor', WclapProcessor);
