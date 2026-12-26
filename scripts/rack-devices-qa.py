#!/usr/bin/env python3
"""Browser QA for the C1 rack device fronts (src/rack/devices) in real Chromium.

Serves the repository with scripts/serve.mjs and drives tests/rack-devices-gallery.html (the real RackView with the
real renderFront, one unit per run: ?demo=devices&kind=<kind>). For each of power, bridge, sequencer, synth, drums,
mixer, monitor, recorder, at 390x844 (compact), 1440x900 (rack, two 447 mm cabinets) and 1280x800 (smallest rack layout):

  render    the unit is built (not the generic fallback), no console errors, no page errors
  overflow  no horizontal page overflow, the unit stays inside the viewport, the panel does not clip its content
            (scroll rails such as the mixer strips are allowed to scroll inside the unit)
  params    every control that carries a descriptor param: keyboard changes it in the rack state, one knob per
            unit is also dragged with the mouse, toggles are clicked
  actions   every action the front documents fires once through ctx.action with the right payload; hold actions
            also report the release; push keys do not; a disabled key emits nothing; the chassis onAction path
            (?route=chassis) receives the same keys
  live      setLive() with new telemetry changes the DOM (no rebuild); ?live=none shows the honest empty state
  axe       axe-core scan of the unit (any violation fails; colour-contrast is listed with its own label)
  shots     screenshots of each unit

Usage: python3 scripts/rack-devices-qa.py [--shots DIR] [--axe PATH] [--only kind,kind] [--viewports compact,rack,rack-min]
Requires Playwright with Chromium (PLAYWRIGHT_BROWSERS_PATH). Exit status is non-zero when a check fails;
skipped checks are reported, never counted as passes. MIT licence.
"""
import argparse
import os
from pathlib import Path
import queue
import re
import subprocess
import sys
import tempfile
import threading

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
GALLERY = '/tests/rack-devices-gallery.html'
VIEWPORTS = {'compact': (390, 844), 'rack': (1440, 900), 'rack-min': (1280, 800)}
KINDS = ['power', 'bridge', 'sequencer', 'synth', 'drums', 'mixer', 'monitor', 'recorder']
AXE_CANDIDATES = [
    os.environ.get('AXE_CORE', ''),
    str(ROOT / 'node_modules/axe-core/axe.min.js'),
]
DEFAULT_SHOTS = str(Path(tempfile.gettempdir()) / 'dwb-qa-shots' / 'devices')

# kind -> param ids that must be reachable (and change the rack state from the keyboard / a click)
PARAMS = {
    'power': ['on'],
    'bridge': ['tempo', 'level'],
    'sequencer': [],
    'synth': ['waveform', 'attack', 'release', 'cutoff', 'level'],
    'drums': ['level'],
    'mixer': ['master', 'aux1-return', 'aux2-return', 'hp-level'] + [f'{k}{n}' for n in range(1, 9) for k in ('gain', 'pan', 'mute', 'solo')],
    'monitor': ['level', 'hp-level'],
    'recorder': ['input-gain', 'phantom'],
}
# kind -> controls with nothing behind them: visibly disabled, say why, and ignore input
DISABLED = {
    'bridge': ['[data-param="hp-level"]'],
    'sequencer': ['button[data-action="tool-select"]', 'button[data-action="tool-draw"]', 'button[data-action="tool-erase"]',
                  '[role="slider"][aria-label="Snap"]', '[role="slider"][aria-label="Velocity"]'],
    'recorder': ['[data-param="monitor"]'],
}
# kind -> param whose knob is also dragged with the mouse
DRAG = {'bridge': 'level', 'synth': 'cutoff', 'drums': 'level', 'mixer': 'pan1', 'monitor': 'level', 'recorder': 'input-gain'}

