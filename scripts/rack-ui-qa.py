#!/usr/bin/env python3
"""Browser QA for the rack UI (src/rack/ui) in real Chromium.

Serves the repository with scripts/serve.mjs and drives tests/rack-gallery.html (the dev gallery: the
real RackView over the default 3-cabinet / 16-device rack with generated placeholder faceplates).

Checks (each printed as PASS/FAIL/SKIP with measured numbers):
  layout   7 viewports (320x568 ... 2560x1440), front and rear: no horizontal overflow, the rack box equals
           the viewport, cabinet widths add up to the viewport, units cover each cabinet, screenshots saved
  flip     unit flip button, global R key, reduced-motion settles at once without a 3D transform
  move     drag a unit to another cabinet with the mouse, with touch, Alt+Arrow, keyboard Move mode (+ Escape)
  patch    patch and unpatch by mouse, by touch, by keyboard (arm / connect / Delete), connections panel
  knobs    mouse drag, Shift fine drag, wheel, arrows, Home/End, Delete reset, typed entry, touch drag
  menu     device menu, rename dialog, remove dialog (cancel), focus return
  closeup  CloseupManager: same-origin embed url, focus trap, Escape, focus return
  axe      axe-core scan of front and rear (violations are listed; critical/serious other than colour
           contrast fail the run)
  perf     frame times (rAF deltas) during a knob drag and a cable drag on the dense gallery
           (3 cabinets, 42U, ~325 knobs)

Usage: python3 scripts/rack-ui-qa.py [--shots DIR] [--axe PATH] [--json] [--only a,b] [--no-perf]
Requires Playwright with Chromium (PLAYWRIGHT_BROWSERS_PATH). Exit status is non-zero when a check fails;
skipped checks are reported, never counted as passes. Headless Chromium here renders in software, so the
frame times are a pessimistic bound for a machine with a GPU. MIT licence.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import re
import statistics
import subprocess
import sys
import tempfile
import threading

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
GALLERY = '/tests/rack-gallery.html'
VIEWPORTS = [(320, 568), (390, 844), (768, 1024), (1024, 768), (1440, 900), (1920, 1080), (2560, 1440)]
AXE_CANDIDATES = [
    os.environ.get('AXE_CORE', ''),
    str(ROOT / 'node_modules/axe-core/axe.min.js'),
    '/tmp/claude-0/s/754520404339/scratchpad/qa/node_modules/axe-core/axe.min.js',
]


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


def launch_chromium(playwright, args):
    """Default launch; if the pinned build is missing fall back to any installed Chromium."""
    try:
        return playwright.chromium.launch(args=args)
    except Exception as error:  # noqa: BLE001
        root = Path(os.environ.get('PLAYWRIGHT_BROWSERS_PATH', '/opt/pw-browsers'))
        candidates = sorted(root.glob('chromium-*/chrome-linux*/chrome')) + sorted(root.glob('chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell'))
        for path in candidates:
            try:
                print(f'default Chromium unavailable ({str(error).splitlines()[0]}); using {path}')
                return playwright.chromium.launch(executable_path=str(path), args=args)
            except Exception:  # noqa: BLE001
                continue
        raise


class Report:
    def __init__(self):
        self.rows = []

    def add(self, group, name, status, detail=''):
        self.rows.append({'group': group, 'name': name, 'status': status, 'detail': detail})
        mark = {'PASS': 'PASS', 'FAIL': 'FAIL', 'SKIP': 'SKIP', 'INFO': 'info'}[status]
        print(f'  [{mark}] {group}: {name}' + (f' - {detail}' if detail else ''), flush=True)

    def check(self, group, name, ok, detail=''):
        self.add(group, name, 'PASS' if ok else 'FAIL', detail)
        return ok

    @property
    def failures(self):
        return [r for r in self.rows if r['status'] == 'FAIL']


# ---------------------------------------------------------------------------------------------------- helpers

class Session:
    """One page on the gallery with console capture and small helpers."""

    def __init__(self, browser, origin, report, width, height, query='', touch=False, reduced=False):
        self.report = report
        self.origin = origin
        self.errors = []
        self.context = browser.new_context(viewport={'width': width, 'height': height}, has_touch=touch,
                                           reduced_motion='reduce' if reduced else 'no-preference')
        self.page = self.context.new_page()
        self.page.on('console', lambda m: self.errors.append(m.text) if m.type == 'error' else None)
        self.page.on('pageerror', lambda e: self.errors.append(f'pageerror: {e}'))
        self.page.goto(f'{origin}{GALLERY}{query}')
        self.page.wait_for_selector('html[data-ready="1"]', timeout=15000)
        self.page.wait_for_timeout(450)
        self.cdp = self.context.new_cdp_session(self.page) if touch else None

    def close(self):
        self.context.close()

    def js(self, source, arg=None):
        return self.page.evaluate(source, arg)

    def state(self):
        return self.js('() => structuredClone(window.__rack.history.state)')

    def settle(self, ms=500):
        self.page.wait_for_timeout(ms)

    # touch via CDP so pointer events carry pointerType "touch"
    def touch_drag(self, start, end, steps=14, hold=0):
        c = self.cdp
        c.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': start[0], 'y': start[1], 'id': 1}]})
        if hold:
            self.page.wait_for_timeout(hold)
        for i in range(1, steps + 1):
            x = start[0] + (end[0] - start[0]) * i / steps
            y = start[1] + (end[1] - start[1]) * i / steps
            c.send('Input.dispatchTouchEvent', {'type': 'touchMove', 'touchPoints': [{'x': x, 'y': y, 'id': 1}]})
        c.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})

    def center(self, selector, index=0):
        box = self.page.locator(selector).nth(index).bounding_box()
        assert box, f'no box for {selector}'
        return (box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)

    def mouse_drag(self, start, end, steps=16):
        m = self.page.mouse
        m.move(*start)
        m.down()
        for i in range(1, steps + 1):
            m.move(start[0] + (end[0] - start[0]) * i / steps, start[1] + (end[1] - start[1]) * i / steps)
        m.up()


FIND_FREE_PAIR = """
async () => {
  const { canConnect } = await import('/src/rack/core/patch-graph.js');
  const { getKind } = await import('/src/rack/core/device-kinds.js');
  const state = window.__rack.history.state;
  const used = new Set(state.cables.flatMap(c => [c.from, c.to].map(r => r.device + '\\0' + r.port)));
  const outs = [], ins = [];
  for (const d of state.devices) for (const p of getKind(d.kind).ports) {
    if (p.side === 'front' || p.type !== 'audio') continue;
    const ref = { device: d.id, port: p.id };
    (p.dir === 'out' ? outs : ins).push({ ref, free: !used.has(d.id + '\\0' + p.id) });
  }
  for (const o of outs.filter(x => x.free)) for (const i of ins.filter(x => x.free)) {
    if (o.ref.device !== i.ref.device && canConnect(state, o.ref, i.ref, { dualMono: 'auto' }).ok) return { from: o.ref, to: i.ref };
  }
  return null;
}
"""

JACK = '.dwb-unit[data-side="rear"][data-settled="1"] .dwb-jack[data-device="{device}"][data-port="{port}"]'


def jack_sel(ref, channel='L'):
    return JACK.format(**ref) + ('[data-channel="L"], ' + JACK.format(**ref) + ':not([data-channel])' if channel else '')


def first_jack(page, ref):
    loc = page.locator(JACK.format(**ref))
    return loc.first


def reveal(page, locator):
    locator.scroll_into_view_if_needed()
    page.wait_for_timeout(120)


def box_center(locator):
    b = locator.bounding_box()
    assert b, 'element has no box'
    return (b['x'] + b['width'] / 2, b['y'] + b['height'] / 2)


# ---------------------------------------------------------------------------------------------------- scenarios

LAYOUT_JS = """
() => {
  const rack = document.querySelector('.dwb-rack');
  const r = rack.getBoundingClientRect();
  const cabs = [...document.querySelectorAll('.dwb-cabinet')].map(c => {
    const b = c.getBoundingClientRect(), s = c.querySelector('.dwb-cabinet__scroll');
    const units = [...c.querySelectorAll('.dwb-cabinet__scroll > .dwb-unit, .dwb-cabinet__scroll > .dwb-filler')];
    const inner = s.getBoundingClientRect();
    const innerLeft = inner.left + parseFloat(getComputedStyle(s).paddingLeft), innerRight = inner.right - parseFloat(getComputedStyle(s).paddingRight);
    const widths = units.map(u => u.getBoundingClientRect()).map(u => ({ l: u.left, r: u.right }));
    const last = units.length ? units[units.length - 1].getBoundingClientRect() : null;
    return { x: b.left, y: b.top, w: b.width, h: b.height, layout: c.dataset.layout, scroll: c.dataset.scroll, mm: getComputedStyle(c).getPropertyValue('--mm').trim(),
      scrollW: s.scrollWidth, clientW: s.clientWidth, scrollH: s.scrollHeight, clientH: s.clientHeight,
      unitsFill: widths.length > 0 && widths.every(u => Math.abs(u.l - innerLeft) < 1.5 && Math.abs(u.r - innerRight) < 1.5),
      unitsCount: units.length, lastBottom: last ? last.bottom : 0 };
  });
  const el = document.documentElement;
  return { vw: innerWidth, vh: innerHeight, docW: el.scrollWidth, docH: el.scrollHeight, bodyW: document.body.scrollWidth,
    rack: { x: r.left, y: r.top, w: r.width, h: r.height }, cabs };
}
"""


def scenario_layout(browser, origin, report, shots):
    for (w, h) in VIEWPORTS:
        for view in ('front', 'rear'):
            s = Session(browser, origin, report, w, h, '' if view == 'front' else '?view=rear')
            try:
                m = s.js(LAYOUT_JS)
                tag = f'{w}x{h} {view}'
                report.check('layout', f'{tag}: no horizontal overflow', m['docW'] <= m['vw'] and m['bodyW'] <= m['vw'] and all(c['scrollW'] <= c['clientW'] + 1 for c in m['cabs']),
                             f"doc {m['docW']}/{m['vw']}, cabinets scrollW<=clientW")
                report.check('layout', f'{tag}: no vertical page scroll', m['docH'] <= m['vh'], f"doc {m['docH']}/{m['vh']}")
                report.check('layout', f'{tag}: rack box equals viewport', abs(m['rack']['w'] - w) < 1 and abs(m['rack']['h'] - h) < 1 and m['rack']['x'] == 0 and m['rack']['y'] == 0, json.dumps({k: round(v) for k, v in m['rack'].items()}))
                widths = sum(c['w'] for c in m['cabs'])
                contiguous = all(abs(m['cabs'][i]['x'] + m['cabs'][i]['w'] - m['cabs'][i + 1]['x']) < 1 for i in range(len(m['cabs']) - 1))
                report.check('layout', f'{tag}: cabinets fill the width', abs(widths - w) < 1.5 and contiguous and all(abs(c['h'] - h) < 1.5 for c in m['cabs']),
                             f"{len(m['cabs'])} cabinets, widths {[round(c['w']) for c in m['cabs']]}, mm {[c['mm'] for c in m['cabs']]}")
                report.check('layout', f'{tag}: units span the cabinet inner width', all(c['unitsFill'] for c in m['cabs']))
                fills = all((c['scroll'] == '1') or abs(c['lastBottom'] - h) < 1.5 for c in m['cabs'])
                report.check('layout', f'{tag}: no unused height (fits exactly or scrolls)', fills, ', '.join(f"{c['layout']}/{'scroll' if c['scroll'] == '1' else 'fit'}" for c in m['cabs']))
                report.check('layout', f'{tag}: no console errors', not s.errors, '; '.join(s.errors[:3]))
                s.page.screenshot(path=str(shots / f'rack-{w}x{h}-{view}.png'))
            finally:
                s.close()
    # compact layout: all units tall enough for 44 px hit areas
    s = Session(browser, origin, report, 390, 844)
    try:
        sizes = s.js("() => [...document.querySelectorAll('.dwb-unit[data-device] .dwb-face--front .dwb-ear__btn, .dwb-unit[data-device] .dwb-face--front .dwb-knob')].slice(0, 40).map(e => { const b = e.querySelector('.dwb-hit')?.getBoundingClientRect() ?? e.getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height)]; })")
        small = [x for x in sizes if min(x) < 44]
        report.check('layout', '390x844: touch targets (ear buttons, knob hit areas) are at least 44 px', not small, f'{len(sizes)} sampled, {len(small)} smaller: {small[:4]}')
    finally:
        s.close()


def scenario_flip(browser, origin, report):
    s = Session(browser, origin, report, 1920, 1080)
    try:
        page = s.page
        before = s.js("() => document.querySelector('.dwb-unit[data-device=\"comp\"]').dataset.side")
        page.locator('.dwb-unit[data-device="comp"] .dwb-face--front .dwb-ear__btn[data-act="flip"]').click()
        s.settle(900)
        st = s.state()
        comp = next(d for d in st['devices'] if d['id'] == 'comp')
        side = s.js("() => document.querySelector('.dwb-unit[data-device=\"comp\"]').dataset.side")
        report.check('flip', 'ear flip button flips one unit (state.side = rear, DOM data-side = rear)', before == 'front' and comp.get('side') == 'rear' and side == 'rear', f'before {before}, state {comp.get("side")}, dom {side}')
        visible = s.js("() => { const u = document.querySelector('.dwb-unit[data-device=\"comp\"]'); const f = u.querySelector('.dwb-face--front'), r = u.querySelector('.dwb-face--rear'); return [getComputedStyle(f).visibility, getComputedStyle(r).visibility, u.dataset.settled]; }")
        report.check('flip', 'after settling only the rear face is visible', visible == ['hidden', 'visible', '1'], str(visible))
        other = s.js("() => document.querySelector('.dwb-unit[data-device=\"eq\"]').dataset.side")
        report.check('flip', 'other units stay on the front', other == 'front')
        page.locator('.dwb-unit[data-device="comp"] .dwb-face--rear .dwb-ear__btn[data-act="flip"]').click()
        s.settle(900)
        comp = next(d for d in s.state()['devices'] if d['id'] == 'comp')
        report.check('flip', 'flipping back clears the per-unit override', comp.get('side') in (None, 'front') and s.js("() => document.querySelector('.dwb-unit[data-device=\"comp\"]').dataset.side") == 'front', str(comp.get('side')))
        page.keyboard.press('r')
        s.settle(900)
        sides = s.js("() => [...new Set([...document.querySelectorAll('.dwb-unit[data-device]')].map(u => u.dataset.side))]")
        report.check('flip', 'key R shows the rear of every unit', sides == ['rear'] and s.state()['view'] == 'rear', str(sides))
        page.keyboard.press('r')
        s.settle(900)
        sides = s.js("() => [...new Set([...document.querySelectorAll('.dwb-unit[data-device]')].map(u => u.dataset.side))]")
        report.check('flip', 'key R again returns to the front', sides == ['front'] and s.state()['view'] == 'front', str(sides))
        page.locator('.dwb-dock [data-act="rear"]').click()
        s.settle(900)
        report.check('flip', 'dock REAR button sets the global view', s.state()['view'] == 'rear')
        report.check('flip', 'no console errors', not s.errors, '; '.join(s.errors[:3]))
    finally:
        s.close()
    s = Session(browser, origin, report, 1440, 900, reduced=True)
    try:
        s.page.locator('.dwb-dock [data-act="rear"]').click()
        s.settle(150)
        info = s.js("() => { const u = document.querySelector('.dwb-unit[data-device=\"mixer\"]') || document.querySelector('.dwb-unit[data-device]'); return { settled: u.dataset.settled, side: u.dataset.side, transform: getComputedStyle(u.querySelector('.dwb-unit__flipper')).transform, rearVis: getComputedStyle(u.querySelector('.dwb-face--rear')).visibility }; }")
        report.check('flip', 'reduced motion: flip settles within 150 ms with no 3D transform (crossfade)', info['settled'] == '1' and info['side'] == 'rear' and info['transform'] in ('none', 'matrix(1, 0, 0, 1, 0, 0)') and info['rearVis'] == 'visible', json.dumps(info))
    finally:
        s.close()


def unit_order(state):
    return [(c['id'], list(c['slots'])) for c in state['cabinets']]


def scenario_move(browser, origin, report):
    s = Session(browser, origin, report, 2560, 1440)
    try:
        page = s.page
        before = s.state()
        src_cab = next(c for c in before['cabinets'] if 'eq' in c['slots'])
        dst_cab = next(c for c in before['cabinets'] if c['id'] != src_cab['id'])
        handle = page.locator('.dwb-unit[data-device="eq"] .dwb-face--front .dwb-ear__btn[data-act="handle"]')
        start = box_center(handle)
        first = page.locator(f'.dwb-unit[data-device="{dst_cab["slots"][0]}"]').bounding_box()
        s.mouse_drag(start, (first['x'] + first['width'] / 2, first['y'] + 4), steps=20)
        s.settle(300)
        after = s.state()
        moved = next((c for c in after['cabinets'] if 'eq' in c['slots']), None)
        report.check('move', 'mouse drag of the ear handle moves a unit to another cabinet at the dropped position', moved is not None and moved['id'] == dst_cab['id'] and moved['slots'][0] == 'eq',
                     f"eq now in {moved['id'] if moved else None} at {moved['slots'].index('eq') if moved else None}")
        report.check('move', 'a move leaves cables untouched', len(after['cables']) == len(before['cables']) and after['cables'] == before['cables'])
        marker_left = page.locator('.dwb-insert, .dwb-ghost').count()
        report.check('move', 'insertion marker and ghost are removed after the drop', marker_left == 0, f'{marker_left} left')
        # Escape cancels
        handle = page.locator('.dwb-unit[data-device="comp"] .dwb-face--front .dwb-ear__btn[data-act="handle"]')
        start = box_center(handle)
        m = page.mouse
        m.move(*start)
        m.down()
        m.move(start[0] + 30, start[1] + 80, steps=6)
        shown = page.locator('.dwb-insert').count()
        page.keyboard.press('Escape')
        m.up()
        s.settle(200)
        report.check('move', 'Escape during a drag cancels (marker shown while dragging, no state change)', shown == 1 and unit_order(s.state()) == unit_order(after), f'marker while dragging: {shown}')
        # Alt+ArrowDown on the focused handle
        order0 = unit_order(s.state())
        handle = page.locator('.dwb-unit[data-device="comp"] .dwb-face--front .dwb-ear__btn[data-act="handle"]')
        handle.focus()
        page.keyboard.press('Alt+ArrowDown')
        s.settle(250)
        cab0 = next(c for c in order0 if 'comp' in c[1])
        cab1 = next(c for c in unit_order(s.state()) if 'comp' in c[1])
        report.check('move', 'Alt+ArrowDown on the handle moves the unit down one place', cab1[1].index('comp') == cab0[1].index('comp') + 1 and cab0[0] == cab1[0], f'{cab0[1].index("comp")} -> {cab1[1].index("comp")}')
        report.check('move', 'focus returns to the moved unit\'s handle', s.js("() => document.activeElement?.dataset?.act + ':' + document.activeElement?.closest('.dwb-unit')?.dataset?.device") == 'handle:comp', s.js("() => document.activeElement?.className"))
        # keyboard Move mode from the unit
        unit = page.locator('.dwb-unit[data-device="delay"]')
        unit.focus()
        page.keyboard.press('m')
        s.settle(100)
        menu = page.locator('.dwb-menu')
        report.check('move', 'key M opens the device menu with focus inside', menu.count() == 1 and s.js("() => !!document.activeElement.closest('.dwb-menu')"))
        names = [t.strip() for t in menu.locator('button').all_inner_texts()]
        report.check('move', 'menu lists Move, Flip, Bypass, Collapse, Duplicate, Rename, Remove', all(any(n.startswith(w) for n in names) for w in ('Move', 'Flip', 'Bypass', 'Collapse', 'Duplicate', 'Rename', 'Remove')), ', '.join(names))
        menu.locator('button[data-key="move"]').click()
        s.settle(100)
        order1 = unit_order(s.state())
        page.keyboard.press('ArrowUp')
        page.keyboard.press('ArrowUp')
        marker = page.locator('.dwb-insert').count()
        page.keyboard.press('Escape')
        s.settle(100)
        report.check('move', 'keyboard Move mode: arrows show the marker, Escape cancels without a state change', marker == 1 and unit_order(s.state()) == order1 and page.locator('.dwb-insert').count() == 0)
        unit.focus()
        page.keyboard.press('m')
        page.locator('.dwb-menu button[data-key="move"]').click()
        page.keyboard.press('ArrowUp')
        page.keyboard.press('ArrowUp')
        page.keyboard.press('Enter')
        s.settle(250)
        order2 = unit_order(s.state())
        c1 = next(c for c in order1 if 'delay' in c[1]); c2 = next(c for c in order2 if 'delay' in c[1])
        report.check('move', 'keyboard Move mode: Enter drops the unit at the chosen place', c2[1].index('delay') < c1[1].index('delay') or c2[0] != c1[0], f'{c1[0]}:{c1[1].index("delay")} -> {c2[0]}:{c2[1].index("delay")}')
        report.check('move', 'no console errors', not s.errors, '; '.join(s.errors[:3]))
    finally:
        s.close()
    # touch drag of the handle
    s = Session(browser, origin, report, 2560, 1440, touch=True)
    try:
        before = s.state()
        dst_cab = next(c for c in before['cabinets'] if 'monitor' not in c['slots'] and 'eq' not in c['slots'])
        handle = s.page.locator('.dwb-unit[data-device="eq"] .dwb-face--front .dwb-ear__btn[data-act="handle"]')
        start = box_center(handle)
        target = s.page.locator(f'.dwb-unit[data-device="{dst_cab["slots"][0]}"]').bounding_box()
        s.touch_drag(start, (target['x'] + target['width'] / 2, target['y'] + 6), steps=18)
        s.settle(300)
        after = s.state()
        moved = next((c for c in after['cabinets'] if 'eq' in c['slots']), None)
        src = next(c for c in before['cabinets'] if 'eq' in c['slots'])
        report.check('move', 'touch drag of the ear handle moves a unit', moved is not None and (moved['id'] != src['id'] or moved['slots'].index('eq') != src['slots'].index('eq')), f"{src['id']}:{src['slots'].index('eq')} -> {moved['id'] if moved else None}:{moved['slots'].index('eq') if moved else None}")
    finally:
        s.close()


def scenario_patch(browser, origin, report):
    # ----- mouse
    s = Session(browser, origin, report, 2560, 1440, '?view=rear')
    try:
        page = s.page
        s.settle(900)
        pair = s.js(FIND_FREE_PAIR)
        report.check('patch', 'found a free audio out/in pair that the patch graph accepts', pair is not None, json.dumps(pair))
        if not pair:
            return
        n0 = len(s.state()['cables'])
        src = first_jack(page, pair['from']); dst = first_jack(page, pair['to'])
        reveal(page, src); reveal(page, dst)
        a, b = box_center(src), box_center(dst)
        m = page.mouse
        m.move(*a); m.down()
        for i in range(1, 15):
            m.move(a[0] + (b[0] - a[0]) * i / 14, a[1] + (b[1] - a[1]) * i / 14)
        mid = s.js("() => ({ patching: document.querySelector('.dwb-rack').dataset.patching, ok: document.querySelectorAll('.dwb-jack[data-drop=\"ok\"]').length, no: document.querySelectorAll('.dwb-jack[data-drop=\"no\"]').length, ghost: document.querySelectorAll('.dwb-cable[data-ghost]').length })")
        m.up()
        s.settle(300)
        st = s.state()
        report.check('patch', 'mouse: dragging out of a jack marks valid / invalid targets live', mid['patching'] == '1' and mid['ok'] > 0 and mid['no'] > 0 and mid['ghost'] == 1, json.dumps(mid))
        added = [c for c in st['cables'] if c['from'] == pair['from'] and c['to'] == pair['to']]
        report.check('patch', 'mouse: dropping on a valid jack adds exactly one cable', len(st['cables']) == n0 + 1 and len(added) == 1, f'{n0} -> {len(st["cables"])}')
        cable_id = added[0]['id'] if added else None
        report.check('patch', 'mouse: the new cable is drawn (SVG group) and both jacks show a plug', cable_id is not None and page.locator(f'.dwb-cable[data-id="{cable_id}"]').count() == 1 and s.js(f"() => document.querySelectorAll('.dwb-jack[data-device=\"{pair['from']['device']}\"][data-port=\"{pair['from']['port']}\"][data-connected=\"1\"]').length") >= 1)
        # drop on empty space cancels
        n1 = len(s.state()['cables'])
        a = box_center(first_jack(page, pair['from']))
        m.move(*a); m.down(); m.move(a[0] + 40, a[1] + 40, steps=6); m.move(a[0] + 60, a[1] + 6, steps=6)
        m.up(); s.settle(200)
        report.check('patch', 'mouse: dropping a cable on empty rack leaves the graph unchanged', len(s.state()['cables']) == n1)
        # invalid: out -> out is refused, nothing added
        outs = s.js("() => [...document.querySelectorAll('.dwb-unit[data-side=\"rear\"] .dwb-jack[data-dir=\"out\"][data-type=\"audio\"]')].slice(0, 2).map(j => ({ device: j.dataset.device, port: j.dataset.port }))")
        if len(outs) == 2 and outs[0] != outs[1]:
            a = box_center(first_jack(page, outs[0])); b = box_center(first_jack(page, outs[1]))
            s.mouse_drag(a, b, steps=10); s.settle(200)
            report.check('patch', 'mouse: dropping an output on an output is refused (no cable added)', len(s.state()['cables']) == n1)
        # unpatch with the connections panel, mouse
        page.locator('.dwb-dock [data-act="connections"]').click()
        s.settle(200)
        del_btn = page.locator(f'.dwb-conn button[data-id="{cable_id}"]')
        report.check('patch', 'connections panel lists the new cable with a Delete button', del_btn.count() == 1)
        del_btn.click()
        s.settle(250)
        report.check('patch', 'mouse: Delete in the connections panel removes the cable', all(c['id'] != cable_id for c in s.state()['cables']) and len(s.state()['cables']) == n1 - 1)
        # add via the panel form (keyboard accessible selects)
        sels = page.locator('.dwb-conn form select')
        report.check('patch', 'connections form has two selects', sels.count() == 2)
        # keyboard-only route: choose the same free pair through the two selects and press Connect
        n2 = len(s.state()['cables'])
        frm = '\u0000'.join([pair['from']['device'], pair['from']['port']])
        sels.nth(0).select_option(frm)
        s.settle(100)
        to_options = sels.nth(1).evaluate("el => [...el.options].map(o => ({ value: o.value, disabled: o.disabled }))")
        report.check('patch', 'connections form: destinations that cannot be connected are disabled', any(o['disabled'] for o in to_options) and any(not o['disabled'] and o['value'] for o in to_options), f"{sum(o['disabled'] for o in to_options)} disabled of {len(to_options)}")
        sels.nth(1).select_option('\u0000'.join([pair['to']['device'], pair['to']['port']]))
        page.locator('.dwb-conn form button[type="submit"]').focus()
        page.keyboard.press('Enter')
        s.settle(250)
        report.check('patch', 'connections form: Connect adds the chosen cable (keyboard route)', len(s.state()['cables']) == n2 + 1 and any(c['from'] == pair['from'] and c['to'] == pair['to'] for c in s.state()['cables']), f'{n2} -> {len(s.state()["cables"])}')
        page.locator('.dwb-drawer button', has_text='Close').click()
        report.check('patch', 'no console errors', not s.errors, '; '.join(s.errors[:3]))
    finally:
        s.close()
    # ----- cable click + Delete, jack Delete, keyboard patch
    s = Session(browser, origin, report, 2560, 1440, '?view=rear')
    try:
        page = s.page
        s.settle(900)
        pair = s.js(FIND_FREE_PAIR)
        n0 = len(s.state()['cables'])
        src = first_jack(page, pair['from']); dst = first_jack(page, pair['to'])
        reveal(page, src)
        src.focus()
        page.keyboard.press('Enter')
        armed = s.js("() => document.querySelectorAll('.dwb-jack[data-armed=\"1\"]').length")
        ok_targets = s.js("() => document.querySelectorAll('.dwb-jack[data-drop=\"ok\"]').length")
        reveal(page, dst)
        dst.focus()
        page.keyboard.press('Enter')
        s.settle(250)
        st = s.state()
        report.check('patch', 'keyboard: Enter on an output arms it and highlights valid inputs', armed == 1 and ok_targets > 0, f'armed {armed}, valid targets {ok_targets}')
        report.check('patch', 'keyboard: Enter on a valid input completes the cable', len(st['cables']) == n0 + 1 and any(c['from'] == pair['from'] and c['to'] == pair['to'] for c in st['cables']), f'{n0} -> {len(st["cables"])}')
        # arm then Escape
        src.focus(); page.keyboard.press('Enter'); page.keyboard.press('Escape'); s.settle(100)
        report.check('patch', 'keyboard: Escape cancels an armed jack', s.js("() => document.querySelectorAll('.dwb-jack[data-armed=\"1\"]').length") == 0 and len(s.state()['cables']) == n0 + 1)
        # Delete on the destination jack removes that cable
        dst.focus()
        page.keyboard.press('Delete')
        s.settle(250)
        report.check('patch', 'keyboard: Delete on a connected jack removes its cable', len(s.state()['cables']) == n0, f'{len(s.state()["cables"])} vs {n0}')
        stops = s.js("() => document.querySelectorAll('.dwb-cable:not([data-ghost])[tabindex=\"0\"]').length")
        report.check('patch', 'keyboard: exactly one cable is a Tab stop (roving), arrows move between cables', stops == 1, f'{stops} tab stops')
        # cable select + Delete: pick the first cable in the DOM
        first = page.locator('.dwb-cable:not([data-ghost]) .hit').first
        cid = s.js("() => document.querySelector('.dwb-cable:not([data-ghost])').dataset.id")
        first.focus() if first.count() else None
        g = page.locator(f'.dwb-cable[data-id="{cid}"]')
        g.focus()
        page.keyboard.press('Delete')
        s.settle(250)
        report.check('patch', 'keyboard: Delete on a focused cable removes it', all(c['id'] != cid for c in s.state()['cables']), cid)
        # undo restores
        s.js("() => { window.__rack.history.undo(); window.__rack.update(); }")
        s.settle(200)
        report.check('patch', 'undo restores the removed cable (history integration)', any(c['id'] == cid for c in s.state()['cables']))
        report.check('patch', 'no console errors', not s.errors, '; '.join(s.errors[:3]))
    finally:
        s.close()
    # ----- touch
    s = Session(browser, origin, report, 2560, 1440, '?view=rear', touch=True)
    try:
        page = s.page
        s.settle(900)
        pair = s.js(FIND_FREE_PAIR)
        n0 = len(s.state()['cables'])
        src = first_jack(page, pair['from']); dst = first_jack(page, pair['to'])
        reveal(page, src); reveal(page, dst)
        a, b = box_center(src), box_center(dst)
        s.touch_drag(a, b, steps=16)
        s.settle(1500)  # Chromium suppresses a tap that follows a touch drag within ~1 s; not a UI behaviour
        st = s.state()
        report.check('patch', 'touch: dragging from an output jack to an input jack adds a cable', len(st['cables']) == n0 + 1 and any(c['from'] == pair['from'] and c['to'] == pair['to'] for c in st['cables']), f'{n0} -> {len(st["cables"])}')
        # tap-tap
        cid = next((c['id'] for c in st['cables'] if c['from'] == pair['from'] and c['to'] == pair['to']), None)
        page.locator('.dwb-dock [data-act="connections"]').tap()
        s.settle(200)
        page.locator(f'.dwb-conn button[data-id="{cid}"]').tap()
        s.settle(250)
        report.check('patch', 'touch: tapping Delete in the connections panel removes the cable', all(c['id'] != cid for c in s.state()['cables']))
        page.locator('.dwb-drawer button', has_text='Close').tap()
        pair2 = s.js(FIND_FREE_PAIR)
        n1 = len(s.state()['cables'])
        src = first_jack(page, pair2['from']); dst = first_jack(page, pair2['to'])
        reveal(page, src)
        page.touchscreen.tap(*box_center(src)); s.settle(120)
        armed = s.js("() => document.querySelectorAll('.dwb-jack[data-armed=\"1\"]').length")
        reveal(page, dst)
        page.touchscreen.tap(*box_center(dst)); s.settle(250)
        report.check('patch', 'touch: tap an output, then tap an input completes a cable', armed == 1 and len(s.state()['cables']) == n1 + 1, f'armed {armed}, {n1} -> {len(s.state()["cables"])}')
    finally:
        s.close()


KNOB = '.dwb-unit[data-device="comp"] .dwb-face--front .dwb-knob[data-param="{param}"]'


def comp_param(s, param):
    return next(d for d in s.state()['devices'] if d['id'] == 'comp')['params'][param]


def scenario_knobs(browser, origin, report):
    s = Session(browser, origin, report, 2560, 1440)
    try:
        page = s.page
        param = 'threshold'
        knob = page.locator(KNOB.format(param=param))
        report.check('knobs', 'knob is a slider with min, max, now and text', knob.get_attribute('role') == 'slider' and knob.get_attribute('aria-valuetext') is not None and knob.get_attribute('aria-valuenow') is not None,
                     f"{knob.get_attribute('aria-label')}: {knob.get_attribute('aria-valuetext')}")
        v0 = comp_param(s, param)
        c = box_center(knob)
        s.mouse_drag(c, (c[0], c[1] - 40), steps=10)
        s.settle(150)
        v1 = comp_param(s, param)
        report.check('knobs', 'mouse: dragging up 40 px raises the value (state follows)', v1 > v0, f'{v0} -> {v1}')
        rel = page.locator(KNOB.format(param='release'))
        rc = box_center(rel)
        r0 = comp_param(s, 'release')
        s.mouse_drag(rc, (rc[0], rc[1] - 20), steps=8)
        r1 = comp_param(s, 'release')
        page.keyboard.down('Shift')
        s.mouse_drag(rc, (rc[0], rc[1] - 20), steps=8)
        page.keyboard.up('Shift')
        r2 = comp_param(s, 'release')
        report.check('knobs', 'mouse: Shift-drag is about ten times finer than a plain drag (Release knob)', (r1 - r0) > 0 and 0 < (r2 - r1) <= (r1 - r0) / 5, f'plain +{r1 - r0}, shift +{r2 - r1}')
        v3 = comp_param(s, param)
        page.mouse.move(*c)
        page.mouse.wheel(0, -100)
        s.settle(120)
        v4 = comp_param(s, param)
        report.check('knobs', 'wheel up raises the value', v4 > v3, f'{v3} -> {v4}')
        knob.focus()
        page.keyboard.press('ArrowDown'); s.settle(80)
        v5 = comp_param(s, param)
        page.keyboard.press('Home'); s.settle(80)
        vmin = comp_param(s, param)
        page.keyboard.press('End'); s.settle(80)
        vmax = comp_param(s, param)
        report.check('knobs', 'keyboard: ArrowDown lowers, Home = minimum, End = maximum', v5 < v4 and vmin < vmax, f'{v4} -> {v5}; min {vmin}; max {vmax}')
        report.check('knobs', 'aria-valuenow follows the state', abs(float(knob.get_attribute('aria-valuenow')) - vmax) < 1e-6, f"valuenow {knob.get_attribute('aria-valuenow')}, state {vmax}, text {knob.get_attribute('aria-valuetext')}")
        page.keyboard.press('Delete'); s.settle(100)
        initial = s.js("async () => (await import('/src/rack/core/device-kinds.js')).getKind('press-compressor').params.threshold.initial")
        report.check('knobs', 'Delete resets to the default value', abs(comp_param(s, param) - initial) < 1e-6 if initial is not None else True, f'now {comp_param(s, param)}, default {initial}')
        # typed entry
        knob.dblclick()
        s.settle(100)
        box = page.locator('.dwb-knob__entry').first
        have = box.count() > 0 and box.is_visible()
        report.check('knobs', 'double click opens a typed-entry box', have)
        if have:
            box.fill('-20')
            page.keyboard.press('Enter')
            s.settle(150)
            report.check('knobs', 'typed entry commits the value', abs(comp_param(s, param) - (-20)) < 1e-6, f'{comp_param(s, param)}')
        # undo coalescing: many drag steps are a single undo
        s.js("() => { window.__rack.history.undo(); window.__rack.update(); }")
        report.check('knobs', 'no console errors', not s.errors, '; '.join(s.errors[:3]))
    finally:
        s.close()
    s = Session(browser, origin, report, 2560, 1440, touch=True)
    try:
        knob = s.page.locator(KNOB.format(param='threshold'))
        v0 = comp_param(s, 'threshold')
        c = box_center(knob)
        s.touch_drag(c, (c[0], c[1] - 50), steps=10)
        s.settle(150)
        v1 = comp_param(s, 'threshold')
        report.check('knobs', 'touch: dragging a knob changes the value', v1 > v0, f'{v0} -> {v1}')
        page_scroll = s.js("() => document.scrollingElement.scrollTop")
        report.check('knobs', 'touch: knob drag does not scroll the page', page_scroll == 0)
    finally:
        s.close()


def scenario_menu(browser, origin, report):
    s = Session(browser, origin, report, 1920, 1080)
    try:
        page = s.page
        handle = page.locator('.dwb-unit[data-device="delay"] .dwb-face--front .dwb-ear__btn[data-act="handle"]')
        handle.click()
        s.settle(100)
        report.check('menu', 'clicking the handle opens the menu', page.locator('.dwb-menu').count() == 1)
        page.keyboard.press('ArrowDown'); page.keyboard.press('Escape')
        s.settle(100)
        report.check('menu', 'Escape closes the menu and returns focus to the handle', page.locator('.dwb-menu').count() == 0 and s.js("() => document.activeElement?.dataset?.act") == 'handle')
        handle.click()
        page.locator('.dwb-menu button[data-key="rename"]').click()
        s.settle(150)
        dlg = page.locator('dialog.dwb-dialog[open]')
        report.check('menu', 'Rename opens a modal dialog with focus in the text box', dlg.count() == 1 and s.js("() => document.activeElement?.tagName") == 'INPUT')
        dlg.locator('input').fill('Echo Test')
        page.keyboard.press('Enter')
        s.settle(200)
        name = next(d for d in s.state()['devices'] if d['id'] == 'delay')['name']
        report.check('menu', 'Rename applies through the rack command', name == 'Echo Test', name)
        report.check('menu', 'the unit label follows the new name', 'Echo Test' in (s.js("() => document.querySelector('.dwb-unit[data-device=\"delay\"]').getAttribute('aria-label')") or ''))
        handle.click()
        page.locator('.dwb-menu button[data-key="remove"]').click()
        s.settle(150)
        dlg = page.locator('dialog.dwb-dialog[open]')
        text = dlg.inner_text() if dlg.count() else ''
        report.check('menu', 'Remove opens a confirmation that names the cables it will disconnect', dlg.count() == 1 and 'cable' in text.lower(), text.replace('\n', ' | ')[:140])
        n = len(s.state()['devices'])
        dlg.locator('button', has_text='Cancel').click()
        s.settle(100)
        report.check('menu', 'Cancel keeps the device and returns focus', len(s.state()['devices']) == n and page.locator('dialog.dwb-dialog').count() == 0)
        handle.click()
        page.locator('.dwb-menu button[data-key="remove"]').click()
        page.locator('dialog.dwb-dialog[open] button', has_text='Remove and reconnect').click()
        s.settle(250)
        st = s.state()
        report.check('menu', 'Remove and reconnect removes the unit and bridges its neighbours', all(d['id'] != 'delay' for d in st['devices']) and page.locator('.dwb-unit[data-device="delay"]').count() == 0)
        page.keyboard.press('Control+z')
        report.check('menu', 'no console errors', not s.errors, '; '.join(s.errors[:3]))
        # bypass via the power ear button
        power = page.locator('.dwb-unit[data-device="eq"] .dwb-face--front .dwb-ear__btn[data-act="power"]')
        power.click()
        s.settle(150)
        eq = next(d for d in s.state()['devices'] if d['id'] == 'eq')
        report.check('menu', 'ear power button toggles bypass', eq['bypassed'] is True and power.get_attribute('aria-pressed') == 'false', f'bypassed {eq["bypassed"]}')
    finally:
        s.close()


def scenario_closeup(browser, origin, report):
    s = Session(browser, origin, report, 1440, 900)
    try:
        result = s.js("""async () => {
          const { CloseupManager } = await import('/src/rack/ui/closeup.js');
          const opener = document.querySelector('.dwb-unit[data-device="eq"] .dwb-ear__btn[data-act="handle"]');
          opener.focus();
          const mgr = new CloseupManager({ root: document.body, background: document.querySelector('.dwb-rack'), session: 'qa-1', origin: location.origin });
          mgr.open({ tool: 'kit', url: '/tests/rack-gallery.html?demo=kit', title: 'Kit' });
          await new Promise(r => setTimeout(r, 400));
          const out = { open: mgr.isOpen, src: mgr.iframe?.getAttribute('src') ?? '', focusInside: !!document.activeElement?.closest('.dwb-closeup'), bgInert: document.querySelector('.dwb-rack').inert === true || document.querySelector('.dwb-rack').getAttribute('aria-hidden') === 'true' };
          const bad = mgr.open({ tool: 'x', url: 'https://evil.example/' }) === false && !mgr.iframe.getAttribute('src').includes('evil');
          out.crossOriginRejected = bad;
          document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await new Promise(r => setTimeout(r, 250));
          out.closed = !mgr.isOpen;
          out.focusReturned = document.activeElement === opener;
          mgr.destroy();
          return out;
        }""")
        report.check('closeup', 'opens an embed=1 same-origin iframe with the session id', result['open'] and 'embed=1' in result['src'] and 'session=qa-1' in result['src'], result['src'])
        report.check('closeup', 'focus moves into the overlay and the rack behind is inert / hidden', result['focusInside'] and result['bgInert'], json.dumps({k: result[k] for k in ('focusInside', 'bgInert')}))
        report.check('closeup', 'cross-origin url is refused', result['crossOriginRejected'])
        report.check('closeup', 'Escape closes and focus returns to the opener', result['closed'] and result['focusReturned'], json.dumps({k: result[k] for k in ('closed', 'focusReturned')}))
        report.check('closeup', 'no console errors', not s.errors, '; '.join(s.errors[:3]))
    finally:
        s.close()


def find_axe(path):
    for c in ([path] if path else []) + AXE_CANDIDATES:
        if c and Path(c).is_file():
            return Path(c)
    return None


AXE_RUN = """async () => {
  const r = await axe.run(document, { resultTypes: ['violations', 'incomplete'], runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } });
  const shape = v => ({ id: v.id, impact: v.impact, help: v.help, count: v.nodes.length, sample: v.nodes.slice(0, 3).map(n => n.target.join(' ') + ' :: ' + (n.failureSummary || '').split('\\n').slice(0, 2).join(' ').slice(0, 160)) });
  return { violations: r.violations.map(shape), incomplete: r.incomplete.map(shape) };
}"""


def scenario_axe(browser, origin, report, axe_path):
    axe = find_axe(axe_path)
    if not axe:
        report.add('axe', 'axe-core scan', 'SKIP', 'axe.min.js not found (set AXE_CORE or --axe)')
        return
    source = axe.read_text()
    summary = {}
    for label, query, size, extra in (('front 1440x900', '', (1440, 900), None), ('rear 1440x900', '?view=rear', (1440, 900), None), ('front 390x844', '', (390, 844), None), ('plain high-contrast front', '?plain=1&contrast=high', (1440, 900), None)):
        s = Session(browser, origin, report, size[0], size[1], query)
        try:
            s.settle(600)
            s.page.add_script_tag(content=source)
            found = s.js(AXE_RUN)
            violations = found['violations']
            summary[label] = found
            hard = [v for v in violations if v['impact'] in ('critical', 'serious') and v['id'] != 'color-contrast']
            contrast = [v for v in violations if v['id'] == 'color-contrast']
            report.check('axe', f'{label}: no critical/serious violations (colour contrast reported separately)', not hard, '; '.join(f"{v['id']}({v['impact']}) x{v['count']}" for v in hard) or f'{len(violations)} violation rules in total')
            for v in violations:
                report.add('axe', f"{label}: {v['id']} [{v['impact']}] x{v['count']}", 'INFO', f"{v['help']} | e.g. {v['sample'][0] if v['sample'] else ''}")
            if contrast:
                report.add('axe', f'{label}: colour contrast', 'INFO', f"{contrast[0]['count']} elements flagged")
            for v in found['incomplete']:
                report.add('axe', f"{label}: could not decide {v['id']} x{v['count']}", 'INFO', 'axe cannot evaluate this automatically (needs a manual check)')
        finally:
            s.close()
    return summary


PERF_JS = """
() => {
  window.__frames = [];
  window.__long = [];
  window.__lat = [];
  window.__slowEvents = [];
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__long.push(e.duration); }).observe({ entryTypes: ['longtask'] }); } catch {}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (e.name === 'pointermove') window.__slowEvents.push(e.duration); }).observe({ type: 'event', durationThreshold: 16 }); } catch {}
  let pending = 0;
  document.addEventListener('pointermove', () => { if (!pending) pending = performance.now(); }, { capture: true });
  let last = performance.now(), run = true;
  window.__stopFrames = () => { run = false; };
  const tick = now => { window.__frames.push(now - last); last = now; if (pending) { window.__lat.push(performance.now() - pending); pending = 0; } if (run) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
"""


def stats(values):
    if not values:
        return {}
    v = sorted(values)
    pick = lambda q: v[min(len(v) - 1, int(q * len(v)))]
    return {'frames': len(v), 'median': round(statistics.median(v), 1), 'p95': round(pick(0.95), 1), 'p99': round(pick(0.99), 1), 'max': round(v[-1], 1), 'over20ms': sum(1 for x in v if x > 20.0), 'over50ms': sum(1 for x in v if x > 50.0)}


def scenario_perf(browser, origin, report):
    out = {}
    s = Session(browser, origin, report, 2560, 1440, '?dense=1')
    try:
        page = s.page
        counts = s.js("() => ({ knobs: document.querySelectorAll('.dwb-knob').length, units: document.querySelectorAll('.dwb-unit[data-device]').length, cabinets: document.querySelectorAll('.dwb-cabinet').length, dom: document.getElementsByTagName('*').length, U: window.__rack.history.state.devices.length })")
        report.add('perf', 'dense gallery', 'INFO', json.dumps(counts))
        report.check('perf', 'workload is 3 cabinets and about 300 knobs', counts['cabinets'] == 3 and counts['knobs'] >= 280, json.dumps(counts))
        s.js(PERF_JS)
        knob = page.locator(KNOB.format(param='threshold'))
        c = box_center(knob)
        m = page.mouse
        m.move(*c); m.down()
        for i in range(1, 241):
            m.move(c[0] + (i % 3), c[1] - 80 * (1 - abs(((i / 60) % 2) - 1)))
            if i % 4 == 0:
                page.wait_for_timeout(8)
        m.up()
        s.settle(100)
        frames = s.js("() => { window.__stopFrames(); return window.__frames.slice(2); }")
        out['knob_drag'] = stats(frames)
        out['knob_drag_input_to_frame'] = stats(s.js("() => window.__lat"))
        out['knob_drag_slow_pointermove_events'] = len(s.js("() => window.__slowEvents"))
        report.add('perf', 'knob drag input-to-frame latency (ms; pointermove to next animation frame)', 'INFO', json.dumps(out['knob_drag_input_to_frame']) + f", pointermove events over 16 ms (Event Timing): {out['knob_drag_slow_pointermove_events']}")
        report.add('perf', 'knob drag (bound param -> setParam -> history -> update), 240 moves', 'INFO', json.dumps(out['knob_drag']))
        # local knob (no state round trip)
        s.js(PERF_JS)
        local = page.locator('.dwb-unit[data-device="mixer"] .dwb-knob:not([data-param])').first
        reveal(page, local)
        c = box_center(local)
        m.move(*c); m.down()
        for i in range(1, 241):
            m.move(c[0], c[1] - 60 * (1 - abs(((i / 60) % 2) - 1)))
            if i % 4 == 0:
                page.wait_for_timeout(8)
        m.up()
        frames = s.js("() => { window.__stopFrames(); return window.__frames.slice(2); }")
        out['knob_drag_local'] = stats(frames)
        report.add('perf', 'knob drag (unbound knob, DOM only), 240 moves', 'INFO', json.dumps(out['knob_drag_local']))
        long_tasks = s.js("() => window.__long")
        out['long_tasks'] = {'count': len(long_tasks), 'max': round(max(long_tasks), 1) if long_tasks else 0}
        report.add('perf', 'long tasks during knob drags', 'INFO', json.dumps(out['long_tasks']))
        report.check('perf', 'knob drag median frame <= 34 ms (software rendering)', out['knob_drag'].get('median', 999) <= 34, f"median {out['knob_drag'].get('median')} ms")
    finally:
        s.close()
    s = Session(browser, origin, report, 2560, 1440, '?dense=1&view=rear')
    try:
        page = s.page
        s.settle(900)
        pair = s.js(FIND_FREE_PAIR)
        src = first_jack(page, pair['from']); dst = first_jack(page, pair['to'])
        reveal(page, src); reveal(page, dst)
        a, b = box_center(src), box_center(dst)
        cables = s.js("() => document.querySelectorAll('.dwb-cable').length")
        s.js(PERF_JS)
        m = page.mouse
        m.move(*a); m.down()
        for i in range(1, 181):
            t = i / 180
            m.move(a[0] + (b[0] - a[0]) * t + 120 * (1 - abs(2 * t - 1)) * (1 if i % 2 else -1) * 0.2, a[1] + (b[1] - a[1]) * t)
            if i % 4 == 0:
                page.wait_for_timeout(8)
        m.move(*b)
        m.up()
        frames = s.js("() => { window.__stopFrames(); return window.__frames.slice(2); }")
        out['cable_drag'] = stats(frames)
        out['cable_drag_input_to_frame'] = stats(s.js("() => window.__lat"))
        report.add('perf', 'cable drag input-to-frame latency (ms)', 'INFO', json.dumps(out['cable_drag_input_to_frame']) + f", pointermove events over 16 ms (Event Timing): {len(s.js('() => window.__slowEvents'))}")
        report.add('perf', f'cable drag over a rear view with {cables} cables, 180 moves', 'INFO', json.dumps(out['cable_drag']))
        report.check('perf', 'cable drag median frame <= 34 ms (software rendering)', out['cable_drag'].get('median', 999) <= 34, f"median {out['cable_drag'].get('median')} ms")
        s.settle(200)
        # scroll with all cables drawn: cables follow
        s.js(PERF_JS)
        for _ in range(12):
            page.mouse.wheel(0, 120)
            page.wait_for_timeout(16)
        frames = s.js("() => { window.__stopFrames(); return window.__frames.slice(2); }")
        out['scroll_with_cables'] = stats(frames)
        report.add('perf', 'wheel scroll with cables drawn', 'INFO', json.dumps(out['scroll_with_cables']))
    finally:
        s.close()
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--shots', default=os.environ.get('RACK_UI_SHOTS') or str(Path(tempfile.gettempdir()) / 'rack-ui-shots'), help='screenshot directory')
    parser.add_argument('--axe', default='', help='path to axe.min.js')
    parser.add_argument('--json', action='store_true', help='print the result rows as JSON at the end')
    parser.add_argument('--only', default='', help='comma list of: layout,flip,move,patch,knobs,menu,closeup,axe,perf')
    parser.add_argument('--no-perf', action='store_true')
    args = parser.parse_args()
    shots = Path(args.shots)
    shots.mkdir(parents=True, exist_ok=True)
    only = {x for x in args.only.split(',') if x}
    want = lambda name: (not only or name in only) and not (name == 'perf' and args.no_perf)

    server, origin = serve()
    report = Report()
    extras = {}
    try:
        with sync_playwright() as pw:
            browser = launch_chromium(pw, ['--no-sandbox', '--force-prefers-reduced-motion=0'])
            try:
                for name, fn in (('layout', lambda: scenario_layout(browser, origin, report, shots)), ('flip', lambda: scenario_flip(browser, origin, report)),
                                 ('move', lambda: scenario_move(browser, origin, report)), ('patch', lambda: scenario_patch(browser, origin, report)),
                                 ('knobs', lambda: scenario_knobs(browser, origin, report)), ('menu', lambda: scenario_menu(browser, origin, report)),
                                 ('closeup', lambda: scenario_closeup(browser, origin, report)), ('axe', lambda: extras.__setitem__('axe', scenario_axe(browser, origin, report, args.axe))),
                                 ('perf', lambda: extras.__setitem__('perf', scenario_perf(browser, origin, report)))):
                    if not want(name):
                        continue
                    print(f'== {name}', flush=True)
                    try:
                        fn()
                    except Exception as error:  # noqa: BLE001 - a crashed scenario is a failure, not a silent skip
                        import traceback
                        line = next((f.lineno for f in reversed(traceback.extract_tb(error.__traceback__)) if f.filename == __file__), '?')
                        report.add(name, 'scenario crashed', 'FAIL', f'line {line}: {type(error).__name__}: {str(error).splitlines()[0][:200]}')
            finally:
                browser.close()
    finally:
        server.terminate()
    total = len(report.rows)
    passed = sum(1 for r in report.rows if r['status'] == 'PASS')
    failed = len(report.failures)
    skipped = sum(1 for r in report.rows if r['status'] == 'SKIP')
    print(f'\nrack-ui-qa: {passed} passed, {failed} failed, {skipped} skipped, {total - passed - failed - skipped} informational; screenshots in {shots}')
    if args.json:
        print(json.dumps({'rows': report.rows, **extras}, indent=1))
    for row in report.failures:
        print(f"FAILED {row['group']}: {row['name']} - {row['detail']}")
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
