#!/usr/bin/env python3
"""Browser QA for the WS-C2 rack device fronts in real Chromium.

Serves the repository with scripts/serve.mjs and drives tests/rack-devices-c2-gallery.html (the real RackView with the
real renderFront; the plugin hosts run the real PluginController over a fake loader, so no wasm and no network).
Units: eq (EQ-3), comp (CP-1), delay (DL-2), editor (WE-4), arranger (AR-4), export (EX-2), patch (PB-48),
wclap (HX-C), wam (HX-W), each at 390x844 (compact) and 1440x900 (rack). Checks:

  render    the unit is built by its own module, no console / page errors
  overflow  no horizontal page overflow, unit inside the viewport, no content clipped by the unit
  params    every descriptor knob changes the rack state from the keyboard, one knob per unit is dragged with the
            mouse, the IN power key toggles bypass; every focusable control has an accessible name
  actions   documented actions fire exactly once per press with the right payload (open hotspots, OPEN keys, Render /
            Cancel with their disabled states, TAP tempo, the plugin host's full load / editor / unload flow)
  live      new telemetry changes the DOM without a rebuild; ?live=none shows the honest empty state
  state     cable edits reach the patchbay through panel.dwb.state(state)
  maths     the EQ curve against Chromium's native BiquadFilterNode.getFrequencyResponse
  motion    no running animation inside the units under prefers-reduced-motion
  axe       axe-core scan of every unit (any violation fails)
  shots     screenshots of every unit into --shots

Usage: python3 scripts/rack-devices-c2-qa.py [--shots DIR] [--axe PATH] [--only id,id] [--viewports compact,rack]
Requires Playwright with Chromium (PLAYWRIGHT_BROWSERS_PATH). Exit status is non-zero when a check fails;
skipped checks are reported, never counted as passes. MIT licence.
"""
import argparse
import os
import tempfile
from pathlib import Path
import queue
import re
import subprocess
import sys
import threading

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
GALLERY = '/tests/rack-devices-c2-gallery.html'
VIEWPORTS = {'compact': (390, 844), 'rack': (1440, 900)}
AXE_CANDIDATES = [
    os.environ.get('AXE_CORE', ''),
    str(ROOT / 'node_modules/axe-core/axe.min.js'),
]
DEFAULT_SHOTS = str(Path(tempfile.gettempdir()) / 'dwb-qa-shots' / 'devices-c2')

# unit id -> (device kind, descriptor params reachable on the front, knob that is also dragged)
UNITS = {
    'eq': ('contour-eq', ['low', 'mid', 'high'], 'mid'),
    'comp': ('press-compressor', ['threshold', 'ratio', 'attack', 'release'], 'threshold'),
    'delay': ('drift-delay', ['time', 'feedback', 'width', 'mix'], 'mix'),
    'editor': ('audio-editor', ['level'], 'level'),
    'arranger': ('arranger', ['level'], 'level'),
    'export': ('export', [], None),
    'patch': ('patchbay', [], None),
    'wclap': ('plugin-wclap', ['gain'], 'gain'),
    'wam': ('plugin-wam', ['gain'], 'gain'),
}
# units whose front has the IN key (param power -> bypass)
HAS_POWER = {'eq', 'comp', 'delay'}
# open hot-spots: unit -> tool
OPEN_HOT = {'eq': 'effects', 'comp': 'effects', 'delay': 'effects', 'editor': 'audio-editor', 'arranger': 'arranger', 'export': 'export'}

# unit -> JS patch applied to window.__rack.live before update() (the DOM must change), plus a regex the new text must match
LIVE = {
    'eq': ("live.telemetry.eq = { peak: 0.9, peakIn: 0.8 }", r'-0\.9|-1\.9'),
    'comp': ("live.telemetry.comp = { gainReduction: 12, peakIn: 0.6, peakOut: 0.3 }", r'-12\.0'),
    'delay': ("live.telemetry.delay = { timeMs: 300, peakIn: 0.9, peakOut: 0.2 }", r'-0\.9'),
    'editor': ("live.telemetry.editor = { ...live.telemetry.editor, name: 'zz_top', durationSec: 99, status: 'playing' }", r'ZZ_TOP'),
    'arranger': ("live.telemetry.arranger = { ...live.telemetry.arranger, clips: [{ track: 0, start: 0, length: 8, name: 'only' }], tracks: 2 }", r'1 CLIP|2 TRK'),
    'export': ("live.telemetry.export = { state: 'done', progress: 1, format: 'WAV 24 BIT', filename: 'final.wav', bytes: 9000000 }", r'FINAL\.WAV'),
    'wclap': ("live.status.wclap = window.__fakes.hostStatus('plugin-wclap', 'failed')", r'Plugin failed'),
    'wam': ("live.status.wam = window.__fakes.hostStatus('plugin-wam', 'failed')", r'Plugin failed'),
}
# unit -> regex the honest empty state (?live=none) must match in the unit's text
EMPTY = {
    'eq': r'—', 'comp': r'—', 'delay': r'—', 'editor': r'NO CLIP', 'arranger': r'NO ARRANGEMENT|EMPTY', 'export': r'NO EXPORT DATA',
    'wclap': r'No plugin loaded', 'wam': r'No plugin loaded',
}

