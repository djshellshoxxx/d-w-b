// AudioWorkletGlobalScope side of the WCLAP host. One processor instance = one CLAP plugin instance (own wasm instance + memory).
// Loaded with audioWorklet.addModule(); static ES imports are allowed in worklet modules. No timers, no fetch, no DOM here.
import { WclapModule } from './wclap-core.mjs';

const MAX_FRAMES = 512; // activate() max_frames_count; render quantum is 128 today (larger if the context requests renderSizeHint)

class WclapProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions;
    this.queue = []; // [{frame, ev}] sorted by frame; frame = absolute audio frame (seconds * sampleRate)
    this.failed = null; this.disposed = false; this.dirtyState = false;
    try {
      this.mod = WclapModule.fromCompiled({ module: o.module, info: o.info, path: o.path || '/plugin', maximumMemoryPages: o.maximumMemoryPages });
      this.plugin = this.mod.createPlugin(o.pluginId);
      this.plugin.on('webview-message', bytes => this.port.postMessage({ type: 'webview-message', bytes }, [bytes.buffer]))
        .on('state-dirty', () => { this.dirtyState = true; }).on('params-rescan', f => this.port.postMessage({ type: 'params-rescan', flags: f }));
      this.plugin.activate(sampleRate, 1, MAX_FRAMES);
      this.plugin.startProcessing();
      this.inCh = this.plugin.ports.inputs.reduce((n, p) => n + p.channels, 0) ? this.plugin.ports.inputs[0].channels : 0;
      this.outCh = this.plugin.ports.outputs[0]?.channels ?? 0;
      this.scratchOut = [Array.from({ length: this.outCh }, () => new Float32Array(MAX_FRAMES))];
      this.scratchIn = [Array.from({ length: this.inCh }, () => new Float32Array(MAX_FRAMES))];
      for (const e of o.initialEvents || []) this.schedule(e);
      this.port.postMessage({ type: 'ready', sampleRate, outCh: this.outCh, inCh: this.inCh });
    } catch (e) { this.fail(e); }
    this.port.onmessage = ev => this.onMessage(ev.data);
  }
  fail(e) { this.failed = String(e && e.stack || e); this.port.postMessage({ type: 'error', message: this.failed }); }
  schedule(e) { // e.time: seconds on the AudioContext clock; missing/past => next block
    const frame = e.time == null ? 0 : Math.round(e.time * sampleRate); const item = { frame, ev: e };
    let i = this.queue.length; while (i > 0 && this.queue[i - 1].frame > frame) i--; this.queue.splice(i, 0, item);
  }
  onMessage(m) {
    if (this.failed || this.disposed) return;
    try {
      switch (m.type) {
        case 'events': for (const e of m.events) this.schedule(e); break;
        case 'save': { const bytes = this.plugin.saveState(); this.port.postMessage({ type: 'state', reqId: m.reqId, bytes }, bytes ? [bytes.buffer] : []); break; }
        case 'load': this.port.postMessage({ type: 'loaded', reqId: m.reqId, ok: this.plugin.loadState(m.bytes) }); break;
        case 'params': this.port.postMessage({ type: 'params', reqId: m.reqId, params: this.plugin.params() }); break;
        case 'webview-open': { const wv = this.plugin.webview(); this.plugin.setWebviewOpen(m.open); this.port.postMessage({ type: 'webview-uri', reqId: m.reqId, uri: wv ? wv.uri : null }); break; }
        case 'webview-receive': { const wv = this.plugin.webview(); if (wv) wv.send(m.bytes); break; }
        case 'dispose': this.disposed = true; this.plugin.stopProcessing(); this.plugin.destroy(); this.mod.deinit(); this.port.postMessage({ type: 'disposed', reqId: m.reqId }); break;
      }
    } catch (e) { this.fail(e); }
  }
  process(inputs, outputs) {
    if (this.disposed) return false;
    const out = outputs[0]; if (!out || !out.length) return true;
    if (this.failed || !this.plugin) return true; // silence; error already reported
    const frames = out[0].length, f0 = currentFrame, events = [];
    while (this.queue.length && this.queue[0].frame < f0 + frames) { const { frame, ev } = this.queue.shift(); events.push({ ...ev, time: Math.max(0, frame - f0) }); }
    try {
      const inp = inputs[0] || [];
      for (let c = 0; c < this.inCh; c++) { const src = inp.length ? inp[Math.min(c, inp.length - 1)] : null; if (src) this.scratchIn[0][c].set(src); else this.scratchIn[0][c].fill(0, 0, frames); }
      this.plugin.process({ frames, inputs: this.inCh ? this.scratchIn : [], outputs: this.scratchOut, events });
      for (let c = 0; c < out.length; c++) if (this.outCh) out[c].set(this.scratchOut[0][Math.min(c, this.outCh - 1)].subarray(0, frames));
      if (this.plugin.outEvents.length) { this.port.postMessage({ type: 'out-events', events: this.plugin.outEvents }); this.plugin.outEvents = []; }
      if (this.dirtyState) { this.dirtyState = false; this.port.postMessage({ type: 'state-dirty' }); }
    } catch (e) { this.fail(e); }
    return true; // never return false for a live plugin: the node would be dropped (CLAP_PROCESS_SLEEP is only a hint)
  }
}
registerProcessor('wclap-processor', WclapProcessor);
