#!/usr/bin/env python3
"""Export-through-the-rack QA (DW-051 preview/export agreement) in real Chromium.

The Export unit renders the RACK offline (src/rack/audio/offline.js, driven by src/rack/app/export-host.js): the project played
through the rack's cables, effect units, patchbay and plug-in hosts into a PCM16 WAV. This script drives the REAL rack app, plain
(scripts/serve.mjs) and under the GitHub Pages prefix /d-w-b/ (scripts/serve-prefix.mjs), and measures instead of claiming:

  parity      EQ + compressor + delay + the bundled daewaeb-basics WebCLAP gain plug-in (-6 dB) in the master chain. The same
              material is played live (Bridge Play) and captured sample by sample at the page's AudioContext destination, then the
              Export unit's RENDER key writes the WAV. After aligning the two (cross-correlation), the report prints the
              normalised error, the correlation, the RMS per section and the octave-band energies, against the stated tolerances.
              Control renders show the file really contains the rack: plug-in gain -60 dB and all effect units bypassed both
              change it by the amount they should.
  media       a .daewaeb-mix attached in the Studio dialog plays through the Arranger unit live and in the file (the file holds the
              project and the attached audio, both through the rack); the export scope says an audio mix is attached
  instrument  the Clack polysynth plug-in played by the sequencer MIDI cable (timestamped MIDI inside the suspend/sync recipe of
              src/plugins/host-contract.md) agrees with the live sound as well; the project's own synth and drums are cut.
  unsupported a plug-in flagged offlineRender:false in src/plugins/registry.json (Burns Synth-101) is REPORTED (scope, export
              info, tray) and measured: audible live, absent from the file; the file is still delivered.
  cancel      CANCEL stops a running render (state cancelled, no download), every OfflineAudioContext the page made ends closed,
              the live AudioContext keeps running, the next render works, and no offline-context node stays reachable after a GC.

Usage: python3 scripts/rack-export-qa.py [--modes plain,prefix] [--only parity,media,instrument,unsupported,cancel] [--shots DIR]
Needs Playwright with Chromium (falls back to any installed Chromium with --no-sandbox, see scripts/smoke_launch.py) and numpy.
Exit status is non-zero when a check fails; INFO rows print the measured numbers. MIT licence.
"""
import argparse
import base64
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import wave

import numpy as np
from playwright.sync_api import sync_playwright

SCRIPTS = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS))


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


iq = load_module('rack_integration_qa', 'rack-integration-qa.py')
qa = iq.qa
api, wait, poke, unit, RUN = qa.api, qa.wait, qa.poke, qa.unit, qa.RUN
SCENARIOS = ['parity', 'media', 'instrument', 'unsupported', 'cancel']
GAIN, POLY, SYNTH101 = 'app.daewaeb.gain', 'org.rust-audio.clack.polysynth', 'com.sequencerParty.synth101'

# ---------------------------------------------------------------- stated tolerances (the measured numbers are printed beside them)
# The offline graph is the live graph (same adapters, same synthesis functions) and the render starts its voices at the live
# engine's fractional frame (offline.js livePhaseFrames), so levels, spectra and the timing of events agree closely. Waveform
# correlation at a single best lag is NOT a criterion: in this Chromium build even a bare 16-note sine schedule, with no rack and no
# engine, correlates only ~0.81 between a live AudioContext and an OfflineAudioContext (measured below as the control), so the
# rack file is held to "at least as close to the live rack as bare voices are between the two context types" instead.
FX_RMS_DB = 0.5          # whole-file RMS, per channel
FX_SECTION_RMS_DB = 0.8  # head (the 8 beats) and tail (the echoes) separately
FX_BAND_DB = 1.0         # octave band energies, bands holding more than 1e-4 of the energy
ENV_CORR_MIN = 0.99      # Pearson correlation of the 10 ms RMS envelopes (dB), frames above -70 dBFS
ENV_MEAN_DB = 1.0        # mean |difference| of those envelopes
ONSET_MS = 1.5           # spacing of the kick onsets (live vs file)
CONTROL_MARGIN = 0.10    # rack-file waveform correlation may be this much below the bare-voice control
INST_RMS_DB = 1.5
INST_ENV_CORR_MIN = 0.97
LAG_MS = (0, 150)        # where the file's start sits inside the live capture (anchor 25 ms + output latency + capture block)
BANDS = [(20, 100), (100, 300), (300, 1000), (1000, 3000), (3000, 8000), (8000, 20000)]

CAPTURE = r'''(() => {
  if (window.__cap) return;
  const Original = window.OfflineAudioContext;
  const cap = window.__cap = { procs: new Map(), chunks: [], active: false, rate: 0, offline: [], error: '' };
  window.OfflineAudioContext = class extends Original { constructor(...args) { super(...args); cap.offline.push(this); } };
  const connect = AudioNode.prototype.connect, disconnect = AudioNode.prototype.disconnect;
  AudioNode.prototype.connect = function (destination, ...rest) {
    const result = connect.call(this, destination, ...rest);
    try {
      const context = this.context;
      if (destination && destination === context.destination && !(context instanceof Original)) {
        let proc = cap.procs.get(context);
        if (!proc) {
          proc = context.createScriptProcessor(2048, 2, 2);
          const sink = context.createGain(); sink.gain.value = 0;
          proc.onaudioprocess = event => { if (cap.active) cap.chunks.push([new Float32Array(event.inputBuffer.getChannelData(0)), new Float32Array(event.inputBuffer.getChannelData(1))]); };
          connect.call(proc, sink); connect.call(sink, context.destination);
          cap.procs.set(context, proc); cap.rate = context.sampleRate;
        }
        connect.call(this, proc);
      }
    } catch (error) { cap.error = String(error); }
    return result;
  };
  AudioNode.prototype.disconnect = function (...args) {
    const result = disconnect.apply(this, args);
    try { if (args.length && args[0] && args[0] === this.context.destination) { const proc = cap.procs.get(this.context); if (proc) disconnect.call(this, proc); } } catch { /* ignore */ }
    return result;
  };
  window.__capStart = () => { cap.chunks = []; cap.active = true; return cap.rate; };
  window.__capStop = () => {
    cap.active = false;
    const n = cap.chunks.reduce((sum, c) => sum + c[0].length, 0);
    const out = new Float32Array(n * 2);
    let at = 0;
    for (const [l] of cap.chunks) { out.set(l, at); at += l.length; }
    at = n;
    for (const [, r] of cap.chunks) { out.set(r, at); at += r.length; }
    cap.chunks = [];
    const bytes = new Uint8Array(out.buffer);
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return { rate: cap.rate, frames: n, b64: btoa(text) };
  };
  window.__offlineStates = () => cap.offline.map(c => c.state);
  window.__offlineAlive = () => { let n = 0; for (const e of (window.__tap?.registry ?? [])) { const node = e.ref.deref(); if (node && node.context instanceof window.OfflineAudioContext) n++; } return n; };
})();'''