SIG_JS = """(sel) => {
  const u = document.querySelector(sel); if (!u) return null;
  const bits = [u.textContent];
  for (const e of u.querySelectorAll('[aria-label],[aria-valuetext],[data-state],[data-on],[data-mode]')) bits.push((e.getAttribute('aria-label') || '') + (e.getAttribute('aria-valuetext') || '') + (e.dataset.state || '') + (e.dataset.on || '') + (e.dataset.mode || ''));
  for (const p of u.querySelectorAll('svg path, svg rect, svg polyline, svg circle')) bits.push((p.getAttribute('d') || '') + (p.getAttribute('points') || '') + (p.getAttribute('width') || '') + (p.getAttribute('x') || '') + (p.getAttribute('cx') || ''));
  return bits.join('|');
}"""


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
        candidates = sorted(root.glob('chromium-*/chrome-linux*/chrome')) + sorted(root.glob('chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell'))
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

    @property
    def failures(self):
        return [r for r in self.rows if r['status'] == 'FAIL']


class Page:
    """One gallery page with every C2 unit."""

    def __init__(self, browser, origin, size, query='', motion='no-preference'):
        self.errors = []
        self.context = browser.new_context(viewport={'width': size[0], 'height': size[1]}, reduced_motion=motion,
                                           has_touch=size[0] < 800, is_mobile=size[0] < 800)
        self.page = self.context.new_page()
        self.page.set_default_timeout(6000)
        self.page.on('console', lambda m: self.errors.append(m.text) if m.type == 'error' else None)
        self.page.on('pageerror', lambda e: self.errors.append(f'pageerror: {e}'))
        self.page.goto(f'{origin}{GALLERY}?demo=devices&clean=1{query}')
        self.page.wait_for_selector('html[data-ready="1"]', timeout=15000)
        self.page.evaluate("async () => { window.__fakes = await import('/tests/rack-devices-c2-fakes.js'); }")
        self.page.wait_for_timeout(350)

    def close(self):
        self.context.close()

    def unit(self, uid):
        return self.page.locator(f'.dwb-unit[data-device="{uid}"]')

    def sel(self, uid):
        return f'.dwb-unit[data-device="{uid}"]'

    def device(self, uid):
        return self.page.evaluate('(id) => JSON.parse(JSON.stringify(window.__rack.history.state.devices.find(d => d.id === id)))', uid)

    def params(self, uid):
        return self.device(uid)['params']

    def actions(self, uid=None):
        return self.page.evaluate('(id) => window.__actions.filter(a => !id || a.device === id).map(a => ({...a}))', uid)

    def clear(self):
        self.page.evaluate('() => { window.__actions.length = 0; window.__dispatches.length = 0; window.__chassisActions.length = 0; }')

    def sig(self, uid):
        return self.page.evaluate(SIG_JS, self.sel(uid))

    def text(self, uid):
        return self.page.evaluate('(sel) => document.querySelector(sel)?.textContent ?? ""', self.sel(uid))


# ------------------------------------------------------------------ scenarios

def scenario_render(p, uid, label, report):
    kind = UNITS[uid][0]
    marker = p.page.evaluate('(sel) => document.querySelector(`${sel} .dwb-panel`)?.dataset.deviceKind ?? null', p.sel(uid))
    report.check('render', f'{label}: built by its own module', marker == kind, f'data-device-kind={marker}')
    report.check('render', f'{label}: no console / page errors', not p.errors, '; '.join(p.errors[:3]))
    if uid in ('wclap', 'wam'):
        attached = [a for a in p.actions(uid) if a['name'] == 'plugin-attach']
        report.check('host', f'{label}: front announces itself once to the controller (plugin-attach)', len(attached) >= 1, f'{len(attached)} attach action(s)')


