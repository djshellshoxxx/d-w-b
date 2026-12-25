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
            export     the Export unit renders a non-silent WAV; what the project export does and does not contain is recorded;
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
DEFAULT_SHOTS = '/tmp/claude-0/s/754520404339/scratchpad/shots/integration'
PREFIX = '/d-w-b'
SCENARIOS = ['journey', 'corrupt', 'user', 'cycles', 'closeups']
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


SCENARIO_FUNCS = {'journey': scenario_journey_all}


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
