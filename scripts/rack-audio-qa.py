"""Browser QA for the rack audio runtime (src/rack/audio) in real Chromium.

Serves the repository with scripts/serve.mjs, then drives the runtime on genuine
OfflineAudioContext renders (deterministic, sample-exact) and, when the machine
lets a real AudioContext run, a live engine + default rack + fake microphone.

Offline scenarios assert measured numbers: a 440 Hz source patched directly vs
through the Contour EQ (+12 dB low shelf) / Drift delay / Press compressor /
a plugin shim, bypass equals direct, removing a cable silences the output
without a click, meters read real analyser data, and the refactored offline
effects render is byte-identical to the legacy implementation.

Usage: python3 scripts/rack-audio-qa.py [--json] [--no-live]
Requires Playwright with Chromium (PLAYWRIGHT_BROWSERS_PATH). Exit status is
non-zero when any assertion fails; skipped live checks are reported, never
counted as passes. MIT licence.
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

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
QA_PAGE = '/__rack_audio_qa__.html'
LEGACY_URL = '/src/core/__legacy_effects_render.js'

BROWSER_JS = r"""
async ({ liveEnabled }) => {
  const results = [];
  const record = (scenario, name, value, expected, tolerance, unit, pass) =>
    results.push({ scenario, name, value, expected, tolerance, unit, pass: Boolean(pass) });
  const near = (scenario, name, value, expected, tolerance, unit = '') =>
    record(scenario, name, value, expected, tolerance, unit, Number.isFinite(value) && Math.abs(value - expected) <= tolerance);
  const check = (scenario, name, pass, value = null) => record(scenario, name, value, null, null, '', pass);
  const skip = (scenario, reason) => results.push({ scenario, name: 'skipped', value: reason, pass: null });

  const audio = await import('/src/rack/audio/index.js');
  const kinds = await import('/src/rack/core/device-kinds.js');
  const { RackRuntime, createDefaultRegistry, FALLBACK_DEPS } = audio;
  const SR = 44100;
  const AMP = 0.5;
  const MON = 1 + (0.8 - 0.7) / 0.3;           // monitor level 0.8 on the 0.7 = unity taper -> 1.3333
  const db = x => 20 * Math.log10(x);

  // ---- measurement helpers ----------------------------------------------------
  const win = (buf, t0, t1, ch = 0) => buf.getChannelData(ch).subarray(Math.round(t0 * SR), Math.round(t1 * SR));
  const rms = (buf, t0, t1, ch = 0) => { const w = win(buf, t0, t1, ch); let s = 0; for (const v of w) s += v * v; return Math.sqrt(s / w.length); };
  const peak = (buf, t0, t1, ch = 0) => { let p = 0; for (const v of win(buf, t0, t1, ch)) p = Math.max(p, Math.abs(v)); return p; };
  const maxStep = (buf, t0, t1) => { const w = win(buf, t0, t1); let m = 0; for (let i = 1; i < w.length; i++) m = Math.max(m, Math.abs(w[i] - w[i - 1])); return m; };
  const allFinite = buf => { for (let c = 0; c < buf.numberOfChannels; c++) for (const v of buf.getChannelData(c)) if (!Number.isFinite(v)) return false; return true; };
  const goertzel = (buf, f, t0, t1) => {
    const w = win(buf, t0, t1); const k = 2 * Math.cos(2 * Math.PI * f / SR); let s1 = 0, s2 = 0;
    for (const x of w) { const s = x + k * s1 - s2; s2 = s1; s1 = s; }
    const power = s1 * s1 + s2 * s2 - k * s1 * s2;
    return 2 * Math.sqrt(Math.max(0, power)) / w.length;
  };
  // RBJ/WebAudio low-shelf (slope 1) magnitude at f, for the analytic EQ prediction.
  const lowShelfDb = (f0, gainDb, f) => {
    const A = 10 ** (gainDb / 40), w0 = 2 * Math.PI * f0 / SR, alpha = Math.sin(w0) / 2 * Math.sqrt(2), k = Math.cos(w0), r = 2 * Math.sqrt(A) * alpha;
    const b = [A * ((A + 1) - (A - 1) * k + r), 2 * A * ((A - 1) - (A + 1) * k), A * ((A + 1) - (A - 1) * k - r)];
    const a = [(A + 1) + (A - 1) * k + r, -2 * ((A - 1) + (A + 1) * k), (A + 1) + (A - 1) * k - r];
    const w = 2 * Math.PI * f / SR, c1 = [Math.cos(w), -Math.sin(w)], c2 = [Math.cos(2 * w), -Math.sin(2 * w)];
    const poly = p => [p[0] + p[1] * c1[0] + p[2] * c2[0], p[1] * c1[1] + p[2] * c2[1]];
    const n = poly(b), d = poly(a);
    return 20 * Math.log10(Math.hypot(...n) / Math.hypot(...d));
  };

  // ---- rig ------------------------------------------------------------------------
  const dev = (id, kind, extra = {}) => ({ id, kind, bypassed: false, params: {}, ...extra });
  const cab = (id, from, fp, to, tp) => ({ id, from: { device: from, port: fp }, to: { device: to, port: tp } });
  const state = (devices, cables) => ({ devices, cables });

  function qaOsc(context, device) {
    const p = device.params;
    const osc = context.createOscillator();
    osc.frequency.value = p.freq ?? 440;
    const level = context.createGain();
    level.gain.value = p.amp ?? AMP;
    const env = context.createGain();
    if (p.burst) { env.gain.setValueAtTime(1, 0); env.gain.setValueAtTime(0, p.burst); }
    const out = context.createGain();
    osc.connect(level); level.connect(env); env.connect(out);
    osc.start(0);
    const meter = context.createAnalyser(); meter.fftSize = 1024; out.connect(meter);
    return { inputs: {}, outputs: { out }, params: {}, meter, dispose() { try { osc.stop(); } catch {} out.disconnect(); } };
  }

  function rig(seconds, { services = {} } = {}) {
    const context = new OfflineAudioContext(2, Math.ceil(seconds * SR), SR);
    const registry = createDefaultRegistry();
    registry.register('qa-osc', qaOsc);
    const runtime = new RackRuntime({ context, registry, services, deps: { ...FALLBACK_DEPS, getKind: kinds.getKind } });
    return { context, runtime };
  }

  async function render(seconds, devices, cables, { at = null, services = {} } = {}) {
    const r = rig(seconds, { services });
    r.runtime.apply(state(devices, cables));
    for (const d of devices) if (d.kind === 'plugin-wam') await r.runtime.getAdapter(d.id).whenSettled();
    const during = {};
    if (at) {
      for (const [time, fn] of at) {
        r.context.suspend(time).then(() => { during[time] = fn(r.runtime, r.context); r.context.resume(); });
      }
    }
    const buffer = await r.context.startRendering();
    r.runtime.flush();
    r.runtime.dispose();
    return { buffer, during, runtime: r.runtime };
  }

  const SRC = (extra = {}) => dev('src', 'qa-osc', { params: { freq: 440, amp: AMP, ...extra } });
  const MONITOR = dev('mon', 'monitor', { params: { level: 0.8 } });
  const direct = [cab('c1', 'src', 'out', 'mon', 'in')];
  const viaEq = [cab('c1', 'src', 'out', 'eq', 'in'), cab('c2', 'eq', 'out', 'mon', 'in')];
  const EXPECT_DIRECT = AMP / Math.SQRT2 * MON;

  // ---- S1: direct vs EQ -------------------------------------------------------------
  {
    const S = 'S1 direct vs Contour EQ';
    const A = await render(0.6, [SRC(), MONITOR], direct);
    const a440 = rms(A.buffer, 0.1, 0.5);
    near(S, 'direct rms (440 Hz, amp .5 -> monitor)', a440, EXPECT_DIRECT, EXPECT_DIRECT * 0.005);
    near(S, 'direct tone purity: 440 Hz bin vs rms', goertzel(A.buffer, 440, 0.1, 0.5) / Math.SQRT2 / a440, 1, 0.01);
    check(S, 'left and right channels identical', peak(A.buffer, 0.1, 0.5, 0) === peak(A.buffer, 0.1, 0.5, 1), peak(A.buffer, 0.1, 0.5, 0));
    const eq = (low) => dev('eq', 'contour-eq', { params: { low, mid: 0, high: 0 } });
    const B = await render(0.6, [SRC(), eq(12), MONITOR], viaEq);
    const b440 = rms(B.buffer, 0.1, 0.5);
    const measured = db(b440 / a440);
    const predicted = lowShelfDb(200, 12, 440);
    near(S, 'EQ +12 dB low shelf @200 Hz: gain at 440 Hz (dB)', measured, predicted, 0.15, 'dB');
    check(S, 'the EQ changed the 440 Hz level versus direct (patch B differs from patch A)', b440 > a440 * 1.05, { direct: a440, eq: b440 });
    const A100 = await render(0.6, [SRC({ freq: 100 }), MONITOR], direct);
    const B100 = await render(0.6, [SRC({ freq: 100 }), eq(12), MONITOR], viaEq);
    check(S, 'the EQ raised a 100 Hz tone by more than 10 dB', db(rms(B100.buffer, 0.1, 0.5) / rms(A100.buffer, 0.1, 0.5)) > 10, db(rms(B100.buffer, 0.1, 0.5) / rms(A100.buffer, 0.1, 0.5)));
    near(S, 'EQ +12 dB low shelf: gain at 100 Hz (dB)', db(rms(B100.buffer, 0.1, 0.5) / rms(A100.buffer, 0.1, 0.5)), lowShelfDb(200, 12, 100), 0.15, 'dB');
    const A5k = await render(0.6, [SRC({ freq: 5000 }), MONITOR], direct);
    const B5k = await render(0.6, [SRC({ freq: 5000 }), eq(12), MONITOR], viaEq);
    near(S, 'EQ +12 dB low shelf leaves 5 kHz alone (dB)', db(rms(B5k.buffer, 0.1, 0.5) / rms(A5k.buffer, 0.1, 0.5)), 0, 0.2, 'dB');
    const cut = await render(0.6, [SRC(), eq(-12), MONITOR], viaEq);
    near(S, 'EQ -12 dB low shelf: gain at 440 Hz (dB)', db(rms(cut.buffer, 0.1, 0.5) / a440), lowShelfDb(200, -12, 440), 0.15, 'dB');
    check(S, 'all samples finite', allFinite(B.buffer) && allFinite(cut.buffer));
    // bypass: identical to the direct patch
    const byp = await render(0.6, [SRC(), { ...eq(12), bypassed: true }, MONITOR], viaEq);
    near(S, 'bypassed EQ equals direct (dB difference)', db(rms(byp.buffer, 0.1, 0.5) / a440), 0, 0.02, 'dB');
  }

  // ---- S2: delay -------------------------------------------------------------------
  {
    const S = 'S2 Drift delay';
    const burst = { burst: 0.1 };
    const dly = (p) => dev('dly', 'drift-delay', { params: { time: 200, feedback: 0.5, width: 1, mix: 1, ...p } });
    const viaDly = [cab('c1', 'src', 'out', 'dly', 'in'), cab('c2', 'dly', 'out', 'mon', 'in')];
    const A = await render(1, [SRC(burst), MONITOR], direct);
    near(S, 'direct burst level inside the burst', rms(A.buffer, 0.02, 0.09), EXPECT_DIRECT, EXPECT_DIRECT * 0.01);
    check(S, 'direct has nothing at 200-300 ms', rms(A.buffer, 0.21, 0.29) < 1e-4, rms(A.buffer, 0.21, 0.29));
    const B = await render(1, [SRC(burst), dly({}), MONITOR], viaDly);
    const echo1 = rms(B.buffer, 0.21, 0.29);
    check(S, 'fully wet: nothing at the dry position', rms(B.buffer, 0.02, 0.09) < 1e-4, rms(B.buffer, 0.02, 0.09));
    near(S, 'echo 1 (200 ms) level equals the source', echo1, EXPECT_DIRECT, EXPECT_DIRECT * 0.01);
    near(S, 'echo 2 / echo 1 (feedback 0.5)', rms(B.buffer, 0.41, 0.49) / echo1, 0.5, 0.01);
    near(S, 'echo 3 / echo 1 (feedback 0.5)', rms(B.buffer, 0.61, 0.69) / echo1, 0.25, 0.01);
    near(S, 'echo 1 frequency content (440 Hz bin / rms)', goertzel(B.buffer, 440, 0.21, 0.29) / Math.SQRT2 / echo1, 1, 0.02);
    const half = await render(1, [SRC(burst), dly({ mix: 0.5, feedback: 0 }), MONITOR], viaDly);
    near(S, 'mix 0.5: dry half', rms(half.buffer, 0.02, 0.09) / EXPECT_DIRECT, 0.5, 0.01);
    near(S, 'mix 0.5: echo half', rms(half.buffer, 0.21, 0.29) / EXPECT_DIRECT, 0.5, 0.01);
    check(S, 'feedback 0: no second echo', rms(half.buffer, 0.41, 0.49) < 1e-4, rms(half.buffer, 0.41, 0.49));
    check(S, 'all samples finite', allFinite(B.buffer) && allFinite(half.buffer));
  }

  // ---- S3: compressor ----------------------------------------------------------------
  {
    const S = 'S3 Press compressor';
    const loud = SRC({ amp: 0.8 });
    const viaComp = [cab('c1', 'src', 'out', 'cmp', 'in'), cab('c2', 'cmp', 'out', 'mon', 'in')];
    const A = await render(1, [loud, MONITOR], direct);
    const cmp = (p) => dev('cmp', 'press-compressor', { params: { threshold: -30, ratio: 12, attack: 1, release: 120, ...p } });
    const B = await render(1, [loud, cmp({}), MONITOR], viaComp);
    const a = rms(A.buffer, 0.6, 0.95), b = rms(B.buffer, 0.6, 0.95);
    check(S, 'compression changed the level by more than 3 dB', Math.abs(db(b / a)) > 3, { direct_dB: db(a), compressed_dB: db(b), delta_dB: db(b / a) });
    const hard = await render(1, [loud, cmp({ threshold: -50 }), MONITOR], viaComp);
    const soft = await render(1, [loud, cmp({ threshold: -10, ratio: 2 }), MONITOR], viaComp);
    check(S, 'a lower threshold / higher ratio gives a different output than a gentle setting', Math.abs(db(rms(hard.buffer, 0.6, 0.95) / rms(soft.buffer, 0.6, 0.95))) > 1,
      { hard_dB: db(rms(hard.buffer, 0.6, 0.95)), soft_dB: db(rms(soft.buffer, 0.6, 0.95)) });
    check(S, 'all samples finite', allFinite(B.buffer) && allFinite(hard.buffer) && allFinite(soft.buffer));
  }

  // ---- S4: removing a cable silences the output, without a click ------------------------
  {
    const S = 'S4 unpatch';
    const eq = dev('eq', 'contour-eq', { params: { low: 12, mid: 0, high: 0 } });
    const after = state([SRC(), eq, MONITOR], [cab('c1', 'src', 'out', 'eq', 'in')]);
    const r = rig(1.2);
    r.runtime.apply(state([SRC(), eq, MONITOR], viaEq));
    const readings = {};
    r.context.suspend(0.45).then(() => { readings.before = r.runtime.readMeters(); r.context.resume(); });
    r.context.suspend(0.5).then(() => { r.runtime.apply(after); r.context.resume(); });
    r.context.suspend(0.9).then(() => { readings.after = r.runtime.readMeters(); readings.edges = r.runtime.getEdges(); r.context.resume(); });
    const buf = await r.context.startRendering();
    r.runtime.flush();
    const level = rms(buf, 0.3, 0.45);
    check(S, 'signal present before unpatching', level > 0.1, level);
    check(S, 'silent after unpatching (peak < -90 dBFS)', peak(buf, 0.6, 1.2) < 10 ** (-90 / 20), peak(buf, 0.6, 1.2));
    const step = maxStep(buf, 0.48, 0.56);
    const natural = 2 * Math.PI * 440 / SR * peak(buf, 0.3, 0.45);
    check(S, 'no click: largest sample step stays within 1.3x the natural slope', step <= natural * 1.3, { step, natural });
    check(S, 'no NaN/Inf', allFinite(buf));
    check(S, 'cable list updated', JSON.stringify(readings.edges) === JSON.stringify(['c1']), readings.edges);
    near(S, 'monitor meter before = true peak of the rendered output', readings.before.mon.peak, peak(buf, 0.42, 0.45), peak(buf, 0.3, 0.45) * 0.03);
    check(S, 'EQ meter sees the signal before', readings.before.eq.peak > 0.2, readings.before.eq);
    check(S, 'EQ keeps producing at its own jack (meters follow the device, not the cable)', readings.after.eq.peak > 0.2, readings.after.eq);
    check(S, 'monitor meter reads silence after unpatching', readings.after.mon.peak < 1e-3, readings.after.mon);
    near(S, 'source meter is unaffected by downstream patching', readings.after.src.peak, AMP, 0.01);
    r.runtime.dispose();

    // bypass toggled mid-render: continuous, level steps from EQ level to dry level
    const live = rig(1.2);
    const withEq = (bypassed) => state([SRC(), { ...eq, bypassed }, MONITOR], viaEq);
    live.runtime.apply(withEq(false));
    live.context.suspend(0.5).then(() => { live.runtime.apply(withEq(true)); live.context.resume(); });
    const bb = await live.context.startRendering();
    const was = rms(bb, 0.3, 0.45), now = rms(bb, 0.6, 1.1);
    near(S, 'bypass mid-render: level after = direct level', now, EXPECT_DIRECT, EXPECT_DIRECT * 0.01);
    check(S, 'bypass mid-render: level before was the EQ level', Math.abs(db(was / now) - lowShelfDb(200, 12, 440)) < 0.15, { before_dB: db(was), after_dB: db(now), predicted_dB: lowShelfDb(200, 12, 440) });
    const stepB = maxStep(bb, 0.48, 0.6);
    check(S, 'bypass mid-render: no click', stepB <= 2 * Math.PI * 440 / SR * peak(bb, 0.3, 0.45) * 1.3, { step: stepB });
    live.runtime.dispose();
  }

  // ---- S5: plugin shim ---------------------------------------------------------------------
  {
    const S = 'S5 plugin shim';
    let created = 0;
    const loadPlugin = async (descriptor, { context }) => {
      created++;
      const node = context.createGain();
      node.gain.value = 2;
      return { node, params: [], setParam() {}, getParam: () => 0, saveState: () => new Uint8Array([1, 2, 3]), loadState() {}, dispose() { node.disconnect(); } };
    };
    const plug = (bypassed) => dev('pl', 'plugin-wam', { bypassed, plugin: { adapter: 'wam', pluginId: 'qa-gain', version: '1', assetSha256: '', state: '' } });
    const via = [cab('c1', 'src', 'out', 'pl', 'in'), cab('c2', 'pl', 'out', 'mon', 'in')];
    const direct0 = await render(0.5, [SRC(), MONITOR], direct);
    const A = await render(0.5, [SRC(), plug(false), MONITOR], via, { services: { loadPlugin } });
    near(S, 'x2 plugin: +6.02 dB', db(rms(A.buffer, 0.1, 0.45) / rms(direct0.buffer, 0.1, 0.45)), 6.0206, 0.05, 'dB');
    const B = await render(0.5, [SRC(), plug(true), MONITOR], via, { services: { loadPlugin } });
    near(S, 'bypassed plugin: unity pass-through', db(rms(B.buffer, 0.1, 0.45) / rms(direct0.buffer, 0.1, 0.45)), 0, 0.02, 'dB');
    const C = await render(0.5, [SRC(), plug(false), MONITOR], via, { services: { loadPlugin: async () => { throw new Error('qa: load failed'); } } });
    near(S, 'failed plugin: labelled placeholder passes audio', db(rms(C.buffer, 0.1, 0.45) / rms(direct0.buffer, 0.1, 0.45)), 0, 0.02, 'dB');
    check(S, 'instances were created for the successful runs only', created === 2, created);
  }

  // ---- S6: mixer + engine seam, offline ---------------------------------------------------------
  {
    const S = 'S6 mixer, engine routing and meters (offline)';
    const { AudioEngine } = await import('/src/core/engine.js');
    const { createProject } = await import('/src/core/project.js');
    const context = new OfflineAudioContext(2, SR, SR);
    const engine = new AudioEngine({ context });
    engine.setProject(createProject());
    const registry = createDefaultRegistry();
    registry.register('qa-osc', qaOsc);
    const runtime = new RackRuntime({ context, engine, registry, deps: { ...FALLBACK_DEPS, getKind: kinds.getKind } });
    const mixer = dev('mx', 'mixer', { params: { gain3: 0.7 } });
    runtime.apply(state([SRC({ amp: 0.4 }), mixer, MONITOR], [cab('c1', 'src', 'out', 'mx', 'ch3'), cab('c2', 'mx', 'master-out', 'mon', 'in')]));
    check(S, 'engine graph is routed and detached from the destination', engine.graph.routed === true);
    const probes = {};
    context.suspend(0.5).then(() => { probes.m = runtime.readMeters(); context.resume(); });
    const buf = await context.startRendering();
    const level = rms(buf, 0.2, 0.9);
    // ch3 is a local strip (unity at 0.7 by raw gain 0.7), master = project master gain.
    const master = engine.project.master.gain;
    near(S, 'ch3 -> master -> monitor level = amp * gain3 * master * monitor', level, 0.4 / Math.SQRT2 * 0.7 * master * MON, 0.4 / Math.SQRT2 * 0.7 * master * MON * 0.01);
    check(S, 'mixer meter reads the real master peak', probes.m.mx.peak > 0.05, probes.m.mx);
    check(S, 'per-channel meter: ch3 live, ch4 silent', probes.m.mx.channels.ch3.peak > 0.05 && probes.m.mx.channels.ch4.peak === 0, probes.m.mx.channels);
    runtime.dispose();
    check(S, 'dispose detaches routing from the engine', engine.graph.routed === undefined);
    await engine.close();
  }

  // ---- S7: legacy offline effects render parity --------------------------------------------------
  {
    const S = 'S7 effects-render parity';
    let legacy = null;
    try { legacy = await import(__LEGACY_URL__); } catch (error) { skip(S, 'legacy implementation not available: ' + error.message); }
    if (legacy) {
      const current = await import('/src/core/effects-render.js');
      const wav = (channels, frames, rate) => {
        const bytes = new ArrayBuffer(44 + frames * channels * 2), v = new DataView(bytes);
        const tag = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
        tag(0, 'RIFF'); v.setUint32(4, 36 + frames * channels * 2, true); tag(8, 'WAVE'); tag(12, 'fmt ');
        v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, channels, true);
        v.setUint32(24, rate, true); v.setUint32(28, rate * channels * 2, true); v.setUint16(32, channels * 2, true); v.setUint16(34, 16, true);
        tag(36, 'data'); v.setUint32(40, frames * channels * 2, true);
        for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) {
          const x = 0.5 * Math.sin(2 * Math.PI * (220 + 90 * c) * i / rate) * (i < frames / 2 ? 1 : 0.3) + (i % 997 === 0 ? 0.4 : 0);
          v.setInt16(44 + (i * channels + c) * 2, Math.max(-32768, Math.min(32767, Math.round(x * 32767))), true);
        }
        return new Blob([bytes]);
      };
      const layouts = {
        eq: [{ id: 'a', kind: 'eq', params: { low: 6, mid: -4, high: 3 } }],
        compressor: [{ id: 'a', kind: 'compressor', params: { threshold: -30, ratio: 8, attack: 5, release: 200 } }],
        'delay width 1 fb 0': [{ id: 'a', kind: 'delay', params: { time: 120, feedback: 0, width: 1, mix: 0.4 } }],
        'delay width .3 fb .5': [{ id: 'a', kind: 'delay', params: { time: 90, feedback: 0.5, width: 0.3, mix: 0.6 } }],
        'eq>delay>comp': [
          { id: 'a', kind: 'eq', params: { low: -6, mid: 5, high: 2 } },
          { id: 'b', kind: 'delay', params: { time: 70, feedback: 0.2, width: 0.8, mix: 0.3 } },
          { id: 'c', kind: 'compressor', params: { threshold: -20, ratio: 4, attack: 10, release: 100 } },
        ],
      };
      const hash = async blob => {
        const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
        return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
      };
      for (const channels of [1, 2]) {
        for (const [label, devices] of Object.entries(layouts)) {
          const layout = { version: 1, devices, chain: devices.map(d => d.id) };
          const file = wav(channels, 6000, 22050);
          const a = await legacy.renderEffectsWav(file, layout);
          const b = await current.renderEffectsWav(file, layout);
          const [ha, hb] = [await hash(a.processed), await hash(b.processed)];
          check(S, `${channels}ch ${label}: byte-identical to legacy`, ha === hb && a.processed.size === b.processed.size, { legacy: ha.slice(0, 12), current: hb.slice(0, 12), bytes: b.processed.size });
        }
      }
    }
  }

  // ---- S9: patchbay, device -> patchbay -> device (real descriptors, real validation) ---------------------------
  {
    const S = 'S9 patchbay: device -> patchbay -> device';
    const core = await import('/src/rack/core/rack-state.js');
    const patchGraph = await import('/src/rack/core/patch-graph.js');
    const deps = await audio.loadCoreDeps();
    check(S, 'rack-core validators are loaded (the runtime validates the rack for real)', deps.authoritative === true);
    // The device under test is a real `synth` unit; only its audio adapter is swapped for an oscillator (no MIDI key needed).
    const qaLeft = (context, device) => {
      const osc = context.createOscillator(); osc.frequency.value = 440; osc.start(0);
      const level = context.createGain(); level.gain.value = AMP;
      const merge = context.createChannelMerger(2);
      const out = context.createGain();
      out.channelCount = 2; out.channelCountMode = 'explicit'; out.channelInterpretation = 'speakers';
      osc.connect(level); level.connect(merge, 0, 0); merge.connect(out);
      return { inputs: {}, outputs: { out }, params: {}, dispose() { try { osc.stop(); } catch {} out.disconnect(); } };
    };
    const build = (cables, { bypassBay = false } = {}) => {
      const one = id => ({ id, kind: id === 'synth' ? 'synth' : id === 'bay' ? 'patchbay' : 'monitor', name: id, bypassed: id === 'bay' && bypassBay, collapsed: false, params: id === 'mon' ? { level: 0.8 } : {} });
      return core.validateRack({ version: 1, cabinets: [{ id: 'one', slots: ['synth', 'bay', 'mon'] }], devices: ['synth', 'bay', 'mon'].map(one), cables, view: 'front', selection: [] });
    };
    const wire = (id, from, fp, to, tp) => ({ id, from: { device: from, port: fp }, to: { device: to, port: tp } });
    const play = async (rack, source, seconds = 0.6) => {
      const context = new OfflineAudioContext(2, Math.ceil(seconds * SR), SR);
      const registry = createDefaultRegistry();
      registry.register('synth', source);
      const runtime = new RackRuntime({ context, registry, deps });
      const report = runtime.apply(rack);
      const buffer = await context.startRendering();
      runtime.flush();
      runtime.dispose();
      return { buffer, report };
    };
    const feed = wire('c1', 'synth', 'out', 'bay', 'in-05');
    const take = wire('c2', 'bay', 'out-05', 'mon', 'in');
    const lonely = wire('c0', 'synth', 'out', 'mon', 'in');
    const base = await play(build([lonely]), qaOsc);
    const direct440 = rms(base.buffer, 0.1, 0.5);
    near(S, 'direct synth -> monitor rms (reference)', direct440, EXPECT_DIRECT, EXPECT_DIRECT * 0.005);
    // legality is the real patch-graph rule: stereo jack in, stereo jack out, no dual-mono flag
    const probe = core.createDefaultRack();
    const legal = patchGraph.canConnect(probe, { device: 'synth', port: 'out' }, { device: 'monitor', port: 'in' });
    check(S, 'real rule: a stereo output may feed stereo jacks (control)', legal.ok && legal.dualMono === false, legal);
    const through = await play(build([feed, take]), qaOsc);
    check(S, 'the rack with the patchbay validated and every cable resolved', through.report.unresolved.length === 0 && through.report.errors.length === 0 && through.report.audioCables === 2, through.report);
    check(S, 'the patchbay runs on its own adapter', through.report.adapters.bay === 'patchbay', through.report.adapters);
    near(S, 'through the patchbay (in-05 -> out-05): level equals direct', rms(through.buffer, 0.1, 0.5), direct440, direct440 * 0.005);
    near(S, 'through the patchbay: 440 Hz bin vs rms (no distortion)', goertzel(through.buffer, 440, 0.1, 0.5) / Math.SQRT2 / rms(through.buffer, 0.1, 0.5), 1, 0.01);
    check(S, 'through the patchbay: finite samples', allFinite(through.buffer));
    const cut = await play(build([feed]), qaOsc);
    check(S, 'nothing leaves the patchbay without an output cable (silent)', peak(cut.buffer, 0.1, 0.5) < 10 ** (-90 / 20), peak(cut.buffer, 0.1, 0.5));
    const other = await play(build([feed, wire('c2', 'bay', 'out-06', 'mon', 'in')]), qaOsc);
    check(S, 'a different point stays separate: in-05 does not reach out-06 (silent)', peak(other.buffer, 0.1, 0.5) < 10 ** (-90 / 20), peak(other.buffer, 0.1, 0.5));
    const lifted = await play(build([feed, take], { bypassBay: true }), qaOsc);
    check(S, 'a bypassed patchbay lifts its wires (silent)', peak(lifted.buffer, 0.1, 0.5) < 10 ** (-90 / 20), peak(lifted.buffer, 0.1, 0.5));
    // stereo image: a left-only source stays left-only through the points
    const dl = await play(build([lonely]), qaLeft);
    const tl = await play(build([feed, take]), qaLeft);
    check(S, 'left-only reference: left carries the tone, right is silent', rms(dl.buffer, 0.1, 0.5, 0) > 0.1 && rms(dl.buffer, 0.1, 0.5, 1) < 1e-4, { L: rms(dl.buffer, 0.1, 0.5, 0), R: rms(dl.buffer, 0.1, 0.5, 1) });
    near(S, 'left-only through the patchbay: left level equals direct', rms(tl.buffer, 0.1, 0.5, 0), rms(dl.buffer, 0.1, 0.5, 0), rms(dl.buffer, 0.1, 0.5, 0) * 0.005);
    check(S, 'left-only through the patchbay: right stays silent (stereo image kept)', rms(tl.buffer, 0.1, 0.5, 1) < 1e-4, rms(tl.buffer, 0.1, 0.5, 1));
  }

  // ---- S10: Press compressor keyed by its SIDECHAIN jack (real AudioWorklet, then the ScriptProcessor fallback) ----------
  {
    const S = 'S10 Press sidechain keying';
    const core = await import('/src/rack/core/rack-state.js');
    const deps = await audio.loadCoreDeps();
    const keyed = await import('/src/rack/audio/keyed-compressor.js');
    const COMP = { threshold: -30, ratio: 4, attack: 1, release: 120 };
    const MAIN_AMP = 0.3, KEY_AMP = 0.9, KEY_AT = 0.5;
    // Stand-ins: a real `synth` unit plays the main tone, a real `drums` unit plays the key (their adapters are swapped for oscillators).
    const tone = (freq, amp, startAt = 0) => (context) => {
      const osc = context.createOscillator(); osc.frequency.value = freq; osc.start(0);
      const level = context.createGain(); level.gain.value = amp;
      const gate = context.createGain(); gate.gain.setValueAtTime(startAt > 0 ? 0 : 1, 0); if (startAt > 0) gate.gain.setValueAtTime(1, startAt);
      const out = context.createGain();
      osc.connect(level); level.connect(gate); gate.connect(out);
      return { inputs: {}, outputs: { out }, params: {}, dispose() { try { osc.stop(); } catch {} out.disconnect(); } };
    };
    const rack = (cables) => {
      const unit = (id, kind, params = {}) => ({ id, kind, name: id, bypassed: false, collapsed: false, params });
      return core.validateRack({ version: 1, cabinets: [{ id: 'one', slots: ['main', 'key', 'cmp', 'mon'] }], view: 'front', selection: [],
        devices: [unit('main', 'synth'), unit('key', 'drums'), unit('cmp', 'press-compressor', COMP), unit('mon', 'monitor', { level: 0.8 })], cables });
    };
    const wire = (id, from, fp, to, tp) => ({ id, from: { device: from, port: fp }, to: { device: to, port: tp } });
    const withKey = [wire('c1', 'main', 'out', 'cmp', 'in'), wire('c2', 'key', 'out', 'cmp', 'sidechain'), wire('c3', 'cmp', 'out', 'mon', 'in')];
    const noKey = [withKey[0], withKey[2]];
    const play = async (cables, { worklet = true, seconds = 1.2 } = {}) => {
      const context = new OfflineAudioContext(2, Math.ceil(seconds * SR), SR);
      if (!worklet) Object.defineProperty(context, 'audioWorklet', { value: undefined });
      const registry = createDefaultRegistry();
      registry.register('synth', tone(440, MAIN_AMP));
      registry.register('drums', tone(1000, KEY_AMP, KEY_AT));
      const runtime = new RackRuntime({ context, registry, deps });
      const report = runtime.apply(rack(cables));
      const adapter = runtime.getAdapter('cmp');
      await adapter.whenKeyReady();
      const probe = {};
      context.suspend(1.0).then(() => { probe.meters = runtime.readMeters().cmp; context.resume(); });
      const buffer = await context.startRendering();
      probe.after = runtime.readMeters().cmp;
      runtime.flush();
      runtime.dispose();
      return { buffer, report, probe };
    };
    // reference: the textbook design in float64 on the very samples the stand-ins make
    const refReduction = (seconds) => {
      const frames = Math.ceil(seconds * SR), main = new Float32Array(frames), key = new Float32Array(frames);
      for (let n = 0; n < frames; n++) { main[n] = MAIN_AMP * Math.sin(2 * Math.PI * 440 * n / SR); key[n] = n / SR >= KEY_AT ? KEY_AMP * Math.sin(2 * Math.PI * 1000 * n / SR) : 0; }
      const out = new Float32Array(frames), st = { gr: 0 };
      keyed.keyedCompressorBlock(st, [main], [key], [out], frames, SR, COMP.threshold, COMP.ratio, COMP.attack, COMP.release);
      return out;
    };
    const ref = refReduction(1.2);
    const refRms = (t0, t1) => { const w = ref.subarray(Math.round(t0 * SR), Math.round(t1 * SR)); let s = 0; for (const v of w) s += v * v; return Math.sqrt(s / w.length) * MON / Math.SQRT2 * Math.SQRT2; };
    const analytic = (20 * Math.log10(KEY_AMP) - COMP.threshold) * (1 - 1 / COMP.ratio);
    for (const mode of ['worklet', 'script']) {
      const label = mode === 'worklet' ? 'AudioWorklet' : 'ScriptProcessor fallback';
      const A = await play(withKey, { worklet: mode === 'worklet' });
      check(S, `${label}: the rack validated and every cable resolved`, A.report.unresolved.length === 0 && A.report.errors.length === 0 && A.report.audioCables === 3, A.report);
      check(S, `${label}: the adapter reports the sidechain as keyed`, A.probe.meters.sidechain === 'keyed', A.probe.meters);
      const before = rms(A.buffer, 0.1, 0.45), after = rms(A.buffer, 0.8, 1.15);
      near(S, `${label}: before the key starts the tone is untouched (unity, no make-up)`, before, MAIN_AMP / Math.SQRT2 * MON, MAIN_AMP / Math.SQRT2 * MON * 0.005);
      near(S, `${label}: key at ${db(KEY_AMP).toFixed(1)} dBFS above the ${COMP.threshold} dB threshold: reduction (dB) = (level - threshold)(1 - 1/ratio)`, -db(after / before), analytic, 0.35, 'dB');
      near(S, `${label}: level matches the float64 reference on the same samples (ratio)`, after / refRms(0.8, 1.15), 1, 0.01);
      check(S, `${label}: the key itself is not heard (1 kHz bin vs 440 Hz bin)`, goertzel(A.buffer, 1000, 0.8, 1.15) < goertzel(A.buffer, 440, 0.8, 1.15) * 0.01, { k: goertzel(A.buffer, 1000, 0.8, 1.15), m: goertzel(A.buffer, 440, 0.8, 1.15) });
      check(S, `${label}: reduction ripples nowhere near the key level (no pumping at the key period): window rms stays steady`, Math.abs(db(rms(A.buffer, 0.8, 0.95) / rms(A.buffer, 1.0, 1.15))) < 0.2, { a: rms(A.buffer, 0.8, 0.95), b: rms(A.buffer, 1.0, 1.15) });
      check(S, `${label}: live gain-reduction reading is the keyed reduction`, Math.abs(A.probe.meters.gainReduction - analytic) < 1.5, A.probe.meters);
      check(S, `${label}: finite samples`, allFinite(A.buffer));
    }
    // the same rack without the key cable: the compressor keys itself, the key tone has no influence at all
    const open = await play(noKey);
    check(S, 'no key cable: sidechain reports open (self-keyed)', open.probe.meters.sidechain === 'open', open.probe.meters);
    near(S, 'no key cable: the main tone level does not change when the (unpatched) key tone starts', db(rms(open.buffer, 0.8, 1.15) / rms(open.buffer, 0.1, 0.45)), 0, 0.05, 'dB');
    check(S, 'no key cable: the native compressor reports a real reduction for the loud main tone', open.probe.meters.gainReduction > 0 && open.probe.meters.gainReduction < 60, open.probe.meters.gainReduction);
    const base = await play(withKey, { worklet: true });
    check(S, 'keyed vs unkeyed differ after the key starts (the key really keys)', Math.abs(db(rms(base.buffer, 0.8, 1.15) / rms(open.buffer, 0.8, 1.15))) > 10, db(rms(base.buffer, 0.8, 1.15) / rms(open.buffer, 0.8, 1.15)));
  }

  // ---- S8: live (real-time) -----------------------------------------------------------------------------
  if (!liveEnabled) skip('S8 live engine + fake microphone', 'disabled with --no-live');
  else {
    const S = 'S8 live engine + default rack + fake microphone';
    const { AudioEngine } = await import('/src/core/engine.js');
    const { createProject } = await import('/src/core/project.js');
    const rackState = await import('/src/rack/core/rack-state.js');
    const context = new AudioContext({ latencyHint: 'interactive' });
    try { await context.resume(); } catch {}
    const t0 = context.currentTime;
    // The context clock can start 0.4-2 s late on a loaded headless browser: poll up to 5 s before calling it stuck.
    let advanced = false;
    for (let i = 0; i < 50 && !advanced; i++) {
      await new Promise(r => setTimeout(r, 100));
      advanced = context.state === 'running' && context.currentTime > t0 + 0.1;
    }
    if (!advanced) {
      skip(S, `AudioContext did not advance in this browser (state ${context.state}, +${(context.currentTime - t0).toFixed(3)} s)`);
    } else {
      const engine = new AudioEngine({ context });
      engine.setProject(createProject());
      const runtime = new RackRuntime({ context, engine, services: { mediaDevices: navigator.mediaDevices } });
      const rack = rackState.createDefaultRack();
      const report = runtime.apply(rack);
      check(S, 'default rack applies with no unresolved cables or errors', report.unresolved.length === 0 && report.errors.length === 0, report);
      const sample = async (ms, ids) => {
        const max = {}, chan = {};
        const end = performance.now() + ms;
        while (performance.now() < end) {
          const m = runtime.readMeters();
          for (const id of ids) max[id] = Math.max(max[id] ?? 0, m[id]?.peak ?? 0);
          for (const [name, r] of Object.entries(m.mixer.channels ?? {})) chan[name] = Math.max(chan[name] ?? 0, r.peak);
          await new Promise(r => setTimeout(r, 25));
        }
        return { max, chan };
      };
      await engine.start();
      const ids = ['synth', 'drums', 'mixer', 'eq', 'comp', 'delay', 'monitor'];
      const running = await sample(2600, ids);
      for (const id of ids) check(S, `meter "${id}" shows real signal while playing`, running.max[id] > 0.002, running.max[id]);
      check(S, 'mixer channel meters: ch1 (keys) and ch2 (drums) live', running.chan.ch1 > 0.002 && running.chan.ch2 > 0.002, running.chan);
      check(S, 'unused mixer channels stay silent (ch6..ch8)', running.chan.ch6 === 0 && running.chan.ch7 === 0 && running.chan.ch8 === 0, running.chan);

      const without = (id) => ({ ...rack, cables: rack.cables.filter(c => c.id !== id) });
      const keysCable = rack.cables.find(c => c.from.device === 'synth' && c.to.device === 'mixer').id;
      runtime.apply(without(keysCable));
      await new Promise(r => setTimeout(r, 250));
      const cutKeys = await sample(2600, ids);
      check(S, 'synth keeps sounding at its own jack after its cable is cut', cutKeys.max.synth > 0.002, cutKeys.max.synth);
      check(S, 'mixer ch1 is silent after the keys cable is cut, ch2 unaffected', cutKeys.chan.ch1 < 1e-4 && cutKeys.chan.ch2 > 0.002, cutKeys.chan);

      const toMonitor = rack.cables.find(c => c.to.device === 'monitor').id;
      runtime.apply(without(toMonitor));
      await new Promise(r => setTimeout(r, 250));
      const cutMon = await sample(1500, ['monitor', 'delay']);
      check(S, 'monitor is silent once its input cable is cut', cutMon.max.monitor < 1e-4, cutMon.max.monitor);
      check(S, 'delay (upstream) is still live', cutMon.max.delay > 0.001, cutMon.max.delay);

      runtime.apply(rack);
      await new Promise(r => setTimeout(r, 250));
      const back = await sample(2600, ['monitor']);
      check(S, 'monitor is live again after re-patching', back.max.monitor > 0.002, back.max.monitor);

      engine.pause();
      let micStatus;
      try { micStatus = await runtime.armInput('recorder'); } catch (error) { micStatus = 'threw: ' + error.message; }
      check(S, 'fake microphone armed on a (simulated) gesture', micStatus === 'live', micStatus);
      if (micStatus === 'live') {
        const mic = await sample(4500, ['recorder']);
        check(S, 'recorder meter reads the live microphone', mic.max.recorder > 0.005, mic.max.recorder);
      }
      runtime.dispose();
      check(S, 'dispose detaches routing', engine.graph.routed === undefined);
      await engine.close();
      check(S, 'the page-owned context survives engine.close()', context.state !== 'closed', context.state);
    }
    await context.close().catch(() => {});
  }

  return results;
}
"""


def serve():
    child = subprocess.Popen(
        ['node', 'scripts/serve.mjs'], cwd=ROOT, env={**os.environ, 'PORT': '0'},
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    lines = queue.Queue()

    def pump():
        for line in child.stdout:
            lines.put(line.rstrip())
        lines.put(None)

    threading.Thread(target=pump, daemon=True).start()
    while True:
        line = lines.get(timeout=20)
        if line is None:
            raise RuntimeError('serve.mjs exited before reporting its address')
        match = re.search(r'(http://[^\s/]+)', line)
        if match:
            return child, match.group(1).replace('localhost', '127.0.0.1')


def legacy_effects_render():
    """The effects-render.js from before it shared effects-nodes.js (None if unavailable)."""
    try:
        commits = subprocess.run(['git', 'log', '--format=%H', '--', 'src/core/effects-render.js'], cwd=ROOT,
                                 capture_output=True, text=True, check=True).stdout.split()
        for commit in commits:
            source = subprocess.run(['git', 'show', f'{commit}:src/core/effects-render.js'], cwd=ROOT,
                                    capture_output=True, text=True, check=True).stdout
            if 'effects-nodes' not in source:
                return source
    except (subprocess.CalledProcessError, FileNotFoundError):
        pass
    return None


def launch_chromium(playwright, args):
    """Default launch; if the pinned build is missing fall back to any installed Chromium."""
    try:
        return playwright.chromium.launch(args=args)
    except Exception as error:  # noqa: BLE001 - report then try the installed build
        root = Path(os.environ.get('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers'))
        candidates = sorted(root.glob('chromium-*/chrome-linux*/chrome')) + sorted(root.glob('chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell'))
        for path in candidates:
            try:
                print(f'default Chromium unavailable ({str(error).splitlines()[0]}); using {path}')
                return playwright.chromium.launch(executable_path=str(path), args=args)
            except Exception:  # noqa: BLE001
                continue
        raise


def fmt(value):
    if isinstance(value, float):
        return f'{value:.6g}'
    return json.dumps(value) if not isinstance(value, str) else value


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--json', action='store_true', help='print the raw result list as JSON')
    parser.add_argument('--no-live', action='store_true', help='skip the real-time AudioContext scenario')
    args = parser.parse_args()

    server, origin = serve()
    failures = 0
    try:
        legacy = legacy_effects_render()
        with sync_playwright() as playwright:
            browser = launch_chromium(playwright, [
                '--autoplay-policy=no-user-gesture-required',
                '--use-fake-ui-for-media-stream',
                '--use-fake-device-for-media-stream',
            ])
            context = browser.new_context(permissions=['microphone'])
            page = context.new_page()
            page.on('pageerror', lambda error: print('PAGE ERROR:', error))
            page.route(origin + QA_PAGE, lambda route: route.fulfill(
                status=200, content_type='text/html', body='<!doctype html><title>rack audio qa</title>'))
            if legacy:
                page.route(origin + LEGACY_URL, lambda route: route.fulfill(
                    status=200, content_type='text/javascript', body=legacy))
            page.goto(origin + QA_PAGE)
            script = BROWSER_JS.replace('__LEGACY_URL__', json.dumps(LEGACY_URL if legacy else '/nonexistent-legacy.js'))
            results = page.evaluate(script.strip(), {'liveEnabled': not args.no_live})
            browser.close()
    finally:
        server.terminate()

    if args.json:
        print(json.dumps(results, indent=1))
    scenario = None
    passes = skips = 0
    for item in results:
        if item['scenario'] != scenario:
            scenario = item['scenario']
            print(f'\n== {scenario}')
        if item['pass'] is None:
            skips += 1
            print(f'  SKIP  {item["scenario"]}: {item["value"]}')
            continue
        mark = 'PASS' if item['pass'] else 'FAIL'
        detail = fmt(item['value'])
        if item.get('expected') is not None:
            detail += f' (expected {fmt(item["expected"])} +/- {fmt(item["tolerance"])}{item["unit"] and " " + item["unit"]})'
        print(f'  {mark}  {item["name"]}: {detail}')
        if item['pass']:
            passes += 1
        else:
            failures += 1
    print(f'\n{passes} passed, {failures} failed, {skips} skipped')
    return 1 if failures else 0


if __name__ == '__main__':
    sys.exit(main())