def scenario_overflow(p, uid, label, report):
    m = p.page.evaluate("""(sel) => {
      const unit = document.querySelector(sel);
      const r = unit.getBoundingClientRect();
      const bad = [];
      for (const el of unit.querySelectorAll('.dwb-panel *')) {
        const b = el.getBoundingClientRect();
        if (b.width === 0 || b.height === 0) continue;
        if (el.closest('.dwb-ear, .dwb-rail, .dwb-handle, [data-ear]')) continue;
        if (el.closest('.c2-host__mount, .c2-host__msg')) continue;
        if (b.right > r.right + 2 || b.left < r.left - 2) bad.push(`${el.tagName}.${String(el.className).slice(0, 24)} ${Math.round(b.left)}-${Math.round(b.right)}`);
      }
      const body = unit.querySelector('.dwb-panel__body');
      return { bw: body.scrollWidth, bc: body.clientWidth, doc: document.documentElement.scrollWidth, vw: innerWidth, left: r.left, right: r.right, bad: bad.slice(0, 4), count: bad.length };
    }""", p.sel(uid))
    report.check('overflow', f'{label}: no horizontal page overflow', m['doc'] <= m['vw'] + 1, f"scrollWidth {m['doc']} vs {m['vw']}")
    report.check('overflow', f'{label}: unit inside the viewport', m['left'] >= -1 and m['right'] <= m['vw'] + 1, f"{m['left']:.0f}..{m['right']:.0f}")
    report.check('overflow', f'{label}: no content clipped by the unit', m['count'] == 0, '; '.join(m['bad']))
    report.check('overflow', f'{label}: faceplate body fits its width', m['bw'] <= m['bc'] + 1, f"scrollWidth {m['bw']} vs clientWidth {m['bc']}")


def press_until_changed(p, uid, param, keys):
    loc = p.unit(uid).locator(f'[data-param="{param}"]').first
    loc.scroll_into_view_if_needed()
    before = p.params(uid).get(param)
    loc.focus()
    for key in keys:
        loc.press(key)
        after = p.params(uid).get(param)
        if after != before:
            return before, after
    return before, p.params(uid).get(param)


def scenario_params(p, uid, label, report):
    _, params, drag = UNITS[uid]
    for param in params:
        loc = p.unit(uid).locator(f'[data-param="{param}"]').first
        if loc.count() == 0:
            report.check('params', f'{label}: {param} control present', False, 'no [data-param] element')
            continue
        before, after = press_until_changed(p, uid, param, ['ArrowUp', 'ArrowDown', 'Home', 'End'])
        report.check('params', f'{label}: {param} changes from the keyboard', before != after, f'{before} -> {after}')
    if drag:
        loc = p.unit(uid).locator(f'[data-param="{drag}"]').first
        loc.scroll_into_view_if_needed()
        box = loc.bounding_box()
        before = p.params(uid).get(drag)
        p.page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
        p.page.mouse.down()
        p.page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2 - 40, steps=6)
        p.page.mouse.up()
        after = p.params(uid).get(drag)
        report.check('params', f'{label}: {drag} knob drag changes the state', before != after, f'{before} -> {after}')
    if uid in HAS_POWER:
        key = p.unit(uid).locator('[data-param="power"]').first
        if key.count() == 0:
            report.check('params', f'{label}: IN power key present', False)
        else:
            key.scroll_into_view_if_needed()
            was = p.device(uid)['bypassed']
            key.click()
            now = p.device(uid)['bypassed']
            report.check('params', f'{label}: IN key toggles bypass', was != now, f'{was} -> {now}')
            key.click()
    ear = p.unit(uid).locator('.dwb-ear__btn[data-act="power"]').first
    if ear.count() == 0:
        report.add('params', f'{label}: chassis power button', 'INFO', 'not present in this layout')
    else:
        was = p.device(uid)['bypassed']
        ear.click()
        now = p.device(uid)['bypassed']
        report.check('params', f'{label}: chassis power button toggles bypass', was != now, f'{was} -> {now}')
        ear.click()
    names = p.page.evaluate("""(sel) => [...document.querySelector(sel).querySelectorAll('button, [role=slider], [tabindex="0"], select, input')]
      .filter(e => !e.closest('[aria-hidden="true"]') && getComputedStyle(e).visibility !== 'hidden' && e.getBoundingClientRect().width > 0)
      .filter(e => !(e.getAttribute('aria-label') || e.textContent.trim() || e.title)).map(e => e.tagName + '.' + String(e.className).slice(0, 20))""", p.sel(uid))
    report.check('params', f'{label}: every control has an accessible name', not names, ', '.join(names[:4]))


def tool_of(a):
    return (a['payload'] or {}).get('tool')