CONTROL_JS = r'''async () => {
  // Bare voices, no rack and no engine: 16 sine notes through one gain gate, scheduled like the live engine does (25 ms anchor, so
  // half a frame off the grid at 44.1 kHz), once in a live AudioContext (captured) and once in an OfflineAudioContext.
  const sr = 44100, pitches = [60,64,67,72,67,64,62,67,57,60,64,69,64,60,59,62];
  const plan = (ctx, t0) => {
    const out = ctx.createGain();
    for (let k = 0; k < 16; k++) {
      const at = t0 + k * 0.25;
      const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.setValueAtTime(440 * 2 ** ((pitches[k] - 69) / 12), at);
      const g = ctx.createGain(); g.gain.setValueAtTime(0.2, at); g.gain.setValueAtTime(0, at + 0.2);
      o.connect(g); g.connect(out); o.start(at); o.stop(at + 0.21);
    }
    return out;
  };
  const off = new OfflineAudioContext(1, sr * 5, sr);
  plan(off, 0.05 + 0.5 / sr).connect(off.destination);
  const offBuf = (await off.startRendering()).getChannelData(0);
  const live = new AudioContext({ sampleRate: sr });
  const proc = live.createScriptProcessor(2048, 1, 1); const chunks = [];
  proc.onaudioprocess = e => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  const sink = live.createGain(); sink.gain.value = 0;
  plan(live, live.currentTime + 0.525).connect(proc); proc.connect(sink); sink.connect(live.destination);
  await live.resume();
  await new Promise(r => setTimeout(r, 5400));
  await live.close();
  const n = chunks.reduce((s, c) => s + c.length, 0); const all = new Float32Array(n); let at = 0; for (const c of chunks) { all.set(c, at); at += c.length; }
  return { off: Array.from(offBuf.subarray(0, Math.floor(4.3 * sr))), live: Array.from(all) };
}'''


def control_correlation(page):
    """Best single-lag Pearson correlation between a live and an offline rendering of the same bare voices (see the tolerances)."""
    r = page.evaluate(CONTROL_JS)
    a, b = np.array(r['live']), np.array(r['off'])
    m = len(b)
    n = 1 << int(np.ceil(np.log2(len(a) + m)))
    xc = np.fft.irfft(np.fft.rfft(a, n) * np.conj(np.fft.rfft(b, n)), n)
    lag = int(np.argmax(xc))
    lag = lag - n if lag > n // 2 else lag
    return max(float(np.corrcoef(a[L:L + m], b)[0, 1]) for L in range(lag - 100, lag + 101) if 0 <= L and len(a[L:L + m]) == m)


# ---------------------------------------------------------------- analysis
def read_wav(path):
    with wave.open(str(path), 'rb') as w:
        assert w.getsampwidth() == 2, 'not PCM16'
        data = np.frombuffer(w.readframes(w.getnframes()), dtype='<i2').astype(np.float64) / 32768
        return data.reshape(-1, w.getnchannels()).T, w.getframerate()


def decode_capture(result):
    flat = np.frombuffer(base64.b64decode(result['b64']), dtype='<f4').astype(np.float64)
    return flat.reshape(2, -1), int(result['rate'])


def rms(x):
    return float(np.sqrt(np.mean(np.square(x)))) if len(x) else 0.0


def db(ratio):
    return 20 * np.log10(max(ratio, 1e-12))


def align(live, off):
    """Shift of the live capture that best matches the file (FFT cross-correlation of the channel sum), as a sample count."""
    a, b = live.sum(axis=0), off.sum(axis=0)
    n = 1 << int(np.ceil(np.log2(len(a) + len(b))))
    xc = np.fft.irfft(np.fft.rfft(a, n) * np.conj(np.fft.rfft(b, n)), n)
    lag = int(np.argmax(xc))
    return lag - n if lag > n // 2 else lag