# kind -> [(action name, css selector inside the unit, payload subset or None, hold)]
ACTIONS = {
    'power': [('sequence', 'button[data-action="sequence"]', None, True), ('night-mode', 'button[data-action="night-mode"]', None, False)],
    'bridge': [(a, f'button[data-action="{a}"]', None, False) for a in
               ('play', 'pause', 'stop', 'loop', 'click', 'panic', 'time-sig-down', 'time-sig-up', 'new', 'open-project', 'save', 'undo', 'checkpoints', 'attach-mix', 'export')],
    'sequencer': [('play', 'button[data-action="play"]', None, False), ('stop', 'button[data-action="stop"]', None, False),
                  ('undo', 'button[data-action="undo"]', None, False), ('redo', 'button[data-action="redo"]', None, False),
                  ('open', 'button[aria-label="Open piano roll"]', {'tool': 'piano-roll'}, False), ('open', '[data-open]', {'tool': 'piano-roll'}, False)],
    'synth': [('audition', 'button[data-action="audition"]', None, True), ('open', '[data-open]', {'tool': 'instruments'}, False)],
    'drums': [('trigger', 'button[aria-label="BD"]', {'voice': 'kick'}, True), ('trigger', 'button[aria-label="SD"]', {'voice': 'snare'}, True),
              ('trigger', 'button[aria-label="HH"]', {'voice': 'hat'}, True), ('open', '[data-open]', {'tool': 'instruments'}, False)],
    'mixer': [('open', 'button[aria-label="Open mixer"]', {'tool': 'mixer'}, False)],
    'monitor': [],
    'recorder': [('rec', 'button[data-action="rec"]', None, False), ('stop', 'button[data-action="stop"]', None, False),
                 ('play', 'button[data-action="play"]', None, False), ('open', '[data-open]', {'tool': 'recorder'}, False)],
}
# kind -> (js reading a string from the unit, live telemetry patch, expected change description)
LIVE = {
    'power': ("u => u.querySelector('[aria-label^=\"Outlet 8\"]')?.getAttribute('aria-label')", {'outlets': [True] * 8}),
    'bridge': ("u => u.querySelector('.dwb-seg .dwb-sr')?.textContent", {'position': 40.25, 'bpm': 90}),
    'sequencer': ("u => u.querySelector('svg.dwb-scene')?.getAttribute('aria-label')", {'notes': [{'id': 'n', 'beat': 1, 'pitch': 60, 'duration': 1, 'velocity': 0.5}], 'drums': []}),
    'synth': ("u => u.querySelector('.dwb-scene text[data-key=\"t-peak\"]')?.textContent", {'peak': 0.9, 'voices': 5}),
    'drums': ("u => u.querySelector('svg.dwb-scene')?.getAttribute('aria-label')", {'drums': [{'beat': 0, 'voice': 'kick', 'velocity': 1}]}),
    'mixer': ("u => u.querySelector('[data-strip=\"1\"] .dwb-dev-strip__name')?.textContent", {'channels': [{'id': 'x', 'name': 'Vocals', 'peak': 0.8}]}),
    'monitor': ("u => u.querySelector('[aria-label=\"Left level\"]')?.getAttribute('aria-valuenow')", {'peak': 0.9, 'peakL': 0.9, 'peakR': 0.4}),
    'recorder': ("u => u.querySelector('.dwb-seg[aria-label=\"Elapsed time\"] .dwb-sr')?.textContent", {'state': 'recording', 'elapsedSec': 125.5}),
}
# kind -> (js, regex the honest empty state must match with ?live=none)
EMPTY = {
    'power': ("u => [...u.querySelectorAll('[aria-label^=\"Outlet\"]')].map(e => e.getAttribute('aria-label')).join('|')", r'^(Outlet \d: off\|?){8}$'),
    'bridge': ("u => u.querySelector('.dwb-seg .dwb-sr')?.textContent", r'^-+'),
    'sequencer': ("u => u.querySelector('svg.dwb-scene')?.getAttribute('aria-label')", r'no data'),
    'synth': ("u => u.querySelector('.dwb-scene text[data-key=\"t-peak\"]')?.textContent", r'—'),
    'drums': ("u => u.querySelector('svg.dwb-scene')?.getAttribute('aria-label')", r'no data'),
    'mixer': ("u => [...u.querySelectorAll('.dwb-dev-strip__name')].map(e => e.textContent).join('|')", r'^CH 1\|CH 2'),
    'monitor': ("u => u.querySelector('[aria-label=\"Left level\"]')?.getAttribute('aria-valuenow')", r'^0$'),
    'recorder': ("u => u.querySelector('.dwb-seg[aria-label=\"Elapsed time\"] .dwb-sr')?.textContent", r'^-- -- --\.-$'),
}


