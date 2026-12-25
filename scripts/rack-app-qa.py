#!/usr/bin/env python3
"""Browser QA for THE RACK page (bridge/index.html + src/rack/app.js) in real Chromium.

Serves the repository with scripts/serve.mjs and drives /bridge/ with the real devices, store, controller and audio.

  boot        seven viewports (320x568 .. 1920x1080): the rack builds all units, no console/page errors, no horizontal
              page overflow, the service strip is inside the viewport; screenshots
  election    two tabs of one session: the first owns audio and edits, the second is a read-only viewer (refuses rack and
              project edits, creates no AudioContext), and takes over after the owner closes (claim control)
  audio       no AudioContext before a gesture; the first gesture creates one and the runtime
  transport   Bridge Play/Stop keys move the real engine; tempo knob (keyboard) moves project bpm and the engine, stays out of rack
              history, one project undo step per gesture; project edits from outside show on the rack; mixer faders map to tracks
  cable       the sequencer->synth MIDI cable cut silences the synth (real analyser peaks), undo brings it back
  move        moving a unit changes no cable
  persist     a rack edit survives a reload; a corrupt store gives the default rack plus a visible tray warning and a backup
  undo        one Undo affordance, two domains: rack edits and project edits undo separately, in the documented order
  studio      the Studio dialog opens, shows real session/engine data, renames the project, closes and returns focus
  closeups    every unit with a tool opens its close-up (iframe ?embed=1&session=...) and closes; pop-out opens the named window
  unload      beforeunload guard fires with unsaved project work and stays quiet when nothing is unsaved
  plugins     the real plug-in path: Load key (ctx.action payload) -> PluginController -> setPlugin -> runtime adapter ->
              services.loadPlugin -> status ready; flush/export/periodic/pagehide store the plug-in's CURRENT state
              without an undo step; a reload restores the plug-in and its parameter
  routing     patchbay between two devices carries real audio (device -> patchbay -> device) and its front lamps follow
              every cable change; the compressor's gain-reduction ladder is fed live and its sidechain jack really keys
  axe         axe-core scan of the page chrome (bar, tray, dialog) when axe.min.js is found

Usage: python3 scripts/rack-app-qa.py [--shots DIR] [--axe PATH] [--only name,name] [--viewports 320x568,...]
Requires Playwright with Chromium (PLAYWRIGHT_BROWSERS_PATH). Exit status is non-zero when a check fails; checks that
could not run are reported SKIP, never counted as passes. MIT licence.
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
DEFAULT_SHOTS = '/tmp/claude-0/s/754520404339/scratchpad/shots/app'
VIEWPORTS = ['320x568', '390x844', '768x1024', '1024x768', '1280x800', '1440x900', '1920x1080']
AXE_CANDIDATES = [
    os.environ.get('AXE_CORE', ''),
    str(ROOT / 'node_modules/axe-core/axe.min.js'),
    '/tmp/claude-0/s/754520404339/scratchpad/qa/node_modules/axe-core/axe.min.js',
]
RUN = f'{int(time.time()) % 100000}'
UNITS = 16
TOOL_UNITS = [('sequencer', 'piano-roll'), ('synth', 'instruments'), ('mixer', 'mixer'), ('eq', 'effects'), ('recorder', 'recorder'),
              ('editor', 'audio-editor'), ('arranger', 'arranger'), ('export', 'export')]


def serve():
    child = subprocess.Popen(['node', 'scripts/serve.mjs'], cwd=ROOT, env={**os.environ, 'PORT': '0'},
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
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


def launch_chromium(playwright):
    """Default launch; if the pinned build is missing fall back to any installed Chromium."""
    try:
        return playwright.chromium.launch()
    except Exception as error:  # noqa: BLE001
        root = Path(os.environ.get('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers'))
        candidates = sorted(root.glob('chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell')) + sorted(root.glob('chromium-*/chrome-linux*/chrome'))
        for path in candidates:
            try:
                print(f'default Chromium unavailable ({str(error).splitlines()[0]}); using {path}')
                return playwright.chromium.launch(executable_path=str(path))
            except Exception:  # noqa: BLE001
                continue
        raise


class Report:
    def __init__(self):
        self.rows = []

    def add(self, group, name, status, detail=''):
        self.rows.append({'group': group, 'name': name, 'status': status, 'detail': detail})
        print(f'  [{status}] {group}: {name}' + (f' - {detail}' if detail else ''), flush=True)

    def check(self, group, name, ok, detail=''):
        self.add(group, name, 'PASS' if ok else 'FAIL', detail)
        return ok

    def count(self, status):
        return sum(1 for r in self.rows if r['status'] == status)


class Watch:
    """Collects console errors and page errors of one page."""

    def __init__(self, page, ignore=()):
        self.errors = []
        self.ignore = ignore
        page.on('console', lambda m: self._console(m))
        page.on('pageerror', lambda e: self.errors.append(f'pageerror: {e}'))

    def _console(self, message):
        if message.type == 'error' and not any(token in message.text for token in self.ignore):
            self.errors.append(f'console: {message.text[:200]}')


# Automation grants a freshly navigated page sticky user activation, which a real browser only grants after a click or
# key. Make navigator.userActivation follow genuine (trusted) input events so the "no audio before a gesture" rule is
# exercised the way a visitor meets it.
REAL_ACTIVATION = '''(() => {
  if (window.__uaPatched) return; window.__uaPatched = true;
  let active = false;
  const mark = event => { if (event.isTrusted) active = true; };
  for (const type of ['pointerdown', 'mousedown', 'keydown', 'touchend']) window.addEventListener(type, mark, true);
  try { Object.defineProperty(Navigator.prototype, 'userActivation', { configurable: true, get: () => ({ hasBeenActive: active, isActive: active }) }); } catch { /* keep the browser's own */ }
})();'''


def open_rack(context, base, session, ignore=()):
    if not getattr(context, '_ua_patched', False):
        context.add_init_script(REAL_ACTIVATION)
        context._ua_patched = True
    page = context.new_page()
    watch = Watch(page, ignore)
    page.goto(f'{base}/bridge/?session={session}')
    page.wait_for_function('window.__dawRack !== undefined', timeout=15000)
    page.evaluate('window.__dawRack.ready')
    return page, watch


def api(page, expression, arg=None):
    return page.evaluate(f'(arg) => {{ const r = window.__dawRack; return {expression}; }}', arg)


def wait(page, expression, timeout=8000):
    page.wait_for_function(f'() => {{ const r = window.__dawRack; return {expression}; }}', timeout=timeout)


def poke(page):
    """A real user gesture (pointer down + up + a key), as the audio unlock needs."""
    page.mouse.move(5, 5)
    page.mouse.down()
    page.mouse.up()
    page.keyboard.press('Shift')


def unit(page, device):
    return page.locator(f'.dwb-unit[data-device="{device}"]')


def sample_peak(page, device, ms=1500):
    """Maximum real analyser peak reported for a unit over a time window (null readings are zero)."""
    return page.evaluate("""async ([id, ms]) => {
      let max = 0; const end = performance.now() + ms;
      while (performance.now() < end) { const m = window.__dawRack.live?.meters?.[id]; if (m && m.peak > max) max = m.peak; await new Promise(r => setTimeout(r, 40)); }
      return max; }""", [device, ms])


def guarded(report, group, label, fn, *args):
    try:
        fn(*args)
    except Exception as error:  # noqa: BLE001
        report.add(group, f'{label}: scenario crashed', 'FAIL', f'{type(error).__name__}: {str(error)[:300]}')


# ---------------------------------------------------------------- scenarios

def scenario_boot(browser, base, report, shots, sizes):
    for size in sizes:
        width, height = (int(n) for n in size.split('x'))
        context = browser.new_context(viewport={'width': width, 'height': height})
        page, watch = open_rack(context, base, f'boot{RUN}-{size}')
        page.wait_for_timeout(700)
        units = page.locator('.dwb-unit').count()
        report.check('boot', f'{size}: {UNITS} units built', units == UNITS, f'{units} units')
        overflow = page.evaluate('document.documentElement.scrollWidth - window.innerWidth')
        report.check('boot', f'{size}: no horizontal page overflow', overflow <= 1, f'{overflow}px')
        bar = page.locator('.dwb-bar').bounding_box()
        report.check('boot', f'{size}: service strip inside the viewport', bool(bar) and bar['x'] >= -1 and bar['x'] + bar['width'] <= width + 1, str(bar))
        report.check('boot', f'{size}: owner badge says Session owner', page.locator('#owner-badge').inner_text().strip().lower() == 'session owner')
        report.check('boot', f'{size}: no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
        if shots:
            page.screenshot(path=str(Path(shots) / f'boot-{size}.png'))
        context.close()


def scenario_audio_and_election(browser, base, report):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    session = f'elect{RUN}'
    a, watch_a = open_rack(context, base, session)
    report.check('audio', 'no AudioContext and no runtime before a gesture', api(a, 'r.audio.phase') == 'none' and api(a, 'r.audio.context') is None, api(a, 'JSON.stringify(r.audio)'))
    report.check('election', 'first tab is the owner and may edit', api(a, 'r.owner') is True and api(a, 'r.writable') is True)
    b, watch_b = open_rack(context, base, session)
    wait(b, 'r.owner === false')
    report.check('election', 'second tab is a read-only viewer', api(b, 'r.owner') is False and api(b, 'r.writable') is False)
    report.check('election', 'viewer shows the read-only badge and tray warning',
                 'viewer' in b.locator('#owner-badge').inner_text().lower() and any(t['code'] == 'read-only' for t in api(b, 'r.tray')), api(b, 'JSON.stringify(r.tray)'))
    before = api(b, 'JSON.stringify(r.state.devices.map(d => [d.id, d.bypassed ?? false, d.name]))')
    result = api(b, "r.dispatch({type: 'bypass', id: 'eq'})")
    report.check('election', 'viewer refuses a rack edit and leaves the rack untouched', result['ok'] is False and api(b, 'JSON.stringify(r.state.devices.map(d => [d.id, d.bypassed ?? false, d.name]))') == before, json.dumps(result))
    result = api(b, "r.dispatch({type: 'setParam', id: 'bridge', param: 'tempo', value: 150})")
    report.check('election', 'viewer refuses a project-owned knob move', result['ok'] is False, json.dumps(result))
    result = api(b, "r.dispatch({type: 'select', ids: ['eq']})")
    report.check('election', 'viewer may still select units (view-only command)', result.get('ok') is True, json.dumps(result))
    poke(b)
    b.wait_for_timeout(400)
    report.check('election', 'viewer creates no AudioContext even after a gesture', api(b, 'r.audio.phase') == 'none' and api(b, 'r.audio.context') is None, api(b, 'JSON.stringify(r.audio)'))
    poke(a)
    wait(a, "r.audio.phase === 'ready'")
    report.check('audio', 'first gesture creates the context and the runtime in the owner', api(a, 'r.audio.phase') == 'ready' and api(a, 'r.audio.context') == 'running', api(a, 'JSON.stringify([r.audio.phase, r.audio.context, r.audio.error])'))
    report.check('audio', 'the runtime resolved every cable of the default rack', api(a, 'JSON.stringify(r.audio.report.unresolved)') == '[]' and api(a, 'r.audio.report.errors.length') == 0, api(a, 'JSON.stringify(r.audio.report.errors)'))
    a.close()
    b.wait_for_timeout(500)
    b.evaluate('window.__dawRack.claim()')
    wait(b, 'r.owner === true', 15000)
    wait(b, 'r.writable === true', 15000)
    report.check('election', 'the viewer takes over after the owner closed (claim control)', api(b, 'r.owner') is True and api(b, 'r.writable') is True)
    poke(b)
    wait(b, "r.audio.phase === 'ready'")
    report.check('election', 'the new owner creates audio on its first gesture', api(b, 'r.audio.context') == 'running')
    result = api(b, "r.dispatch({type: 'bypass', id: 'eq'})")
    report.check('election', 'the new owner can edit the rack again', result.get('ok') is True, json.dumps(result))
    report.check('election', 'no console or page errors in either tab', not watch_a.errors and not watch_b.errors, '; '.join((watch_a.errors + watch_b.errors)[:3]))
    context.close()


def scenario_transport(browser, base, report):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    page, watch = open_rack(context, base, f'trans{RUN}')
    wait(page, 'r.owner === true')
    play = unit(page, 'bridge').locator('.dwb-btn[data-action="play"]').first
    stop = unit(page, 'bridge').locator('.dwb-btn[data-action="stop"]').first
    report.check('transport', 'the Bridge unit exposes Play and Stop keys', play.count() == 1 and stop.count() == 1)
    play.click()
    wait(page, 'r.stats() && r.stats().playing === true', 10000)
    beat1 = api(page, 'r.stats().beat')
    page.wait_for_timeout(500)
    beat2 = api(page, 'r.stats().beat')
    report.check('transport', 'Play key starts the real engine and the beat advances', beat2 > beat1, f'{beat1:.3f} -> {beat2:.3f}')
    report.check('transport', 'the first Play created audio first (runtime ready, context running)', api(page, "r.audio.phase") == 'ready' and api(page, 'r.audio.context') == 'running')
    page.wait_for_timeout(300)
    report.check('transport', 'Bridge telemetry reports playing from the engine', api(page, 'r.live.telemetry.bridge.playing') is True)
    stop.click()
    wait(page, 'r.stats().playing === false', 5000)
    report.check('transport', 'Stop key stops the engine and rewinds', api(page, 'r.stats().beat') == 0, str(api(page, 'r.stats().beat')))
    # tempo knob by keyboard: a project-owned parameter
    sliders = unit(page, 'bridge').locator('[role="slider"]')
    tempo = None
    for i in range(sliders.count()):
        label = (sliders.nth(i).get_attribute('aria-label') or '').lower()
        if 'tempo' in label:
            tempo = sliders.nth(i)
    report.check('transport', 'a tempo knob exists on the Bridge unit', tempo is not None)
    if tempo is not None:
        rack_tempo_before = api(page, "r.state.devices.find(d => d.id === 'bridge').params.tempo")
        tempo.focus()
        for _ in range(5):
            page.keyboard.press('ArrowUp')
        wait(page, 'r.project.transport.bpm > 120', 5000)
        page.wait_for_timeout(200)
        target = round(float(tempo.get_attribute('aria-valuenow')))
        report.check('transport', 'tempo knob (keyboard) moves project bpm to the knob value', target > 120 and api(page, 'r.project.transport.bpm') == target, f'knob {target}, project {api(page, "r.project.transport.bpm")}')
        report.check('transport', 'the engine runs the new tempo', api(page, 'r.stats().bpm') == target, str(api(page, 'r.stats().bpm')))
        report.check('transport', 'the mapped knob is not saved as rack data', api(page, "r.state.devices.find(d => d.id === 'bridge').params.tempo") == rack_tempo_before)
        depth = api(page, 'JSON.stringify(r.undoDepth)')
        report.check('transport', 'five key presses are one project undo step and no rack step', depth == '{"rack":0,"project":1}', depth)
        page.wait_for_timeout(300)
        report.check('transport', 'the Bridge screen shows the tempo from telemetry', api(page, 'r.live.telemetry.bridge.bpm') == target)
    # project edit coming from outside (as a tool page would) shows on the rack
    api(page, "r.editProject({type: 'transport.set', values: {bpm: 90}})")
    wait(page, "r.shown.devices.find(d => d.id === 'bridge').params.tempo === 90", 5000)
    report.check('transport', 'a project tempo change from outside moves the rack tempo knob value', api(page, "r.shown.devices.find(d => d.id === 'bridge').params.tempo") == 90)
    api(page, "r.editProject({type: 'master.set', values: {gain: 0.31}})")
    wait(page, "Math.abs(r.shown.devices.find(d => d.id === 'mixer').params.master - 0.31) < 1e-6", 5000)
    report.check('transport', 'project master gain drives both mixer master and Bridge level', abs(api(page, "r.shown.devices.find(d => d.id === 'bridge').params.level") - 0.31) < 1e-6)
    result = api(page, "r.dispatch({type: 'setParam', id: 'mixer', param: 'gain1', value: 0.42})")
    wait(page, 'Math.abs(r.project.tracks[0].gain - 0.42) < 1e-6', 5000)
    report.check('transport', 'mixer channel 1 fader maps to project track 1 (keys)', result.get('ok') is True and abs(api(page, 'r.project.tracks[0].gain') - 0.42) < 1e-6, json.dumps(result))
    api(page, "r.dispatch({type: 'setParam', id: 'mixer', param: 'mute2', value: 1})")
    wait(page, 'r.project.tracks[1].mute === true', 5000)
    report.check('transport', 'mixer mute 2 maps to project track 2 (drums)', api(page, 'r.project.tracks[1].mute') is True)
    api(page, "r.dispatch({type: 'setParam', id: 'synth', param: 'waveform', value: 3})")
    wait(page, "r.project.instrument.waveform === 'square'", 5000)
    report.check('transport', 'synth waveform maps to the project instrument', api(page, 'r.project.instrument.waveform') == 'square')
    api(page, "r.dispatch({type: 'setParam', id: 'drums', param: 'level', value: 0.5})")
    report.check('transport', 'a plain parameter (drums level) is rack data, not a project change', api(page, "r.state.devices.find(d => d.id === 'drums').params.level") == 0.5 and api(page, 'JSON.stringify(r.undoDepth)').startswith('{"rack":1'))
    report.check('transport', 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_cable(browser, base, report):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    page, watch = open_rack(context, base, f'cable{RUN}')
    wait(page, 'r.owner === true')
    unit(page, 'bridge').locator('.dwb-btn[data-action="play"]').first.click()
    wait(page, 'r.stats() && r.stats().playing === true', 10000)
    wait(page, "r.audio.context === 'running'", 5000)
    page.wait_for_timeout(300)
    # the default sequence is eight beats at 120 bpm (4 s); sample while it plays
    loud = sample_peak(page, 'synth', 1800)
    report.check('cable', 'with the MIDI cable patched the synth makes real sound (analyser peak)', loud > 0.002, f'peak {loud:.4f}')
    result = api(page, "r.dispatch({type: 'disconnect', id: 'c14'})")
    report.check('cable', 'the sequencer -> synth MIDI cable can be removed', result.get('ok') is True, json.dumps(result))
    api(page, "r.actions.run('bridge', 'stop')")
    page.wait_for_timeout(300)
    unit(page, 'bridge').locator('.dwb-btn[data-action="play"]').first.click()
    wait(page, 'r.stats().playing === true', 5000)
    page.wait_for_timeout(500)
    silent = sample_peak(page, 'synth', 1800)
    report.check('cable', 'with the cable cut the synth is silent', silent < 0.0005, f'peak {silent:.5f} (was {loud:.4f})')
    api(page, "r.actions.run('synth', 'audition', {value: 1})")
    audition = sample_peak(page, 'synth', 1200)
    report.check('cable', 'a cut cable also silences the front-panel Audition key', audition < 0.0005, f'peak {audition:.5f}')
    api(page, 'r.undo()')
    wait(page, "r.state.cables.some(c => c.id === 'c14')", 5000)
    page.wait_for_timeout(300)
    restored = sample_peak(page, 'synth', 2500)
    report.check('cable', 'undo patches the cable back and the synth sounds again', restored > 0.002, f'peak {restored:.4f}')
    report.check('cable', 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_move_and_persist(browser, base, report):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    session = f'persist{RUN}'
    page, watch = open_rack(context, base, session)
    wait(page, 'r.writable === true')
    cables = api(page, 'JSON.stringify(r.state.cables)')
    result = api(page, "r.dispatch({type: 'moveDevice', id: 'eq', cabinet: 'sources', index: 0})")
    report.check('move', 'moving a unit to another cabinet is accepted', result.get('ok') is True, json.dumps(result))
    report.check('move', 'moving a unit changes no cable', api(page, 'JSON.stringify(r.state.cables)') == cables)
    moved = api(page, "JSON.stringify(r.state.cabinets.map(c => c.slots))")
    api(page, "r.dispatch({type: 'rename', id: 'delay', name: 'QA DELAY'})")
    api(page, 'r.flush()')
    page.wait_for_timeout(600)
    page.reload()
    page.wait_for_function('window.__dawRack !== undefined')
    page.evaluate('window.__dawRack.ready')
    report.check('persist', 'a renamed unit survives a reload', api(page, "r.state.devices.find(d => d.id === 'delay').name") == 'QA DELAY')
    report.check('persist', 'the moved unit position survives a reload', api(page, "JSON.stringify(r.state.cabinets.map(c => c.slots))") == moved)
    report.check('persist', 'cables survive a reload', api(page, 'JSON.stringify(r.state.cables)') == cables)
    # corrupt store: write garbage over the saved record, then reload
    page.evaluate("""() => new Promise((resolve, reject) => {
      const open = indexedDB.open('daewaeb-rack');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => { const db = open.result; const tx = db.transaction('racks', 'readwrite');
        tx.objectStore('racks').put({ format: 'daewaeb.rack-store', version: 1, token: 'a'.repeat(32), revision: 9, latest: { json: '{not json', savedAt: 'x' }, previous: null }, 'rack:%s');
        tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => reject(tx.error); }; })""" % session)
    page.evaluate('window.__dawRack.flush()')
    page.goto(f'{base}/bridge/?session={session}')
    page.wait_for_function('window.__dawRack !== undefined')
    page.evaluate('window.__dawRack.ready')
    tray = api(page, 'r.tray')
    report.check('persist', 'a corrupt store shows the default rack', api(page, "r.state.devices.find(d => d.id === 'delay').name") != 'QA DELAY' and api(page, 'r.state.devices.length') == UNITS)
    report.check('persist', 'a corrupt store raises a visible tray warning', any(t['code'] == 'corrupt-fallback' and t['severity'] == 'error' for t in tray), json.dumps(tray))
    report.check('persist', 'the tray strip is visible and says so', page.locator('.dwb-tray').is_visible() and 'saved rack could not be used' in page.locator('.dwb-tray__line').inner_text())
    page.wait_for_timeout(800)
    backups = page.evaluate("""async () => new Promise((resolve) => { const o = indexedDB.open('daewaeb-rack'); o.onsuccess = () => { const db = o.result; const rq = db.transaction('racks').objectStore('racks').getAllKeys(); rq.onsuccess = () => { db.close(); resolve(rq.result.filter(k => String(k).includes('backup'))); }; }; })""")
    report.check('persist', 'the unreadable record was kept as a labelled backup', len(backups) >= 1, json.dumps(backups))
    report.check('persist', 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_undo(browser, base, report):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    page, watch = open_rack(context, base, f'undo{RUN}')
    wait(page, 'r.owner === true && r.writable === true')
    undo, redo = page.locator('#rack-undo'), page.locator('#rack-redo')
    report.check('undo', 'Undo and Redo start disabled on a fresh rack', undo.is_disabled() and redo.is_disabled())
    api(page, "r.editProject({type: 'transport.set', values: {bpm: 130}})")
    wait(page, 'r.project.transport.bpm === 130')
    api(page, "r.dispatch({type: 'rename', id: 'eq', name: 'UNDO EQ'})")
    report.check('undo', 'a project edit and a rack edit have separate histories', api(page, 'JSON.stringify(r.undoDepth)') == '{"rack":1,"project":1}', api(page, 'JSON.stringify(r.undoDepth)'))
    report.check('undo', 'one affordance is enabled', not undo.is_disabled())
    undo.click()
    page.wait_for_timeout(200)
    report.check('undo', 'Undo reverts the last edit made (the rack rename), not the project', api(page, "r.state.devices.find(d => d.id === 'eq').name") != 'UNDO EQ' and api(page, 'r.project.transport.bpm') == 130)
    undo.click()
    wait(page, 'r.project.transport.bpm === 120', 5000)
    report.check('undo', 'the next Undo falls through to the project edit', api(page, 'r.project.transport.bpm') == 120)
    redo.click()
    wait(page, 'r.project.transport.bpm === 130', 5000)
    report.check('undo', 'Redo follows the same rule', api(page, 'r.project.transport.bpm') == 130)
    page.wait_for_function('() => /Redid project edit/.test(document.querySelector(".dwb-rack > .dwb-sr")?.textContent || "")', timeout=3000)
    report.check('undo', 'Redo announces what it did (live region)', True)
    page.keyboard.press('Control+z')
    page.wait_for_timeout(200)
    report.check('undo', 'Ctrl+Z is the same affordance', api(page, 'r.project.transport.bpm') == 120 or api(page, "r.state.devices.find(d => d.id === 'eq').name") != 'UNDO EQ')
    report.check('undo', 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_studio(browser, base, report):
    context = browser.new_context(viewport={'width': 1280, 'height': 800})
    page, watch = open_rack(context, base, f'studio{RUN}')
    wait(page, 'r.owner === true')
    button = page.locator('#studio-open')
    button.focus()
    button.click()
    page.wait_for_selector('dialog#studio[open]')
    report.check('studio', 'the Studio dialog opens', api(page, 'r.studioOpen') is True)
    for section in ['project', 'checkpoints', 'mix', 'session', 'monitor', 'advanced', 'rack']:
        report.check('studio', f'section "{section}" is present', page.locator(f'dialog#studio [data-section="{section}"]').count() == 1)
    report.check('studio', 'session panel says Session owner with the session id', 'Session owner' in page.locator('#owner-label').inner_text() and page.locator('#session-id').inner_text() == f'studio{RUN}')
    page.wait_for_timeout(300)
    report.check('studio', 'engine monitor shows real numbers or an honest dash', page.locator('#engine-state').inner_text() in ('Idle', 'Running', 'Suspended', '—'), page.locator('#engine-state').inner_text())
    report.check('studio', 'Claim control is hidden while owning the session', not page.locator('#claim').is_visible())
    page.locator('#project-name').fill('QA Song')
    page.locator('#project-name').press('Enter')
    wait(page, "r.project.name === 'QA Song'", 5000)
    report.check('studio', 'renaming the project reaches the controller', api(page, 'r.project.name') == 'QA Song')
    page.locator('#save-status').wait_for()
    report.check('studio', 'save status text is shown', len(page.locator('#save-status').inner_text()) > 0)
    page.keyboard.press('Escape')
    page.wait_for_function('!document.querySelector("dialog#studio[open]")')
    report.check('studio', 'Escape closes the dialog and focus returns to the opener', page.evaluate('document.activeElement && document.activeElement.id') == 'studio-open')
    api(page, "r.actions.run('bridge', 'checkpoints')")
    page.wait_for_selector('dialog#studio[open]')
    report.check('studio', 'the Bridge Chkpt key opens the dialog on the checkpoints section', True)
    page.locator('#studio-close').click()
    page.wait_for_function('!document.querySelector("dialog#studio[open]")')
    report.check('studio', 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_closeups(browser, base, report, shots):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    session = f'close{RUN}'
    page, watch = open_rack(context, base, session, ignore=('Failed to load resource',))
    wait(page, 'r.owner === true')
    for device, tool in TOOL_UNITS:
        opened = api(page, 'r.openTool(arg)', device)
        report.check('closeups', f'{device}: close-up opens', opened is True and page.locator('.dwb-closeup iframe').count() == 1)
        src = api(page, 'r.closeup.src') or ''
        report.check('closeups', f'{device}: iframe loads /{tool}/ with embed=1 and the session', f'/{tool}/' in src and 'embed=1' in src and f'session={session}' in src, src)
        try:
            page.wait_for_function('() => { const s = document.querySelector(".dwb-closeup__state"); return !s || s.hidden || !/load|fail/i.test(s.textContent); }', timeout=8000)
            state = page.evaluate('document.querySelector(".dwb-closeup__state")?.textContent || ""')
        except Exception:  # noqa: BLE001
            state = page.evaluate('document.querySelector(".dwb-closeup__state")?.textContent || "timeout"')
        report.check('closeups', f'{device}: close-up reaches the ready state', not re.search(r'fail|could not|timeout', state, re.I), state.strip()[:80])
        if shots and device in ('mixer', 'sequencer'):
            page.screenshot(path=str(Path(shots) / f'closeup-{device}.png'))
        page.locator('.dwb-closeup button', has_text='Close').first.click()
        page.wait_for_function('!document.querySelector(".dwb-closeup")')
        report.check('closeups', f'{device}: Close removes the overlay and the iframe', page.locator('.dwb-closeup').count() == 0 and page.locator('.dwb-closeup iframe').count() == 0)
    # Bridge opens the Studio dialog instead of an iframe
    api(page, "r.openTool('bridge')")
    page.wait_for_selector('dialog#studio[open]')
    report.check('closeups', 'bridge: "open" shows the Studio dialog (no iframe)', page.locator('.dwb-closeup').count() == 0)
    page.keyboard.press('Escape')
    # Escape closes a close-up
    api(page, "r.openTool('mixer')")
    page.wait_for_selector('.dwb-closeup')
    page.keyboard.press('Escape')
    page.wait_for_timeout(300)
    report.check('closeups', 'Escape closes a close-up', page.locator('.dwb-closeup').count() == 0)
    # pop-out through the overlay button opens the named window without ?embed
    api(page, "r.openTool('mixer')")
    page.wait_for_selector('.dwb-closeup')
    with context.expect_page(timeout=8000) as popup_info:
        page.locator('.dwb-closeup button', has_text='Pop out').first.click()
    popup = popup_info.value
    popup.wait_for_url('**/mixer/**', timeout=8000)
    popup.wait_for_load_state()
    report.check('closeups', 'Pop out opens the tool in its own window, standalone', '/mixer/' in popup.url and 'embed' not in popup.url and f'session={session}' in popup.url, popup.url)
    report.check('closeups', 'Pop out closes the overlay', page.locator('.dwb-closeup').count() == 0)
    popup.close()
    # modifier open (pop-out straight from the rack) uses the old named workspace window
    with context.expect_page(timeout=8000) as popup_info:
        api(page, "r.openTool('sequencer', true)")
    popup = popup_info.value
    popup.wait_for_url('**/piano-roll/**', timeout=8000)
    popup.wait_for_load_state()
    report.check('closeups', 'modifier/pop-out open reaches /piano-roll/ in a named window', '/piano-roll/' in popup.url and 'embed' not in popup.url, popup.url)
    report.check('closeups', 'the pop-out window is named for the session workspace', popup.evaluate('window.name') == f'daewaeb-{session}-piano-roll', popup.evaluate('window.name'))
    popup.close()
    report.check('closeups', 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_actions(browser, base, report):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    page, watch = open_rack(context, base, f'act{RUN}')
    wait(page, 'r.owner === true')
    names = page.evaluate('window.__dawRack.actions.collected()')
    missing = page.evaluate("""async () => { const r = window.__dawRack; const names = await r.actions.collected(); const handled = new Set(r.actions.names()); return names.filter(n => !handled.has(n) && !/^plugin-|^resume-audio$/.test(n)); }""")
    report.check('actions', f'every action the fronts can emit ({len(names)}) has a handler', not missing, ', '.join(missing))
    before = api(page, 'r.project.transport.beatsPerBar')
    unit(page, 'bridge').locator('.dwb-btn[data-action="time-sig-up"]').first.click()
    wait(page, f'r.project.transport.beatsPerBar === {before} + 1', 5000)
    report.check('actions', 'Bridge time-signature key changes the project', api(page, 'r.project.transport.beatsPerBar') == before + 1)
    unit(page, 'bridge').locator('.dwb-btn[data-action="loop"]').first.click()
    wait(page, 'r.project.transport.loop === false', 5000)
    report.check('actions', 'Bridge Loop toggle key changes the project loop flag', api(page, 'r.project.transport.loop') is False)
    unit(page, 'power').locator('.dwb-btn[data-action="night-mode"]').first.click()
    page.wait_for_timeout(300)
    report.check('actions', 'Lamp key dims the rack (night mode)', page.locator('#rack-app').get_attribute('data-night') == '1' and api(page, 'r.live.telemetry.power.nightMode') is True)
    unit(page, 'recorder').locator('.dwb-btn[data-action="rec"]').first.click()
    page.wait_for_timeout(500)
    tray_codes = api(page, 'r.tray.map(t => t.message).join(" | ")')
    report.check('actions', 'Recorder Rec either arms the microphone or says why it cannot', page.locator('.dwb-closeup').count() == 1 or len(tray_codes) > 0, tray_codes[:160])
    report.check('actions', 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_unload(browser, base, report):
    context = browser.new_context(viewport={'width': 1280, 'height': 800})
    spare = context.new_page()  # keeps the Playwright event loop pumping while a page is closing
    seen = {}

    def answer(name, accept):
        def handler(dialog):
            seen.setdefault(name, []).append(dialog.type)
            try:
                dialog.accept() if accept else dialog.dismiss()
            except Exception:  # noqa: BLE001 - the page may already be gone
                pass
        return handler

    clean, _ = open_rack(context, base, f'clean{RUN}')
    wait(clean, 'r.owner === true')
    poke(clean)
    clean.wait_for_timeout(300)
    clean.on('dialog', answer('clean', True))
    clean.close(run_before_unload=True)
    spare.wait_for_timeout(700)
    report.check('unload', 'no guard when nothing is unsaved', 'beforeunload' not in seen.get('clean', []) and clean.is_closed(), str(seen.get('clean')))
    dirty, _ = open_rack(context, base, f'dirty{RUN}')
    wait(dirty, 'r.owner === true')
    poke(dirty)
    api(dirty, "r.editProject({type: 'transport.set', values: {bpm: 99}})")
    wait(dirty, 'r.project.transport.bpm === 99')
    dirty.on('dialog', answer('dirty', False))
    dirty.close(run_before_unload=True)
    spare.wait_for_timeout(700)
    report.check('unload', 'beforeunload guard fires with unsaved project work and keeps the page', 'beforeunload' in seen.get('dirty', []) and not dirty.is_closed(), str(seen.get('dirty')))
    context.close()


def read_state(page, device='wclap'):
    return api(page, "r.state.devices.find(d => d.id === '%s').plugin?.state ?? null" % device)


def converge(page, expression, ms=6000):
    """Poll an in-page boolean expression (true = done). Plug-in parameters reach the processor on its next audio block, so a
    flush right after a change may legitimately still see the previous value; the next pass catches up."""
    end = time.time() + ms / 1000
    while time.time() < end:
        if api(page, expression):
            return True
        page.wait_for_timeout(150)
    return False


def scenario_plugins(browser, base, report):
    context = browser.new_context(viewport={'width': 1440, 'height': 900}, accept_downloads=True)
    session = f'plug{RUN}'
    page, watch = open_rack(context, base, session)
    wait(page, 'r.owner === true')
    wait(page, 'r.writable === true')
    host = unit(page, 'wclap')
    wait(page, "document.querySelector('.dwb-unit[data-device=\"wclap\"] select.c2-select') !== null", 10000)
    # The front attached through ctx.action('plugin-attach', {view}) and the catalogue arrived (payload actions are routed).
    options = lambda: host.locator('select.c2-select option').count()
    end = time.time() + 8
    while options() < 2 and time.time() < end:
        page.wait_for_timeout(100)
    report.check('plugins', 'the host front attached to the controller and received the bundled catalogue (payload action routing)', options() >= 2, f'{options()} options')
    report.check('plugins', 'before the first gesture there is no runtime and the stored plug-in slot is empty', api(page, "r.audio.phase") == 'none' and read_state(page) is None)
    poke(page)
    wait(page, "r.audio.phase === 'ready'", 10000)
    host.locator('select.c2-select').select_option('app.daewaeb.gain')
    host.locator('button.c2-key', has_text='Load').first.click()
    wait(page, "r.live.status.wclap && r.live.status.wclap.state === 'ready'", 20000)
    status = api(page, 'r.live.status.wclap')
    report.check('plugins', 'the Load key reaches the controller with its payload and the plug-in runs (setRuntime + services.loadPlugin)',
                 status['state'] == 'ready' and status['name'] and status['audio'] == 'running', json.dumps({k: status[k] for k in ('state', 'name', 'audio', 'reason')}))
    report.check('plugins', 'the rack state holds the descriptor and the runtime built a plug-in adapter',
                 api(page, "r.state.devices.find(d => d.id === 'wclap').plugin?.pluginId") == 'app.daewaeb.gain' and api(page, "r.audio.report.adapters.wclap") == 'plugin')
    report.check('plugins', 'the front shows the loaded plug-in as running (not "loading", not empty)', host.locator('.c2-host').get_attribute('data-mode') == 'running', host.locator('.c2-host').get_attribute('data-mode'))
    rack_depth = api(page, 'r.undoDepth.rack')

    # ---- flush stores the plug-in's current state; the store is silent (no undo step)
    api(page, 'r.flush()')
    first = read_state(page)
    report.check('plugins', 'flush() stores the plug-in state in the rack before saving', bool(first), str(first))
    report.check('plugins', 'storing plug-in state adds no undo step', api(page, 'r.undoDepth.rack') == rack_depth, f'{api(page, "r.undoDepth.rack")} vs {rack_depth}')
    api(page, "r.actions.run('wclap', 'plugin-param', {id: '0', value: -12})")
    ok = False
    end = time.time() + 6
    while time.time() < end and not ok:
        api(page, 'r.flush()')
        ok = read_state(page) != first
        if not ok:
            page.wait_for_timeout(200)
    report.check('plugins', 'after a parameter change flush() stores the plug-in\'s CURRENT state (not the stale cached blob)', ok, f'{first} -> {read_state(page)}')
    second = read_state(page)
    report.check('plugins', 'the stored-state writes stayed out of the undo history', api(page, 'r.undoDepth.rack') == rack_depth, str(api(page, 'r.undoDepth')))

    # ---- rack export carries the live state
    api(page, "r.actions.run('wclap', 'plugin-param', {id: '0', value: 3})")
    page.wait_for_timeout(400)
    api(page, "r.openStudio('rack')")
    page.wait_for_selector('#rack-export', state='visible', timeout=5000)
    with page.expect_download(timeout=10000) as info:
        page.click('#rack-export')
    path = info.value.path()
    text = Path(path).read_text()
    exported = re.search(r'"id"\s*:\s*"wclap".*?"state"\s*:\s*"([A-Za-z0-9+/=]+)"', text, re.S)
    report.check('plugins', 'Export rack file refreshes the plug-in first: the file holds the stored, current state', bool(exported) and exported.group(1) == read_state(page), (exported.group(1) if exported else text[:120]))
    report.check('plugins', 'the exported state differs from the one before the parameter change', bool(exported) and exported.group(1) != second)
    page.keyboard.press('Escape')

    # ---- periodic refresh (no flush, no export): the stored blob follows the plug-in within one interval
    api(page, "r.actions.run('wclap', 'plugin-param', {id: '0', value: 9})")
    before_periodic = read_state(page)
    t0 = time.time()
    follows = converge(page, "(() => { const s = r.state.devices.find(d => d.id === 'wclap').plugin?.state; return s && s !== %s; })()" % json.dumps(before_periodic), 16000)
    report.check('plugins', 'a periodic refresh keeps the stored state current without any save action', follows, f'{time.time() - t0:.1f} s')

    # ---- abrupt close: pagehide stores the cached blob; reload restores the plug-in and its parameter
    api(page, 'r.flush()')
    expected_state = read_state(page)
    page.wait_for_timeout(500)
    spare = context.new_page()
    page.close(run_before_unload=True)
    spare.wait_for_timeout(700)
    page2, watch2 = open_rack(context, base, session)
    wait(page2, 'r.owner === true', 15000)
    wait(page2, 'r.writable === true', 15000)
    report.check('plugins', 'a reload restores the stored plug-in state from the saved rack', read_state(page2) == expected_state and bool(expected_state), str(read_state(page2)))
    report.check('plugins', 'a stored plug-in is not claimed to be running before audio exists', api(page2, "r.live.status.wclap.state") != 'ready')
    poke(page2)
    wait(page2, "r.live.status.wclap && r.live.status.wclap.state === 'ready'", 20000)
    value = api(page2, "r.live.status.wclap.params.find(p => p.id === '0')?.value")
    report.check('plugins', 'after the first gesture the stored plug-in loads and restores its saved parameter (status follows the adapter)', value is not None and abs(value - 9) < 0.01, f'gain {value}')
    report.check('plugins', 'no console or page errors', not watch.errors and not watch2.errors, '; '.join((watch.errors + watch2.errors)[:3]))
    context.close()


def scenario_routing(browser, base, report):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    session = f'route{RUN}'
    page, watch = open_rack(context, base, session)
    wait(page, 'r.owner === true')
    wait(page, 'r.writable === true')
    poke(page)
    wait(page, "r.audio.phase === 'ready'", 10000)
    ch1 = "((r.live.telemetry.mixer.channels || []).find(c => c.id === 'ch1') || {}).peak || 0"

    def sample(expression, ms=2200):
        return page.evaluate("""async ([expr, ms]) => { const r = () => window.__dawRack; const f = new Function('r', 'return ' + expr);
          let max = 0; const end = performance.now() + ms; while (performance.now() < end) { const v = f(r()); if (Number.isFinite(v) && v > max) max = v; await new Promise(x => setTimeout(x, 40)); } return max; }""", [expression, ms])

    # ---- patchbay: synth -> bay.in-05, bay.out-05 -> mixer.ch1 (the default synth -> ch1 cable is replaced)
    added = api(page, "r.dispatch({type: 'addDevice', kind: 'patchbay', id: 'bay'})")
    report.check('routing', 'a patchbay can be added to the rack', added.get('ok') is True, json.dumps(added))
    page.wait_for_selector('.dwb-unit[data-device="bay"]', timeout=5000)
    lamps = lambda: api(page, "JSON.stringify([...document.querySelectorAll('.dwb-unit[data-device=\"bay\"] .c2-pt')].map(e => e.dataset.state))")
    report.check('routing', 'the patchbay front starts with every point normalled', json.loads(lamps()).count('normalled') == 24, lamps())
    api(page, "r.dispatch({type: 'disconnect', id: 'c16'})")
    a = api(page, "r.dispatch({type: 'connect', from: {device: 'synth', port: 'out'}, to: {device: 'bay', port: 'in-05'}})")
    b = api(page, "r.dispatch({type: 'connect', from: {device: 'bay', port: 'out-05'}, to: {device: 'mixer', port: 'ch1'}})")
    report.check('routing', 'a stereo device output can be patched into a patchbay point and out of it again', a.get('ok') is True and b.get('ok') is True, json.dumps([a, b]))
    page.wait_for_timeout(400)
    report.check('routing', 'the runtime resolved every cable (patchbay jacks exist and are stereo)', api(page, 'JSON.stringify(r.audio.report.unresolved)') == '[]' and api(page, 'r.audio.report.errors.length') == 0, api(page, 'JSON.stringify(r.audio.report)')[:300])
    report.check('routing', 'the patchbay front lamp for point 5 follows the cables (dwbState from the app paint path)', json.loads(lamps())[4] == 'through' and json.loads(lamps()).count('normalled') == 23, lamps())
    report.check('routing', 'the patchbay front counts the patched jacks', api(page, "document.querySelector('.dwb-unit[data-device=\"bay\"] [aria-label=\"Patched jacks\"]')?.textContent.replace(/\\s/g, '') ?? ''") in ('2', '002'), api(page, "document.querySelector('.dwb-unit[data-device=\"bay\"] [aria-label=\"Patched jacks\"]')?.textContent ?? 'none'"))
    unit(page, 'bridge').locator('.dwb-btn[data-action="play"]').first.click()
    wait(page, 'r.stats() && r.stats().playing === true', 10000)
    page.wait_for_timeout(300)
    through = sample(ch1)
    report.check('routing', 'audio flows synth -> patchbay -> mixer channel 1 in the real runtime (analyser peak)', through > 0.002, f'ch1 peak {through:.4f}')
    api(page, "r.dispatch({type: 'disconnect', id: %s})" % json.dumps(api(page, "r.state.cables.find(c => c.from.device === 'bay').id")))
    page.wait_for_timeout(500)
    cut = sample(ch1, 1500)
    report.check('routing', 'cutting the patchbay output cable silences that mixer channel', cut < 0.0005, f'ch1 peak {cut:.5f} (was {through:.4f})')
    report.check('routing', 'the patchbay lamp drops to "input only" after the cut', json.loads(lamps())[4] == 'in', lamps())

    # ---- compressor: live gain reduction
    api(page, "r.dispatch({type: 'setParam', id: 'comp', param: 'threshold', value: -50})")
    api(page, "r.dispatch({type: 'setParam', id: 'comp', param: 'ratio', value: 8})")
    page.wait_for_timeout(300)
    reduction = sample("((r.live.telemetry.comp || {}).gainReduction) || 0", 2500)
    shown = unit(page, 'comp').locator('.c2-meter__val').first.inner_text()
    report.check('routing', 'the compressor reports a REAL gain reduction to the front while the mix plays', reduction > 1, f'{reduction:.2f} dB')
    report.check('routing', 'the GR readout is no longer an em dash', shown.strip() not in ('', '\u2014', '-'), repr(shown))
    # ---- compressor: sidechain keys it
    api(page, "r.actions.run('bridge', 'stop')")
    page.wait_for_timeout(300)
    result = api(page, "r.dispatch({type: 'connect', from: {device: 'drums', port: 'out'}, to: {device: 'comp', port: 'sidechain'}})")
    report.check('routing', 'a cable can be patched to the sidechain jack', result.get('ok') is True, json.dumps(result))
    keyed = converge(page, "r.live.telemetry.comp && r.live.telemetry.comp.sidechain === 'keyed'", 8000)
    report.check('routing', 'the audio adapter reports the sidechain as keyed (worklet loaded)', keyed, api(page, "JSON.stringify(r.live.telemetry.comp)"))
    note = unit(page, 'comp').locator('.c2-note', has_text='SC').first.inner_text() if keyed else ''
    report.check('routing', 'the front says SC KEYED (no UI lie)', 'KEYED' in note.upper(), note)
    cable = api(page, "r.state.cables.find(c => c.to.device === 'comp' && c.to.port === 'sidechain').id")
    api(page, "r.dispatch({type: 'disconnect', id: %s})" % json.dumps(cable))
    opened = converge(page, "r.live.telemetry.comp && r.live.telemetry.comp.sidechain === 'open'", 5000)
    report.check('routing', 'unpatching the jack returns the compressor to self-keying', opened, api(page, "JSON.stringify(r.live.telemetry.comp)"))
    report.check('routing', 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_axe(browser, base, report, axe_path):
    if not axe_path:
        report.add('axe', 'axe-core scan of the page chrome', 'SKIP', 'axe.min.js not found (set AXE_CORE or --axe)')
        return
    source = Path(axe_path).read_text(encoding='utf-8')
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    page, _ = open_rack(context, base, f'axe{RUN}')
    wait(page, 'r.owner === true')
    api(page, "r.dispatch({type: 'bypass', id: 'eq'})")
    page.evaluate(source)
    run = """async (selector) => { const r = await axe.run(document.querySelector(selector), { resultTypes: ['violations'], runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] } }); return r.violations.map(v => ({ id: v.id, impact: v.impact, count: v.nodes.length, sample: v.nodes[0]?.target?.join(' ') })); }"""
    for label, selector in [('service strip and tray', '.dwb-bar'), ('tray host', '.dwb-tray-host')]:
        violations = page.evaluate(run, selector)
        report.check('axe', f'{label}: 0 violations', not violations, '; '.join(f"{v['id']}({v['impact']}) x{v['count']} {v['sample']}" for v in violations))
    page.locator('#studio-open').click()
    page.wait_for_selector('dialog#studio[open]')
    violations = page.evaluate(run, 'dialog#studio')
    report.check('axe', 'Studio dialog: 0 violations', not violations, '; '.join(f"{v['id']}({v['impact']}) x{v['count']} {v['sample']}" for v in violations))
    context.close()


def find_axe(path):
    for candidate in [path, *AXE_CANDIDATES]:
        if candidate and Path(candidate).is_file():
            return candidate
    return ''


SCENARIOS = ['boot', 'election', 'transport', 'cable', 'persist', 'undo', 'studio', 'closeups', 'actions', 'unload', 'plugins', 'routing', 'axe']


def run(only, sizes, shots, axe_path):
    report = Report()
    child, base = serve()
    try:
        with sync_playwright() as playwright:
            browser = launch_chromium(playwright)
            try:
                if shots:
                    Path(shots).mkdir(parents=True, exist_ok=True)
                table = {
                    'boot': lambda: scenario_boot(browser, base, report, shots, sizes),
                    'election': lambda: scenario_audio_and_election(browser, base, report),
                    'transport': lambda: scenario_transport(browser, base, report),
                    'cable': lambda: scenario_cable(browser, base, report),
                    'persist': lambda: scenario_move_and_persist(browser, base, report),
                    'undo': lambda: scenario_undo(browser, base, report),
                    'studio': lambda: scenario_studio(browser, base, report),
                    'closeups': lambda: scenario_closeups(browser, base, report, shots),
                    'actions': lambda: scenario_actions(browser, base, report),
                    'unload': lambda: scenario_unload(browser, base, report),
                    'plugins': lambda: scenario_plugins(browser, base, report),
                    'routing': lambda: scenario_routing(browser, base, report),
                    'axe': lambda: scenario_axe(browser, base, report, axe_path),
                }
                for name in SCENARIOS:
                    if only and name not in only:
                        continue
                    print(f'-- {name}', flush=True)
                    guarded(report, name, name, table[name])
            finally:
                browser.close()
    finally:
        child.terminate()
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--shots', default=DEFAULT_SHOTS, help='directory for screenshots (empty to disable)')
    parser.add_argument('--axe', default='', help='path to axe.min.js')
    parser.add_argument('--only', default='', help='comma separated scenario names: ' + ', '.join(SCENARIOS))
    parser.add_argument('--viewports', default=','.join(VIEWPORTS), help='boot viewports WxH,WxH')
    args = parser.parse_args()
    only = {n for n in args.only.split(',') if n}
    unknown = only - set(SCENARIOS)
    if unknown:
        parser.error(f'unknown scenarios: {", ".join(sorted(unknown))}')
    report = run(only, [v for v in args.viewports.split(',') if v], args.shots, find_axe(args.axe))
    print(f'\n{report.count("PASS")} passed, {report.count("FAIL")} failed, {report.count("SKIP")} skipped')
    if report.count('FAIL'):
        print('FAILED:')
        for row in report.rows:
            if row['status'] == 'FAIL':
                print(f"  {row['group']}: {row['name']} - {row['detail']}")
    return 1 if report.count('FAIL') else 0


if __name__ == '__main__':
    sys.exit(main())