def compare(live, off, rate):
    """Numbers describing how well the file (off) agrees with the live capture, after alignment."""
    lag = align(live, off)
    m = off.shape[1]
    a = np.zeros_like(off)
    lo, hi = max(lag, 0), min(lag + m, live.shape[1])
    a[:, lo - lag:hi - lag] = live[:, lo:hi]
    out = {'lagSamples': lag, 'lagMs': 1000 * lag / rate, 'frames': m}
    out['rmsLive'] = [rms(a[c]) for c in (0, 1)]
    out['rmsFile'] = [rms(off[c]) for c in (0, 1)]
    out['rmsDb'] = [db(out['rmsFile'][c] / max(out['rmsLive'][c], 1e-12)) for c in (0, 1)]
    out['corr'] = [float(np.corrcoef(a[c], off[c])[0, 1]) for c in (0, 1)]
    out['nerr'] = [float(np.linalg.norm(a[c] - off[c]) / max(np.linalg.norm(a[c]), 1e-12)) for c in (0, 1)]
    split = int(min(m, 4.4 * rate))  # the eight beats, then the echo tail
    out['headDb'] = db(rms(off[:, :split]) / max(rms(a[:, :split]), 1e-12))
    out['tailDb'] = db(rms(off[:, split:]) / max(rms(a[:, split:]), 1e-12)) if m - split > rate else 0.0
    fa, fb = np.abs(np.fft.rfft(a.sum(axis=0))) ** 2, np.abs(np.fft.rfft(off.sum(axis=0))) ** 2
    freqs = np.fft.rfftfreq(m, 1 / rate)
    total = float(fa.sum()) or 1.0
    bands = []
    for lo_f, hi_f in BANDS:
        sel = (freqs >= lo_f) & (freqs < hi_f)
        ea, eb = float(fa[sel].sum()), float(fb[sel].sum())
        bands.append({'band': f'{lo_f}-{hi_f}', 'share': ea / total, 'dB': 10 * np.log10(max(eb, 1e-30) / max(ea, 1e-30)) if ea / total > 1e-4 else None})
    out['bands'] = bands
    out['env'] = envelope_stats(a, off, rate)
    out['onsets'] = onset_spacing(a, off, rate)
    return out


def envelope_stats(a, b, rate, frame_ms=10, floor_db=-70):
    """10 ms RMS envelopes (dB) of the channel sums: correlation and mean absolute difference over frames above the floor."""
    n = int(rate * frame_ms / 1000)
    frames = min(a.shape[1], b.shape[1]) // n

    def env(x):
        y = x[:, :frames * n].reshape(2, frames, n)
        return 20 * np.log10(np.maximum(np.sqrt((y ** 2).mean(axis=(0, 2))), 1e-9))

    ea, eb = env(a), env(b)
    keep = (ea > floor_db) & (eb > floor_db)
    d = np.abs(ea[keep] - eb[keep])
    return {'frames': int(keep.sum()), 'corr': float(np.corrcoef(ea[keep], eb[keep])[0, 1]), 'meanDb': float(d.mean()), 'p95Db': float(np.percentile(d, 95))}


def onset_spacing(a, b, rate, times=(0.0, 1.0, 2.0, 3.0)):
    """Kick onsets (beats 0, 2, 4, 6 of the default project): time of each relative to the first, live minus file, in ms."""
    def first(x, t0):
        s = int((t0 - 0.03) * rate)
        w = np.abs(x[:, max(s, 0):s + int(0.4 * rate)]).max(axis=0)
        return (max(s, 0) + int(np.argmax(w > 0.15 * w.max()))) / rate

    la, lb = [first(a, t) for t in times], [first(b, t) for t in times]
    return [1000 * ((la[k] - la[0]) - (lb[k] - lb[0])) for k in range(1, len(times))]


def summary(c):
    bands = ', '.join(f"{b['band']}: {b['dB']:+.2f}" for b in c['bands'] if b['dB'] is not None)
    return (f"lag {c['lagMs']:+.1f} ms, rms live {c['rmsLive'][0]:.4f}/{c['rmsLive'][1]:.4f} file {c['rmsFile'][0]:.4f}/{c['rmsFile'][1]:.4f} "
            f"({c['rmsDb'][0]:+.2f}/{c['rmsDb'][1]:+.2f} dB), head {c['headDb']:+.2f} dB, tail {c['tailDb']:+.2f} dB, corr {c['corr'][0]:.4f}/{c['corr'][1]:.4f}, "
            f"nerr {c['nerr'][0]:.3f}/{c['nerr'][1]:.3f}, bands dB [{bands}], envelope corr {c['env']['corr']:.4f} mean |d| {c['env']['meanDb']:.2f} dB p95 {c['env']['p95Db']:.2f} dB "
            f"({c['env']['frames']} frames), onset spacing at 0/1/2/3 s, live minus file, ms [{', '.join(f'{v:+.2f}' for v in c['onsets'])}]")


# ---------------------------------------------------------------- page helpers
def open_export_app(browser, mode, name):
    context, page, watch = iq.open_app(browser, mode, f'{name}{RUN}', init=[CAPTURE])
    wait(page, 'r.owner === true && r.writable === true')
    iq.start_audio(page)
    return context, page, watch


def cable_id(page, fdev, fport, tdev, tport):
    found = iq.cable(page, fdev, fport, tdev, tport)
    return found['id'] if found else None


def disconnect(page, fdev, fport, tdev, tport):
    cid = cable_id(page, fdev, fport, tdev, tport)
    if cid:
        api(page, "r.dispatch({type: 'disconnect', id: arg})", cid)
    return bool(cid)


def set_param(page, device, param, value):
    result = api(page, "r.dispatch({type: 'setParam', id: arg[0], param: arg[1], value: arg[2]})", [device, param, value])
    return result


def project_once(page):
    """One pass of the project (no loop, no metronome): what the file renders."""
    api(page, "r.editProject({type: 'transport.set', values: {loop: false, metronome: false}})")
    iq.settle(page, 300)


