#!/usr/bin/env python3
"""Real-plugin end-to-end QA inside the live rack (bridge/ + src/rack/app.js) in real Chromium.

Drives the REAL app, plain (scripts/serve.mjs) and under the GitHub Pages prefix /d-w-b/ (scripts/serve-prefix.mjs), with real
pointer, keyboard and file input. Audio is measured with an AnalyserNode tapped onto the page's AudioContext destination (an
init script mirrors everything the rack connects to the destination), so "passes" and "changes" are numbers, not UI claims.

  journey   hosts      HX-C (WebCLAP) and HX-W (WAM 2) units are added from the rack's "+ Unit" menu; every bundled catalogue entry
                       loads in the host that owns its format, shows its name and parameters, and unloads again
            cabling    synth -> HX-C -> mixer is patched on the REAR panel with real pointer drags (and sequencer MIDI -> host
                       MIDI in); the front-panel Audition key and the Bridge Play key make the sound
            audio      baseline vs through-plugin peak, dæwæb Gain at -12 dB, bypass, unload (dry path), Burns delay tail, and the
                       three bundled instruments (clack polysynth, dæwæb synth, Burns synth-101) sound only while their MIDI cable
                       is patched
            params     faceplate encoder (typed value, real pointer drag) and plug-in editor (parameter panel, Burns GUI knob,
                       Signalsmith WebView knob) change the plugin's own parameters and the measured audio
            persist    a reload restores units, cables, plugin, its state and the sound; no explicit save involved
            undo       undo / redo across plugin load, replacement and unload
            export     the Export unit renders a non-silent WAV; whether the file follows the plug-in setting is recorded (INFO);
                       the offline path of the plugin host itself is checked in-page (gain, delay, polysynth; synth-101 is
                       documented as silent offline)
  corrupt   a plugin asset served with a wrong hash becomes a labelled placeholder (reason, code, retry) with audio passing
            through and its saved state kept; Retry after the fix loads it; a project saved with another build (descriptor hash)
            does the same
  user      a user-supplied WAM URL needs confirm (declined = untrusted placeholder, accepted = runs); a WCLAP file loads; hostile
            WCLAP files (forbidden import, oversize, path-traversal tar) are refused with a reason
  cycles    20 load/unload cycles per host with no retained plugin nodes, no heap growth, no console errors
  closeups  Piano Roll, Mixer, Effects and Recorder close-ups open from their units and close, with a plugin running behind them

Usage: python3 scripts/rack-integration-qa.py [--modes plain,prefix] [--only journey,corrupt,...] [--shots DIR]
Needs Playwright with Chromium (falls back to any installed Chromium with --no-sandbox, see scripts/smoke_launch.py). Exit status is
non-zero when a check fails; INFO rows record observed facts (documented limits) and are not pass/fail. MIT licence.
"""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import queue
import re
import struct
import subprocess
import sys
import tempfile
import threading
import time

from playwright.sync_api import sync_playwright

SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parent
sys.path.insert(0, str(SCRIPTS))
from smoke_launch import chromium_fallbacks  # noqa: E402


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


qa = load_module('rack_app_qa', 'rack-app-qa.py')
api, wait, poke, unit, RUN = qa.api, qa.wait, qa.poke, qa.unit, qa.RUN
DEFAULT_SHOTS = str(Path(tempfile.gettempdir()) / 'dwb-qa-shots' / 'integration')
PREFIX = '/d-w-b'
SCENARIOS = ['journey', 'persist', 'corrupt', 'user', 'cycles', 'closeups']
REGISTRY = json.loads((ROOT / 'src/plugins/registry.json').read_text())
CATALOGUE = [p for p in REGISTRY['plugins'] if p['status'] == 'ok']
WAV_SIZE = {'width': 2700, 'height': 1800}  # every rear jack of the default rack plus two added hosts fits, so a real drag can reach it

# ---------------------------------------------------------------- in-page measurement rig
# Everything the rack connects to the destination is mirrored into one AnalyserNode (the rack's own meters are not trusted for
# "does audio pass"). Nodes are also remembered through WeakRefs so cycles can count retained plugin nodes after a forced GC.
TAP = r'''(() => {
  if (window.__tap) return;
  const analysers = new Map(), seen = new WeakSet(), registry = [];
  const tap = window.__tap = { analysers, registry };
  const original = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (destination, ...rest) {
    const result = original.call(this, destination, ...rest);
    try {
      if (!seen.has(this)) { seen.add(this); registry.push({ ref: new WeakRef(this), kind: this.constructor.name }); }
      if (destination && destination === this.context.destination) {
        let analyser = analysers.get(this.context);
        if (!analyser) { analyser = this.context.createAnalyser(); analyser.fftSize = 4096; analyser.smoothingTimeConstant = 0; analysers.set(this.context, analyser); }
        original.call(this, analyser);
      }
    } catch { /* measurement must never break the page */ }
    return result;
  };
  tap.live = () => { for (const [context, analyser] of analysers) if (!(context instanceof OfflineAudioContext) && context.state === 'running') return analyser; return null; };
  window.__arm = (ms, every = 15) => {
    const analyser = tap.live();
    const m = window.__m = { done: false, peak: 0, rmsMax: 0, series: [], t0: performance.now(), error: '' };
    if (!analyser) { m.done = true; m.error = 'no running AudioContext reached the destination'; return false; }
    const buffer = new Float32Array(analyser.fftSize);
    const tick = () => {
      analyser.getFloatTimeDomainData(buffer);
      let sum = 0, peak = 0;
      for (let i = 0; i < buffer.length; i++) { const v = buffer[i]; sum += v * v; const a = v < 0 ? -v : v; if (a > peak) peak = a; }
      const rms = Math.sqrt(sum / buffer.length);
      if (peak > m.peak) m.peak = peak;
      if (rms > m.rmsMax) m.rmsMax = rms;
      m.series.push([Math.round(performance.now() - m.t0), rms, peak]);
      if (performance.now() - m.t0 < ms) setTimeout(tick, every); else m.done = true;
    };
    tick();
    return true;
  };
  window.__liveNodes = () => { let alive = 0; const kinds = {}; for (const entry of registry) { if (entry.ref.deref()) { alive++; kinds[entry.kind] = (kinds[entry.kind] || 0) + 1; } } return { alive, total: registry.length, kinds }; };
})();'''


# ---------------------------------------------------------------- harness
class Mode:
    def __init__(self, name, origin, prefix):
        self.name, self.origin, self.prefix = name, origin, prefix
        self.base = origin + prefix


class Rows:
    """Report rows tagged with the serving mode."""

    def __init__(self, report, mode):
        self.report, self.mode = report, mode

    def check(self, group, name, ok, detail=''):
        return self.report.check(f'{self.mode.name}/{group}', name, bool(ok), detail)

    def info(self, group, name, detail=''):
        self.report.add(f'{self.mode.name}/{group}', name, 'INFO', detail)

    def fail(self, group, name, detail=''):
        self.report.add(f'{self.mode.name}/{group}', name, 'FAIL', detail)


