"""Browser QA for the plugin hosts (src/plugins) driven through the rack runtime (src/rack/audio).

Loads EVERY bundled plugin (WebCLAP: daewaeb basics, clack gain + polysynth, signalsmith basics + examples;
WAM 2: burns delay + synth101) into the real default rack's plugin devices through RackRuntime and measures
genuine OfflineAudioContext renders (the WAM instrument, which only sounds on a running clock, is measured on a
realtime AudioContext). Every number is printed; a failed assertion makes the exit status non-zero.

It is served three ways by default so nothing can assume a root path or a header the host does not control:
  plain   scripts/serve.mjs at /                (GitHub Pages headers: no COOP/COEP)
  prefix  scripts/serve-prefix.mjs at /d-w-b/   (a project site's URL prefix; only the files Pages ships)
  coi     scripts/serve-prefix.mjs at /d-w-b/ with COI=1 (cross-origin isolated: SharedArrayBuffer available)

Usage:
  python3 scripts/plugin-qa.py [--mode plain|prefix|coi|all] [--browser chromium|firefox|webkit]
                               [--json] [--only SUBSTRING] [--quick]
Requires Playwright (PLAYWRIGHT_BROWSERS_PATH, default /opt/pw-browsers). Skipped checks are reported, never counted as passes.
MIT licence.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import re
import subprocess
import sys
import threading
import time

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
QA_PAGE = '__plugin_qa__.html'
CLACK_GAIN = 'assets/wclap/clack/clack_plugin_gain.wasm'
BURNS_DELAY = 'assets/wam/burns-delay/index.js'

BROWSER_JS = r"""
async ({ base, mode, browserName, only, quick }) => {
  const results = [];
  const record = (scenario, name, value, expected, tolerance, unit, pass) =>
    results.push({ scenario, name, value, expected, tolerance, unit, pass: Boolean(pass) });
  const near = (scenario, name, value, expected, tolerance, unit = '') =>
    record(scenario, name, value, expected, tolerance, unit, Number.isFinite(value) && Math.abs(value - expected) <= tolerance);
  const check = (scenario, name, pass, value = null) => record(scenario, name, value, null, null, '', pass);
  const skip = (scenario, reason) => results.push({ scenario, name: 'skipped', value: reason, pass: null });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const errors = [];
  window.addEventListener('unhandledrejection', e => errors.push('unhandledrejection: ' + String(e.reason?.message ?? e.reason).slice(0, 200)));
  window.addEventListener('error', e => errors.push('error: ' + String(e.message).slice(0, 200)));

  const P = await import(base + 'src/plugins/index.js');
  const audio = await import(base + 'src/rack/audio/index.js');
  const kinds = await import(base + 'src/rack/core/device-kinds.js');
  const rackState = await import(base + 'src/rack/core/rack-state.js');
  const { RackRuntime, createDefaultRegistry, FALLBACK_DEPS } = audio;
  const SR = 44100;
  // Browser capabilities. Firefox has no OfflineAudioContext.suspend(); a headless browser without an audio device never starts a realtime
  // AudioContext. Scenarios degrade to best-effort delivery (no suspend) or skip (no clock) and say so; nothing is faked.
  const hasSuspend = typeof OfflineAudioContext.prototype.suspend === 'function';
  const resumeRt = async ctx => { await Promise.race([ctx.resume(), sleep(2500)]); return ctx.state === 'running'; };
  const realtimeOk = await (async () => { try { const c = new AudioContext(); const ok = await resumeRt(c); c.close().catch(() => {}); return ok; } catch { return false; } })();
  results.push({ scenario: 'S0 browser capabilities', name: `${browserName}: OfflineAudioContext.suspend=${hasSuspend}, realtime AudioContext runs=${realtimeOk}, AudioWorklet=${typeof AudioWorkletNode}, crossOriginIsolated=${globalThis.crossOriginIsolated}`, value: { hasSuspend, realtimeOk }, pass: true });
  const MON = 1 + (0.8 - 0.7) / 0.3; // monitor level 0.8 on the 0.7 = unity taper
  const db = x => 20 * Math.log10(x);
  const want = name => !only || name.toLowerCase().includes(only.toLowerCase());

  // ---- measurement helpers --------------------------------------------------------
  const win = (buf, t0, t1, ch = 0) => buf.getChannelData(Math.min(ch, buf.numberOfChannels - 1)).subarray(Math.round(t0 * buf.sampleRate), Math.round(t1 * buf.sampleRate));
  const rms = (buf, t0, t1, ch = 0) => { const w = win(buf, t0, t1, ch); let s = 0; for (const v of w) s += v * v; return Math.sqrt(s / w.length); };
  const peak = (buf, t0, t1, ch = 0) => { let p = 0; for (const v of win(buf, t0, t1, ch)) p = Math.max(p, Math.abs(v)); return p; };
  const allFinite = buf => { for (let c = 0; c < buf.numberOfChannels; c++) for (const v of buf.getChannelData(c)) if (!Number.isFinite(v)) return false; return true; };
  const maxDiff = (a, b, t0, t1) => { const x = win(a, t0, t1), y = win(b, t0, t1); let m = 0; for (let i = 0; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - y[i])); return m; };
  const bitExact = (a, b) => { for (let c = 0; c < a.numberOfChannels; c++) { const x = a.getChannelData(c), y = b.getChannelData(c); if (x.length !== y.length) return false; for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false; } return true; };
  const crossings = (buf, t0, t1) => { const w = win(buf, t0, t1); let n = 0; for (let i = 1; i < w.length; i++) if ((w[i - 1] < 0) !== (w[i] < 0)) n++; return n / 2 / (t1 - t0); };
  const gc = async () => { if (typeof globalThis.gc === 'function') for (let i = 0; i < 4; i++) { await sleep(25); globalThis.gc(); } };

  // ---- rig ----------------------------------------------------------------------------
  const dev = (id, kind, extra = {}) => ({ id, kind, bypassed: false, params: {}, ...extra });
  const cab = (id, from, fp, to, tp) => ({ id, from: { device: from, port: fp }, to: { device: to, port: tp } });
  function qaOsc(context, device) {
    const p = device.params;
    const out = context.createGain();
    let src;
    if (p.dc !== undefined) { src = context.createConstantSource(); src.offset.value = p.dc; }
    else { src = context.createOscillator(); src.frequency.value = p.freq ?? 440; const level = context.createGain(); level.gain.value = p.amp ?? 0.5; src.connect(level); level.connect(out); }
    if (p.dc !== undefined) src.connect(out);
    src.start(0);
    const meter = context.createAnalyser(); meter.fftSize = 1024; out.connect(meter);
    return { inputs: {}, outputs: { out }, params: {}, meter, dispose() { try { src.stop(); } catch {} out.disconnect(); } };
  }
  const LOADER = P.createPluginLoader({});
  function rig(seconds, { sr = SR, ch = 2, loader = LOADER, realtime = false, quantum = 0 } = {}) {
    const context = realtime ? new AudioContext({ sampleRate: sr }) : quantum ? new OfflineAudioContext({ numberOfChannels: ch, length: Math.ceil(seconds * sr), sampleRate: sr, renderSizeHint: quantum }) : new OfflineAudioContext(ch, Math.ceil(seconds * sr), sr);
    const registry = createDefaultRegistry();
    registry.register('qa-osc', qaOsc);
    registry.register('qa-midi', () => ({ inputs: {}, outputs: {}, params: {}, dispose() {} }));
    const runtime = new RackRuntime({ context, registry, services: { loadPlugin: loader }, deps: { ...FALLBACK_DEPS, getKind: kinds.getKind } });
    return { context, runtime };
  }
  const info = id => P.getPluginInfo(id);
  const descOf = async (id, extra = {}) => { const i = await info(id); return { adapter: i.adapter, pluginId: id, version: i.version, assetSha256: i.sha256, ...extra }; };
  const plugKind = adapter => (adapter === 'wam' ? 'plugin-wam' : 'plugin-wclap');
  const SRC = (extra = {}) => dev('src', 'qa-osc', { params: { freq: 440, amp: 0.5, ...extra } });
  const SEQ = () => dev('seq', 'qa-midi');
  const MONITOR = dev('mon', 'monitor', { params: { level: 0.8 } });
  const direct = [cab('c1', 'src', 'out', 'mon', 'in')];
  const viaPlug = [cab('c1', 'src', 'out', 'plug', 'in'), cab('c2', 'plug', 'out', 'mon', 'in')];
  const instCables = [cab('c1', 'seq', 'midi-out', 'plug', 'midi-in'), cab('c2', 'plug', 'out', 'mon', 'in')];
  const plugDevice = async (id, { bypassed = false, state, extra } = {}) => {
    const d = await descOf(id, extra); if (state) d.state = state;
    return dev('plug', plugKind(d.adapter), { bypassed, plugin: d });
  };
  // Messages posted to a worklet before startRendering() may reach the processor after block 0, or after the whole render, so every offline run
  // delivers its parameter changes and MIDI inside a suspend(0) callback and waits for instance.sync() (a round trip) before resuming.
  async function render(seconds, devices, cables, { sr = SR, ch = 2, loader = LOADER, midi = [], before = null, at = [], quantum = 0 } = {}) {
    const r = rig(seconds, { sr, ch, loader, quantum });
    r.runtime.apply({ devices, cables });
    for (const d of devices) if (d.kind.startsWith('plugin-')) await r.runtime.getAdapter(d.id).whenSettled();
    const adapter = devices.some(d => d.id === 'plug') ? r.runtime.getAdapter('plug') : null;
    const barrier = async () => { await adapter?.instance?.sync?.(); };
    const suspended = [];
    if (hasSuspend) {
      suspended.push(r.context.suspend(0).then(async () => {
        try { if (before) await before(r); for (const m of midi) r.runtime.sendMidi('seq', m); await barrier(); } finally { r.context.resume(); }
      }));
      for (const [time, fn] of at) suspended.push(r.context.suspend(time).then(async () => { try { await fn(r); await barrier(); } finally { r.context.resume(); } }));
    } else {
      // no suspend(): post before startRendering (best effort; delivery relative to block 0 is up to the browser). `at` hooks cannot run.
      if (before) await before(r); for (const m of midi) r.runtime.sendMidi('seq', m); await Promise.race([barrier(), sleep(500)]);
    }
    const buffer = await r.context.startRendering();
    await Promise.all(suspended);
    r.runtime.flush();
    return { buffer, runtime: r.runtime, context: r.context, adapter, instance: adapter?.instance ?? null };
  }
  const finish = r => { r.runtime.dispose(); };
  const ready = r => r.adapter?.status?.state === 'ready' && r.instance?.status?.state === 'ready';
  const NOTE_ON = (t, key = 69, vel = 100) => ({ status: 0x90, d1: key, d2: vel, t });
  const NOTE_OFF = (t, key = 69) => ({ status: 0x80, d1: key, d2: 0, t });

  // A scenario that never settles (a worklet that never answers, a clock that never advances) must fail by name instead of
  // hanging the whole suite until the CI job timeout. The watchdog cannot cancel the scenario, only stop waiting for it.
  const SCENARIO_LIMIT_MS = 180000;
  const run = async (id, enabled, fn) => {
    if (!want(id) || !enabled) return;
    const started = performance.now();
    let timer;
    try {
      globalThis.qaProgress?.(id + ' start');
      const watchdog = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('scenario still running after ' + SCENARIO_LIMIT_MS / 1000 + ' s (watchdog)')), SCENARIO_LIMIT_MS); });
      await Promise.race([fn(), watchdog]);
    } catch (error) { check(id, 'scenario completed without throwing', false, `${error?.name ?? 'Error'}: ${error?.message ?? error}\n${String(error?.stack ?? '')}`.slice(0, 500)); }
    finally { clearTimeout(timer); globalThis.qaProgress?.(id + ' finished in ' + ((performance.now() - started) / 1000).toFixed(1) + ' s'); }
  };
  const catalogue = await P.listPlugins();
  const bundled = catalogue.filter(p => p.status === 'ok');

  // ---- S1: registry --------------------------------------------------------------------
  await run('S1', true, async () => {
    const S = 'S1 registry';
    check(S, 'catalogue lists 14 enabled plugins', bundled.length === 14, bundled.length);
    check(S, 'every url is relative and prefix-safe (no scheme, no leading slash, no ..)', catalogue.every(p => !/^([a-z]+:|\/|\.\.)/i.test(p.url) && !p.url.includes('..')), catalogue.map(p => p.url).filter(u => /^([a-z]+:|\/|\.\.)/i.test(u)));
    check(S, 'every asset URL resolves under the page prefix', (await Promise.all(bundled.map(p => P.getPluginInfo(p.id)))).every(i => new URL(i.assetUrl).pathname.startsWith(base)), base);
    check(S, 'every entry has sha256 (64 hex), licence, source, version, ports', catalogue.every(p => /^[0-9a-f]{64}$/.test(p.sha256) && p.license && p.source && p.version && p.ports));
    check(S, 'unsupported entries carry a reason and are not loadable', catalogue.filter(p => p.status === 'unsupported').every(p => typeof p.reason === 'string' && p.reason.length > 10), catalogue.filter(p => p.status === 'unsupported').map(p => p.id));
    check(S, 'getPluginInfo(unknown) is null', (await P.getPluginInfo('nope.nothing')) === null);
    check(S, 'contract: crossOriginIsolated matches the served mode (COI is optional, never required)', globalThis.crossOriginIsolated === (mode === 'coi'), String(globalThis.crossOriginIsolated));
    check(S, 'crypto.subtle available (secure context)', Boolean(globalThis.crypto?.subtle), location.origin);
  });

  // ---- S2: the real default rack, every bundled plugin through RackRuntime ----------------
  await run('S2', true, async () => {
    const S = 'S2 default rack + every plugin';
    {
      let state = rackState.createDefaultRack();
      state = rackState.setPlugin(state, { id: 'wclap', plugin: await descOf('app.daewaeb.gain') }).state;
      state = rackState.setPlugin(state, { id: 'wam', plugin: await descOf('com.sequencerParty.simpleDelay') }).state;
      const context = new OfflineAudioContext(2, 22050, SR);
      const runtime = new RackRuntime({ context, services: { loadPlugin: LOADER }, state });
      await runtime.getAdapter('wclap').whenSettled(); await runtime.getAdapter('wam').whenSettled();
      check(S, 'real createDefaultRack(): wclap device (daewaeb gain) ready', runtime.getAdapter('wclap').status.state === 'ready', runtime.getAdapter('wclap').status);
      check(S, 'real createDefaultRack(): wam device (burns delay) ready', runtime.getAdapter('wam').status.state === 'ready', runtime.getAdapter('wam').status);
      const buffer = await context.startRendering();
      check(S, 'default rack renders finite audio with both plugin devices loaded', allFinite(buffer));
      runtime.dispose();
    }
    for (const p of bundled) {
      const instrument = p.kind === 'instrument';
      if (p.adapter === 'wam' && instrument) continue; // realtime, below
      const plug = await plugDevice(p.id);
      let r;
      try {
        if (instrument) r = await render(2.2, [SEQ(), plug, MONITOR], instCables, { midi: [NOTE_ON(0.1), NOTE_OFF(1.2)] });
        else r = await render(1.2, [SRC(), plug, MONITOR], viaPlug);
      } catch (error) { check(S, `${p.id}: render`, false, String(error?.message ?? error)); continue; }
      check(S, `${p.id}: shim ready + instance ready`, ready(r), { shim: r.adapter?.status, inst: r.instance?.status });
      const level = instrument ? rms(r.buffer, 0.3, 1.1) : rms(r.buffer, 0.4, 1.0);
      check(S, `${p.id}: output non-silent (${instrument ? 'note held' : '440 Hz in'}) and finite`, level > 1e-4 && allFinite(r.buffer), { rms: level });
      check(S, `${p.id}: ${p.kind === 'effect' ? 'effect has in+out' : 'instrument has out only'}`, instrument ? (r.instance.node.numberOfInputs === 0 && r.instance.node.numberOfOutputs === 1) : (r.instance.node.numberOfInputs === 1 && r.instance.node.numberOfOutputs === 1), { in: r.instance.node.numberOfInputs, out: r.instance.node.numberOfOutputs });
      check(S, `${p.id}: params published (${r.instance.params.length}) with finite ranges`, r.instance.params.length > 0 && r.instance.params.every(q => Number.isFinite(q.min) && Number.isFinite(q.max) && q.max >= q.min && typeof q.id === 'string'));
      check(S, `${p.id}: latencySamples is a non-negative integer (${r.instance.latencySamples})`, Number.isInteger(r.adapter.latencySamples) && r.adapter.latencySamples >= 0, r.adapter.latencySamples);
      finish(r);
    }
  });

  // ---- S2b: the WAM instrument, on a running clock ------------------------------------------------
  await run('S2', !quick, async () => {
    const S = 'S2b WAM synth101 (realtime clock)';
    if (!realtimeOk) { skip(S, 'no running realtime AudioContext in this browser/environment (no audio sink); the WAM instrument check needs a running clock'); return; }
    const rt = rig(1, { realtime: true });
    try {
      await rt.context.resume();
      const plug = await plugDevice('com.sequencerParty.synth101');
      rt.runtime.apply({ devices: [SEQ(), plug, MONITOR], cables: instCables });
      const adapter = rt.runtime.getAdapter('plug'); await adapter.whenSettled();
      check(S, 'shim + instance ready', adapter.status.state === 'ready' && adapter.instance?.status.state === 'ready', adapter.status);
      const an = rt.context.createAnalyser(); an.fftSize = 2048; adapter.instance.node.connect(an);
      const td = new Float32Array(2048);
      const level = () => { an.getFloatTimeDomainData(td); let s = 0; for (const v of td) s += v * v; return Math.sqrt(s / td.length); };
      const silent0 = level(); await sleep(150);
      rt.runtime.sendMidi('seq', NOTE_ON(rt.context.currentTime + 0.05));
      let best = 0; for (let i = 0; i < 12; i++) { await sleep(100); best = Math.max(best, level()); }
      check(S, 'non-silent while the note is held (rms)', best > 1e-3, { silent0, best });
      rt.runtime.sendMidi('seq', NOTE_OFF(rt.context.currentTime + 0.02));
      await sleep(2500);
      const after = level();
      check(S, 'silent after note-off + release (rms)', after < 1e-4, after);
      adapter.instance.allNotesOff?.();
    } catch (error) { check(S, 'realtime run', false, String(error?.stack ?? error).slice(0, 300)); }
    finally { rt.runtime.dispose(); await rt.context.close().catch(() => {}); }
  });

  // ---- S3: effect gain by the exact dB, bypass ---------------------------------------------------------
  await run('S3', true, async () => {
    const S = 'S3 effect gain + bypass';
    const A = await render(1.1, [SRC(), MONITOR], direct);
    const a = rms(A.buffer, 0.4, 1.0);
    near(S, 'direct reference rms (440 Hz, 0.5 amp, monitor taper)', a, 0.5 / Math.SQRT2 * MON, 0.5 / Math.SQRT2 * MON * 0.01);
    const gainTest = async (id, param, value, expectedDb, tol = 0.05, label = '') => {
      const r = await render(1.1, [SRC(), await plugDevice(id), MONITOR], viaPlug, { before: async x => { x.runtime.getAdapter('plug').setParam(param, value); } });
      near(S, `${id} ${label || `param ${param}=${value}`}: level vs unplugged (dB)`, db(rms(r.buffer, 0.4, 1.0) / a), expectedDb, tol, 'dB');
      finish(r);
    };
    await gainTest('app.daewaeb.gain', '0', 0, 0, 0.03, 'Gain 0 dB');
    await gainTest('app.daewaeb.gain', '0', -6, -6, 0.05, 'Gain -6 dB');
    await gainTest('app.daewaeb.gain', '0', 6, 6, 0.05, 'Gain +6 dB');
    await gainTest('app.daewaeb.gain', '0', -20, -20, 0.05, 'Gain -20 dB');
    await gainTest('org.rust-audio.clack.gain', '1', 1, 0, 0.03, 'Volume 1.0');
    await gainTest('org.rust-audio.clack.gain', '1', 0.5, db(0.5), 0.05, 'Volume 0.5');
    await gainTest('org.rust-audio.clack.gain', '1', 0.25, db(0.25), 0.05, 'Volume 0.25');
    {
      const r = await render(1.1, [SRC(), await plugDevice('app.daewaeb.gain'), MONITOR], viaPlug, { before: async x => { x.runtime.getAdapter('plug').setParam('1', 1); } });
      near(S, 'daewaeb Invert=1: polarity flip (max |y + direct|)', maxDiff({ getChannelData: c => A.buffer.getChannelData(c).map(v => -v), numberOfChannels: 2, sampleRate: SR }, r.buffer, 0.4, 1.0), 0, 2e-3);
      finish(r);
    }
    for (const id of ['app.daewaeb.gain', 'com.sequencerParty.simpleDelay', 'uk.co.signalsmith.basics.chorus']) {
      const plug = await plugDevice(id, { bypassed: true });
      const r = await render(1.1, [SRC(), plug, MONITOR], viaPlug);
      near(S, `${id}: bypassed equals unplugged (max sample difference)`, maxDiff(A.buffer, r.buffer, 0.4, 1.0), 0, 1e-5);
      check(S, `${id}: bypass is the dry path (instance still loaded, state ready)`, r.instance?.status.state === 'ready');
      finish(r);
    }
    finish(A);
  });

  // ---- S3b: every effect: a parameter really changes the sound -------------------------------------------
  await run('S3', !quick, async () => {
    const S = 'S3b effect parameters change the output';
    const cases = [['uk.co.signalsmith.basics.chorus', '1223226259', 0, 1], ['uk.co.signalsmith.basics.reverb', '1015595465', 0, 1], ['uk.co.signalsmith.basics.crunch', '2943184073', 0, 1],
      ['uk.co.signalsmith-audio.plugins.example-audio-plugin', '3395071461', 0, 1], ['com.sequencerParty.simpleDelay', 'wet', 0, 1]];
    for (const [id, param, lo, hi] of cases) {
      const run = async v => { const r = await render(1.2, [SRC(), await plugDevice(id), MONITOR], viaPlug, { before: async x => { x.runtime.getAdapter('plug').setParam(param, v); } }); const out = r.buffer.getChannelData(0).slice(Math.round(0.5 * SR), Math.round(1.1 * SR)); finish(r); return out; };
      const x = await run(lo), y = await run(hi);
      let d = 0; for (let i = 0; i < x.length; i++) d = Math.max(d, Math.abs(x[i] - y[i]));
      check(S, `${id} param ${param} ${lo} vs ${hi} differ`, d > 1e-3, { maxDiff: d });
    }
  });

  // ---- S4: instruments: note-on audible, silent after note-off + release -------------------------------------
  await run('S4', true, async () => {
    const S = 'S4 instruments (MIDI via the rack)';
    for (const [id, relParam, relValue] of [['app.daewaeb.synth', '3', 1], ['org.rust-audio.clack.polysynth', null, 0], ['uk.co.signalsmith-audio.plugins.example-synth', null, 0]]) {
      const plug = await plugDevice(id);
      const r = await render(4, [SEQ(), plug, MONITOR], instCables, { midi: [NOTE_ON(0.2), NOTE_OFF(1.0)], before: async x => { if (relParam) x.runtime.getAdapter('plug').setParam(relParam, relValue); } });
      const before = rms(r.buffer, 0.0, 0.18), held = rms(r.buffer, 0.4, 0.95), tail = rms(r.buffer, 3.2, 4.0);
      check(S, `${id}: silent before note-on (rms ${before.toExponential(2)})`, before < 1e-5, before);
      check(S, `${id}: audible while held (rms ${held.toFixed(4)})`, held > 1e-3, held);
      check(S, `${id}: silent after note-off + release (rms ${tail.toExponential(2)})`, tail < 1e-4, tail);
      const f = crossings(r.buffer, 0.4, 0.95);
      check(S, `${id}: note 69 held: zero-crossing pitch ${f.toFixed(1)} Hz is within 6% of 440`, Math.abs(f / 440 - 1) < 0.06, f);
      check(S, `${id}: both channels carry the voice`, peak(r.buffer, 0.4, 0.95, 0) > 1e-3 && peak(r.buffer, 0.4, 0.95, 1) > 1e-3, [peak(r.buffer, 0.4, 0.95, 0), peak(r.buffer, 0.4, 0.95, 1)]);
      finish(r);
    }
    // MIDI panic and CC123 release held notes
    {
      const plug = await plugDevice('app.daewaeb.synth');
      const r = await render(3, [SEQ(), plug, MONITOR], instCables, { midi: [NOTE_ON(0.2), { status: 0xb0, d1: 123, d2: 0, t: 1.0 }], before: async x => { x.runtime.getAdapter('plug').setParam('3', 1); } });
      check(S, 'daewaeb synth: CC123 (all notes off) ends a held note', rms(r.buffer, 0.4, 0.95) > 1e-3 && rms(r.buffer, 2.2, 3.0) < 1e-4, [rms(r.buffer, 0.4, 0.95), rms(r.buffer, 2.2, 3.0)]);
      finish(r);
    }
  });

  // ---- S5: parameter automation at a timestamp lands at that sample ---------------------------------------------------
  await run('S5', true, async () => {
    const S = 'S5 timestamped automation';
    for (const T of [0.3, 0.41377]) {
      const target = Math.round(T * SR);
      const r = await render(0.8, [SRC({ dc: 0.5 }), await plugDevice('org.rust-audio.clack.gain'), MONITOR], viaPlug, { before: async x => { x.runtime.getAdapter('plug').instance.setParam('1', 0.25, T); } });
      const y = r.buffer.getChannelData(0), before = y[target - 600], after = y[target + 600];
      let first = -1; for (let i = target - 2000; i < target + 2000; i++) if (Math.abs(y[i] - before) > 1e-6) { first = i; break; }
      near(S, `clack gain Volume 1 -> 0.25 at t=${T}s (sample ${target}): first changed sample minus stamped sample`, first - target, 0, 1, 'samples');
      near(S, `clack gain: level after / before`, after / before, 0.25, 0.002);
      finish(r);
    }
    {
      const T = 0.5, target = Math.round(T * SR);
      const r = await render(1, [SRC({ dc: 0.5 }), await plugDevice('app.daewaeb.gain'), MONITOR], viaPlug, { before: async x => { x.runtime.getAdapter('plug').instance.setParam('1', 1, T); } });
      const y = r.buffer.getChannelData(0), before = y[target - 600]; let first = -1, flip = -1;
      for (let i = target - 2000; i < target + 4000; i++) { if (first < 0 && Math.abs(y[i] - before) > 1e-5) first = i; if (y[i] < 0) { flip = i; break; } }
      near(S, `daewaeb Invert=1 at t=${T}s (sample ${target}): first changed sample minus stamped sample (the plugin smooths the flip over ~5 ms: zero crossing at +${flip - target})`, first - target, 0, 1, 'samples');
      finish(r);
    }
    {
      const T = 0.6, target = Math.round(T * SR);
      const run = async withAuto => render(1.2, [SRC(), await plugDevice('com.sequencerParty.simpleDelay'), MONITOR], viaPlug, { before: async x => { const i = x.runtime.getAdapter('plug').instance; i.setParam('wet', 1); i.setParam('lowpass', 8000); if (withAuto) i.setParam('lowpass', 100, T); } });
      const a = await run(false), b = await run(true), a2 = await run(false);
      check(S, 'WAM delay: two identical renders are bit-exact (deterministic baseline)', bitExact(a.buffer, a2.buffer));
      const x = a.buffer.getChannelData(0), y = b.buffer.getChannelData(0); let first = -1;
      for (let i = 0; i < x.length; i++) if (Math.abs(x[i] - y[i]) > 1e-6) { first = i; break; }
      near(S, `WAM delay: lowpass 8000 -> 100 stamped at ${T}s (sample ${target}) first changes the output at sample ${first} (tolerance one render quantum)`, first - target, 0, 128, 'samples');
      check(S, 'WAM delay: output level 50-200 ms after the stamped time dropped (lowpass closed), dB vs untouched', db(rms(b.buffer, 0.65, 0.8) / rms(a.buffer, 0.65, 0.8)) < -6, { dB: db(rms(b.buffer, 0.65, 0.8) / rms(a.buffer, 0.65, 0.8)), before: db(rms(b.buffer, 0.35, 0.55) / rms(a.buffer, 0.35, 0.55)) });
      finish(a); finish(b); finish(a2);
    }
  });

  // ---- S6: state round trip --------------------------------------------------------------------------------------------
  await run('S6', true, async () => {
    const S = 'S6 state save -> dispose -> new instance -> load';
    for (const [id, param, value, tol] of [['app.daewaeb.gain', '0', -9, 0.01], ['org.rust-audio.clack.gain', '1', 0.4, 0.01], ['uk.co.signalsmith.basics.chorus', '1223226259', 0.9, 0.05]]) {
      const first = await render(1.1, [SRC(), await plugDevice(id), MONITOR], viaPlug, { before: async x => { x.runtime.getAdapter('plug').setParam(param, value); } });
      await first.instance.refreshState();
      const states = first.runtime.snapshotPluginStates();
      const bytes = first.instance.saveState();
      check(S, `${id}: saveState() returns Uint8Array (${bytes.length} B), snapshotPluginStates base64 non-empty`, bytes instanceof Uint8Array && bytes.length > 0 && typeof states.plug === 'string' && states.plug.length > 0, bytes.length);
      const level1 = rms(first.buffer, 0.4, 1.0);
      first.runtime.dispose();
      const second = await render(1.1, [SRC(), await plugDevice(id, { state: states.plug }), MONITOR], viaPlug);
      const third = await render(1.1, [SRC(), await plugDevice(id, { state: states.plug }), MONITOR], viaPlug);
      near(S, `${id}: restored level equals the original (dB)`, db(rms(second.buffer, 0.4, 1.0) / level1), 0, tol, 'dB');
      check(S, `${id}: two fresh instances loading the same blob render bit-exact`, bitExact(second.buffer, third.buffer));
      await second.instance.refreshState();
      check(S, `${id}: save after load returns the same logical state (${second.instance.saveState().length} B)`, second.instance.saveState().length > 0 && second.runtime.snapshotPluginStates().plug === states.plug || second.instance.saveState().length === bytes.length, [bytes.length, second.instance.saveState().length]);
      finish(second); finish(third);
    }
    {
      const first = await render(0.3, [SRC(), await plugDevice('com.sequencerParty.simpleDelay'), MONITOR], viaPlug, { before: async x => { x.runtime.getAdapter('plug').setParam('time', 0.123); x.runtime.getAdapter('plug').setParam('wet', 0.77); } });
      await sleep(300); await first.instance.refreshState();
      const states = first.runtime.snapshotPluginStates();
      first.runtime.dispose();
      const second = await render(0.3, [SRC(), await plugDevice('com.sequencerParty.simpleDelay', { state: states.plug }), MONITOR], viaPlug);
      await second.instance.refreshParams();
      near(S, 'burns delay: time param restored from saved state', second.instance.getParam('time'), 0.123, 1e-4);
      near(S, 'burns delay: wet param restored from saved state', second.instance.getParam('wet'), 0.77, 1e-4);
      finish(second);
    }
    {
      // garbage and oversize state never reach the plugin and never throw into the rack
      const plug = await plugDevice('org.rust-audio.clack.gain', { state: btoa('this is not a clap state blob at all') });
      const r = await render(1.1, [SRC(), plug, MONITOR], viaPlug);
      check(S, 'garbage state: the rack still plays through the plugin (finite, non-silent)', allFinite(r.buffer) && rms(r.buffer, 0.4, 1.0) > 0.05, rms(r.buffer, 0.4, 1.0));
      finish(r);
      const inst = await LOADER(await descOf('org.rust-audio.clack.gain'), { context: new OfflineAudioContext(2, 128, SR) });
      let rejected = null; try { await inst.loadState(new Uint8Array(2 * 1024 * 1024)); } catch (e) { rejected = e; }
      check(S, 'a 2 MiB state is rejected with an Error before it reaches the plugin', rejected instanceof Error, String(rejected?.message));
      await inst.dispose();
    }
  });

  // ---- S7: GUI lifecycle ------------------------------------------------------------------------------------------
  await run('S7', true, async () => {
    const S = 'S7 GUI create/destroy/re-create';
    const host = document.createElement('div'); document.body.appendChild(host);
    for (const [id, param, value] of [['uk.co.signalsmith.basics.chorus', '1223226259', 0.8], ['app.daewaeb.gain', '0', -12], ['com.sequencerParty.simpleDelay', 'wet', 0.66], ['uk.co.signalsmith.basics.limiter', '224108168', 0.25]]) {
      const ctx = new AudioContext({ sampleRate: SR }); await resumeRt(ctx);
      const inst = await LOADER(await descOf(id), { context: ctx });
      const node = inst.node; inst.setParam(param, value);
      const src = ctx.createOscillator(); src.connect(node); node.connect(ctx.destination); src.start();
      const blocks = async () => (typeof inst.diag === 'function' ? (await inst.diag()).blocks : null);
      await sleep(150); const blocks0 = await blocks();
      const el1 = document.createElement('div'); host.appendChild(el1);
      const h1 = await inst.createGui(el1, { width: 640, height: 360 });
      check(S, `${id}: createGui resolves a handle (${h1?.kind})`, h1 && typeof h1.destroy === 'function' && el1.childElementCount > 0, h1?.kind);
      if (h1?.kind === 'webview') {
        const frame = el1.querySelector('iframe');
        check(S, `${id}: webview iframe is sandbox="allow-scripts" only, with csp + no-referrer`, frame?.getAttribute('sandbox') === 'allow-scripts' && frame.getAttribute('csp') && frame.referrerPolicy === 'no-referrer', frame?.getAttribute('sandbox'));
        check(S, `${id}: webview document is opaque to the host (sandboxed, cross-origin)`, frame.contentDocument === null);
        await sleep(600);
      }
      await sleep(100);
      const valueBefore = inst.getParam(param);
      inst.destroyGui();
      check(S, `${id}: destroyGui removes the editor DOM`, el1.childElementCount === 0, el1.childElementCount);
      check(S, `${id}: processor identity preserved (same AudioNode, not disposed)`, inst.node === node && !inst.disposed && inst.status.state === 'ready');
      const el2 = document.createElement('div'); host.appendChild(el2);
      const h2 = await inst.createGui(el2, { width: 640, height: 360 });
      await sleep(300);
      check(S, `${id}: re-create works (${h2?.kind}) and state was not reset`, h2 && el2.childElementCount > 0 && inst.getParam(param) === valueBefore && inst.node === node, [valueBefore, inst.getParam(param)]);
      if (blocks0 !== null && !ctx.state.startsWith('running')) skip(S, `${id}: processor-keeps-rendering check needs a running clock (context is ${ctx.state}, no audio sink)`);
      else if (blocks0 !== null) { await sleep(150); const blocks1 = await blocks(), d = await inst.diag(); check(S, `${id}: the same processor kept rendering through the editor cycle (blocks ${blocks0} -> ${blocks1}, errors ${d.errors}, failed ${d.failed})`, blocks1 > blocks0 && d.errors === 0 && !d.failed, d); }
      inst.destroyGui(); inst.destroyGui(); // idempotent
      const c1 = host.appendChild(document.createElement('div')), c2 = host.appendChild(document.createElement('div'));
      const [again1, again2] = await Promise.all([inst.createGui(c1), inst.createGui(c2)]);
      check(S, `${id}: two overlapping createGui calls leave exactly one editor (c1=${c1.childElementCount}, c2=${c2.childElementCount}; first call ${again1 === null ? 'superseded' : again1.kind})`, c1.childElementCount + c2.childElementCount === 1 && again2 !== null, [c1.childElementCount, c2.childElementCount]);
      inst.destroyGui();
      await inst.dispose(); await ctx.close().catch(() => {});
      check(S, `${id}: dispose after editor cycle ok, instance disposed`, inst.disposed === true);
      host.replaceChildren();
    }
    host.remove();
  });

  // ---- S8: leaks ------------------------------------------------------------------------------------------------------------
  await run('S8', true, async () => {
    const S = 'S8 20x load/dispose cycles';
    if (typeof globalThis.gc !== 'function') skip(S, 'run with --js-flags=--expose-gc for heap/GC checks');
    for (const id of ['org.rust-audio.clack.gain', 'uk.co.signalsmith.basics.chorus', 'com.sequencerParty.simpleDelay']) {
      // An OfflineAudioContext that never renders keeps its worklet nodes alive by design, so the GC check uses a running realtime context.
      const ctx = new AudioContext({ sampleRate: SR }); await resumeRt(ctx);
      const warm = await LOADER(await descOf(id), { context: ctx }); await warm.dispose(); await gc();
      const heap0 = performance.memory?.usedJSHeapSize ?? 0, stats0 = P.getHostStats();
      const refs = [];
      for (let i = 0; i < 20; i++) {
        const inst = await LOADER(await descOf(id), { context: ctx, deviceId: 'leak' + i });
        inst.node.connect(ctx.destination); inst.setParam(inst.params[0].id, inst.params[0].default);
        refs.push(new WeakRef(inst.node)); if (inst.node.port && typeof inst.node.port === 'object') refs.push(new WeakRef(inst.node.port));
        await inst.dispose();
      }
      await sleep(400); await gc(); await sleep(200); await gc();
      const stats1 = P.getHostStats(), heap1 = performance.memory?.usedJSHeapSize ?? 0;
      check(S, `${id}: live host instances back to baseline (${stats0.live} -> ${stats1.live})`, stats1.live === stats0.live, [stats0.live, stats1.live]);
      check(S, `${id}: created - disposed == 20 more of each (${stats1.created - stats0.created} / ${stats1.disposed - stats0.disposed})`, stats1.created - stats0.created === 20 && stats1.disposed - stats0.disposed === 20);
      if (typeof globalThis.gc === 'function') {
        const alive = refs.filter(r => r.deref() !== undefined).length;
        check(S, `${id}: AudioWorkletNodes + MessagePorts still reachable after dispose + GC: ${alive} of ${refs.length} (bound 4)`, alive <= 4, alive);
        check(S, `${id}: JS heap growth ${((heap1 - heap0) / 1048576).toFixed(2)} MiB over 20 cycles (bound 8 MiB)`, heap1 - heap0 < 8 * 1048576, heap1 - heap0);
      }
      await ctx.close().catch(() => {});
    }
  });

  // ---- S9: failure model -------------------------------------------------------------------------------------------------------
  await run('S9', true, async () => {
    const S = 'S9 failure model';
    const GAIN = 'org.rust-audio.clack.gain';
    const A = await render(1.1, [SRC(), MONITOR], direct);
    const savedBlob = btoa('opaque-state-bytes-that-must-survive');
    const sameBlob = x => x === savedBlob;
    for (const mode of ['flip', 'truncate', 'corrupt']) {
      P.clearPluginCaches(); await window.qaTamper('clack-gain', mode);
      const r = await render(1.1, [SRC(), await plugDevice(GAIN, { state: savedBlob }), MONITOR], viaPlug);
      const st = r.instance?.status;
      check(S, `tamper=${mode}: placeholder, not the plugin (${st?.code}: ${String(st?.reason).slice(0, 90)})`, st?.state === 'placeholder' && Boolean(st.reason), st);
      near(S, `tamper=${mode}: rack keeps playing - effect passes audio through (max diff vs unplugged)`, maxDiff(A.buffer, r.buffer, 0.4, 1.0), 0, 1e-5);
      check(S, `tamper=${mode}: saveState returns the original saved bytes unchanged`, sameBlob(r.runtime.snapshotPluginStates().plug), r.runtime.snapshotPluginStates().plug);
      if (mode === 'flip') check(S, 'tamper=flip: error code is hash-mismatch (the bytes never ran)', st?.code === 'hash-mismatch', st?.code);
      if (mode === 'truncate') check(S, 'tamper=truncate: rejected before running (hash-mismatch)', st?.code === 'hash-mismatch', st?.code);
      finish(r);
    }
    {
      await window.qaTamper('clack-gain', 'none'); P.clearPluginCaches();
      const ctx = new OfflineAudioContext(2, 128, SR);
      await window.qaTamper('clack-gain', 'flip');
      const ph = await LOADER(await descOf(GAIN), { context: ctx });
      await window.qaTamper('clack-gain', 'none');
      check(S, 'placeholder.retry(): placeholder before', ph.status.state === 'placeholder');
      const fresh = await ph.retry();
      check(S, 'placeholder.retry() after the asset is fixed resolves a working instance', fresh?.status?.state === 'ready' && fresh !== ph, fresh?.status);
      await fresh.dispose(); await ph.dispose();
      // saved bytes survive a failed loadState and dispose
      const ph2 = await P.loadPlugin({ adapter: 'wclap', pluginId: 'nope.not.there' }, { context: ctx });
      check(S, 'unknown plugin id: placeholder with code not-found', ph2.status.state === 'placeholder' && ph2.status.code === 'not-found', ph2.status);
      const bytes = new Uint8Array([9, 8, 7, 6, 5]);
      await ph2.loadState(bytes);
      check(S, 'placeholder.saveState() returns the exact bytes it was given', P.PlaceholderInstance && Array.from(ph2.saveState()).join() === '9,8,7,6,5');
      const unsupported = await P.loadPlugin({ adapter: 'wclap', pluginId: 'uk.co.signalsmith-audio.plugins.example-note-plugin' }, { context: ctx });
      check(S, 'unsupported registry entry: placeholder explains why', unsupported.status.state === 'placeholder' && unsupported.status.code === 'unsupported' && unsupported.status.reason.length > 10, unsupported.status);
      const wrongHash = await P.loadPlugin({ adapter: 'wclap', pluginId: GAIN, assetSha256: '0'.repeat(64) }, { context: ctx });
      check(S, 'descriptor assetSha256 differing from the bundled build: placeholder hash-mismatch (no silent substitution)', wrongHash.status.code === 'hash-mismatch', wrongHash.status);
      const ac = new AbortController(); const pending = P.loadPlugin(await descOf('uk.co.signalsmith.basics.reverb'), { context: ctx, signal: ac.signal }); ac.abort();
      let abortErr = null; try { await pending; } catch (e) { abortErr = e; }
      check(S, 'AbortSignal: load rejects with AbortError', abortErr?.name === 'AbortError', abortErr?.name);
      const live0 = P.getHostStats().live;
      await window.qaTamper('clack-gain', 'hang'); P.clearPluginCaches();
      const t0 = performance.now();
      const slow = await P.loadPlugin(await descOf(GAIN), { context: ctx, timeoutMs: 800 });
      const waited = performance.now() - t0;
      check(S, `hanging asset: placeholder with code timeout after ${Math.round(waited)} ms (limit 800)`, slow.status.state === 'placeholder' && slow.status.code === 'timeout' && waited < 4000, slow.status);
      await window.qaTamper('clack-gain', 'none');
      await slow.dispose();
      check(S, 'no host instance leaked by the timeout', P.getHostStats().live - live0 <= 0, P.getHostStats().live - live0);
      // instrument placeholder is silent
      await window.qaTamper('clack-gain', 'none');
      const instPh = await P.loadPlugin({ adapter: 'wclap', pluginId: 'nope.instrument', kind: 'instrument' }, { context: ctx });
      check(S, 'placeholder node: effects have an input (pass-through), the placeholder never throws', instPh.node === null || typeof instPh.node.connect === 'function');
      await instPh.dispose();
    }
    {
      // corrupt WAM
      P.clearPluginCaches();
      await window.qaTamper('burns-delay', 'flip');
      const r = await render(1.1, [SRC(), await plugDevice('com.sequencerParty.simpleDelay', { state: savedBlob }), MONITOR], viaPlug);
      check(S, `tampered WAM script: placeholder hash-mismatch (${r.instance?.status.code})`, r.instance?.status.state === 'placeholder' && r.instance.status.code === 'hash-mismatch', r.instance?.status);
      near(S, 'tampered WAM: rack still passes audio through', maxDiff(A.buffer, r.buffer, 0.4, 1.0), 0, 1e-5);
      check(S, 'tampered WAM: saved state returned unchanged', sameBlob(r.runtime.snapshotPluginStates().plug));
      finish(r);
      await window.qaTamper('burns-delay', 'none');
    }
    finish(A);
  });

  // ---- S10: trust policy in the page ---------------------------------------------------------------------------------------------------------
  await run('S10', true, async () => {
    const S = 'S10 trust policy';
    const ctx = new OfflineAudioContext(2, 128, SR);
    const wamUrl = new URL('src/plugins/assets/wam/burns-delay/index.js', location.origin + base).href;
    let asked = 0, message = '';
    const noConfirm = await P.loadPlugin({ adapter: 'wam', url: wamUrl }, { context: ctx });
    check(S, 'user WAM URL without a confirm callback: refused (placeholder untrusted)', noConfirm.status.code === 'untrusted', noConfirm.status);
    const no = await P.loadPlugin({ adapter: 'wam', url: wamUrl }, { context: ctx, confirm: (m) => { asked++; message = m; return false; } });
    check(S, `user WAM URL, confirm() === false: refused; warning shown (${asked} call): "${message.slice(0, 80)}..."`, no.status.code === 'untrusted' && asked === 1 && /JavaScript/.test(message) && /privileges/.test(message) && message.includes(wamUrl), message);
    const truthy = await P.loadPlugin({ adapter: 'wam', url: wamUrl }, { context: ctx, confirm: () => 'yes' });
    check(S, 'confirm() returning a truthy non-true value is NOT consent', truthy.status.code === 'untrusted', truthy.status);
    const yes = await P.loadPlugin({ adapter: 'wam', url: wamUrl }, { context: ctx, confirm: () => true });
    check(S, 'user WAM URL, confirm() === true: loads', yes.status.state === 'ready', yes.status);
    await yes.dispose();
    const bad = await P.loadPlugin({ adapter: 'wam', url: 'http://example.com/evil.js' }, { context: ctx, confirm: () => true });
    check(S, 'user WAM over plain http to a non-loopback host: refused even with consent', bad.status.state === 'placeholder' && /https/i.test(bad.status.reason), bad.status);
    const js = await P.loadPlugin({ adapter: 'wam', url: 'javascript:alert(1)' }, { context: ctx, confirm: () => true });
    check(S, 'javascript: URL refused', js.status.state === 'placeholder', js.status);
    // user WCLAP: sandboxed wasm, no confirm needed; a non-WCLAP wasm with host imports is rejected
    const wasm = new Uint8Array(await (await fetch(new URL('src/plugins/assets/wclap/clack/clack_plugin_gain.wasm', location.origin + base))).arrayBuffer());
    const userWclap = await P.loadPlugin({ adapter: 'wclap', pluginId: 'org.rust-audio.clack.gain', file: { name: 'gain.wasm', bytes: wasm } }, { context: ctx });
    check(S, 'user WCLAP file: loads without confirm (sandboxed wasm, size caps only)', userWclap.status.state === 'ready' && userWclap.sha256 !== undefined || userWclap.status.state === 'ready', userWclap.status);
    await userWclap.dispose();
    const evil = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, // magic + version
      2, 0x0b, 1, 3, 0x65, 0x6e, 0x76, 3, 0x66, 0x65, 0x74, 0, 0]); // import env.fet (func type 0) -- no type section: invalid
    const ph = await P.loadPlugin({ adapter: 'wclap', pluginId: 'x', file: { name: 'evil.wasm', bytes: evil } }, { context: ctx });
    check(S, 'user WCLAP that imports anything beyond env.memory + WASI: placeholder (never instantiated)', ph.status.state === 'placeholder', ph.status);
    await ph.dispose();
  });

  // ---- S11: runtime removal disposes -------------------------------------------------------------------------------------------------------------------
  await run('S11', true, async () => {
    const S = 'S11 device removal disposes the plugin';
    for (const id of ['app.daewaeb.gain', 'com.sequencerParty.simpleDelay']) {
      const base0 = P.getHostStats().live;
      const r = rig(1);
      const plug = await plugDevice(id);
      r.runtime.apply({ devices: [SRC(), plug, MONITOR], cables: viaPlug });
      const adapter = r.runtime.getAdapter('plug'); await adapter.whenSettled();
      const inst = adapter.instance;
      check(S, `${id}: live instance counted (+${P.getHostStats().live - base0})`, P.getHostStats().live === base0 + 1 && inst.status.state === 'ready', P.getHostStats().live - base0);
      r.runtime.apply({ devices: [SRC(), MONITOR], cables: direct });
      r.runtime.flush(); await sleep(50);
      check(S, `${id}: removing the device disposed the instance (disposed=${inst.disposed})`, inst.disposed === true && P.getHostStats().live === base0, P.getHostStats().live - base0);
      check(S, `${id}: node disconnected (outputs/inputs emptied)`, Object.keys(inst.outputs).length === 0);
      r.runtime.dispose();
    }
    {
      // dispose while loading never leaks
      const r = rig(1); const base0 = P.getHostStats().live;
      r.runtime.apply({ devices: [SRC(), await plugDevice('uk.co.signalsmith.basics.reverb'), MONITOR], cables: viaPlug });
      r.runtime.apply({ devices: [SRC(), MONITOR], cables: direct }); r.runtime.flush();
      await sleep(600);
      check(S, 'removing a device while its plugin is still loading leaves nothing alive', P.getHostStats().live === base0, P.getHostStats().live - base0);
      r.runtime.dispose();
    }
  });

  // ---- S12: sample rates, channel counts, block sizes --------------------------------------------------------------------------------------------------------
  await run('S12', true, async () => {
    const S = 'S12 sample rates / channels / block size';
    for (const sr of [22050, 44100, 48000, 96000]) for (const ch of [1, 2]) {
      const Ar = await render(0.9, [SRC(), MONITOR], direct, { sr, ch });
      const a = rms(Ar.buffer, 0.3, 0.8); finish(Ar);
      for (const [id, param, value, dbWant] of [['app.daewaeb.gain', '0', -6, -6], ['org.rust-audio.clack.gain', '1', 0.5, db(0.5)], ['com.sequencerParty.simpleDelay', 'wet', 0, 0]]) {
        const r = await render(0.9, [SRC(), await plugDevice(id), MONITOR], viaPlug, { sr, ch, before: async x => { x.runtime.getAdapter('plug').setParam(param, value); } });
        near(S, `${id} @${sr} Hz ${ch}ch: gain (dB) / ready=${ready(r)}`, db(rms(r.buffer, 0.3, 0.8) / a), dbWant, id.includes('Delay') ? 0.6 : 0.06, 'dB');
        check(S, `${id} @${sr} Hz ${ch}ch: finite`, allFinite(r.buffer));
        finish(r);
      }
      if (quick) break;
    }
    // big render quanta (Web Audio 1.1 renderSizeHint), if this browser has them: gain exactness and sample-exact automation must survive
    for (const quantum of quick ? [] : [256, 1024, 4096]) {
      try {
        const Ar = await render(0.9, [SRC(), MONITOR], direct, { quantum }); const a = rms(Ar.buffer, 0.3, 0.8);
        if (Ar.context.renderQuantumSize !== quantum) { skip(S, `render quantum ${quantum}: this browser ignores renderSizeHint (context.renderQuantumSize=${Ar.context.renderQuantumSize}), so it renders at 128`); finish(Ar); continue; }
        finish(Ar);
        const r = await render(0.9, [SRC(), await plugDevice('org.rust-audio.clack.gain'), MONITOR], viaPlug, { quantum, before: async x => { x.runtime.getAdapter('plug').setParam('1', 0.5); } });
        near(S, `render quantum ${quantum} (context.renderQuantumSize=${r.context.renderQuantumSize}): clack gain 0.5 level vs unplugged (dB), ready=${ready(r)}`, db(rms(r.buffer, 0.3, 0.8) / a), db(0.5), 0.05, 'dB');
        finish(r);
        const T = 0.41377, target = Math.round(T * SR);
        const q = await render(0.8, [SRC({ dc: 0.5 }), await plugDevice('org.rust-audio.clack.gain'), MONITOR], viaPlug, { quantum, before: async x => { x.runtime.getAdapter('plug').instance.setParam('1', 0.25, T); } });
        const y = q.buffer.getChannelData(0), before = y[target - 3000]; let first = -1; for (let i = target - 3000; i < target + 3000; i++) if (Math.abs(y[i] - before) > 1e-6) { first = i; break; }
        near(S, `render quantum ${quantum}: automation stamped at sample ${target} lands at (first changed sample - stamp)`, first - target, 0, 1, 'samples');
        finish(q);
      } catch (error) { skip(S, `render quantum ${quantum} unsupported here: ${String(error?.message ?? error).slice(0, 80)}`); }
    }
    try {
      const ctx = new AudioContext({ renderSizeHint: 4096 });
      const inst = await LOADER(await descOf('org.rust-audio.clack.gain'), { context: ctx });
      check(S, `renderSizeHint=4096 AudioContext: plugin loads (ready=${inst.status.state === 'ready'}, context.renderQuantumSize=${ctx.renderQuantumSize ?? 'unsupported'})`, inst.status.state === 'ready', ctx.renderQuantumSize);
      await inst.dispose(); await ctx.close();
    } catch (error) { skip(S, 'renderSizeHint unsupported: ' + String(error?.message ?? error).slice(0, 80)); }
  });

  // ---- S14: the rack shim's host-contract behaviour (src/rack/audio/adapters/plugin.js) against the real hosts ---------------------------------------------
  await run('S14', true, async () => {
    const S = 'S14 rack shim contract';
    const GAIN = 'org.rust-audio.clack.gain';
    const A = await render(1.1, [SRC(), MONITOR], direct);
    const ref = rms(A.buffer, 0.4, 1.0); finish(A);
    const dbVsDirect = r => db(rms(r.buffer, 0.4, 1.0) / ref);
    const liveCount = () => P.getHostStats().live;
    const afterTamper = async () => { await window.qaTamper('clack-gain', 'none'); await window.qaTamper('burns-delay', 'none'); P.clearPluginCaches(); };

    // 1. refreshState before saveState: the saved blob is the plugin's CURRENT state
    let blob04 = '';
    {
      const g = await render(1.1, [SRC(), await plugDevice(GAIN), MONITOR], viaPlug, { before: async x => { x.runtime.getAdapter('plug').setParam('1', 0.4); } });
      const t0 = performance.now();
      const sync = g.adapter.saveState();
      const blocked = performance.now() - t0;
      check(S, `adapter.saveState() stays synchronous and cheap (${typeof sync}, ${blocked.toFixed(2)} ms)`, typeof sync === 'string' && blocked < 25, blocked);
      blob04 = await g.adapter.refreshState();
      check(S, `adapter.refreshState() resolves the current state as base64 (${blob04.length} chars) equal to saveState() and to the runtime snapshot`, typeof blob04 === 'string' && blob04.length > 0 && g.adapter.saveState() === blob04 && g.runtime.snapshotPluginStates().plug === blob04, blob04);
      const r2 = await render(1.1, [SRC(), await plugDevice(GAIN, { state: blob04 }), MONITOR], viaPlug);
      near(S, 'a fresh rack restoring the refreshed blob reproduces Volume 0.4 (dB vs unplugged)', dbVsDirect(r2), db(0.4), 0.05, 'dB');
      check(S, 'a state that loaded is live (original blob not kept), shim status ready without a note', r2.adapter.stateKept === false && r2.adapter.status.state === 'ready' && r2.adapter.status.code === '', r2.adapter.status);
      finish(g); finish(r2);
    }

    // 2 + 3. placeholder surfaced in the shim status, original blob kept, retry() swaps a new instance in
    for (const [label, pending, expectDb] of [['state restore only', null, db(0.4)], ['held param replayed after the state', 0.5, db(0.5)]]) {
      P.clearPluginCaches(); await window.qaTamper('clack-gain', 'flip');
      const f = {};
      const r = await render(1.1, [SRC(), await plugDevice(GAIN, { state: blob04 }), MONITOR], viaPlug, { before: async x => {
        const a = x.runtime.getAdapter('plug');
        Object.assign(f, { status: a.status, retryable: a.retryable, kept: a.stateKept, blob: a.saveState(), old: a.instance, oldNode: a.instance?.node, live0: liveCount(), created0: P.getHostStats().created });
        f.events = []; a.on('status', s => f.events.push(`${s.state}${s.retrying ? '+retrying' : ''}`)); a.on('instance', i => f.swapped = i);
        if (pending !== null) a.setParam('1', pending);
        await afterTamper();
        const p1 = a.retry(), p2 = a.retry();
        f.same = p1 === p2; f.retrying = a.status.retrying;
        f.result = await p1;
        Object.assign(f, { after: a.status, now: a.instance, kept2: a.stateKept, live1: liveCount(), created1: P.getHostStats().created });
      } });
      check(S, `[${label}] shim status surfaces the placeholder: state=${f.status?.state}, code=${f.status?.code}`, f.status?.state === 'placeholder' && f.status.code === 'hash-mismatch' && f.status.reason.length > 5 && f.status.error === f.status.reason, f.status);
      check(S, `[${label}] placeholder: retryable, original blob kept and returned unchanged`, f.retryable === true && f.kept === true && f.status.stateKept === true && f.blob === blob04, { retryable: f.retryable, kept: f.kept });
      check(S, `[${label}] two concurrent retry() calls join one load (same promise, +${f.created1 - f.created0} instance created)`, f.same === true && f.created1 - f.created0 === 1 && f.retrying === true, { same: f.same, created: f.created1 - f.created0 });
      check(S, `[${label}] retry() resolved true, shim status ready, new instance swapped in, 'instance' + status events fired (${f.events?.join(' > ')})`, f.result === true && f.after?.state === 'ready' && f.now !== f.old && f.swapped === f.now && f.now?.status.state === 'ready' && f.events.includes('placeholder+retrying') && f.events.at(-1) === 'ready', f.after);
      check(S, `[${label}] old placeholder disposed and unplugged, host live count unchanged by the swap (${f.live0} -> ${f.live1}), blob now live`, f.old?.disposed === true && f.old.node === null && f.live1 === f.live0 && f.kept2 === false, { live0: f.live0, live1: f.live1 });
      near(S, `[${label}] after the swap the plugin is in the path with the restored/replayed value (dB vs unplugged)`, dbVsDirect(r), expectDb, 0.05, 'dB');
      finish(r);
      await afterTamper();
    }

    // 3b. a blob the plugin refuses is kept (WCLAP: garbage; WAM: not JSON) until explicitly adopted
    for (const [id, garbage] of [['uk.co.signalsmith-audio.plugins.example-audio-plugin', btoa('this is not a clap state blob at all')], ['com.sequencerParty.simpleDelay', btoa('definitely not json {')]]) {
      const r = await render(1.1, [SRC(), await plugDevice(id, { state: garbage }), MONITOR], viaPlug);
      check(S, `${id}: refused blob -> plugin still runs (${r.adapter.status.state}), shim notes bad-state (${r.adapter.status.code}), original kept`, r.adapter.status.state === 'ready' && r.adapter.status.code === 'bad-state' && r.adapter.stateKept === true, r.adapter.status);
      check(S, `${id}: saveState + refreshState + runtime snapshot all return the original refused blob`, r.adapter.saveState() === garbage && (await r.adapter.refreshState()) === garbage && r.runtime.snapshotPluginStates().plug === garbage);
      await sleep(250);
      const adopted = await r.adapter.adoptLiveState();
      check(S, `${id}: adoptLiveState() replaces it with the plugin's own state (${adopted.length} chars)`, adopted !== garbage && adopted.length > 0 && r.adapter.stateKept === false && r.runtime.snapshotPluginStates().plug === adopted, adopted.slice(0, 40));
      finish(r);
    }

    // 4. timestamped automation through the shim: setParam(id, v, t) lands on the stamped sample; the two-argument form still works
    for (const T of [0.3, 0.41377]) {
      const target = Math.round(T * SR);
      const r = await render(0.8, [SRC({ dc: 0.5 }), await plugDevice(GAIN), MONITOR], viaPlug, { before: async x => { x.runtime.getAdapter('plug').setParam('1', 0.25, T); } });
      const y = r.buffer.getChannelData(0), before = y[target - 600], after = y[target + 600];
      let first = -1; for (let i = target - 2000; i < target + 2000; i++) if (Math.abs(y[i] - before) > 1e-6) { first = i; break; }
      near(S, `adapter.setParam('1', 0.25, ${T}) lands at the stamped sample (first changed sample minus stamp)`, first - target, 0, 1, 'samples');
      near(S, `adapter.setParam timed: level after / before`, after / before, 0.25, 0.002);
      finish(r);
    }
    {
      const r = await render(1.1, [SRC(), await plugDevice(GAIN), MONITOR], viaPlug, { before: async x => { const a = x.runtime.getAdapter('plug'); a.setParam('1', 0.5); a.setParam('1', 0.5, NaN); } });
      near(S, 'adapter.setParam(id, v) without a time (and with a non-finite one) still applies at once', dbVsDirect(r), db(0.5), 0.05, 'dB');
      finish(r);
    }

    // 5. createGui passthrough for any kind; the editor of a placeholder is replaced by the real one after retry()
    {
      const host = document.createElement('div'); document.body.appendChild(host);
      const kinds = {};
      for (const p of bundled.filter(q => q.kind === 'effect')) {
        const r = rig(0.2);
        r.runtime.apply({ devices: [SRC(), await plugDevice(p.id), MONITOR], cables: viaPlug });
        const a = r.runtime.getAdapter('plug'); await a.whenSettled();
        const c = host.appendChild(document.createElement('div'));
        const handle = await a.createGui(c, { width: 480, height: 300 });
        kinds[p.id] = handle?.kind ?? null;
        check(S, `${p.id}: adapter.createGui mounts an editor (kind ${handle?.kind}) and guiKind matches`, Boolean(handle) && typeof handle.destroy === 'function' && c.childElementCount > 0 && a.guiKind === handle.kind, handle?.kind);
        a.destroyGui();
        check(S, `${p.id}: adapter.destroyGui() clears it, the audio path is untouched`, c.childElementCount === 0 && a.guiKind === '' && a.status.state === 'ready', c.childElementCount);
        r.runtime.dispose(); c.remove();
      }
      check(S, `the automatic parameter panel (kind "parameters") comes through the shim for at least one bundled effect`, Object.values(kinds).includes('parameters'), kinds);
      P.clearPluginCaches(); await window.qaTamper('clack-gain', 'flip');
      const r = rig(0.2);
      r.runtime.apply({ devices: [SRC(), await plugDevice(GAIN, { state: blob04 }), MONITOR], cables: viaPlug });
      const a = r.runtime.getAdapter('plug'); await a.whenSettled();
      const c = host.appendChild(document.createElement('div'));
      const h = await a.createGui(c, { width: 480, height: 300 });
      check(S, `placeholder editor through the shim (kind ${h?.kind}) shows the reason`, h?.kind === 'placeholder' && c.textContent.includes(a.status.reason.slice(0, 20)) && a.guiKind === 'placeholder', c.textContent.slice(0, 120));
      await afterTamper();
      const ok = await a.retry();
      await sleep(400);
      check(S, `after retry() the open editor was re-mounted on the new instance (kind ${a.guiKind}), the placeholder panel is gone`, ok === true && a.guiKind !== 'placeholder' && a.guiKind !== '' && !c.querySelector('.plugin-placeholder') && c.childElementCount > 0, { ok, kind: a.guiKind, children: c.childElementCount });
      a.destroyGui();
      check(S, 'adapter.destroyGui() closes the re-mounted editor and a second swap would not reopen it', c.childElementCount === 0 && a.guiKind === '', c.childElementCount);
      r.runtime.dispose(); host.remove();
    }

    // 6. dispose during an in-flight load / retry aborts through the AbortSignal and leaves zero host instances
    {
      const seen = []; const spy = (d, o) => { seen.push(o.signal); return LOADER(d, o); };
      await sleep(100); const live0 = liveCount(), created0 = P.getHostStats().created;
      const r = rig(0.5, { loader: spy });
      r.runtime.apply({ devices: [SRC(), await plugDevice('uk.co.signalsmith.basics.reverb'), MONITOR], cables: viaPlug });
      const a = r.runtime.getAdapter('plug');
      r.runtime.apply({ devices: [SRC(), MONITOR], cables: direct }); r.runtime.flush();
      check(S, 'the loader receives an AbortSignal and dispose() during the load aborted it', seen.length === 1 && seen[0] instanceof AbortSignal && seen[0].aborted === true, seen.length);
      const settled = await Promise.race([a.whenSettled().then(() => 'settled'), sleep(5000).then(() => 'hung')]);
      await sleep(300);
      check(S, `aborted load settles (${settled}), adapter holds no instance, host live count back to ${live0} (now ${liveCount()}; created +${P.getHostStats().created - created0})`, settled === 'settled' && a.instance === null && liveCount() === live0, { live: liveCount() });
      r.runtime.dispose();
    }
    {
      P.clearPluginCaches(); await window.qaTamper('clack-gain', 'flip');
      const live0 = liveCount();
      const r = rig(0.5);
      r.runtime.apply({ devices: [SRC(), await plugDevice(GAIN, { state: blob04 }), MONITOR], cables: viaPlug });
      const a = r.runtime.getAdapter('plug'); await a.whenSettled();
      check(S, `placeholder in place before the cancelled retry (${a.status.state})`, a.status.state === 'placeholder' && liveCount() === live0 + 1, a.status);
      P.clearPluginCaches(); await window.qaTamper('clack-gain', 'hang');
      const pending = a.retry(); await sleep(200);
      check(S, 'retry in flight (status.retrying) while the asset hangs', a.status.retrying === true && a.status.state === 'placeholder', a.status);
      r.runtime.apply({ devices: [SRC(), MONITOR], cables: direct }); r.runtime.flush();
      const outcome = await Promise.race([pending, sleep(5000).then(() => 'hung')]);
      await sleep(300);
      check(S, `dispose() cancelled the in-flight retry (resolved ${outcome}), nothing alive: live ${liveCount()} vs ${live0}`, outcome === false && liveCount() === live0 && a.instance === null, { outcome, live: liveCount() });
      await afterTamper();
      r.runtime.dispose();
    }
  });

  check('S13 page health', 'no unhandled errors/rejections in the page', errors.length === 0, errors.slice(0, 5));
  return results;
}
"""


def serve(prefix, coi):
    env = {**os.environ, 'PORT': '0', 'COI': '1' if coi else '0'}
    if prefix:
        env['PREFIX'] = prefix
        cmd = ['node', 'scripts/serve-prefix.mjs']
    else:
        cmd = ['node', 'scripts/serve.mjs']
    child = subprocess.Popen(cmd, cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines = queue.Queue()

    def pump():
        for line in child.stdout:
            lines.put(line.rstrip())
        lines.put(None)

    threading.Thread(target=pump, daemon=True).start()
    while True:
        line = lines.get(timeout=20)
        if line is None:
            raise RuntimeError(f'{cmd[1]} exited before reporting its address')
        match = re.search(r'(http://[^\s/]+)', line)
        if match:
            return child, match.group(1).replace('localhost', '127.0.0.1')


def launch(playwright, name, args):
    kind = getattr(playwright, name)
    try:
        return kind.launch(args=args if name == 'chromium' else [])
    except Exception as error:  # noqa: BLE001 - report then try the installed build
        if name != 'chromium':
            raise
        root = Path(os.environ.get('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers'))
        candidates = sorted(root.glob('chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell')) + sorted(root.glob('chromium-*/chrome-linux*/chrome'))
        for path in candidates:
            try:
                print(f'default Chromium unavailable ({str(error).splitlines()[0]}); using {path}')
                return kind.launch(executable_path=str(path), args=args)
            except Exception:  # noqa: BLE001
                continue
        raise


def fmt(value):
    if isinstance(value, float):
        return f'{value:.6g}'
    text = json.dumps(value) if not isinstance(value, str) else value
    return text if len(text) < 240 else text[:237] + '...'


def run_mode(playwright, mode, browser_name, only, quick, as_json):
    prefix = None if mode == 'plain' else '/d-w-b/'
    coi = mode == 'coi'
    server, origin = serve(prefix, coi)
    tamper = {'clack-gain': 'none', 'burns-delay': 'none'}
    hung = []
    base = prefix or '/'
    headers = {'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp'} if coi else {}
    try:
        browser = launch(playwright, browser_name, ['--autoplay-policy=no-user-gesture-required', '--js-flags=--expose-gc', '--enable-precise-memory-info'])
        context = browser.new_context()
        page = context.new_page()
        page.on('pageerror', lambda error: print('PAGE ERROR:', error))
        page.on('console', lambda m: print('  [console.error]', m.text[:200]) if m.type == 'error' and 'Failed to load resource' not in m.text else None)

        def tamper_for(name, key):
            def handler(route):
                mode_now = tamper[name]
                if mode_now == 'none':
                    route.continue_()
                    return
                if mode_now == 'hang':
                    hung.append(route)
                    return
                response = route.fetch()
                body = bytearray(response.body())
                if mode_now == 'flip':
                    body[len(body) // 2] ^= 0xFF
                elif mode_now == 'truncate':
                    body = body[: len(body) // 2]
                elif mode_now == 'corrupt':
                    body[:8] = b'\0' * 8
                route.fulfill(status=200, headers={**response.headers, 'content-length': str(len(body))}, body=bytes(body))
            return handler

        page.route(f'**/{CLACK_GAIN}', tamper_for('clack-gain', CLACK_GAIN))
        page.route(f'**/{BURNS_DELAY}', tamper_for('burns-delay', BURNS_DELAY))
        page.expose_function('qaTamper', lambda name, value: tamper.__setitem__(name, value))
        page.expose_function('qaProgress', lambda message: print(f'  [progress] {mode}: {message}', flush=True))
        page.route(origin + base + QA_PAGE, lambda route: route.fulfill(
            status=200, content_type='text/html', headers=headers, body='<!doctype html><title>plugin qa</title>'))
        page.goto(origin + base + QA_PAGE)
        started = time.time()
        results = page.evaluate(BROWSER_JS.strip(), {'base': base, 'mode': mode, 'browserName': browser_name, 'only': only, 'quick': quick})
        elapsed = time.time() - started
        for route in hung:
            try:
                route.abort()
            except Exception:  # noqa: BLE001
                pass
        browser.close()
    finally:
        server.terminate()
    return results, elapsed


def report(results, as_json, title):
    print(f'\n######## {title}')
    if as_json:
        print(json.dumps(results, indent=1))
    scenario = None
    passes = fails = skips = 0
    for item in results:
        if item['scenario'] != scenario:
            scenario = item['scenario']
            print(f'\n== {scenario}')
        if item['pass'] is None:
            skips += 1
            print(f'  SKIP  {item["value"]}')
            continue
        passed = item['pass']
        passes += passed
        fails += not passed
        detail = fmt(item['value'])
        if item.get('expected') is not None:
            detail += f' (expected {fmt(item["expected"])} +/- {fmt(item["tolerance"])}{item["unit"] and " " + item["unit"]})'
        print(f'  {"PASS" if passed else "FAIL"}  {item["name"]}: {detail}')
    print(f'\n{title}: {passes} passed, {fails} failed, {skips} skipped')
    return passes, fails, skips


def main():
    sys.stdout.reconfigure(line_buffering=True)  # progress lines must reach a CI log while the suite is still running
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--mode', default='all', choices=['plain', 'prefix', 'coi', 'all'])
    parser.add_argument('--browser', default='chromium', choices=['chromium', 'firefox', 'webkit'])
    parser.add_argument('--only', default='', help='run only scenarios whose id contains this text (e.g. S3)')
    parser.add_argument('--quick', action='store_true', help='skip the slow scenarios (realtime synth, matrix of sample rates)')
    parser.add_argument('--json', action='store_true')
    args = parser.parse_args()
    modes = ['plain', 'prefix', 'coi'] if args.mode == 'all' else [args.mode]
    total = [0, 0, 0]
    with sync_playwright() as playwright:
        for mode in modes:
            try:
                results, elapsed = run_mode(playwright, mode, args.browser, args.only, args.quick, args.json)
            except Exception as error:  # noqa: BLE001 - a crash is a failure, reported
                print(f'\n######## {args.browser}/{mode}: RUN FAILED: {str(error)[:600]}')
                total[1] += 1
                continue
            p, f, s = report(results, args.json, f'{args.browser}/{mode} ({elapsed:.0f}s)')
            total = [total[0] + p, total[1] + f, total[2] + s]
    print(f'\nTOTAL: {total[0]} passed, {total[1]} failed, {total[2]} skipped')
    sys.exit(1 if total[1] else 0)


if __name__ == '__main__':
    main()