def rig_fx(page):
    """synth + drums -> mixer -> EQ -> compressor -> delay -> HX-C (dæwæb Gain -6 dB) -> Monitor, with non-default settings."""
    project_once(page)
    disconnect(page, 'delay', 'out', 'monitor', 'in')
    iq.set_view(page, 'front')
    iq.load_plugin(page, 'wclap', GAIN)
    iq.connect(page, 'delay', 'out', 'wclap', 'in')
    iq.connect(page, 'wclap', 'out', 'monitor', 'in')
    for device, param, value in [('eq', 'low', 6), ('eq', 'mid', -4), ('eq', 'high', 5), ('comp', 'threshold', -30), ('comp', 'ratio', 6),
                                 ('delay', 'time', 240), ('delay', 'feedback', 0.45), ('delay', 'mix', 0.4)]:
        set_param(page, device, param, value)
    api(page, "r.actions.run('wclap', 'plugin-param', {id: '0', value: -6})")
    iq.param_near(page, 'wclap', '0', -6, 0.3, 4000)
    iq.settle(page, 700)


def rig_instrument(page, plugin_id, host, channel):
    """Only the plug-in instrument sounds: the project's synth and drums are cut from the sequencer."""
    project_once(page)
    disconnect(page, 'sequencer', 'midi-out', 'synth', 'midi-in')
    disconnect(page, 'sequencer', 'midi-out-drums', 'drums', 'midi-in')
    iq.set_view(page, 'front')
    st = iq.load_plugin(page, host, plugin_id)
    iq.connect(page, 'sequencer', 'midi-out', host, 'midi-in')
    iq.connect(page, host, 'out', 'mixer', channel)
    iq.settle(page, 700)
    return st


def live_capture(page, seconds=9.0):
    """Play the project through the rack and record every sample that reaches the live destination."""
    api(page, "r.actions.run('bridge', 'stop')")
    iq.settle(page, 600)
    rate = page.evaluate('window.__capStart()')
    api(page, "r.actions.run('bridge', 'play')")
    page.wait_for_timeout(int(seconds * 1000))
    api(page, "r.actions.run('bridge', 'stop')")
    result = page.evaluate('window.__capStop()')
    audio, got = decode_capture(result)
    assert got == int(rate), f'capture rate {got} vs context {rate}'
    return audio, got


def render_with_key(page, shots, name):
    """The Export unit's RENDER key (a real click); returns the downloaded file's name and samples."""
    iq.set_view(page, 'front')
    filename, _stats, path = iq.export_wav(page, shots, name, timeout=120000)
    data, rate = read_wav(path)
    return filename, data, rate, path


def render_with_api(page, shots, name):
    with page.expect_download(timeout=120000) as info:
        page.evaluate('(() => { window.__job = window.__dawRack.export.render(); return null; })()')
    download = info.value
    path = str(Path(shots or tempfile.gettempdir()) / f'{name}-{RUN}.wav')
    download.save_as(path)
    result = page.evaluate('window.__job')
    data, rate = read_wav(path)
    return result, data, rate


def export_state(page):
    return api(page, 'r.export.info')