# The Bridge keys are off until its session owner reports what it can do.
OWNER_READY = {key: True for key in ('owner', 'canPlay', 'canCancel', 'canLoop', 'canEdit', 'canSave', 'canAttachMix', 'canExportWav')}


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


class Unit:
    """One gallery page showing one device."""

    def __init__(self, browser, origin, kind, size, query='', report=None):
        self.kind, self.report, self.errors = kind, report, []
        self.context = browser.new_context(viewport={'width': size[0], 'height': size[1]}, reduced_motion='no-preference')
        self.page = self.context.new_page()
        self.page.set_default_timeout(6000)
        self.page.on('console', lambda m: self.errors.append(m.text) if m.type == 'error' else None)
        self.page.on('pageerror', lambda e: self.errors.append(f'pageerror: {e}'))
        self.page.goto(f'{origin}{GALLERY}?demo=devices&kind={kind}{query}')
        self.page.wait_for_selector('html[data-ready="1"]', timeout=15000)
        self.page.wait_for_timeout(350)
        self.unit = self.page.locator(f'.dwb-unit[data-device="{kind}"]')
        if kind == 'bridge' and 'live=none' not in query:
            self.page.evaluate("""allowed => {
                const live = structuredClone(window.__devices.live);
                Object.assign(live.telemetry.bridge, allowed);
                window.__devices.setLive(live);
            }""", OWNER_READY)

    def close(self):
        self.context.close()

    def params(self):
        return self.page.evaluate('(id) => ({...window.__devices.history.state.devices.find(d => d.id === id).params})', self.kind)

    def actions(self):
        return self.page.evaluate('() => window.__devices.actions.map(a => ({...a}))')

    def clear_actions(self):
        self.page.evaluate('() => { window.__devices.actions.length = 0; }')

    def read(self, js):
        return self.page.evaluate(f'(sel) => {{ const u = document.querySelector(sel); return u ? ({js})(u) : null; }}', f'.dwb-unit[data-device="{self.kind}"]')


def control(u, param):
    return u.unit.locator(f'[data-param="{param}"]').first


def scenario_render(u, label, report):
    face = u.page.evaluate('(id) => document.querySelector(`.dwb-unit[data-device="${id}"] .dwb-panel`)?.dataset.dev ?? null', u.kind)
    report.check('render', f'{label}: front built by its own module (not generic)', face == u.kind, f'data-dev={face}')
    report.check('render', f'{label}: no console / page errors', not u.errors, '; '.join(u.errors[:3]))


def scenario_overflow(u, label, report):
    m = u.page.evaluate("""(id) => {
      const unit = document.querySelector(`.dwb-unit[data-device="${id}"]`);
      const r = unit.getBoundingClientRect();
      const panel = unit.querySelector('.dwb-panel');
      const bad = [];
      for (const el of unit.querySelectorAll('.dwb-panel *')) {
        if (el.closest('.dwb-dev-rail')) continue;
        const b = el.getBoundingClientRect();
        if (b.width === 0 || b.height === 0) continue;
        if (b.right > r.right + 2 || b.left < r.left - 2) bad.push(`${el.tagName}.${String(el.className).slice(0, 24)} ${Math.round(b.left)}-${Math.round(b.right)}`);
      }
      const body = unit.querySelector('.dwb-panel__body');
      return { bw: body.scrollWidth, bc: body.clientWidth, doc: document.documentElement.scrollWidth, vw: innerWidth, left: r.left, right: r.right, bad: bad.slice(0, 4), count: bad.length, h: r.height, pw: panel.scrollWidth, pc: panel.clientWidth };
    }""", u.kind)
    report.check('overflow', f'{label}: no horizontal page overflow', m['doc'] <= m['vw'] + 1, f"scrollWidth {m['doc']} vs {m['vw']}")
    report.check('overflow', f'{label}: unit inside the viewport', m['left'] >= -1 and m['right'] <= m['vw'] + 1, f"{m['left']:.0f}..{m['right']:.0f}")
    report.check('overflow', f'{label}: no content clipped by the unit', m['count'] == 0, '; '.join(m['bad']))
    report.check('overflow', f'{label}: faceplate body fits its width (no clipped sections)', m['bw'] <= m['bc'] + 1, f"scrollWidth {m['bw']} vs clientWidth {m['bc']}")