def start_server(script, env):
    child = subprocess.Popen(['node', script], cwd=ROOT, env={**os.environ, 'PORT': '0', **env}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines = queue.Queue()

    def pump():
        for line in child.stdout:
            lines.put(line.rstrip())
        lines.put(None)

    threading.Thread(target=pump, daemon=True).start()
    while True:
        line = lines.get(timeout=20)
        if line is None:
            raise RuntimeError(f'{script} exited before reporting its address')
        match = re.search(r'(http://[^\s/]+)', line)
        if match:
            return child, match.group(1).replace('localhost', '127.0.0.1')


def launch(playwright):
    args = ['--js-flags=--expose-gc']
    try:
        return playwright.chromium.launch(args=args)
    except Exception as error:  # noqa: BLE001 - the pinned build may be missing on a workstation
        for path in chromium_fallbacks():
            try:
                print(f'pinned Chromium unavailable ({str(error).splitlines()[0][:100]}); using {path}', flush=True)
                return playwright.chromium.launch(executable_path=str(path), args=args + ['--no-sandbox'])
            except Exception:  # noqa: BLE001
                continue
        raise


def open_app(browser, mode, session, ignore=(), size=None, init=()):
    context = browser.new_context(viewport=size or WAV_SIZE, accept_downloads=True)
    context.add_init_script(TAP)
    for script in init:
        context.add_init_script(script)
    page, watch = qa.open_rack(context, mode.base, session, ignore)
    return context, page, watch


def start_audio(page):
    poke(page)
    wait(page, "r.audio.phase === 'ready' && r.audio.context === 'running'", 15000)


# ---------------------------------------------------------------- rack helpers
def devices(page):
    return {d['id']: d for d in api(page, 'r.state.devices')}


def cable(page, fdev, fport, tdev, tport):
    return api(page, 'r.state.cables.find(c => c.from.device === arg[0] && c.from.port === arg[1] && c.to.device === arg[2] && c.to.port === arg[3]) ?? null', [fdev, fport, tdev, tport])


def cable_signature(page):
    return sorted(f"{c['from']['device']}.{c['from']['port']}>{c['to']['device']}.{c['to']['port']}" for c in api(page, 'r.state.cables'))


def set_view(page, view):
    page.click(f'.dwb-dock [data-act="{view}"]')
    page.wait_for_function(f'() => document.querySelector(".dwb-rack")?.dataset.view === "{view}" && !document.querySelector(".dwb-rack").dataset.flipping', timeout=4000)
    page.wait_for_timeout(200)


def add_unit(page, kind):
    before = set(devices(page))
    page.click('.dwb-dock [data-act="add"]')
    page.wait_for_selector(f'.dwb-menu button[data-key="add-{kind}"]', timeout=3000)
    page.click(f'.dwb-menu button[data-key="add-{kind}"]')
    page.wait_for_function('(n) => window.__dawRack.state.devices.length === n', arg=len(before) + 1, timeout=4000)
    new = [i for i in devices(page) if i not in before][0]
    page.wait_for_selector(f'.dwb-unit[data-device="{new}"]', timeout=4000)
    page.wait_for_timeout(500)
    return new


def jack_center(page, device, port, channel=None):
    """Centre (viewport px) of a REAR-panel jack; the rack must be in rear view."""
    return page.evaluate("""([device, port, channel]) => {
      const all = [...document.querySelectorAll(`.dwb-unit[data-device="${device}"] .dwb-face--rear .dwb-jack[data-port="${port}"]`)];
      const el = all.find(j => !channel || j.dataset.channel === channel) || all[0];
      if (!el) return null;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2, innerWidth, innerHeight];
    }""", [device, port, channel])


def drag_cable(page, src, dst):
    """A real pointer drag from one jack to another: down, small move past the drag threshold, glide, up."""
    a, b = jack_center(page, *src), jack_center(page, *dst)
    if not a or not b:
        raise RuntimeError(f'jack missing for drag {src} -> {dst}: {a} {b}')
    for point in (a, b):
        if not (0 <= point[0] <= point[2] and 0 <= point[1] <= point[3]):
            raise RuntimeError(f'jack off screen {point}')
    page.mouse.move(a[0], a[1])
    page.mouse.down()
    page.mouse.move(a[0] + 9, a[1] + 7, steps=4)
    page.mouse.move(b[0], b[1], steps=30)
    page.mouse.up()
    page.wait_for_timeout(250)


def occupied(page, device, port):
    return api(page, 'r.state.cables.some(c => (c.from.device === arg[0] && c.from.port === arg[1]) || (c.to.device === arg[0] && c.to.port === arg[1]))', [device, port])


def patch(page, rows, group, label, src, dst, fdev, fport, tdev, tport):
    """Drag a cable between two rear jacks and check the rack really holds it. The cable plug sits on top of a jack that already
    has a cable (grabbing it moves that cable's end), so a new cable is dragged from the FREE end onto the other."""
    set_view(page, 'rear')
    try:
        if occupied(page, *src[:2]) and not occupied(page, *dst[:2]):
            drag_cable(page, dst, src)
        else:
            drag_cable(page, src, dst)
    except Exception as error:  # noqa: BLE001
        rows.fail(group, f'{label}: drag failed', str(error)[:200])
        return False
    ok = cable(page, fdev, fport, tdev, tport) is not None
    rows.check(group, f'{label}: a real pointer drag on the rear panel patched {fdev}.{fport} -> {tdev}.{tport}', ok, json.dumps(cable_signature(page))[:400] if not ok else '')
    return ok


def status(page, device):
    return api(page, 'r.live.status[arg] ?? null', device)


def converge(page, expression, arg=None, ms=5000):
    """Poll an in-page boolean expression (r = __dawRack, arg passed through) until true or the time is up."""
    end = time.time() + ms / 1000
    while time.time() < end:
        if api(page, expression, arg):
            return True
        page.wait_for_timeout(120)
    return False


def param_near(page, device, param_id, value, tol=0.3, ms=4000):
    return converge(page, "Math.abs((((r.live.status[arg[0]] || {}).params || []).find(p => p.id === arg[1]) || {}).value - arg[2]) < arg[3]", [device, param_id, value, tol], ms)


def param_value(page, device, param_id):
    return api(page, "((r.live.status[arg[0]] || {}).params || []).find(p => p.id === arg[1])?.value ?? null", [device, param_id])


def load_plugin(page, device, plugin_id, timeout=25000, expect='ready'):
    host = unit(page, device)
    host.locator('select.c2-select').select_option(plugin_id)
    host.get_by_role('button', name='Load', exact=True).click()
    if expect == 'ready':
        page.wait_for_function("""([device, id]) => { const r = window.__dawRack; const d = r.state.devices.find(x => x.id === device); const s = r.live.status[device];
          return Boolean(d && d.plugin && d.plugin.pluginId === id && s && s.state === 'ready' && !s.busy && s.name); }""", arg=[device, plugin_id], timeout=timeout)
    else:  # a refused load leaves the rack state alone and the front says why
        page.wait_for_function("""([device, expect]) => { const s = window.__dawRack.live.status[device]; return Boolean(s && s.state === expect && !s.busy); }""", arg=[device, expect], timeout=timeout)
    return status(page, device)


def unload_plugin(page, device, timeout=8000):
    host = unit(page, device)
    if host.get_by_role('button', name='Unload', exact=True).count() == 0 or not host.get_by_role('button', name='Unload', exact=True).is_enabled():
        return  # nothing stored: a refused entry leaves the unit empty
    host.get_by_role('button', name='Unload', exact=True).click()
    page.wait_for_function("([d]) => { const s = window.__dawRack.live.status[d]; const dev = window.__dawRack.state.devices.find(x => x.id === d); return !dev.plugin && (!s || s.state === 'empty'); }", arg=[device], timeout=timeout)


def measure(page, ms, action=None, every=15):
    page.evaluate('([ms, every]) => window.__arm(ms, every)', [ms, every])
    if action:
        action()
    page.wait_for_function('window.__m.done', timeout=ms + 10000)
    return page.evaluate('window.__m')


def audition(page, ms=1500):
    key = unit(page, 'synth').locator('.dwb-btn[data-action="audition"]').first
    return measure(page, ms, lambda: key.click())


def best_audition(page, n=2, ms=1500):
    runs = [audition(page, ms) for _ in range(n)]
    return max(runs, key=lambda m: m['peak'])


def window_rms(m, t0, t1):
    values = [r for t, r, _ in m['series'] if t0 <= t <= t1]
    return max(values) if values else 0.0


def settle(page, ms=500):
    page.wait_for_timeout(ms)


def wav_stats(path):
    data = Path(path).read_bytes()
    if data[:4] != b'RIFF' or data[8:12] != b'WAVE':
        return None
    pos, fmt, pcm = 12, None, b''
    while pos + 8 <= len(data):
        tag, size = data[pos:pos + 4], struct.unpack('<I', data[pos + 4:pos + 8])[0]
        body = data[pos + 8:pos + 8 + size]
        if tag == b'fmt ':
            fmt = struct.unpack('<HHIIHH', body[:16])
        elif tag == b'data':
            pcm = body
        pos += 8 + size + (size & 1)
    if not fmt or fmt[0] != 1 or fmt[5] != 16:
        return None
    samples = struct.unpack('<%dh' % (len(pcm) // 2), pcm[:len(pcm) // 2 * 2])
    peak = max((abs(s) for s in samples), default=0) / 32768
    rms = (sum(s * s for s in samples) / max(1, len(samples))) ** 0.5 / 32768
    return {'channels': fmt[1], 'rate': fmt[2], 'frames': len(samples) // max(1, fmt[1]), 'peak': peak, 'rms': rms}


def shot(page, shots, name):
    if shots:
        try:
            page.screenshot(path=str(Path(shots) / f'{name}.png'))
        except Exception:  # noqa: BLE001
            pass


def quiet_rig(page):
    """Only the synth sounds, through the mixer straight to the monitor: drums cable cut, rack effect units bypassed."""
    if cable(page, 'sequencer', 'midi-out-drums', 'drums', 'midi-in'):
        api(page, "r.dispatch({type: 'disconnect', id: r.state.cables.find(c => c.from.device === 'sequencer' && c.from.port === 'midi-out-drums').id})")
    for effect in ('eq', 'comp', 'delay'):
        if not devices(page)[effect].get('bypassed'):
            api(page, "r.dispatch({type: 'bypass', id: arg})", effect)
    settle(page, 400)


def connect(page, fdev, fport, tdev, tport):
    """Setup helper (the journey covers real drags): a rack command, replacing whatever occupies the input."""
    return api(page, "r.dispatch({type: 'connect', from: {device: arg[0], port: arg[1]}, to: {device: arg[2], port: arg[3]}, replace: true})", [fdev, fport, tdev, tport])


def reopen(page, mode, session):
    """Reload the page as a user would and bring the audio engine up again (first gesture)."""
    page.reload()
    page.wait_for_function('window.__dawRack !== undefined', timeout=20000)
    page.evaluate('window.__dawRack.ready')
    wait(page, 'r.owner === true && r.writable === true', 20000)
    start_audio(page)


# ---------------------------------------------------------------- scenario: journey
def encoder_slider(page, device, index=0):
    return unit(page, device).locator('.c2-enc [role="slider"]').nth(index)


def type_into_knob(page, slider, text):
    slider.dblclick()
    entry = page.locator('.dwb-knob__entry').first
    entry.wait_for(timeout=3000)
    entry.fill(text)
    entry.press('Enter')
    page.wait_for_timeout(150)


def scenario_journey(browser, mode, rows, shots):
    G = 'journey'
    context, page, watch = open_app(browser, mode, f'jour{RUN}')
    wait(page, 'r.owner === true && r.writable === true')
    start_audio(page)
    # a quiet, repeatable rig: only the synth sounds (drums cable cut, rack effects bypassed)
    api(page, "r.dispatch({type: 'disconnect', id: 'c15'})")
    for effect in ('eq', 'comp', 'delay'):
        if not devices(page)[effect].get('bypassed'):
            api(page, "r.dispatch({type: 'bypass', id: arg})", effect)
    settle(page, 400)

    # ---- hosts from the "+ Unit" menu
    page.click('.dwb-dock [data-act="add"]')
    page.wait_for_selector('.dwb-menu', timeout=3000)
    labels = page.evaluate('[...document.querySelectorAll(".dwb-menu button")].map(b => b.textContent)')
    rows.check(G, 'the rack "+ Unit" menu offers WebCLAP (HX-C) and WAM 2 (HX-W)', 'WebCLAP (HX-C)' in labels and 'WAM 2 (HX-W)' in labels, str(labels))
    page.keyboard.press('Escape')
    page.wait_for_timeout(150)
    rows.check(G, 'Escape closes the Add menu', page.locator('.dwb-menu').count() == 0)
    hxc = add_unit(page, 'plugin-wclap')
    hxw = add_unit(page, 'plugin-wam')
    models = {i: unit(page, i).inner_text().upper() for i in (hxc, hxw)}
    rows.check(G, 'two new host units appear with their HX-C / HX-W nameplates', 'HX-C' in models[hxc] and 'HX-W' in models[hxw], f'{hxc}: {models[hxc][:60]!r}; {hxw}: {models[hxw][:60]!r}')
    rows.check(G, 'the new units start empty (NO PLUGIN LOADED) and unpatched', unit(page, hxc).locator('.c2-host').get_attribute('data-mode') == 'empty' and not any(c['from']['device'] == hxc or c['to']['device'] == hxc for c in api(page, 'r.state.cables')))
    api(page, 'r.undo()')
    rows.check(G, 'Undo removes the unit that was just added (one undo step)', hxw not in devices(page) and hxc in devices(page))
    api(page, 'r.redo()')
    page.wait_for_selector(f'.dwb-unit[data-device="{hxw}"]', timeout=4000)
    rows.check(G, 'Redo puts it back', hxw in devices(page))
    settle(page, 400)

    # ---- catalogue: every bundled entry loads in the host of its format (unsupported ones are labelled, not failures)
    for adapter, host in (('wclap', hxc), ('wam', hxw)):
        wanted = [p for p in REGISTRY['plugins'] if p['adapter'] == adapter and p['status'] != 'dev-only']
        options = page.evaluate("(d) => [...document.querySelectorAll(`.dwb-unit[data-device=\"${d}\"] select.c2-select option`)].map(o => o.value).filter(Boolean)", host)
        rows.check(G, f'{host}: the catalogue select lists the {len(wanted)} {adapter} entries of registry.json', sorted(options) == sorted(p['id'] for p in wanted), f'{len(options)} listed')
        failures, unsupported_ok = [], 0
        for entry in wanted:
            try:
                if entry['status'] == 'ok':
                    st = load_plugin(page, host, entry['id'])
                    good = st['state'] == 'ready' and st['name'] and st['format'] and isinstance(st['params'], list) and unit(page, host).locator('.c2-host').get_attribute('data-mode') == 'running'
                    if not good:
                        failures.append(f"{entry['id']}: {st['state']} {st['reason']}")
                else:
                    st = load_plugin(page, host, entry['id'], expect='unsupported')
                    if st['state'] == 'unsupported' and len(st['reason']) > 10 and unit(page, host).locator('.c2-host').get_attribute('data-mode') == 'unsupported':
                        unsupported_ok += 1
                    else:
                        failures.append(f"{entry['id']}: expected unsupported with a reason, got {st['state']}")
                unload_plugin(page, host)
            except Exception as error:  # noqa: BLE001
                failures.append(f"{entry['id']}: {type(error).__name__} {str(error)[:80]}")
        ok_count = sum(1 for p in wanted if p['status'] == 'ok')
        rows.check(G, f'{host}: all {ok_count} supported {adapter} plugins load (ready, named, running screen) and unload', not failures, '; '.join(failures)[:500])
        if len(wanted) != ok_count:
            rows.check(G, f'{host}: the {len(wanted) - ok_count} unsupported entries show "Not supported here" with their reason', unsupported_ok == len(wanted) - ok_count, f'{unsupported_ok} labelled')
    rows.check(G, 'no console or page errors while the catalogue loaded', not watch.errors, '; '.join(watch.errors[:3]))

    # ---- baseline sound
    set_view(page, 'front')
    base = best_audition(page, 2)
    rows.check(G, 'baseline: Audition through the default rack makes real sound at the destination (analyser)', base['peak'] > 0.01, f"peak {base['peak']:.4f}")
    p0 = base['peak']

    # ---- gain plugin in the chain: synth -> HX-C -> mixer ch1, patched with real drags on the rear panel
    st = load_plugin(page, hxc, 'app.daewaeb.gain')
    rows.check(G, 'daewaeb Gain loaded in HX-C (parameters Gain and Invert)', [p['id'] for p in st['params']] == ['0', '1'] and st['params'][0]['unit'] == 'dB', json.dumps([(p['id'], p['name']) for p in st['params']]))
    uncabled = best_audition(page, 1)
    rows.check(G, 'a loaded but unpatched host does not touch the sound', 0.8 * p0 <= uncabled['peak'] <= 1.25 * p0, f"{uncabled['peak']:.4f} vs {p0:.4f}")
    ok1 = patch(page, rows, G, 'synth -> HX-C', ('synth', 'out', 'L'), (hxc, 'in', 'L'), 'synth', 'out', hxc, 'in')
    ok2 = patch(page, rows, G, 'HX-C -> mixer ch1', (hxc, 'out', 'L'), ('mixer', 'ch1', 'L'), hxc, 'out', 'mixer', 'ch1')
    rows.check(G, 'patching HX-C into mixer ch1 replaced the direct synth -> ch1 cable (one input, one cable)', cable(page, 'synth', 'out', 'mixer', 'ch1') is None)
    set_view(page, 'front')
    shot(page, shots, f'{mode.name}-journey-gain-front')
    through = best_audition(page, 2)
    rows.check(G, 'audio passes synth -> plugin host -> mixer at unity gain (peak within 20% of the direct baseline)', ok1 and ok2 and 0.8 * p0 <= through['peak'] <= 1.25 * p0, f"{through['peak']:.4f} vs {p0:.4f}")
    # faceplate encoder: typed value (double click, type, Enter) = exact -12 dB
    enc = encoder_slider(page, hxc, 0)
    rows.check(G, 'HX-C encoder 1 is the plugin\'s own first parameter (Gain, -60..24 dB)', enc.count() == 1 and 'Gain' in (enc.get_attribute('aria-label') or ''), enc.get_attribute('aria-label') or 'no encoder')
    type_into_knob(page, enc, '-12')
    converged = param_near(page, hxc, '0', -12)
    rows.check(G, 'typing -12 into the Gain encoder sets the plugin parameter (status follows the plugin)', converged, str(param_value(page, hxc, '0')))
    settle(page, 500)
    quiet = best_audition(page, 2)
    ratio = quiet['peak'] / p0 if p0 else 0
    rows.check(G, 'the plugin audibly changes the sound: Gain -12 dB gives peak x0.25 (0.18..0.34) at the destination', 0.18 <= ratio <= 0.34, f"{quiet['peak']:.4f} / {p0:.4f} = {ratio:.3f}")
    # real pointer drag on the encoder: drag up raises the gain, the measured sound follows
    before = param_value(page, hxc, '0')
    box = enc.bounding_box()
    cx, cy = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
    page.mouse.move(cx, cy)
    page.mouse.down()
    page.mouse.move(cx, cy - 40, steps=12)
    page.mouse.up()
    converge(page, "((((r.live.status[arg[0]] || {}).params || []).find(p => p.id === '0') || {}).value ?? -99) > arg[1] + 1", [hxc, before], 3000)
    after = param_value(page, hxc, '0')
    rows.check(G, 'a real pointer drag up on the encoder raises the plugin parameter', after is not None and after > before + 1, f'{before} -> {after}')
    settle(page, 500)
    louder = best_audition(page, 2)
    rows.check(G, 'and the measured sound rises with it', louder['peak'] > quiet['peak'] * 1.3, f"{quiet['peak']:.4f} -> {louder['peak']:.4f} at {after:.1f} dB")
    type_into_knob(page, enc, '-12')
    param_near(page, hxc, '0', -12)
    settle(page, 400)
    # plug-in editor (dæwæb Gain has no editor of its own: the generated parameter panel)
    unit(page, hxc).get_by_role('button', name='Open', exact=True).click()
    page.wait_for_function('(d) => document.querySelector(`.dwb-unit[data-device="${d}"] .c2-host`)?.dataset.mode === "editor"', arg=hxc, timeout=8000)
    panel = unit(page, hxc).locator('.plugin-parameter-panel input[type="range"]').first
    rows.check(G, 'the plug-in editor opens inside the host screen (generated parameter panel, a slider per parameter)', panel.count() == 1 and unit(page, hxc).locator('.plugin-parameter-panel input[type="range"]').count() >= 1, str(status(page, hxc)['editor']))
    panel.focus()
    panel.press('Home')
    converged = param_near(page, hxc, '0', -60, tol=1.0)
    rows.check(G, 'moving the editor slider to its minimum sets the plugin parameter to -60 dB', converged, str(param_value(page, hxc, '0')))
    settle(page, 500)
    silent = best_audition(page, 1)
    rows.check(G, 'and the sound at the destination all but disappears (editor path audibly changes audio)', silent['peak'] < 0.03 * p0, f"{silent['peak']:.5f} vs {p0:.4f}")
    unit(page, hxc).get_by_role('button', name='Close', exact=True).click()
    page.wait_for_function('(d) => document.querySelector(`.dwb-unit[data-device="${d}"] .c2-host`)?.dataset.mode === "running"', arg=hxc, timeout=6000)
    rows.check(G, 'Close hides the editor but the plugin keeps running (editor close is not bypass or removal)', status(page, hxc)['state'] == 'ready' and cable(page, hxc, 'out', 'mixer', 'ch1') is not None)
    # set a state to carry through the reload below
    api(page, "r.actions.run(arg, 'plugin-param', {id: '0', value: -12})", hxc)
    settle(page, 400)
    rows.check(G, 'the parameter is back at -12 dB for the persistence checks', abs((param_value(page, hxc, '0') or 99) + 12) < 0.3, str(param_value(page, hxc, '0')))
    # bypass = dry path; unload = dry path
    api(page, "r.dispatch({type: 'bypass', id: arg})", hxc)
    settle(page, 600)
    dry = best_audition(page, 2)
    rows.check(G, 'bypassing the host unit passes the dry sound (peak back to the baseline)', 0.8 * p0 <= dry['peak'] <= 1.25 * p0, f"{dry['peak']:.4f} vs {p0:.4f}")
    api(page, "r.dispatch({type: 'bypass', id: arg})", hxc)
    settle(page, 600)
    wet = best_audition(page, 2)
    rows.check(G, 'enabling it again brings the plugin effect back', wet['peak'] < 0.4 * p0, f"{wet['peak']:.4f} vs {p0:.4f}")
    rows.check(G, 'no console or page errors while the gain plugin was cabled and edited', not watch.errors, '; '.join(watch.errors[:3]))
    return context, page, watch, hxc, hxw, p0


def journey_part2(browser, mode, rows, shots, context, page, watch, hxc, hxw, p0):
    G = 'journey'
    # ---- Burns delay in HX-W: tail after the note ends
    st = load_plugin(page, hxw, 'com.sequencerParty.simpleDelay')
    rows.check(G, 'Burns Simple Delay loaded in HX-W with its seven parameters', {p['id'] for p in st['params']} >= {'time', 'feedback', 'wet'}, json.dumps([p['id'] for p in st['params']]))
    ok1 = patch(page, rows, G, 'synth -> HX-W', ('synth', 'out', 'L'), (hxw, 'in', 'L'), 'synth', 'out', hxw, 'in')
    ok2 = patch(page, rows, G, 'HX-W -> mixer ch1', (hxw, 'out', 'L'), ('mixer', 'ch1', 'L'), hxw, 'out', 'mixer', 'ch1')
    set_view(page, 'front')
    api(page, "r.dispatch({type: 'bypass', id: arg})", hxc)  # the gain host no longer feeds the mixer; keep it out of the way
    settle(page, 600)
    with_delay = audition(page, 3600)
    tail_on = window_rms(with_delay, 1300, 3400)
    unit(page, hxw).get_by_role('button', name='Unload', exact=True).click()
    page.wait_for_function('(d) => !window.__dawRack.state.devices.find(x => x.id === d).plugin', arg=hxw, timeout=6000)
    settle(page, 500)
    without = audition(page, 3600)
    tail_off = window_rms(without, 1300, 3400)
    rows.check(G, 'Burns delay is audible: echoes keep sounding 1.3-3.4 s after the 0.5 s note (rms over the tail window)', ok1 and ok2 and tail_on > 0.002 and tail_on > 8 * max(tail_off, 1e-5), f'with plugin {tail_on:.5f}, with the empty host (dry path) {tail_off:.6f}')
    rows.check(G, 'an empty host between synth and mixer passes the dry sound (peak like the baseline)', 0.75 * p0 <= without['peak'] <= 1.3 * p0, f"{without['peak']:.4f} vs {p0:.4f}")
    load_plugin(page, hxw, 'com.sequencerParty.simpleDelay')
    # plug-in editor with its own GUI: a real drag on the Burns WET knob
    unit(page, hxw).get_by_role('button', name='Open', exact=True).click()
    page.wait_for_function('(d) => document.querySelector(`.dwb-unit[data-device="${d}"] .c2-host`)?.dataset.mode === "editor"', arg=hxw, timeout=8000)
    knob = unit(page, hxw).locator('.c2-editor .ComponentWrapper', has_text='Wet').locator('.Knob').first
    knob.wait_for(timeout=8000)
    box = knob.bounding_box()
    wet_before = param_value(page, hxw, 'wet')
    cx, cy = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
    page.mouse.move(cx, cy)
    page.mouse.down()
    page.mouse.move(cx, cy + 70, steps=14)
    page.mouse.up()
    converge(page, "((((r.live.status[arg[0]] || {}).params || []).find(p => p.id === 'wet') || {}).value ?? 9) < arg[1] - 0.1", [hxw, wet_before], 4000)
    wet_after = param_value(page, hxw, 'wet')
    rows.check(G, 'a real pointer drag on the Burns GUI "Wet" knob (the plugin\'s own editor) changes the plugin parameter', wet_after is not None and wet_after < wet_before - 0.1, f'{wet_before} -> {wet_after}')
    unit(page, hxw).get_by_role('button', name='Close', exact=True).click()
    page.wait_for_function('(d) => document.querySelector(`.dwb-unit[data-device="${d}"] .c2-host`)?.dataset.mode === "running"', arg=hxw, timeout=6000)
    api(page, "r.actions.run(arg, 'plugin-param', {id: 'wet', value: 0})", hxw)
    settle(page, 500)
    dry_delay = audition(page, 3600)
    rows.check(G, 'with wet at 0 the echoes are gone (the editor/encoder parameter reaches the audio)', window_rms(dry_delay, 1300, 3400) < 0.35 * tail_on, f'{window_rms(dry_delay, 1300, 3400):.6f} vs {tail_on:.5f}')
    api(page, "r.actions.run(arg, 'plugin-param', {id: 'wet', value: 0.3})", hxw)
    settle(page, 300)
    # Signalsmith (WebView editor in a sandboxed iframe) in HX-C: the plugin's own GUI knob moves a real parameter
    api(page, "r.dispatch({type: 'bypass', id: arg})", hxc)
    st = load_plugin(page, hxc, 'uk.co.signalsmith.basics.reverb')
    unit(page, hxc).get_by_role('button', name='Open', exact=True).click()
    page.wait_for_function('(d) => document.querySelector(`.dwb-unit[data-device="${d}"] .c2-host`)?.dataset.mode === "editor"', arg=hxc, timeout=8000)
    frame_el = unit(page, hxc).locator('.c2-editor iframe').first
    rows.check(G, 'Signalsmith Reverb opens its own WebView editor in a sandboxed iframe', frame_el.count() == 1 and (frame_el.get_attribute('sandbox') or '') == 'allow-scripts', frame_el.get_attribute('sandbox') or 'no iframe')
    try:
        frame = frame_el.element_handle().content_frame()
        frame.wait_for_selector('body', timeout=8000)
        page.wait_for_timeout(1200)
        before_values = {p['id']: p['value'] for p in status(page, hxc)['params']}
        box = frame_el.bounding_box()
        # the "dry" knob (first knob, top-left of the editor): drag down a long way
        kx, ky = box['x'] + 28, box['y'] + 105
        page.mouse.move(kx, ky)
        page.mouse.down()
        page.mouse.move(kx, ky + 90, steps=18)
        page.mouse.up()
        page.wait_for_timeout(600)
        after_values = {p['id']: p['value'] for p in status(page, hxc)['params']}
        changed = [k for k in after_values if abs(after_values[k] - before_values.get(k, after_values[k])) > 1e-3]
        rows.check(G, 'a real pointer drag inside the Signalsmith WebView editor changes a plugin parameter', bool(changed), f'{[(k, before_values[k], after_values[k]) for k in changed]}')
    except Exception as error:  # noqa: BLE001
        rows.fail(G, 'Signalsmith editor interaction failed', f'{type(error).__name__}: {str(error)[:200]}')
    unit(page, hxc).get_by_role('button', name='Close', exact=True).click()
    page.wait_for_timeout(300)
    unload_plugin(page, hxc)


def journey_instruments(page, rows, shots, hxc, hxw):
    G = 'journey'
    set_view(page, 'rear')
    # isolate: internal synth silent (sequencer -> synth cut), host chain out of the way; hosts' outputs go to mixer ch6 / ch7
    api(page, "r.dispatch({type: 'disconnect', id: 'c14'})")
    for dev in (hxc, hxw):
        for c in [c for c in api(page, 'r.state.cables') if c['from']['device'] == dev or c['to']['device'] == dev]:
            api(page, "r.dispatch({type: 'disconnect', id: arg})", c['id'])
    for dev in (hxc, hxw):
        if devices(page)[dev].get('bypassed'):
            api(page, "r.dispatch({type: 'bypass', id: arg})", dev)
    play = unit(page, 'bridge').locator('.dwb-btn[data-action="play"]').first
    stop = unit(page, 'bridge').locator('.dwb-btn[data-action="stop"]').first
    plan = [
        (hxc, 'org.rust-audio.clack.polysynth', 'Clack PolySynth', 'ch6'),
        (hxc, 'app.daewaeb.synth', 'dæwæb Synth', 'ch6'),
        (hxw, 'com.sequencerParty.synth101', 'Burns Synth-101', 'ch7'),
    ]
    for host, plugin_id, label, channel in plan:
        set_view(page, 'front')
        st = load_plugin(page, host, plugin_id)
        set_view(page, 'rear')
        if not cable(page, 'sequencer', 'midi-out', host, 'midi-in'):
            patch(page, rows, G, f'sequencer MIDI -> {host} MIDI in', ('sequencer', 'midi-out', None), (host, 'midi-in', None), 'sequencer', 'midi-out', host, 'midi-in')
        if not cable(page, host, 'out', 'mixer', channel):
            patch(page, rows, G, f'{host} -> mixer {channel}', (host, 'out', 'L'), ('mixer', channel, 'L'), host, 'out', 'mixer', channel)
        set_view(page, 'front')
        stop.click()
        page.wait_for_timeout(300)
        m = measure(page, 3200, lambda: play.click())
        stop.click()
        sound = m['peak']
        rows.check(G, f'{label}: the instrument SOUNDS through the rack (sequencer MIDI cable -> host MIDI in -> mixer), analyser peak', st['state'] == 'ready' and sound > 0.004, f'{sound:.4f}')
        mc = cable(page, 'sequencer', 'midi-out', host, 'midi-in')
        if mc:
            api(page, "r.dispatch({type: 'disconnect', id: arg})", mc['id'])
            page.wait_for_timeout(400)
            m2 = measure(page, 2600, lambda: play.click())
            stop.click()
            rows.check(G, f'{label}: with the MIDI cable removed it is silent', m2['peak'] < max(0.0015, 0.05 * sound), f"{m2['peak']:.5f} (was {sound:.4f})")
    unload_plugin(page, hxc)
    unload_plugin(page, hxw)


def scenario_journey_all(browser, mode, rows, shots):
    context, page, watch, hxc, hxw, p0 = scenario_journey(browser, mode, rows, shots)
    G = 'journey'
    journey_part2(browser, mode, rows, shots, context, page, watch, hxc, hxw, p0)
    journey_instruments(page, rows, shots, hxc, hxw)
    rows.check(G, 'no console or page errors through the effects and instruments', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


# ---------------------------------------------------------------- offline rendering of the plugin host (in page)
# The Export unit renders the whole RACK offline (src/rack/audio/offline.js), plug-in hosts included; scripts/rack-export-qa.py measures
# that file against a live capture. The plugin host's own offline path (OfflineAudioContext, the suspend(0) recipe of
# src/plugins/host-contract.md) is additionally checked in page here, with the same RackRuntime the live rack uses.
OFFLINE_JS = r"""async () => {
  const P = await import('../src/plugins/index.js');
  const audio = await import('../src/rack/audio/index.js');
  const kinds = await import('../src/rack/core/device-kinds.js');
  const { RackRuntime, createDefaultRegistry, FALLBACK_DEPS } = audio;
  const SR = 44100, LOADER = P.createPluginLoader({});
  const dev = (id, kind, extra = {}) => ({ id, kind, bypassed: false, params: {}, ...extra });
  const cab = (id, from, fp, to, tp) => ({ id, from: { device: from, port: fp }, to: { device: to, port: tp } });
  // a 440 Hz tone that is gated off after `burst` seconds (so echoes can be told from the source)
  const tone = (context, device) => {
    const out = context.createGain(), osc = context.createOscillator(), level = context.createGain();
    osc.frequency.value = 440; level.gain.setValueAtTime(device.params.amp ?? 0.5, 0);
    if (device.params.burst) level.gain.setValueAtTime(0, device.params.burst);
    osc.connect(level); level.connect(out); osc.start(0);
    const meter = context.createAnalyser(); out.connect(meter);
    return { inputs: {}, outputs: { out }, params: {}, meter, dispose() { try { osc.stop(); } catch {} out.disconnect(); } };
  };
  const info = async id => { const i = await P.getPluginInfo(id); return { adapter: i.adapter, pluginId: id, version: i.version, assetSha256: i.sha256, offlineRender: i.offlineRender }; };
  const render = async (seconds, devices, cables, { before, midi = [] } = {}) => {
    const context = new OfflineAudioContext(2, Math.ceil(seconds * SR), SR);
    const registry = createDefaultRegistry();
    registry.register('qa-tone', tone);
    registry.register('qa-midi', () => ({ inputs: {}, outputs: {}, params: {}, dispose() {} }));
    const runtime = new RackRuntime({ context, registry, services: { loadPlugin: LOADER }, deps: { ...FALLBACK_DEPS, getKind: kinds.getKind } });
    runtime.apply({ devices, cables });
    for (const d of devices) if (d.kind.startsWith('plugin-')) await runtime.getAdapter(d.id).whenSettled();
    const adapter = devices.some(d => d.id === 'plug') ? runtime.getAdapter('plug') : null;
    const barrier = async () => { await adapter?.instance?.sync?.(); };
    const suspended = context.suspend(0).then(async () => {
      try { if (before) await before(runtime); for (const m of midi) runtime.sendMidi('seq', m); await barrier(); } finally { context.resume(); }
    });
    const buffer = await context.startRendering();
    await suspended;
    const state = adapter?.status?.state ?? null;
    runtime.dispose();
    return { buffer, state };
  };
  const win = (buf, t0, t1) => buf.getChannelData(0).subarray(Math.round(t0 * SR), Math.round(t1 * SR));
  const peak = (buf, t0, t1) => { let p = 0; for (const v of win(buf, t0, t1)) p = Math.max(p, Math.abs(v)); return p; };
  const rms = (buf, t0, t1) => { const w = win(buf, t0, t1); let s = 0; for (const v of w) s += v * v; return Math.sqrt(s / w.length); };
  const MON = dev('mon', 'monitor', { params: { level: 0.8 } });
  const plugKind = i => (i.adapter === 'wam' ? 'plugin-wam' : 'plugin-wclap');
  const via = (src, plug) => ({ devices: [src, plug, MON], cables: [cab('c1', 'src', 'out', 'plug', 'in'), cab('c2', 'plug', 'out', 'mon', 'in')] });
  const out = {};
  const hasSuspend = typeof OfflineAudioContext.prototype.suspend === 'function';
  out.hasSuspend = hasSuspend;
  // direct reference and the gain plugin at -12 dB
  const SRC = dev('src', 'qa-tone', { params: { amp: 0.5 } });
  const direct = await render(0.6, [SRC, MON], [cab('c1', 'src', 'out', 'mon', 'in')]);
  const gi = await info('app.daewaeb.gain');
  const g = via(SRC, dev('plug', plugKind(gi), { plugin: gi }));
  const unity = await render(0.6, g.devices, g.cables);
  const quiet = await render(0.6, g.devices, g.cables, { before: async r => { r.getAdapter('plug').setParam('0', -12); } });
  out.gain = { direct: peak(direct.buffer, 0.1, 0.5), unity: peak(unity.buffer, 0.1, 0.5), minus12: peak(quiet.buffer, 0.1, 0.5), state: quiet.state };
  // the Burns delay: a 0.3 s burst, echoes in the window after it
  const BURST = dev('src', 'qa-tone', { params: { amp: 0.5, burst: 0.3 } });
  const di = await info('com.sequencerParty.simpleDelay');
  const d = via(BURST, dev('plug', plugKind(di), { plugin: di }));
  const echoes = await render(2.2, d.devices, d.cables, { before: async r => { r.getAdapter('plug').setParam('wet', 0.6); r.getAdapter('plug').setParam('feedback', 0.6); } });
  const dry = await render(2.2, [BURST, MON], [cab('c1', 'src', 'out', 'mon', 'in')]);
  out.delay = { tail: rms(echoes.buffer, 0.7, 2.0), dryTail: rms(dry.buffer, 0.7, 2.0), state: echoes.state };
  // instruments: MIDI note on, 1.2 s
  const instruments = {};
  for (const id of ['org.rust-audio.clack.polysynth', 'app.daewaeb.synth', 'com.sequencerParty.synth101']) {
    const ii = await info(id);
    const devices = [dev('seq', 'qa-midi'), dev('plug', plugKind(ii), { plugin: ii }), MON];
    const cables = [cab('c1', 'seq', 'midi-out', 'plug', 'midi-in'), cab('c2', 'plug', 'out', 'mon', 'in')];
    const r = await render(1.2, devices, cables, { midi: [{ status: 0x90, d1: 69, d2: 100, t: 0 }] });
    instruments[id] = { peak: peak(r.buffer, 0.05, 1.1), state: r.state, offlineRender: ii.offlineRender };
  }
  out.instruments = instruments;
  return out;
}"""


def offline_checks(page, rows):
    G = 'export'
    try:
        r = page.evaluate(OFFLINE_JS)
    except Exception as error:  # noqa: BLE001
        rows.fail(G, 'in-page offline plugin render failed', f'{type(error).__name__}: {str(error)[:300]}')
        return
    g = r['gain']
    rows.check(G, 'offline (OfflineAudioContext + suspend(0)): the gain plugin loads and passes the signal at unity (peak like the direct reference)', r['hasSuspend'] and g['state'] == 'ready' and 0.9 * g['direct'] <= g['unity'] <= 1.1 * g['direct'] and g['direct'] > 0.05, json.dumps(g))
    rows.check(G, 'offline: the plugin parameter changes the rendered buffer (Gain -12 dB = x0.25)', g['direct'] > 0 and 0.2 <= g['minus12'] / g['direct'] <= 0.3, f"{g['minus12'] / max(g['direct'], 1e-9):.3f}")
    d = r['delay']
    rows.check(G, 'offline: the Burns delay renders its echoes (tail well above the dry source tail)', d['state'] == 'ready' and d['tail'] > 0.002 and d['tail'] > 8 * max(d['dryTail'], 1e-6), json.dumps(d))
    for pid, inst in r['instruments'].items():
        if inst['offlineRender'] is False:
            rows.info(G, f'offline render of {pid} is silent by design (registry offlineRender:false: no OfflineAudioContext support in the plugin)', f"peak {inst['peak']:.5f}, state {inst['state']}")
            rows.check(G, f'{pid} is flagged offlineRender:false in the registry and renders silent offline (documented limit, not a defect)', inst['peak'] < 1e-4)
        else:
            rows.check(G, f'offline: instrument {pid} renders a MIDI note (non-silent)', inst['state'] == 'ready' and inst['peak'] > 0.01, json.dumps(inst))


def wait_plugin(page, dev, plugin_id, name=None, timeout=20000):
    page.wait_for_function("""([d, id, name]) => { const r = window.__dawRack; const dv = r.state.devices.find(x => x.id === d); const s = r.live.status[d];
      return Boolean(dv && dv.plugin && dv.plugin.pluginId === id && s && s.state === 'ready' && !s.busy && s.name && (!name || s.name === name)); }""", arg=[dev, plugin_id, name], timeout=timeout)
    return status(page, dev)


def wait_empty(page, dev, timeout=8000):
    page.wait_for_function("([d]) => { const r = window.__dawRack; const dv = r.state.devices.find(x => x.id === d); const s = r.live.status[d]; return Boolean(dv) && !dv.plugin && (!s || s.state === 'empty'); }", arg=[dev], timeout=timeout)


def export_wav(page, shots, name, timeout=90000):
    with page.expect_download(timeout=timeout) as info:
        unit(page, 'export').locator('[data-action="render"]').first.click()
    download = info.value
    path = str(Path(shots or tempfile.gettempdir()) / f'{name}-{RUN}.wav')
    download.save_as(path)
    return download.suggested_filename, wav_stats(path), path


GAIN, DELAY, CLACK_GAIN = 'app.daewaeb.gain', 'com.sequencerParty.simpleDelay', 'org.rust-audio.clack.gain'


def scenario_persist(browser, mode, rows, shots):
    """Chain synth -> HX-C (gain) -> HX-W (delay) -> mixer; sound, undo/redo, reload, export."""
    G = 'persist'
    context, page, watch = open_app(browser, mode, f'pers{RUN}')
    wait(page, 'r.owner === true && r.writable === true')
    start_audio(page)
    quiet_rig(page)
    hxc, hxw = add_unit(page, 'plugin-wclap'), add_unit(page, 'plugin-wam')
    load_plugin(page, hxc, GAIN)
    load_plugin(page, hxw, DELAY)
    connect(page, 'synth', 'out', hxc, 'in')
    connect(page, hxc, 'out', hxw, 'in')
    connect(page, hxw, 'out', 'mixer', 'ch1')
    set_view(page, 'front')
    type_into_knob(page, encoder_slider(page, hxc, 0), '-6')
    api(page, "r.actions.run(arg[0], 'plugin-param', {id: 'feedback', value: 0.7})", [hxw])
    api(page, "r.actions.run(arg[0], 'plugin-param', {id: 'wet', value: 0.5})", [hxw])
    param_near(page, hxc, '0', -6)
    settle(page, 900)
    A = audition(page, 3600)
    tailA = window_rms(A, 1300, 3400)
    rows.check(G, 'before saving: the chain sounds through gain -6 dB and the delay (peak and echo tail measured)', A['peak'] > 0.01 and tailA > 0.001, f"peak {A['peak']:.4f}, tail rms {tailA:.5f}")
    sig, ids = cable_signature(page), {d: (devices(page)[d].get('plugin') or {}).get('pluginId') for d in (hxc, hxw)}
    values = {'gain': param_value(page, hxc, '0'), 'feedback': param_value(page, hxw, 'feedback'), 'wet': param_value(page, hxw, 'wet')}

    # ---- undo / redo across plugin load and unload
    depth0 = api(page, 'r.undoDepth.rack')
    unit(page, hxw).get_by_role('button', name='Unload', exact=True).click()
    wait_empty(page, hxw)
    rows.check(G, 'Unload is one undo step in the rack history', api(page, 'r.undoDepth.rack') == depth0 + 1, f"{depth0} -> {api(page, 'r.undoDepth.rack')}")
    settle(page, 500)
    gone = audition(page, 1500)
    rows.check(G, 'unloaded host between HX-C and the mixer passes the (gain-trimmed) dry sound', gone['peak'] > 0.01, f"{gone['peak']:.4f}")
    api(page, 'r.undo()')
    try:
        st = wait_plugin(page, hxw, DELAY, 'Burns Simple Delay', 20000)
        fb = param_near(page, hxw, 'feedback', 0.7, 0.02, 4000)
        rows.check(G, 'Undo brings the plugin back (loads, ready) and with it its saved parameters', fb, f"state {st['state']}, feedback {param_value(page, hxw, 'feedback')}")
    except Exception as error:  # noqa: BLE001
        rows.fail(G, 'Undo of Unload did not bring the plugin back to ready', f"{type(error).__name__}; status {json.dumps(status(page, hxw))[:200]}")
    api(page, 'r.redo()')
    try:
        wait_empty(page, hxw)
        rows.check(G, 'Redo removes it again', True)
    except Exception:  # noqa: BLE001
        rows.fail(G, 'Redo of Unload did not remove the plugin', json.dumps(status(page, hxw))[:200])
    api(page, 'r.undo()')
    wait_plugin(page, hxw, DELAY, 'Burns Simple Delay', 20000)
    # replacing a plugin: Load another one over it, then undo / redo that
    set_view(page, 'front')
    load_plugin(page, hxc, CLACK_GAIN)
    rows.check(G, 'Load over a running plugin replaces it (Clack Gain in HX-C)', status(page, hxc)['name'] == 'Clack Gain')
    api(page, 'r.undo()')
    try:
        wait_plugin(page, hxc, GAIN, 'dæwæb Gain', 20000)
        rows.check(G, 'Undo of the replacement brings the previous plugin back', True)
    except Exception:  # noqa: BLE001
        rows.fail(G, 'Undo of a replacement did not bring dæwæb Gain back', json.dumps(status(page, hxc))[:240])
    api(page, 'r.redo()')
    try:
        wait_plugin(page, hxc, CLACK_GAIN, 'Clack Gain', 20000)
        rows.check(G, 'Redo puts the replacement back', True)
    except Exception:  # noqa: BLE001
        rows.fail(G, 'Redo of a replacement failed', json.dumps(status(page, hxc))[:240])
    api(page, 'r.undo()')
    wait_plugin(page, hxc, GAIN, 'dæwæb Gain', 20000)
    param_near(page, hxc, '0', -6, 0.3, 5000)
    rows.check(G, 'the rack and its cables are unchanged by all that undo / redo', cable_signature(page) == sig and {d: (devices(page)[d].get('plugin') or {}).get('pluginId') for d in (hxc, hxw)} == ids)

    # ---- save and reload: no explicit save, a normal reload a moment after the last edit
    api(page, "r.actions.run(arg[0], 'plugin-param', {id: 'feedback', value: 0.7})", [hxw])
    param_near(page, hxw, 'feedback', 0.7, 0.02, 4000)
    settle(page, 2500)
    reopen(page, mode, '')
    shot(page, shots, f'{mode.name}-persist-after-reload')
    try:
        wait_plugin(page, hxc, GAIN, 'dæwæb Gain', 20000)
        wait_plugin(page, hxw, DELAY, 'Burns Simple Delay', 20000)
        rows.check(G, 'after a reload both host units are back, their plugins load again (ready, named)', True)
    except Exception as error:  # noqa: BLE001
        rows.fail(G, 'after a reload the plugins did not come back', f"{type(error).__name__}; {json.dumps({d: (status(page, d) or {}).get('state') for d in (hxc, hxw)})}")
    rows.check(G, 'after a reload the rack and every cable are restored exactly', cable_signature(page) == sig, f'{len(cable_signature(page))} cables vs {len(sig)}')
    param_near(page, hxc, '0', -6, 0.3, 5000)
    param_near(page, hxw, 'feedback', 0.7, 0.02, 5000)
    after = {'gain': param_value(page, hxc, '0'), 'feedback': param_value(page, hxw, 'feedback'), 'wet': param_value(page, hxw, 'wet')}
    rows.check(G, 'after a reload the plugin state is restored (gain -6 dB, feedback 0.7, wet 0.5 on the faceplate status)', abs((after['gain'] or 99) + 6) < 0.3 and abs((after['feedback'] or 9) - 0.7) < 0.02 and abs((after['wet'] or 9) - 0.5) < 0.02, f'{values} -> {after}')
    set_view(page, 'front')
    settle(page, 800)
    B = audition(page, 3600)
    tailB = window_rms(B, 1300, 3400)
    rows.check(G, 'after a reload the plugin chain sounds the same (peak within 15%, echo tail within 0.6x-1.6x)', 0.85 * A['peak'] <= B['peak'] <= 1.15 * A['peak'] and 0.6 * tailA <= tailB <= 1.6 * tailA, f"peak {A['peak']:.4f} -> {B['peak']:.4f}, tail {tailA:.5f} -> {tailB:.5f}")
    # a parameter changed a couple of seconds before a reload survives too (the plugin's state is stored ~0.6 s after it changed, then the rack store's 0.4 s debounce)
    api(page, "r.actions.run(arg[0], 'plugin-param', {id: 'feedback', value: 0.2})", [hxw])
    param_near(page, hxw, 'feedback', 0.2, 0.02, 4000)
    settle(page, 2500)
    reopen(page, mode, '')
    wait_plugin(page, hxw, DELAY, 'Burns Simple Delay', 20000)
    ok = param_near(page, hxw, 'feedback', 0.2, 0.02, 5000)
    rows.check(G, 'a parameter changed 2.5 s before the reload is restored as well (no explicit save, no waiting for the 10 s periodic store)', ok, f"feedback {param_value(page, hxw, 'feedback')}")
    api(page, "r.actions.run(arg[0], 'plugin-param', {id: 'feedback', value: 0.7})", [hxw])
    settle(page, 400)

    # ---- export (step 9)
    set_view(page, 'front')
    try:
        name, stats, path = export_wav(page, shots, f'{mode.name}-export')
        rows.check(G, 'the Export unit renders a WAV download', bool(name) and name.endswith('.wav') and stats is not None, str(name))
        rows.check(G, 'the exported buffer is stereo, 16 bit, longer than a second and NOT silent', bool(stats) and stats['channels'] == 2 and stats['frames'] > 44100 and stats['peak'] > 0.01 and stats['rms'] > 0.002, json.dumps(stats))
        api(page, "r.actions.run(arg[0], 'plugin-param', {id: '0', value: -60})", [hxc])
        settle(page, 600)
        name2, stats2, _ = export_wav(page, shots, f'{mode.name}-export-gain-off')
        same = bool(stats and stats2) and abs(stats['rms'] - stats2['rms']) <= 0.02 * max(stats['rms'], 1e-9)
        rows.info(G, 'Export unit vs rack plug-ins', ('UNEXPECTED, the rack export did not change with the plug-in setting (the plug-in host should be in the file, see rack-export-qa.py): ' if same else 'the rack export changed with the plug-in setting, so the plug-in host is in the file: ') + f"rms with gain -6 dB {stats['rms']:.5f}, with gain -60 dB {stats2['rms']:.5f}")
    except Exception as error:  # noqa: BLE001
        rows.fail(G, 'the Export unit did not produce a WAV', f'{type(error).__name__}: {str(error)[:240]}')
    offline_checks(page, rows)
    rows.check(G, 'no console or page errors in the persistence / undo / export journey', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


# ---------------------------------------------------------------- scenario: corrupt asset
WASM_URL = '**/src/plugins/assets/wclap/daewaeb-basics/basics.wclap.wasm'


def scenario_corrupt(browser, mode, rows, shots):
    G = 'corrupt'
    context, page, watch = open_app(browser, mode, f'corr{RUN}')
    wait(page, 'r.owner === true && r.writable === true')
    start_audio(page)
    quiet_rig(page)
    hxc = add_unit(page, 'plugin-wclap')
    connect(page, 'synth', 'out', hxc, 'in')
    connect(page, hxc, 'out', 'mixer', 'ch1')
    set_view(page, 'front')
    p0 = best_audition(page, 1)['peak']

    def tamper(route):
        response = route.fetch()
        body = bytearray(response.body())
        body[len(body) // 2] ^= 0xFF
        route.fulfill(status=200, headers={'content-type': 'application/wasm'}, body=bytes(body))

    page.route(WASM_URL, tamper)
    host = unit(page, hxc)
    host.locator('select.c2-select').select_option(GAIN)
    host.get_by_role('button', name='Load', exact=True).click()
    page.wait_for_function("(d) => { const s = window.__dawRack.live.status[d]; return Boolean(s) && s.state === 'failed'; }", arg=hxc, timeout=20000)
    st = status(page, hxc)
    rows.check(G, 'a plugin asset that does not match its registry hash is refused with a plain reason and a code', st['code'] == 'hash-mismatch' and 'sha256' in st['reason'].lower() and 'not run' in st['reason'].lower(), f"{st['code']}: {st['reason'][:140]}")
    mode_attr = host.locator('.c2-host').get_attribute('data-mode')
    body = host.locator('.c2-host__body').inner_text()
    rows.check(G, 'the unit shows a placeholder: "PLUGIN FAILED", the reason, Retry and Remove keys', mode_attr == 'failed' and 'sha256' in body.lower() and host.get_by_role('button', name='Retry', exact=True).count() == 1 and host.get_by_role('button', name='Remove plugin').count() == 1, f'{mode_attr}: {body[:120]!r}')
    rows.check(G, 'the rack keeps the descriptor (the project still names the plugin), nothing was substituted or run', (devices(page)[hxc].get('plugin') or {}).get('pluginId') == GAIN)
    shot(page, shots, f'{mode.name}-corrupt-placeholder')
    thru = best_audition(page, 1)
    rows.check(G, 'audio passes through the placeholder unchanged (peak like the dry baseline)', 0.8 * p0 <= thru['peak'] <= 1.25 * p0, f"{thru['peak']:.4f} vs {p0:.4f}")
    page.unroute(WASM_URL)
    host.get_by_role('button', name='Retry', exact=True).click()
    try:
        wait_plugin(page, hxc, GAIN, 'dæwæb Gain', 20000)
        rows.check(G, 'Retry after the asset is fixed loads the real plugin (ready)', True)
    except Exception:  # noqa: BLE001
        rows.fail(G, 'Retry after the fix did not load the plugin', json.dumps(status(page, hxc))[:240])
    type_into_knob(page, encoder_slider(page, hxc, 0), '-12')
    param_near(page, hxc, '0', -12)
    settle(page, 500)
    fixed = best_audition(page, 2)
    rows.check(G, 'and the plugin now processes the audio (Gain -12 dB = x0.25)', p0 > 0 and 0.18 <= fixed['peak'] / p0 <= 0.34, f"{fixed['peak']:.4f} / {p0:.4f}")
    # a project saved with another build of the plugin: the stored descriptor hash no longer matches the bundled one
    desc = api(page, 'r.state.devices.find(x => x.id === arg).plugin', hxc)
    api(page, "r.flush()")
    stored_state = (api(page, 'r.state.devices.find(x => x.id === arg).plugin', hxc) or {}).get('state')
    api(page, "r.dispatch({type: 'setPlugin', id: arg[0], plugin: {...arg[1], assetSha256: 'f'.repeat(64)}})", [hxc, {**desc, 'state': stored_state} if stored_state else desc])
    page.wait_for_function("(d) => { const s = window.__dawRack.live.status[d]; return Boolean(s) && s.state === 'failed'; }", arg=hxc, timeout=15000)
    st = status(page, hxc)
    kept = (api(page, 'r.state.devices.find(x => x.id === arg).plugin', hxc) or {}).get('state')
    rows.check(G, 'a project saved with another build of the plugin is not run with the bundled one: placeholder with that reason', st['code'] == 'hash-mismatch' and 'different build' in st['reason'], f"{st['code']}: {st['reason'][:140]}")
    rows.check(G, 'the saved plugin state is kept in the placeholder (not thrown away)', bool(stored_state) and kept == stored_state)
    wet = best_audition(page, 1)
    rows.check(G, 'audio still passes through while that placeholder is shown', wet['peak'] > 0.5 * p0, f"{wet['peak']:.4f}")
    rows.check(G, 'no console or page errors (a refused plugin is a state, not an exception)', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


# ---------------------------------------------------------------- scenario: user supplied plugins
def tiny_wasm_importing(module, field):
    def leb(n):
        out = bytearray()
        while True:
            b, n = n & 0x7F, n >> 7
            out.append(b | (0x80 if n else 0))
            if not n:
                return bytes(out)

    def name(text):
        raw = text.encode()
        return leb(len(raw)) + raw

    def section(ident, body):
        return bytes([ident]) + leb(len(body)) + body

    return b'\0asm\1\0\0\0' + section(1, leb(1) + b'\x60\0\0') + section(2, leb(1) + name(module) + name(field) + b'\x00' + leb(0))


def scenario_user(browser, mode, rows, shots):
    import io
    import tarfile
    G = 'user'
    work = Path(tempfile.mkdtemp(prefix='rack-user-'))
    (work / 'evil.wasm').write_bytes(tiny_wasm_importing('env', 'evil'))
    (work / 'garbage.wclap').write_bytes(b'this is not a plugin' * 8)
    bundle = io.BytesIO()
    with tarfile.open(fileobj=bundle, mode='w:gz') as tar:
        info = tarfile.TarInfo('../../evil.txt')
        info.size = 1
        tar.addfile(info, io.BytesIO(b'x'))
    (work / 'traversal.wclap').write_bytes(bundle.getvalue())
    (work / 'big.wasm').write_bytes(b'\0' * (65 * 1024 * 1024))
    single = ROOT / 'src/plugins/assets/wclap/clack/clack_plugin_gain.wasm'
    multi = ROOT / 'src/plugins/assets/wclap/daewaeb-basics/basics.wclap.wasm'
    context, page, watch = open_app(browser, mode, f'user{RUN}')
    wait(page, 'r.owner === true && r.writable === true')
    dialogs, answer = [], {'accept': False}

    def on_dialog(dialog):
        if dialog.type == 'beforeunload':  # leaving the page is not the question under test
            dialog.accept()
            return
        dialogs.append((dialog.type, dialog.message))
        dialog.accept() if answer['accept'] else dialog.dismiss()

    page.on('dialog', on_dialog)
    start_audio(page)
    quiet_rig(page)
    hxw, hxc = add_unit(page, 'plugin-wam'), add_unit(page, 'plugin-wclap')
    set_view(page, 'front')
    url = f'{mode.base}/src/plugins/assets/wam/burns-delay/index.js'
    host = unit(page, hxw)
    host.locator('input.c2-url').fill(url)
    host.get_by_role('button', name='Go', exact=True).click()
    page.wait_for_function("(d) => { const s = window.__dawRack.live.status[d]; return Boolean(s) && s.state === 'failed'; }", arg=hxw, timeout=20000)
    st = status(page, hxw)
    rows.check(G, 'a user-supplied WAM URL asks first (confirm names the source and warns it runs with the page\'s privileges)', len(dialogs) == 1 and url in dialogs[0][1] and 'privileges' in dialogs[0][1], dialogs[0][1][:120] if dialogs else 'no dialog')
    rows.check(G, 'declining means no code runs: state "failed", code untrusted, the unit stays empty', st['code'] == 'untrusted' and not devices(page)[hxw].get('plugin'), f"{st['state']} {st['code']} {st['reason'][:80]}")
    dialogs.clear()
    answer['accept'] = True
    host.locator('input.c2-url').fill(url)
    host.get_by_role('button', name='Go', exact=True).click()
    page.wait_for_function("(d) => { const s = window.__dawRack.live.status[d]; return Boolean(s) && s.state === 'ready'; }", arg=hxw, timeout=25000)
    st = status(page, hxw)
    stored = devices(page)[hxw].get('plugin') or {}
    rows.check(G, 'accepting loads the plugin from that URL (ready, origin "user-url", stored as a url: plugin)', len(dialogs) == 1 and st['origin'] == 'user-url' and str(stored.get('pluginId', '')).startswith('url:'), f"{st['name']} / {st['origin']} / {stored.get('pluginId')}")
    # the project keeps neither the address nor the bytes of a user plugin: after a reload it is a labelled placeholder, nothing runs unasked
    api(page, 'r.flush()')
    dialogs.clear()
    answer['accept'] = False
    reopen(page, mode, '')
    page.wait_for_function("(d) => { const s = window.__dawRack.live.status[d]; return Boolean(s) && (s.state === 'failed' || s.state === 'ready'); }", arg=hxw, timeout=25000)
    st = status(page, hxw)
    rows.check(G, 'after a reload a saved user-URL plugin is a placeholder that says why (the project keeps no address), nothing was fetched or run, the descriptor stays', st['state'] == 'failed' and st['code'] == 'user-plugin' and 'URL' in st['reason'] and not dialogs and bool(devices(page)[hxw].get('plugin')), f"{st['state']} {st['code']}: {st['reason'][:120]}")
    set_view(page, 'front')
    answer['accept'] = True
    dialogs.clear()
    host = unit(page, hxw)
    host.locator('input.c2-url').fill(url)
    host.get_by_role('button', name='Go', exact=True).click()
    page.wait_for_function("(d) => { const s = window.__dawRack.live.status[d]; return Boolean(s) && s.state === 'ready'; }", arg=hxw, timeout=25000)
    rows.check(G, 'entering the URL again asks again and runs it', len(dialogs) == 1 and status(page, hxw)['state'] == 'ready')
    set_view(page, 'front')
    # WCLAP file: sandbox limits
    host = unit(page, hxc)
    dialogs.clear()
    host.locator('input.c2-file').set_input_files(str(single))
    page.wait_for_function("(d) => { const s = window.__dawRack.live.status[d]; return Boolean(s) && s.state === 'ready'; }", arg=hxc, timeout=25000)
    st = status(page, hxc)
    stored = devices(page)[hxc].get('plugin') or {}
    rows.check(G, 'a WCLAP file chosen with the File key loads (ready, origin "user-file", stored as a file: plugin)', st['origin'] == 'user-file' and str(stored.get('pluginId', '')).startswith('file:'), f"{st['name']} / {st['origin']} / {stored.get('pluginId')}")
    for label, path, text in (
        ('a WCLAP importing a function the host does not provide (env.evil)', work / 'evil.wasm', 'env.evil'),
        ('a file that is neither wasm nor a bundle', work / 'garbage.wclap', 'neither'),
        ('a bundle whose tar entry escapes the archive (../)', work / 'traversal.wclap', 'escapes'),
        ('a file over the 64 MB limit', work / 'big.wasm', 'too large'),
    ):
        before = (status(page, hxc)['name'], devices(page)[hxc].get('plugin'))
        host.locator('input.c2-file').set_input_files(str(path))
        try:
            page.wait_for_function("([d, text]) => { const s = window.__dawRack.live.status[d]; return Boolean(s) && String(s.notice || s.reason).includes(text); }", arg=[hxc, text], timeout=20000)
        except Exception:  # noqa: BLE001
            pass
        st = status(page, hxc)
        rows.check(G, f'{label} is refused with a reason ("Could not load: ...") and runs nothing; the running plugin is untouched', text in (st['notice'] or st['reason']) and st['state'] == 'ready' and (st['name'], devices(page)[hxc].get('plugin')) == before, f"{st['state']}: {(st['notice'] or st['reason'])[:110]}")
    # a refused file leaves the unit usable
    load_plugin(page, hxc, GAIN)
    rows.check(G, 'after the refusals the unit still loads a bundled plugin', status(page, hxc)['state'] == 'ready')
    host.locator('input.c2-file').set_input_files(str(multi))
    page.wait_for_timeout(2500)
    st = status(page, hxc)
    rows.info(G, 'a .wasm holding several plugins (daewaeb basics: gain + synth) chosen as a FILE', f"{(st['notice'] or st['reason'])[:120]} (the File key cannot pick one of several; bundled entries can)")
    rows.check(G, 'no console or page errors while hostile files were refused', not [e for e in watch.errors if 'Failed to load resource' not in e], '; '.join(watch.errors[:3]))
    context.close()


# ---------------------------------------------------------------- scenario: 20 load / unload cycles
def gc(page):
    for _ in range(3):
        page.evaluate('() => { if (typeof gc === "function") gc(); return new Promise(r => setTimeout(r, 60)); }')


def live_nodes(page):
    gc(page)
    return page.evaluate('window.__liveNodes()')


def scenario_cycles(browser, mode, rows, shots):
    G = 'cycles'
    context, page, watch = open_app(browser, mode, f'cyc{RUN}')
    wait(page, 'r.owner === true && r.writable === true')
    start_audio(page)
    quiet_rig(page)
    can_gc = page.evaluate('typeof gc === "function"')
    if not can_gc:
        rows.info(G, 'gc() is not exposed (Chromium started without --js-flags=--expose-gc): node retention is not measured')
    hxc, hxw = add_unit(page, 'plugin-wclap'), add_unit(page, 'plugin-wam')
    connect(page, 'synth', 'out', hxc, 'in')
    connect(page, hxc, 'out', hxw, 'in')
    connect(page, hxw, 'out', 'mixer', 'ch1')
    set_view(page, 'front')
    sig = cable_signature(page)
    plan = [(hxc, [GAIN, CLACK_GAIN, 'uk.co.signalsmith.basics.limiter', 'app.daewaeb.synth', 'org.rust-audio.clack.polysynth']), (hxw, [DELAY])]

    def cycle(host, plugin_id, with_editor):
        load_plugin(page, host, plugin_id, 25000)
        if with_editor and unit(page, host).get_by_role('button', name='Open', exact=True).count():
            unit(page, host).get_by_role('button', name='Open', exact=True).click()
            page.wait_for_function('(d) => document.querySelector(`.dwb-unit[data-device="${d}"] .c2-host`)?.dataset.mode === "editor"', arg=host, timeout=8000)
            unit(page, host).get_by_role('button', name='Close', exact=True).click()
            page.wait_for_function('(d) => document.querySelector(`.dwb-unit[data-device="${d}"] .c2-host`)?.dataset.mode === "running"', arg=host, timeout=8000)
        unload_plugin(page, host)

    for host, ids in plan:  # warm up: compiled modules and imported SDKs are cached for good (bounded by design)
        for pid in ids:
            cycle(host, pid, False)
    base = live_nodes(page) if can_gc else None
    t0 = time.time()
    failures = []
    for n in range(20):
        for host, ids in plan:
            try:
                cycle(host, ids[n % len(ids)], n % 5 == 0)
            except Exception as error:  # noqa: BLE001
                failures.append(f'#{n} {host}: {type(error).__name__} {str(error)[:80]}')
    rows.check(G, '20 load / unload cycles per host (HX-C: five bundled effects and instruments in turn, HX-W: the Burns delay; the editor opened on every 5th) all completed', not failures, '; '.join(failures[:3]) + f' ({time.time() - t0:.0f} s)')
    settle(page, 500)
    if can_gc:
        end = live_nodes(page)
        grew = end['alive'] - base['alive']
        rows.check(G, 'no plugin node is retained after 40 cycles (live AudioNodes after a forced GC within +6 of the baseline)', grew <= 6, f"alive {base['alive']} -> {end['alive']} ({json.dumps({k: end['kinds'].get(k, 0) - base['kinds'].get(k, 0) for k in end['kinds'] if end['kinds'].get(k, 0) != base['kinds'].get(k, 0)})})")
    if can_gc:
        # Burns Synth-101 builds its own Web Audio graph and its destroy() never stops the oscillators: the host stops what the plugin object holds.
        for _ in range(2):
            cycle(hxw, 'com.sequencerParty.synth101', False)
        b0 = live_nodes(page)
        for _ in range(8):
            cycle(hxw, 'com.sequencerParty.synth101', False)
        b1 = live_nodes(page)
        delta = {k: b1['kinds'].get(k, 0) - b0['kinds'].get(k, 0) for k in set(b1['kinds']) | set(b0['kinds'])}
        stopped = ('OscillatorNode', 'ConstantSourceNode', 'WaveShaperNode', 'ChannelMergerNode', 'BiquadFilterNode', 'AudioWorkletNode')
        rows.check(G, 'Burns Synth-101: its oscillators, filters and worklets are released on unload (8 more cycles retain none of them)', all(delta.get(k, 0) <= 1 for k in stopped), json.dumps({k: v for k, v in delta.items() if v}))
        residual = {k: v for k, v in delta.items() if v and k not in stopped}
        rows.info(G, 'Burns Synth-101 residual per load (third-party plugin keeps a local looping noise source it never stops; the host cannot reach it)', json.dumps(residual))
    rows.check(G, 'no editor DOM, iframe or worker remains in the host units', page.evaluate("() => document.querySelectorAll('.c2-editor iframe, .c2-editor .plugin-parameter-panel, .c2-editor .ComponentWrapper').length") == 0)
    rep = api(page, 'r.audio.report')
    rows.check(G, 'the runtime reports no errors or unresolved cables, and the cables are as patched', not rep['errors'] and not rep['unresolved'] and cable_signature(page) == sig and rep['pendingRetirements'] == 0, json.dumps({'errors': rep['errors'], 'unresolved': rep['unresolved'], 'pending': rep['pendingRetirements']})[:200])
    rows.check(G, 'both hosts are empty again and audio still passes (rack alive)', status(page, hxc)['state'] == 'empty' and status(page, hxw)['state'] == 'empty' and best_audition(page, 1)['peak'] > 0.01)
    rows.check(G, 'no console or page errors across the cycles', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


# ---------------------------------------------------------------- scenario: close-ups with plugins running
OPEN_KEYS = {'sequencer': 'button[aria-label="Open piano roll"]', 'mixer': 'button[aria-label="Open mixer"]', 'eq': 'button.c2-hot',
             'recorder': 'button[aria-label="Recorder screen: open close-up"]'}


def open_from_unit(page, device):
    """Open a unit's close-up with its own key or screen hot-spot (a real click)."""
    unit(page, device).locator(OPEN_KEYS[device]).first.click(timeout=8000)


def scenario_closeups(browser, mode, rows, shots):
    G = 'closeups'
    context, page, watch = open_app(browser, mode, f'clo{RUN}', ignore=('Failed to load resource',))
    wait(page, 'r.owner === true && r.writable === true')
    start_audio(page)
    quiet_rig(page)
    hxc = add_unit(page, 'plugin-wclap')
    connect(page, 'synth', 'out', hxc, 'in')
    connect(page, hxc, 'out', 'mixer', 'ch1')
    load_plugin(page, hxc, GAIN)
    set_view(page, 'front')
    type_into_knob(page, encoder_slider(page, hxc, 0), '-12')
    param_near(page, hxc, '0', -12)
    p12 = best_audition(page, 1)['peak']
    for device, tool in (('sequencer', 'piano-roll'), ('mixer', 'mixer'), ('eq', 'effects'), ('recorder', 'recorder')):
        try:
            open_from_unit(page, device)
            page.wait_for_selector('.dwb-closeup iframe', timeout=8000)
            src = api(page, 'r.closeup.src') or ''
            rows.check(G, f'{device}: its key opens the {tool} close-up (iframe /{tool}/?embed=1 with this session)', f'/{tool}/' in src and 'embed=1' in src, src)
            page.wait_for_function('() => { const s = document.querySelector(".dwb-closeup__state"); return !s || s.hidden || !/load|fail/i.test(s.textContent); }', timeout=15000)
            frame = page.frame_locator('.dwb-closeup iframe').first
            frame.locator('body').wait_for(timeout=8000)
            elements = frame.locator('body *').count()
            rows.check(G, f'{device}: the close-up loaded (the tool page built its interface)', elements > 10, f'{elements} elements')
            running = best_audition_overlay(page)
            rows.check(G, f'{device}: the plugin keeps running behind the close-up (the sound is still the -12 dB sound)', running is not None and 0.5 * p12 <= running <= 2 * p12, f'{running} vs {p12:.4f}')
            shot(page, shots, f'{mode.name}-closeup-{tool}')
            page.locator('.dwb-closeup button', has_text='Close').first.click()
            page.wait_for_function('!document.querySelector(".dwb-closeup")', timeout=5000)
            rows.check(G, f'{device}: Close removes the overlay and the iframe', page.locator('.dwb-closeup iframe').count() == 0)
        except Exception as error:  # noqa: BLE001
            rows.fail(G, f'{device}: close-up round trip failed', f'{type(error).__name__}: {str(error)[:200]}')
            if page.locator('.dwb-closeup').count():
                page.keyboard.press('Escape')
    rows.check(G, 'the plugin host is untouched by opening and closing the tools (still ready, gain -12 dB)', status(page, hxc)['state'] == 'ready' and abs((param_value(page, hxc, '0') or 99) + 12) < 0.3)
    rows.check(G, 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def best_audition_overlay(page):
    """Audition through the rack's action API (the synth key is behind the overlay) and return the measured peak."""
    try:
        m = measure(page, 1500, lambda: api(page, "r.actions.run('synth', 'audition')"))
        return m['peak']
    except Exception:  # noqa: BLE001
        return None


SCENARIO_FUNCS = {'journey': scenario_journey_all, 'persist': scenario_persist, 'corrupt': scenario_corrupt, 'user': scenario_user, 'cycles': scenario_cycles, 'closeups': scenario_closeups}


# ---------------------------------------------------------------- run
def run(modes, only, shots):
    report = qa.Report()
    with sync_playwright() as playwright:
        browser = launch(playwright)
        servers = []
        try:
            targets = []
            if 'plain' in modes:
                child, origin = start_server('scripts/serve.mjs', {})
                servers.append(child)
                targets.append(Mode('plain', origin, ''))
            if 'prefix' in modes:
                child, origin = start_server('scripts/serve-prefix.mjs', {'PREFIX': PREFIX + '/'})
                servers.append(child)
                targets.append(Mode('prefix', origin, PREFIX))
            for mode in targets:
                rows = Rows(report, mode)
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