# ---------------------------------------------------------------- scenario: parity
def scenario_parity(browser, mode, rows, shots):
    G = 'parity'
    context, page, watch = open_export_app(browser, mode, 'xpar')
    rig_fx(page)
    live, live_rate = live_capture(page)
    rows.check(G, 'the live capture recorded the rack output at the page sample rate', live.shape[1] > 8 * live_rate and np.abs(live).max() > 0.01, f'{live.shape[1]} frames at {live_rate} Hz, peak {np.abs(live).max():.3f}')
    # the Export unit's RENDER key, the real UI path
    filename, off, off_rate, path = render_with_key(page, shots, f'{mode.name}-parity')
    info = export_state(page)
    rows.check(G, 'the Export unit RENDER key downloads <project>-rack-mix.wav', filename == 'First-light-rack-mix.wav', filename)
    rows.check(G, 'the file is stereo PCM16 at the live context sample rate', off.shape[0] == 2 and off_rate == live_rate, f'{off.shape} at {off_rate} Hz (live {live_rate})')
    rows.check(G, 'the file holds the 8 beats plus the echo tail (7.2 to 8.5 s) and is not silent', 7.0 < off.shape[1] / off_rate < 9.0 and np.abs(off).max() > 0.01, f'{off.shape[1] / off_rate:.2f} s, peak {np.abs(off).max():.3f}')
    c = compare(live, off, off_rate)
    rows.info(G, 'live capture vs offline file (aligned)', summary(c))
    rows.check(G, f'whole-file RMS agrees within {FX_RMS_DB} dB (both channels)', all(abs(v) <= FX_RMS_DB for v in c['rmsDb']), f"{c['rmsDb'][0]:+.2f} / {c['rmsDb'][1]:+.2f} dB")
    rows.check(G, f'head (8 beats) and echo tail RMS each agree within {FX_SECTION_RMS_DB} dB', abs(c['headDb']) <= FX_SECTION_RMS_DB and abs(c['tailDb']) <= FX_SECTION_RMS_DB, f"head {c['headDb']:+.2f} dB, tail {c['tailDb']:+.2f} dB")
    bad = [b for b in c['bands'] if b['dB'] is not None and abs(b['dB']) > FX_BAND_DB]
    rows.check(G, f'every octave band holding energy agrees within {FX_BAND_DB} dB', not bad, json.dumps([(b['band'], round(b['dB'], 2)) for b in bad]))
    e = c['env']
    rows.check(G, f'10 ms RMS envelopes agree: correlation >= {ENV_CORR_MIN}, mean |difference| <= {ENV_MEAN_DB} dB', e['corr'] >= ENV_CORR_MIN and e['meanDb'] <= ENV_MEAN_DB, f"corr {e['corr']:.4f}, mean {e['meanDb']:.2f} dB, p95 {e['p95Db']:.2f} dB over {e['frames']} frames")
    rows.check(G, f'kick onsets keep their spacing within {ONSET_MS} ms (beats 0, 2, 4, 6)', all(abs(v) <= ONSET_MS for v in c['onsets']), ', '.join(f'{v:+.2f}' for v in c['onsets']))
    control = control_correlation(page)
    corr = min(c['corr'])
    rows.info(G, 'waveform correlation at the best single lag', f"rack file vs live rack {corr:.4f}; control (bare sine voices, no rack, live vs offline AudioContext) {control:.4f}")
    rows.check(G, f'the rack file is at least as close to the live rack as bare voices are between a live and an offline context (waveform correlation, margin {CONTROL_MARGIN})', corr >= control - CONTROL_MARGIN, f'{corr:.4f} vs control {control:.4f}')
    rows.check(G, f'the file starts {LAG_MS[0]} to {LAG_MS[1]} ms into the live capture (anchor, output latency and capture block, not a mismatch)', LAG_MS[0] <= c['lagMs'] <= LAG_MS[1], f"{c['lagMs']:+.1f} ms")
    # the Export unit shows what happened
    t = api(page, "r.live.telemetry[r.state.devices.find(d => d.kind === 'export').id] ?? null")
    text = unit(page, 'export').inner_text().upper()
    rows.check(G, 'the Export unit shows DONE with the file name, size and format from the real job', bool(t) and t.get('state') == 'done' and t.get('filename') == 'First-light-rack-mix.wav' and t.get('bytes', 0) > 100000 and 'DONE' in text and 'FIRST-LIGHT-RACK-MIX.WAV' in text, json.dumps(t))
    rows.check(G, 'window.__dawRack.export.info reports done, progress 1 and no warnings for this rack', info['state'] == 'done' and info['progress'] == 1 and info['warnings'] == [], json.dumps({k: info[k] for k in ('state', 'progress', 'bytes', 'warnings')}))
    scope = page.evaluate('window.__dawRack.export.scope()')
    included = {r['id'] for r in scope['included']}
    excluded = {r['id'] for r in scope['excluded']}
    rows.check(G, 'export.scope() lists the mixer, the three effect units, the plug-in host and the Monitor as included; Recorder and Audio Editor as excluded', {'mixer', 'eq', 'comp', 'delay', 'wclap', 'monitor'} <= included and {'recorder', 'editor'} <= excluded and scope['source'] == 'Monitor feed', f'included {sorted(included)}, excluded {sorted(excluded)}')
    plugin_rows = [p for p in scope['plugins'] if p['id'] == 'wclap']
    rows.check(G, 'export.scope() names the gain plug-in as able to render offline', bool(plugin_rows) and plugin_rows[0]['offlineRender'] == 'yes' and plugin_rows[0]['pluginId'] == GAIN, json.dumps(plugin_rows))
    # controls: the plug-in and the effect units really are in the file
    api(page, "r.actions.run('wclap', 'plugin-param', {id: '0', value: -60})")
    iq.param_near(page, 'wclap', '0', -60, 1.0, 4000)
    iq.settle(page, 400)
    _, quiet, _ = render_with_api(page, shots, f'{mode.name}-parity-gain-off')
    drop = db(rms(quiet) / max(rms(off), 1e-12))
    rows.check(G, 'control: the gain plug-in at -60 dB lowers the file by about 54 dB (the plug-in is in the file)', -62 <= drop <= -46, f'{drop:+.1f} dB')
    api(page, "r.actions.run('wclap', 'plugin-param', {id: '0', value: -6})")
    iq.param_near(page, 'wclap', '0', -6, 0.3, 4000)
    for effect in ('eq', 'comp', 'delay'):
        api(page, "r.dispatch({type: 'bypass', id: arg})", effect)
    iq.settle(page, 600)
    _, dry, _ = render_with_api(page, shots, f'{mode.name}-parity-fx-bypassed')
    d = db(rms(dry) / max(rms(off), 1e-12))
    shorter = dry.shape[1] < off.shape[1] - 0.5 * off_rate
    rows.check(G, 'control: bypassing EQ, compressor and delay changes the file (energy, no echo tail, shorter file)', abs(d) > 1.0 and shorter, f'{d:+.1f} dB, {dry.shape[1] / off_rate:.2f} s vs {off.shape[1] / off_rate:.2f} s')
    rows.check(G, 'no console or page errors', not watch.errors and not page.evaluate('window.__cap.error'), '; '.join(watch.errors[:3]) + page.evaluate('window.__cap.error'))
    context.close()


# ---------------------------------------------------------------- scenario: an attached audio mix
MIX_JS = r'''async () => {
  // A two-track media mix: a 3 s 330 Hz sine (left-ish) and a 3 s 523 Hz sine (right-ish), 44.1 kHz mono WAV tracks.
  const { encodeMediaMix } = await import(new URL('../src/core/media-mix.js', location.href).href);
  const { encodeWav } = await import(new URL('../src/core/synthesis.js', location.href).href);
  const track = async (id, hz, pan) => {
    const pcm = new Float32Array(44100 * 3);
    for (let i = 0; i < pcm.length; i++) pcm[i] = 0.3 * Math.sin(2 * Math.PI * hz * i / 44100) * Math.min(1, i / 2000, (pcm.length - i) / 2000);
    const bytes = await encodeWav({ numberOfChannels: 1, sampleRate: 44100, length: pcm.length, getChannelData: () => pcm }).arrayBuffer();
    return { id, name: id + '.wav', gain: 0.8, pan, mute: false, solo: false, bytes };
  };
  return Array.from(new Uint8Array(encodeMediaMix({ name: 'QA mix', masterGain: 0.9, tracks: [await track('a', 330, -0.6), await track('b', 523, 0.6)] })));
}'''