def press_until_changed(u, param, keys):
    loc = control(u, param)
    loc.scroll_into_view_if_needed()
    before = u.params().get(param)
    loc.focus()
    for key in keys:
        loc.press(key)
        after = u.params().get(param)
        if after != before:
            return before, after
    return before, u.params().get(param)


def scenario_params(u, label, report):
    for param in PARAMS[u.kind]:
        loc = control(u, param)
        if loc.count() == 0:
            report.check('params', f'{label}: {param} control present', False, 'no [data-param] element')
            continue
        tag = loc.evaluate('e => e.tagName + ":" + (e.getAttribute("role") || "")')
        if tag.startswith('BUTTON'):
            loc.scroll_into_view_if_needed()
            if loc.evaluate('e => e.dataset.disabled === "1"'):
                report.add('params', f'{label}: {param} (button) disabled by design', 'INFO', 'honest: host cannot switch it')
                continue
            before = u.params().get(param)
            loc.click()
            after = u.params().get(param)
            report.check('params', f'{label}: {param} toggles from a click', before != after, f'{before} -> {after}')
            loc.click()
        else:
            before, after = press_until_changed(u, param, ['ArrowUp', 'ArrowDown', 'Home', 'End'])
            report.check('params', f'{label}: {param} changes from the keyboard', before != after, f'{before} -> {after}')
    drag = DRAG.get(u.kind)
    if drag:
        loc = control(u, drag)
        loc.scroll_into_view_if_needed()
        box = loc.bounding_box()
        before = u.params().get(drag)
        u.page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
        u.page.mouse.down()
        u.page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2 - 40, steps=6)
        u.page.mouse.up()
        after = u.params().get(drag)
        report.check('params', f'{label}: {drag} knob drag changes the state', before != after, f'{before} -> {after}')


def scenario_actions(u, label, report):
    for name, sel, payload, hold in ACTIONS[u.kind]:
        loc = u.unit.locator(sel).first
        if loc.count() == 0:
            report.check('actions', f'{label}: {name} control present ({sel})', False)
            continue
        loc.scroll_into_view_if_needed()
        u.clear_actions()
        if name == 'open' and sel == '[data-open]':
            loc.click()
            got = u.actions()
            u.clear_actions()
            loc.focus()
            loc.press('Enter')
            got_key = u.actions()
            report.check('actions', f'{label}: screen click emits open once', len(got) == 1 and got[0]['name'] == 'open' and (payload or {}).items() <= (got[0]['payload'] or {}).items(), str(got))
            report.check('actions', f'{label}: screen Enter emits open once', len(got_key) == 1 and got_key[0]['name'] == 'open', str(got_key))
            continue
        loc.click()
        got = [a for a in u.actions() if a['name'] == name]
        is_toggle = loc.evaluate('e => e.hasAttribute("aria-pressed")')
        ones = [a for a in got if (a['payload'] or {}).get('value') in (1, None)]
        zeros = [a for a in got if (a['payload'] or {}).get('value') == 0]
        ok = (len(got) >= 1 if is_toggle else len(ones) >= 1) and all((payload or {}).items() <= (a['payload'] or {}).items() for a in got)
        if hold:
            ok = ok and len(zeros) == 1
        elif not is_toggle:
            ok = ok and len(got) == 1
        report.check('actions', f'{label}: {name} fires' + (' (press + release)' if hold else ''), ok, str(got))
        if is_toggle:
            loc.click()