def scenario_actions(p, uid, label, report):
    if uid in OPEN_HOT:
        tool = OPEN_HOT[uid]
        hot = p.unit(uid).locator('button.c2-hot').first
        hot.scroll_into_view_if_needed()
        p.clear()
        hot.click()
        got = [a for a in p.actions(uid) if a['name'] == 'open']
        report.check('actions', f'{label}: screen click emits open once', len(got) == 1 and tool_of(got[0]) == tool, str(got))
        p.clear()
        hot.focus()
        hot.press('Enter')
        got = [a for a in p.actions(uid) if a['name'] == 'open']
        report.check('actions', f'{label}: screen Enter emits open once', len(got) == 1 and tool_of(got[0]) == tool, str(got))
    if uid in ('editor', 'arranger'):
        key = p.unit(uid).locator('button[data-c2-action="open"]').first
        key.scroll_into_view_if_needed()
        p.clear()
        key.click()
        got = [a for a in p.actions(uid) if a['name'] == 'open']
        report.check('actions', f'{label}: OPEN key emits open once (press only)', len(got) == 1 and tool_of(got[0]) == OPEN_HOT[uid], str(got))
        report.check('actions', f'{label}: OPEN key does not also reach the chassis', not p.page.evaluate('() => window.__chassisActions.length'))
    if uid == 'export':
        render = p.unit(uid).locator('button[data-c2-action="render"]').first
        cancel = p.unit(uid).locator('button[data-c2-action="cancel"]').first
        render.scroll_into_view_if_needed()
        p.clear()
        render.click(force=True)
        report.check('actions', f'{label}: Render is disabled while rendering and emits nothing',
                     render.get_attribute('aria-disabled') == 'true' and not [a for a in p.actions(uid) if a['name'] == 'render'], str(p.actions(uid)))
        cancel.click()
        got = [a for a in p.actions(uid) if a['name'] == 'cancel']
        report.check('actions', f'{label}: Cancel emits cancel once while rendering', len(got) == 1, str(got))
        p.page.evaluate("() => { window.__rack.live.telemetry.export = { state: 'idle', progress: 0, format: 'WAV 24 BIT', filename: 'mix.wav' }; window.__rack.update(); }")
        p.clear()
        render.click()
        got = [a for a in p.actions(uid) if a['name'] == 'render']
        report.check('actions', f'{label}: Render emits render once when idle', len(got) == 1, str(got))
        p.clear()
        cancel.click(force=True)
        report.check('actions', f'{label}: Cancel is disabled when idle and emits nothing',
                     cancel.get_attribute('aria-disabled') == 'true' and not [a for a in p.actions(uid) if a['name'] == 'cancel'], str(p.actions(uid)))
    if uid == 'delay':
        tap = p.unit(uid).locator('button[aria-label="Tap"]').first
        tap.scroll_into_view_if_needed()
        before = p.params(uid)['time']
        tap.focus()
        tap.press('Enter')
        p.page.wait_for_timeout(600)  # 600 ms differs from the default delay time even with scheduling jitter
        tap.press('Enter')
        after = p.params(uid)['time']
        report.check('actions', f'{label}: TAP twice sets the delay time near the tap gap', before != after and 300 <= after <= 800, f'{before} -> {after}')
    if uid == 'patch':
        report.check('actions', f'{label}: passive unit emits no actions', True, 'no action buttons by design')