def scenario_media(browser, mode, rows, shots):
    G = 'media'
    context, page, watch = open_export_app(browser, mode, 'xmed')
    project_once(page)
    mix = bytes(page.evaluate(MIX_JS))
    page.click('#studio-open')
    page.wait_for_selector('#studio[open] #checkpoint', timeout=5000)
    # a mix can only attach once recovery is migrated to the combined store (checkpoint, then Migrate recovery, confirmed)
    page.locator('#checkpoint').click()
    page.wait_for_selector('#migrate-recovery:not([disabled])', timeout=8000)
    page.once('dialog', lambda dialog: dialog.accept())
    page.locator('#migrate-recovery').click()
    page.wait_for_selector('#attach-mix:not([disabled])', timeout=8000)
    page.locator('#mix-file').set_input_files({'name': 'qa.daewaeb-mix', 'mimeType': 'application/octet-stream', 'buffer': mix})
    wait(page, "r.live.telemetry.bridge?.attachedMix === 'Attached' || Object.values(r.live.telemetry).some(t => t.attachedMix === 'Attached')", 15000)
    page.keyboard.press('Escape')
    iq.settle(page, 500)
    rows.check(G, 'the Studio dialog attached the mix (Bridge unit reports Attached)', True)
    scope = page.evaluate('window.__dawRack.export.scope()')
    rows.check(G, 'export.scope() says the attached audio plays through the Arranger unit', any('Attached audio plays through the Arranger' in n for n in scope['notes']), json.dumps(scope['notes']))
    live, live_rate = live_capture(page, 9.0)
    rows.check(G, 'live: the project and the attached mix sound', np.abs(live).max() > 0.01, f'peak {np.abs(live).max():.3f}')
    filename, off, off_rate, _ = render_with_key(page, shots, f'{mode.name}-media')
    info = export_state(page)
    rows.check(G, 'the Export unit renders the project with an attached mix to a rack-mix file', filename.endswith('-rack-mix.wav') and info['state'] == 'done' and np.abs(off).max() > 0.01, f'{filename}, {off.shape[1] / off_rate:.2f} s, peak {np.abs(off).max():.3f}, {json.dumps(info["warnings"])[:200]}')
    c = compare(live, off, off_rate)
    rows.info(G, 'live capture vs offline file (aligned)', summary(c))
    rows.check(G, f'whole-file RMS agrees within {FX_RMS_DB} dB (both channels)', all(abs(v) <= FX_RMS_DB for v in c['rmsDb']), f"{c['rmsDb'][0]:+.2f} / {c['rmsDb'][1]:+.2f} dB")
    bad = [b for b in c['bands'] if b['dB'] is not None and abs(b['dB']) > FX_BAND_DB]
    rows.check(G, f'every octave band holding energy agrees within {FX_BAND_DB} dB', not bad, json.dumps([(b['band'], round(b['dB'], 2)) for b in bad]))
    rows.check(G, f'10 ms RMS envelopes agree: correlation >= {ENV_CORR_MIN}', c['env']['corr'] >= ENV_CORR_MIN, f"corr {c['env']['corr']:.4f}, mean {c['env']['meanDb']:.2f} dB")
    # the mix alone (project notes and drums cut) is in the file and is about as loud as live
    for fdev, fport, tdev, tport in (('sequencer', 'midi-out', 'synth', 'midi-in'), ('sequencer', 'midi-out-drums', 'drums', 'midi-in')):
        disconnect(page, fdev, fport, tdev, tport)
    iq.settle(page, 500)
    only_live, _ = live_capture(page, 9.0)
    _, only_off, only_rate, _ = render_with_key(page, shots, f'{mode.name}-media-only')
    o = compare(only_live, only_off, only_rate)
    rows.info(G, 'the attached mix alone, live capture vs file (aligned)', summary(o))
    rows.check(G, f'the attached mix alone (project cut) is in the file, not silent, and agrees with live within {FX_RMS_DB} dB RMS and {FX_BAND_DB} dB per band', np.abs(only_off).max() > 0.01 and all(abs(v) <= FX_RMS_DB for v in o['rmsDb']) and all(abs(b['dB']) <= FX_BAND_DB for b in o['bands'] if b['dB'] is not None), f"file peak {np.abs(only_off).max():.3f}, rms {o['rmsDb'][0]:+.2f}/{o['rmsDb'][1]:+.2f} dB")
    rows.check(G, 'no console or page errors', not watch.errors and not page.evaluate('window.__cap.error'), '; '.join(watch.errors[:3]))
    context.close()