def scenario_disabled_key(u, label, report):
    """Dead controls ignore input; Bridge Redo is disabled when telemetry says canRedo=false."""
    for sel in DISABLED.get(u.kind, []):
        loc = u.unit.locator(sel).first
        loc.scroll_into_view_if_needed()
        u.clear_actions()
        before = (u.params(), loc.get_attribute('aria-valuenow'), loc.get_attribute('aria-pressed'))
        loc.click(force=True)
        loc.focus()
        for key in ['Enter', 'ArrowUp', 'End', 'Home']:
            loc.press(key)
        loc.hover(force=True)
        u.page.mouse.wheel(0, -100)
        after = (u.params(), loc.get_attribute('aria-valuenow'), loc.get_attribute('aria-pressed'))
        ok = loc.get_attribute('aria-disabled') == 'true' and bool(loc.get_attribute('title')) and before == after and not u.actions()
        report.check('actions', f'{label}: {sel} is disabled, says why and does nothing', ok, str(u.actions()))
    if u.kind != 'bridge':
        return
    loc = u.unit.locator('button[data-action="redo"]').first
    u.clear_actions()
    loc.click(force=True)
    report.check('actions', f'{label}: disabled Redo emits nothing', loc.get_attribute('aria-disabled') == 'true' and not u.actions(), str(u.actions()))


def scenario_chassis_route(browser, origin, kind, size, label, report):
    """The same keys reach chassis onAction when the app gives no ctx.action."""
    cases = {'bridge': ('button[data-action="play"]', 'play'), 'drums': ('button[aria-label="BD"]', 'trigger'), 'recorder': ('button[data-action="rec"]', 'rec'),
             'synth': ('button[data-action="audition"]', 'audition'), 'power': ('button[data-action="sequence"]', 'sequence'), 'sequencer': ('[data-open]', 'open')}
    if kind not in cases:
        return
    u = Unit(browser, origin, kind, size, '&route=chassis')
    try:
        sel, name = cases[kind]
        loc = u.unit.locator(sel).first
        loc.scroll_into_view_if_needed()
        u.clear_actions()
        loc.click()
        got = [a for a in u.actions() if a['name'] == name]
        report.check('actions', f'{label}: {name} reaches chassis onAction', len(got) >= 1, str(got))
    finally:
        u.close()


def scenario_live(u, label, report):
    js, patch = LIVE[u.kind]
    before = u.read(js)
    live = u.page.evaluate('() => structuredClone(window.__devices.live)')
    live['telemetry'][u.kind] = {**live['telemetry'].get(u.kind, {}), **patch}
    if u.kind in ('monitor', 'recorder'):
        live['meters'][u.kind] = {'peak': 0.9, 'rms': 0.4}
    nodes_before = u.page.evaluate('(id) => document.querySelector(`.dwb-unit[data-device="${id}"] .dwb-panel`).querySelectorAll("*").length', u.kind)
    u.page.evaluate('(l) => window.__devices.setLive(l)', live)
    u.page.wait_for_timeout(120)
    after = u.read(js)
    nodes_after = u.page.evaluate('(id) => document.querySelector(`.dwb-unit[data-device="${id}"] .dwb-panel`).querySelectorAll("*").length', u.kind)
    report.check('live', f'{label}: setLive changes the DOM', before != after, f'{before!r} -> {after!r}')
    report.check('live', f'{label}: no rebuild (element count stable +-60)', abs(nodes_after - nodes_before) <= 60, f'{nodes_before} -> {nodes_after}')


def scenario_empty(browser, origin, kind, size, label, report):
    u = Unit(browser, origin, kind, size, '&live=none')
    try:
        js, pattern = EMPTY[kind]
        got = u.read(js)
        report.check('live', f'{label}: ?live=none shows the honest empty state', got is not None and re.search(pattern, str(got), re.I) is not None, repr(got))
        report.check('live', f'{label}: ?live=none has no console errors', not u.errors, '; '.join(u.errors[:2]))
    finally:
        u.close()