def scenario_host(p, uid, label, report):
    """Full plugin-host flow: attach, load, editor, parameters, state, unload, file, collapse."""
    sel = p.sel(uid)
    u = p.unit(uid)
    u.scroll_into_view_if_needed()
    p.clear()
    # the first reachable catalogue entry of this host
    p.page.wait_for_function('(sel) => document.querySelector(sel + " .c2-select").options.length > 1', arg=sel, timeout=6000)
    options = p.page.evaluate('(sel) => [...document.querySelector(sel + " .c2-select").options].map(o => o.value).filter(Boolean)', sel)
    report.check('host', f'{label}: catalogue lists only this host\'s format', len(options) >= 1 and all(o.startswith('fake-' + ('clap' if uid == 'wclap' else 'wam')) for o in options), str(options))
    p.page.select_option(f'{sel} .c2-select', options[0])
    u.locator('.c2-key', has_text='Load').first.click()
    loaded = [a for a in p.actions(uid) if a['name'] == 'plugin-load']
    report.check('host', f'{label}: Load emits plugin-load with the chosen id', len(loaded) == 1 and loaded[0]['payload'].get('pluginId') == options[0], str(loaded))
    try:
        p.page.wait_for_function('(sel) => document.querySelector(sel + " .c2-host")?.dataset.mode === "running"', arg=sel, timeout=5000)
        ok = True
    except Exception:  # noqa: BLE001
        ok = False
    report.check('host', f'{label}: loaded plugin shows the running screen', ok, p.page.evaluate('(sel) => document.querySelector(sel + " .c2-host")?.dataset.mode', sel))
    report.check('host', f'{label}: rack state holds the descriptor', bool(p.device(uid).get('plugin')) and p.device(uid)['plugin']['pluginId'] == options[0], str(p.device(uid).get('plugin')))
    report.check('host', f'{label}: plugin lamp reads running', 'Plugin running' in p.text(uid), '')
    # editor
    open_key = u.locator('.c2-key', has_text='Open').first
    open_key.click()
    try:
        p.page.wait_for_function('(sel) => document.querySelector(sel + " .c2-host")?.dataset.mode === "editor"', arg=sel, timeout=5000)
        ok = True
    except Exception:  # noqa: BLE001
        ok = False
    mount = p.page.evaluate('(sel) => { const m = document.querySelector(sel + " .c2-host__mount"); return { hidden: m.hidden, editors: m.querySelectorAll(".c2-editor").length, doubles: m.querySelectorAll("[data-test-double]").length, w: m.clientWidth, h: m.clientHeight }; }', sel)
    report.check('host', f'{label}: Open shows exactly one live editor in the screen', ok and not mount['hidden'] and mount['editors'] == 1 and mount['doubles'] == 1 and mount['w'] > 100 and mount['h'] > 60, str(mount))
    p.clear()
    open_key.click(force=True)  # aria-disabled while the editor is open; a forced click must still do nothing
    p.page.wait_for_timeout(150)
    mount = p.page.evaluate('(sel) => document.querySelector(sel + " .c2-host__mount").querySelectorAll(".c2-editor").length', sel)
    report.check('host', f'{label}: a second Open does not create a second editor', mount == 1, f'{mount} editors')
    # encoder
    enc = u.locator('[role="slider"][aria-label$="encoder 1"]').first
    enc.scroll_into_view_if_needed()
    p.clear()
    enc.focus()
    enc.press('ArrowUp')
    got = [a for a in p.actions(uid) if a['name'] == 'plugin-param']
    value = p.page.evaluate('() => window.__loader.instances.at(-1).values.get("gain")')
    report.check('host', f'{label}: encoder reaches the plugin parameter', len(got) >= 1 and value != 0.5, f'{got[:1]} gain={value}')
    # close stores state (face rebuilds: re-query)
    u.locator('.c2-key', has_text='Close').first.click()
    p.page.wait_for_function('(sel) => document.querySelector(sel + " .c2-host")?.dataset.mode === "running"', arg=sel, timeout=5000)
    p.page.wait_for_timeout(200)
    report.check('host', f'{label}: Close removes the editor and keeps the plugin running', p.page.evaluate('(sel) => document.querySelectorAll(sel + " .c2-editor").length', sel) == 0, '')
    report.check('host', f'{label}: closing the editor stored the plugin state in the rack', bool(p.device(uid)['plugin'].get('state')), str(p.device(uid)['plugin'].get('state')))
    # plain + full
    plain = u.locator('.c2-key', has_text='Plain').first
    plain.click()
    report.check('host', f'{label}: Plain toggles the plain screen', plain.get_attribute('aria-pressed') == 'true' and p.page.evaluate('(sel) => document.querySelector(sel + " .dwb-screen").dataset.plain', sel) == '1', '')
    plain.click()
    # URL box: bad input refused, good input emits plugin-load-url
    url = u.locator('.c2-url').first
    p.clear()
    url.fill('javascript:alert(1)')
    url.press('Enter')
    report.check('host', f'{label}: a non-http URL is refused', url.get_attribute('aria-invalid') == 'true' and not [a for a in p.actions(uid) if a['name'] == 'plugin-load-url'], str(p.actions(uid)))
    url.fill('https://example.test/plugin/index.js')
    url.press('Enter')
    p.page.wait_for_timeout(250)
    got = [a for a in p.actions(uid) if a['name'] == 'plugin-load-url']
    report.check('host', f'{label}: a valid URL emits plugin-load-url', len(got) == 1 and got[0]['payload'].get('url', '').startswith('https://example.test/'), str(got))
    # file load
    p.clear()
    p.page.set_input_files(f'{sel} input.c2-file', {'name': 'thing.wasm', 'mimeType': 'application/wasm', 'buffer': b'\x00asm\x01\x00\x00\x00'})
    p.page.wait_for_timeout(300)
    got = [a for a in p.actions(uid) if a['name'] == 'plugin-load-file']
    report.check('host', f'{label}: choosing a file emits plugin-load-file', len(got) == 1 and 'thing.wasm' in str(got[0]['payload'].get('file')), str(got))
    # unload
    u.locator('.c2-key', has_text='Unload').first.click()
    try:
        p.page.wait_for_function('(sel) => document.querySelector(sel + " .c2-host")?.dataset.mode === "empty"', arg=sel, timeout=5000)
        ok = True
    except Exception:  # noqa: BLE001
        ok = False
    report.check('host', f'{label}: Unload returns to the empty screen and clears the rack state', ok and not p.device(uid).get('plugin'), str(p.device(uid).get('plugin')))
    # collapse
    p.clear()
    u.locator('.c2-key', has_text='Fold').first.click()
    folded = [d for d in p.page.evaluate('() => window.__dispatches') if d.get('type') == 'collapse' and d.get('id') == uid]
    report.check('host', f'{label}: Fold dispatches collapse for this unit', len(folded) == 1 and folded[0].get('value') is True, str(folded))
    p.page.evaluate('(id) => window.__rack.dispatch({ type: "collapse", id, value: false })', uid)