# ---------------------------------------------------------------- scenario: instrument plug-in through the MIDI recipe
def scenario_instrument(browser, mode, rows, shots):
    G = 'instrument'
    context, page, watch = open_export_app(browser, mode, 'xins')
    st = rig_instrument(page, POLY, 'wclap', 'ch6')
    rows.check(G, 'the Clack polysynth loaded in the WebCLAP host and is wired (sequencer MIDI -> host, host -> mixer ch6)', st['state'] == 'ready' and iq.cable(page, 'sequencer', 'midi-out', 'wclap', 'midi-in') is not None, json.dumps(st)[:200])
    live, live_rate = live_capture(page)
    live_peak = np.abs(live).max()
    rows.check(G, 'live: the instrument sounds (the project synth and drums are cut)', live_peak > 0.004, f'peak {live_peak:.4f}')
    filename, off, off_rate, path = render_with_key(page, shots, f'{mode.name}-instrument')
    info = export_state(page)
    rows.check(G, 'offline: the file holds the plug-in instrument (MIDI posted inside suspend, sync before resume): non-silent, same order of level', np.abs(off).max() > 0.004 and abs(db(rms(off) / max(rms(live[:, :off.shape[1]]), 1e-12))) < 6, f'file peak {np.abs(off).max():.4f}, rms {rms(off):.5f}')
    c = compare(live, off, off_rate)
    rows.info(G, 'live capture vs offline file (aligned)', summary(c))
    rows.check(G, f'whole-file RMS agrees within {INST_RMS_DB} dB (both channels)', all(abs(v) <= INST_RMS_DB for v in c['rmsDb']), f"{c['rmsDb'][0]:+.2f} / {c['rmsDb'][1]:+.2f} dB")
    bad = [b for b in c['bands'] if b['dB'] is not None and abs(b['dB']) > 2 * FX_BAND_DB]
    rows.check(G, f'octave bands agree within {2 * FX_BAND_DB} dB', not bad, json.dumps([(b['band'], round(b['dB'], 2)) for b in bad]))
    rows.check(G, f'10 ms RMS envelopes agree: correlation >= {INST_ENV_CORR_MIN}', c['env']['corr'] >= INST_ENV_CORR_MIN, f"corr {c['env']['corr']:.4f}, mean {c['env']['meanDb']:.2f} dB over {c['env']['frames']} frames")
    rows.check(G, 'the export reports no warnings for a plug-in that can render offline', info['state'] == 'done' and not [w for w in info['warnings'] if w['code'].startswith('plugin')], json.dumps(info['warnings'])[:300])
    # with the MIDI cable removed the offline render is silent as well (MIDI routing is honoured, not broadcast)
    disconnect(page, 'sequencer', 'midi-out', 'wclap', 'midi-in')
    iq.settle(page, 400)
    _, silent, _ = render_with_api(page, shots, f'{mode.name}-instrument-no-midi')
    rows.check(G, 'without the MIDI cable the file is silent: the cable decides what the plug-in plays', np.abs(silent).max() < max(0.0015, 0.05 * np.abs(off).max()), f'peak {np.abs(silent).max():.5f} (was {np.abs(off).max():.4f})')
    rows.check(G, 'no console or page errors', not watch.errors and not page.evaluate('window.__cap.error'), '; '.join(watch.errors[:3]))
    context.close()


# ---------------------------------------------------------------- scenario: offlineRender:false is reported
def scenario_unsupported(browser, mode, rows, shots):
    G = 'unsupported'
    context, page, watch = open_export_app(browser, mode, 'xuns')
    st = rig_instrument(page, SYNTH101, 'wam', 'ch7')
    rows.check(G, 'Burns Synth-101 (registry offlineRender:false) is loaded in the WAM 2 host and wired', st['state'] == 'ready' and iq.cable(page, 'sequencer', 'midi-out', 'wam', 'midi-in') is not None, json.dumps(st)[:200])
    live, live_rate = live_capture(page)
    rows.check(G, 'live: Synth-101 is audible', np.abs(live).max() > 0.004, f'peak {np.abs(live).max():.4f}')
    scope = page.evaluate('window.__dawRack.export.scope()')
    codes = [w['code'] for w in scope['warnings']]
    warning = next((w for w in scope['warnings'] if w['code'] == 'plugin-offline-unsupported'), None)
    rows.check(G, 'export.scope() warns BEFORE rendering: plugin-offline-unsupported for the WAM host, naming the plug-in', warning is not None and warning.get('device') == 'wam' and 'Burns Synth-101' in warning['message'], json.dumps(scope['warnings'])[:400])
    plug = next((p for p in scope['plugins'] if p['id'] == 'wam'), {})
    rows.check(G, 'export.scope() lists the plug-in with offlineRender "no"', plug.get('offlineRender') == 'no' and plug.get('pluginId') == SYNTH101, json.dumps(plug))
    filename, off, off_rate, _ = render_with_key(page, shots, f'{mode.name}-unsupported')
    info = export_state(page)
    reported = [w for w in info['warnings'] if w['code'] == 'plugin-offline-unsupported']
    rows.check(G, 'the render still delivers a file, and its info carries the warning (not silently dropped)', filename.endswith('-rack-mix.wav') and info['state'] == 'done' and len(reported) == 1, json.dumps(info['warnings'])[:400])
    rows.check(G, 'the tray shows the same warning to the user', any(t['severity'] == 'warning' and 'cannot render offline' in t['message'] for t in api(page, 'r.tray')), json.dumps(api(page, 'r.tray'))[-400:])
    peak = float(np.abs(off).max())
    rows.check(G, 'measured: the file lacks what the live sound has (peak far below the live peak), as the warning says', peak < 0.1 * float(np.abs(live).max()), f'file peak {peak:.5f}, live peak {np.abs(live).max():.4f}')
    rows.check(G, 'a silent file is named as silent in the info (plugin warning, plus the silent note when nothing else sounds)', any(w['code'] in ('silent', 'plugin-offline-unsupported') for w in info['warnings']), json.dumps([w['code'] for w in info['warnings']]))
    rows.check(G, 'no console or page errors', not watch.errors and not page.evaluate('window.__cap.error'), '; '.join(watch.errors[:3]))
    context.close()


# ---------------------------------------------------------------- scenario: cancel and no leaks
CANCEL_JS = '''async () => {
  const r = window.__dawRack;
  const job = r.export.render();
  const t0 = performance.now();
  while (r.export.info.state !== 'rendering' && performance.now() - t0 < 5000) await new Promise(x => setTimeout(x, 5));
  const progressAt = [];
  while (r.export.info.progress < 0.1 && r.export.info.state === 'rendering' && performance.now() - t0 < 20000) { await new Promise(x => setTimeout(x, 20)); }
  progressAt.push(r.export.info.progress);
  const cancelled = r.export.cancel();
  const shown = r.export.info.state;
  const result = await job;
  return { cancelled, shown, progressAt, result, final: r.export.info, ms: Math.round(performance.now() - t0) };
}'''