AXE_RUN = """async (id) => {
  const el = document.querySelector(`.dwb-unit[data-device="${id}"]`);
  const r = await axe.run(el, { resultTypes: ['violations'], runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } });
  return r.violations.map(v => ({ id: v.id, impact: v.impact, count: v.nodes.length, sample: v.nodes.slice(0, 2).map(n => n.target.join(' ') + ' :: ' + (n.failureSummary || '').split('\\n').slice(0, 2).join(' ').slice(0, 140)) }));
}"""


def scenario_axe(u, label, report, axe_source):
    if not axe_source:
        report.add('axe', f'{label}: axe-core scan', 'SKIP', 'axe.min.js not found (set AXE_CORE or --axe)')
        return
    u.page.evaluate(axe_source)
    violations = u.page.evaluate(AXE_RUN, u.kind)
    report.check('axe', f'{label}: 0 violations', not violations, '; '.join(f"{v['id']}({v['impact']}) x{v['count']} e.g. {v['sample'][0] if v['sample'] else ''}" for v in violations))


def find_axe(path):
    for c in ([path] if path else []) + AXE_CANDIDATES:
        if c and Path(c).is_file():
            return Path(c).read_text()
    return ''


def guarded(report, group, label, fn, *args):
    """Run one scenario; an exception (timeout, missing control) is a FAIL, not a crash."""
    try:
        fn(*args)
    except Exception as error:  # noqa: BLE001
        report.add(group, f'{label}: scenario crashed', 'FAIL', str(error).splitlines()[0][:220] if str(error) else type(error).__name__)


def run(kinds, viewports, shots, axe_source):
    report = Report()
    child, origin = serve()
    try:
        with sync_playwright() as pw:
            browser = launch_chromium(pw)
            for kind in kinds:
                for vp in viewports:
                    size = VIEWPORTS[vp]
                    label = f'{kind} {vp}'
                    print(f'-- {label} {size[0]}x{size[1]}', flush=True)
                    u = Unit(browser, origin, kind, size)
                    try:
                        guarded(report, 'render', label, scenario_render, u, label, report)
                        guarded(report, 'overflow', label, scenario_overflow, u, label, report)
                        guarded(report, 'actions', label, scenario_disabled_key, u, label, report)
                        guarded(report, 'shots', label, lambda: u.unit.screenshot(path=str(shots / f'{kind}-{vp}.png')))
                        guarded(report, 'actions', label, scenario_actions, u, label, report)
                        guarded(report, 'params', label, scenario_params, u, label, report)
                        guarded(report, 'live', label, scenario_live, u, label, report)
                        guarded(report, 'axe', label, scenario_axe, u, label, report, axe_source)
                    finally:
                        u.close()
                    guarded(report, 'actions', label, scenario_chassis_route, browser, origin, kind, size, label, report)
                    guarded(report, 'live', label, scenario_empty, browser, origin, kind, size, label, report)
            browser.close()
    finally:
        child.terminate()
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--shots', default=DEFAULT_SHOTS, help='directory for screenshots')
    parser.add_argument('--axe', default='', help='path to axe.min.js')
    parser.add_argument('--only', default='', help='comma list of kinds')
    parser.add_argument('--viewports', default='compact,rack,rack-min', help='comma list of: compact,rack,rack-min')
    args = parser.parse_args()
    kinds = [k for k in args.only.split(',') if k] or KINDS
    viewports = [v for v in args.viewports.split(',') if v in VIEWPORTS]
    shots = Path(args.shots)
    shots.mkdir(parents=True, exist_ok=True)
    report = run(kinds, viewports, shots, find_axe(args.axe))
    total = len(report.rows)
    skipped = len([r for r in report.rows if r['status'] == 'SKIP'])
    print(f'\n{total - len(report.failures) - skipped} passed, {len(report.failures)} failed, {skipped} skipped of {total} checks; screenshots in {shots}')
    for row in report.failures:
        print(f"FAIL {row['group']}: {row['name']} - {row['detail']}")
    return 1 if report.failures else 0


if __name__ == '__main__':
    sys.exit(main())