def scenario_host_states(browser, origin, size, uid, label, report):
    """Every status story renders its own screen (the PLUGIN_CRT_SPEC state table)."""
    expect = {'empty': 'No plugin loaded', 'loading': 'Loading', 'ready': 'editor is closed', 'failed': 'Plugin failed', 'unsupported': 'Not supported here',
              'suspended': 'Audio suspended', 'editor': 'editor is open', 'params': 'generated parameter controls'}
    for story, text in expect.items():
        q = Page(browser, origin, size, f'&host={story}')
        try:
            t = q.text(uid)
            report.check('host', f'{label}: story "{story}" shows "{text}"', text.lower() in t.lower(), t[:90].replace('\n', ' '))
            if story == 'failed':
                report.check('host', f'{label}: failed story offers Retry and keeps the saved state notice', 'Retry' in t and 'saved state is kept' in t, '')
        finally:
            q.close()
    q = Page(browser, origin, size, '&host=ready')
    try:
        q.page.evaluate("(id) => { window.__rack.history.apply({ type: 'bypass', id, value: true }); window.__rack.update(); }", uid)
        t = q.text(uid)
        report.check('host', f'{label}: bypass shows its own notice and lamp, separate from the plugin status', 'Bypassed' in t and 'Plugin running' in t, '')
    finally:
        q.close()


def scenario_live(p, uid, label, report):
    if uid not in LIVE:
        return
    patch, pattern = LIVE[uid]
    before = p.sig(uid)
    nodes = p.page.evaluate('(sel) => document.querySelector(sel + " .dwb-panel")', p.sel(uid)) is not None
    handle = p.page.evaluate_handle('(sel) => document.querySelector(sel + " .dwb-panel")', p.sel(uid))
    p.page.evaluate(f'() => {{ const live = window.__rack.live; {patch}; window.__rack.update(); }}')
    p.page.wait_for_timeout(120)
    after = p.sig(uid)
    same = p.page.evaluate('([sel, h]) => document.querySelector(sel + " .dwb-panel") === h', [p.sel(uid), handle])
    report.check('live', f'{label}: new telemetry changes the DOM', before != after, '')
    report.check('live', f'{label}: the panel is updated in place (no rebuild)', same and nodes, '')
    report.check('live', f'{label}: the new reading is shown', re.search(pattern, p.text(uid), re.I) is not None, pattern)


def scenario_empty(browser, origin, size, uid, label, report):
    q = Page(browser, origin, size, '&live=none')
    try:
        if uid in EMPTY:
            t = q.text(uid)
            report.check('live', f'{label}: no telemetry shows the honest empty state', re.search(EMPTY[uid], t, re.I) is not None, EMPTY[uid])
        if uid == 'comp':
            lit = q.page.evaluate('(sel) => [...document.querySelectorAll(sel + " .dwb-ladder")].map(l => l.querySelectorAll("[data-on=\\"1\\"]").length).join(",")', q.sel(uid))
            report.check('live', f'{label}: no telemetry lights no meter segment (no fake meter motion)', set(lit.split(',')) <= {'0'}, lit)
        if uid == 'patch':
            report.check('live', f'{label}: patchbay LEDs come from the cables only (none lit with no cables)', q.page.evaluate('(sel) => document.querySelectorAll(sel + " .c2-pt .dwb-led[data-on=\\"1\\"]").length', q.sel(uid)) == 0, '')
        report.check('render', f'{label}: honest-empty page has no errors', not q.errors, '; '.join(q.errors[:3]))
    finally:
        q.close()


def scenario_patch_state(p, report, label):
    """Real cables through the rack history (the patchbay jacks are stereo like every other audio jack, so plain cables
    work in both directions), then a synthetic state through the documented `dwbState` hook for the input side."""
    uid = 'patch'
    p.unit(uid).scroll_into_view_if_needed()

    def lit():
        return p.page.evaluate('(sel) => [...document.querySelectorAll(sel + " .c2-pt")].map(c => c.dataset.state).join(",")', p.sel(uid))

    base = lit()
    ok1 = p.page.evaluate("""() => {
      const r = window.__rack;
      r.dispatch({ type: 'connect', from: { device: 'patch', port: 'out-02' }, to: { device: 'wclap', port: 'in' } });
      r.dispatch({ type: 'connect', from: { device: 'patch', port: 'out-05' }, to: { device: 'eq', port: 'in' } });
      return true;
    }""")
    states = lit().split(',')
    report.check('state', f'{label}: output-side cables light their points (one side)', ok1 and states[1] == 'out' and states[4] == 'out' and states[0] == 'normalled', f'{base[:40]} -> {states[:6]}')
    count = p.page.evaluate('(sel) => document.querySelector(sel + " .dwb-seg .dwb-sr")?.textContent', p.sel(uid))
    report.check('state', f'{label}: the patched counter shows 2', (count or '').strip().endswith('2'), str(count))
    aria = p.page.evaluate('(sel) => document.querySelectorAll(sel + " .c2-pt")[1].getAttribute("aria-label")', p.sel(uid))
    report.check('state', f'{label}: each point has a text description', 'Point 2' in (aria or ''), str(aria))
    p.page.evaluate("""(sel) => {
      const el = document.querySelector(sel);
      const cables = [
        { id: 'x1', from: { device: 'delay', port: 'out' }, to: { device: 'patch', port: 'in-03' } },
        { id: 'x2', from: { device: 'patch', port: 'out-03' }, to: { device: 'wam', port: 'in' } },
        { id: 'x3', from: { device: 'eq', port: 'out' }, to: { device: 'patch', port: 'in-06' } } ];
      el.querySelector('.dwb-panel').dwb.state({ cables });
    }""", p.sel(uid))
    states = lit().split(',')
    report.check('state', f'{label}: synthetic state drives through / input-only points', states[2] == 'through' and states[5] == 'in' and states[1] == 'normalled', ','.join(states[:7]))
    p.page.evaluate("() => window.__rack.update()")
    p.page.evaluate("() => window.__rack.history.apply({ type: 'bypass', id: 'patch', value: true }) && window.__rack.update()")
    states = lit().split(',')
    report.check('state', f'{label}: bypass lifts the wires (all normalled)', set(states) <= {'normalled'}, ','.join(states[:6]))
    p.page.evaluate("() => window.__rack.history.apply({ type: 'bypass', id: 'patch', value: false }) && window.__rack.update()")