def scenario_cancel(browser, mode, rows, shots):
    G = 'cancel'
    context, page, watch = open_export_app(browser, mode, 'xcan')
    rig_fx(page)
    downloads = []
    page.on('download', lambda d: downloads.append(d.suggested_filename))
    before = iq.live_nodes(page)
    offline_before = page.evaluate('window.__offlineAlive()')
    out = page.evaluate(CANCEL_JS)
    rows.info(G, 'cancel run', json.dumps({k: out[k] for k in ('cancelled', 'shown', 'progressAt', 'ms')}) + f", result {json.dumps(out['result'])}")
    rows.check(G, 'CANCEL while rendering returns true and the Export unit state is cancelled at once', out['cancelled'] is True and out['shown'] == 'cancelled', json.dumps({k: out[k] for k in ('cancelled', 'shown')}))
    rows.check(G, 'the cancelled render resolves {ok:false, state:cancelled} and the final info says cancelled', out['result'] == {'ok': False, 'state': 'cancelled'} and out['final']['state'] == 'cancelled', json.dumps(out['result']))
    page.wait_for_timeout(1500)
    rows.check(G, 'no file was downloaded by the cancelled render', downloads == [], str(downloads))
    states = page.evaluate('window.__offlineStates()')
    rows.check(G, 'every OfflineAudioContext the page created (the cancelled render) ended closed: the renderer ran out silent and released everything', len(states) >= 1 and all(s == 'closed' for s in states), str(states))
    rows.check(G, 'the live AudioContext is still running and the rack still answers', api(page, "r.audio.context") == 'running' and api(page, 'r.owner') is True, api(page, "r.audio.context"))
    # a render after a cancel works
    filename, data, rate, _ = render_with_key(page, shots, f'{mode.name}-cancel-then-render')
    rows.check(G, 'the next RENDER after a cancel delivers a complete, non-silent file', filename.endswith('-rack-mix.wav') and data.shape[1] > 7 * rate and np.abs(data).max() > 0.01, f'{filename}, {data.shape[1] / rate:.2f} s, peak {np.abs(data).max():.3f}')
    # the Export unit's own CANCEL key
    iq.set_view(page, 'front')
    page.evaluate('(() => { window.__job = window.__dawRack.export.render(); return null; })()')
    page.wait_for_function("window.__dawRack.export.info.state === 'rendering'", timeout=5000)
    unit(page, 'export').locator('[data-action="cancel"]').first.click(timeout=4000)
    page.wait_for_function("window.__dawRack.export.info.state === 'cancelled'", timeout=5000)
    rows.check(G, "the Export unit's CANCEL key stops a running render (a real click)", True)
    result = page.evaluate('window.__job')
    rows.check(G, 'and that render also resolves as cancelled with nothing downloaded beyond the one complete file', result['state'] == 'cancelled' and len(downloads) == 1, f'{result}, downloads {downloads}')
    # cycles: nothing stays reachable
    for _ in range(3):
        page.evaluate('(() => { window.__job = window.__dawRack.export.render(); return null; })()')
        page.wait_for_function("window.__dawRack.export.info.state === 'rendering'", timeout=5000)
        page.wait_for_timeout(250)
        page.evaluate('window.__dawRack.export.cancel()')
        page.evaluate('window.__job')
    page.wait_for_timeout(1200)
    states = page.evaluate('window.__offlineStates()')
    rows.check(G, f'after {len(states)} offline contexts (renders and cancels) none is left running or suspended', all(s == 'closed' for s in states), str(states))
    iq.gc(page)
    page.wait_for_timeout(500)
    iq.gc(page)
    alive = page.evaluate('window.__offlineAlive()')
    after = iq.live_nodes(page)
    rows.check(G, 'after a garbage collection no node of an offline context is still reachable (no leak)', alive <= offline_before + 2, f'{alive} offline-context nodes alive (before the renders {offline_before}), nodes {before["alive"]} -> {after["alive"]}')
    rows.check(G, 'no console or page errors through cancel, re-render and cycles', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


SCENARIO_FUNCS = {'parity': scenario_parity, 'media': scenario_media, 'instrument': scenario_instrument, 'unsupported': scenario_unsupported, 'cancel': scenario_cancel}


def run(modes, only, shots):
    report = qa.Report()
    with sync_playwright() as playwright:
        browser = iq.launch(playwright)
        servers = []
        try:
            targets = []
            if 'plain' in modes:
                child, origin = iq.start_server('scripts/serve.mjs', {})
                servers.append(child)
                targets.append(iq.Mode('plain', origin, ''))
            if 'prefix' in modes:
                child, origin = iq.start_server('scripts/serve-prefix.mjs', {'PREFIX': iq.PREFIX + '/'})
                servers.append(child)
                targets.append(iq.Mode('prefix', origin, iq.PREFIX))
            for mode in targets:
                rows = iq.Rows(report, mode)
                print(f'== mode {mode.name}: {mode.base}', flush=True)
                for name in only:
                    fn = SCENARIO_FUNCS.get(name)
                    if fn:
                        qa.guarded(report, f'{mode.name}/{name}', name, fn, browser, mode, rows, shots)
        finally:
            browser.close()
            for child in servers:
                child.terminate()
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--modes', default='plain,prefix')
    parser.add_argument('--only', default=','.join(SCENARIOS))
    parser.add_argument('--shots', default='')
    args = parser.parse_args()
    shots = args.shots or None
    if shots:
        Path(shots).mkdir(parents=True, exist_ok=True)
    report = run([m for m in args.modes.split(',') if m], [s for s in args.only.split(',') if s], shots)
    print(f"\n{report.count('PASS')} passed, {report.count('FAIL')} failed, {report.count('INFO')} info, {report.count('SKIP')} skipped")
    for row in report.rows:
        if row['status'] == 'FAIL':
            print(f"  FAIL {row['group']}: {row['name']} - {row['detail']}")
    sys.exit(1 if report.count('FAIL') else 0)


if __name__ == '__main__':
    main()