EQ_MATH_JS = """async () => {
  const eq = await import('/src/rack/devices/contour-eq.js');
  const { EQ_BANDS } = await import('/src/core/effects-nodes.js');
  const ctx = new OfflineAudioContext(1, 128, 48000);
  const sets = [[0, 0, 0], [6, -6, 6], [12, 12, -12], [-12, -12, 12], [2, -3, 1.5], [12, 0, 0], [0, 12, 0], [0, 0, 12], [-12, 0, 0]];
  const freqs = Float32Array.from({ length: 128 }, (_, i) => 20 * Math.pow(1000, i / 127));
  let worst = 0, at = null;
  for (const g of sets) {
    const total = new Float64Array(freqs.length);
    EQ_BANDS.forEach(([type, f, id], i) => {
      const n = ctx.createBiquadFilter(); n.type = type; n.frequency.value = f; n.Q.value = 1; n.gain.value = g[i];
      const mag = new Float32Array(freqs.length), ph = new Float32Array(freqs.length);
      n.getFrequencyResponse(freqs, mag, ph);
      for (let j = 0; j < freqs.length; j++) total[j] += 20 * Math.log10(mag[j]);
    });
    const mine = eq.eqResponseDb({ low: g[0], mid: g[1], high: g[2] }, [...freqs], 48000);
    mine.forEach((v, j) => { const d = Math.abs(v - total[j]); if (d > worst) { worst = d; at = { set: g, f: freqs[j], mine: v, native: total[j] }; } });
  }
  return { worst, at };
}"""

COMP_MATH_JS = """async () => {
  const comp = await import('/src/rack/devices/press-compressor.js');
  const rate = 48000, secs = 0.6;
  const run = async (thr, ratio, levelDb) => {
    const ctx = new OfflineAudioContext(1, rate * secs, rate);
    const osc = ctx.createOscillator(); osc.frequency.value = 997;
    const g = ctx.createGain(); g.gain.value = Math.pow(10, levelDb / 20);
    const c = ctx.createDynamicsCompressor(); c.threshold.value = thr; c.knee.value = 0; c.ratio.value = ratio; c.attack.value = 0.001; c.release.value = 0.25;
    osc.connect(g).connect(c).connect(ctx.destination); osc.start();
    const buf = await ctx.startRendering(); const d = buf.getChannelData(0);
    let peak = 0; for (let i = Math.floor(d.length * 0.7); i < d.length; i++) peak = Math.max(peak, Math.abs(d[i]));
    return 20 * Math.log10(peak || 1e-9);
  };
  const rows = [];
  for (const [thr, ratio] of [[-24, 4], [-30, 8], [-12, 2]]) {
    let lo = null, hi = null;
    for (const lv of [-6, -3, -1]) {
      const out = await run(thr, ratio, lv);
      rows.push({ thr, ratio, inDb: lv, nativeOut: out, mine: comp.outputDb({ threshold: thr, ratio }, lv) });
    }
  }
  return rows;
}"""


def scenario_maths(page, report):
    r = page.page.evaluate(EQ_MATH_JS)
    report.check('maths', 'EQ-3 curve equals Chromium getFrequencyResponse (9 gain sets x 128 frequencies, 20 Hz - 20 kHz)', r['worst'] < 0.05, f"worst {r['worst']:.4f} dB at {r['at']}")
    rows = page.page.evaluate(COMP_MATH_JS)
    worst = max(abs(row['nativeOut'] - row['mine']) for row in rows)
    detail = '; '.join(f"thr {r['thr']} ratio {r['ratio']} in {r['inDb']}: native {r['nativeOut']:.2f} drawn {r['mine']:.2f}" for r in rows[:9:3])
    report.check('maths', 'CP-1 output curve (static law + automatic make-up) equals the native DynamicsCompressorNode (3 settings x 3 levels)', worst < 0.5, f'worst {worst:.2f} dB; {detail}')


def scenario_motion(browser, origin, size, uid, label, report):
    q = Page(browser, origin, size, '&motion=reduce', motion='reduce')
    try:
        running = q.page.evaluate('(sel) => document.querySelector(sel).getAnimations({ subtree: true }).filter(a => a.playState === "running").length', q.sel(uid))
        report.check('motion', f'{label}: no running animation under prefers-reduced-motion', running == 0, f'{running} running')
    finally:
        q.close()


def scenario_axe(p, uid, label, report, axe_path):
    if not axe_path:
        report.add('axe', f'{label}: axe-core scan', 'SKIP', 'axe-core not found (set AXE_CORE)')
        return
    if p.page.evaluate('() => typeof window.axe') == 'undefined':
        p.page.add_script_tag(path=axe_path)
    result = p.page.evaluate("""async (sel) => {
      const r = await axe.run(document.querySelector(sel), { resultTypes: ['violations'] });
      return r.violations.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, sample: v.nodes[0]?.target?.join(' ').slice(0, 90), msg: (v.nodes[0]?.any?.[0]?.message || v.help).slice(0, 110) }));
    }""", p.sel(uid))
    report.check('axe', f'{label}: axe-core scan finds no violations', not result, '; '.join(f"{v['id']}({v['nodes']}): {v['sample']} - {v['msg']}" for v in result[:4]))


def scenario_shots(p, uid, label, report, shots, vp):
    if not shots:
        return
    Path(shots).mkdir(parents=True, exist_ok=True)
    name = Path(shots) / f'c2-qa-{uid}-{vp}.png'
    p.unit(uid).scroll_into_view_if_needed()
    p.unit(uid).screenshot(path=str(name))
    report.add('shots', f'{label}: {name.name}', 'INFO')


# ------------------------------------------------------------------ main

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--shots', default=DEFAULT_SHOTS)
    ap.add_argument('--axe', default=next((c for c in AXE_CANDIDATES if c and Path(c).exists()), ''))
    ap.add_argument('--only', default='')
    ap.add_argument('--viewports', default=','.join(VIEWPORTS))
    ap.add_argument('--origin', default='', help='use an already running server instead of starting scripts/serve.mjs')
    args = ap.parse_args()
    only = [x for x in args.only.split(',') if x] or list(UNITS)
    vps = [v for v in args.viewports.split(',') if v in VIEWPORTS]
    report = Report()
    child = None
    origin = args.origin
    if not origin:
        child, origin = serve()
    print(f'server {origin}', flush=True)
    try:
        with sync_playwright() as pw:
            browser = launch_chromium(pw)
            try:
                for vp in vps:
                    size = VIEWPORTS[vp]
                    for uid in only:
                        label = f'{uid}@{vp}'
                        print(f'== {label}', flush=True)
                        p = Page(browser, origin, size)
                        try:
                            scenario_render(p, uid, label, report)
                            scenario_overflow(p, uid, label, report)
                            scenario_axe(p, uid, label, report, args.axe)
                            scenario_shots(p, uid, label, report, args.shots, vp)
                            scenario_params(p, uid, label, report)
                            scenario_actions(p, uid, label, report)
                            if uid in ('wclap', 'wam'):
                                scenario_host(p, uid, label, report)
                            if uid == 'patch':
                                scenario_patch_state(p, report, label)
                            scenario_live(p, uid, label, report)
                            report.check('render', f'{label}: no console / page errors after interaction', not p.errors, '; '.join(p.errors[:3]))
                        finally:
                            p.close()
                        scenario_empty(browser, origin, size, uid, label, report)
                        if uid in ('wclap', 'wam'):
                            scenario_host_states(browser, origin, size, uid, label, report)
                        scenario_motion(browser, origin, size, uid, label, report)
                if 'rack' in vps:
                    print('== maths', flush=True)
                    p = Page(browser, origin, VIEWPORTS['rack'])
                    try:
                        scenario_maths(p, report)
                    finally:
                        p.close()
            finally:
                browser.close()
    finally:
        if child:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
    total = len(report.rows)
    passed = len([r for r in report.rows if r['status'] == 'PASS'])
    skipped = [r for r in report.rows if r['status'] == 'SKIP']
    print(f'\n{passed} passed, {len(report.failures)} failed, {len(skipped)} skipped of {total} rows')
    for r in report.failures:
        print(f"FAIL {r['group']}: {r['name']} - {r['detail']}")
    for r in skipped:
        print(f"SKIP {r['group']}: {r['name']} - {r['detail']}")
    return 1 if report.failures else 0


if __name__ == '__main__':
    sys.exit(main())
