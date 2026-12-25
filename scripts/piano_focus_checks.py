"""Piano Roll keyboard focus checks: one Tab stop, roving targets, visibility, no focus-only writes.

Run: python scripts/piano_focus_checks.py chromium|firefox|webkit [--origin http://host:port]
Without --origin a local server is started and stopped again.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PREVIEW_ANCHOR = 'preview(pitch, velocity = 0.8, duration = 0.3) {'

# Identity of the focused grid control, plus whether all of it can be seen and hit.
FOCUS = """() => {
    const el = document.activeElement;
    const grid = document.querySelector('#piano-grid');
    if (!grid.contains(el)) return {inside: false, id: el.id};
    const scroller = document.querySelector('#piano-scroll');
    const audition = el.hasAttribute('data-audition');
    const r = el.getBoundingClientRect(), s = scroller.getBoundingClientRect();
    const left = s.left + scroller.clientLeft + (audition ? 0 : grid.querySelector('.piano-key').getBoundingClientRect().width);
    const top = s.top + scroller.clientTop + grid.querySelector('.piano-ruler').getBoundingClientRect().height;
    const inScroller = r.left >= left - 1 && r.top >= top - 1
        && r.right <= s.left + scroller.clientLeft + scroller.clientWidth + 1
        && r.bottom <= s.top + scroller.clientTop + scroller.clientHeight + 1;
    const inWindow = r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
    return {inside: true, pitch: Number(el.dataset.audition ?? el.dataset.pitch),
        step: audition ? -1 : Number(el.dataset.step), visible: inScroller && inWindow && hit,
        stops: grid.querySelectorAll('[tabindex="0"]').length, tab: el.tabIndex};
}"""

STORED = """async () => {
    const db = await new Promise((ok, bad) => { const r = indexedDB.open('daewaeb-bridge-snapshots');
        r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const store = db.transaction('snapshots').objectStore('snapshots');
    const get = r => new Promise((ok, bad) => { r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
    const all = await Promise.all([get(store.getAllKeys()), get(store.getAll())]);
    db.close();
    return JSON.stringify(all);
}"""


def _open(context, origin, errors, query=''):
    """Open the piano roll with a recorder in front of the controller's preview()."""
    page = context.new_page()
    page.on('pageerror', lambda error: errors.append(str(error)))

    def record_preview(route):
        response = route.fetch()
        body = response.text()
        assert body.count(PREVIEW_ANCHOR) == 1
        body = body.replace(PREVIEW_ANCHOR, PREVIEW_ANCHOR + ' (globalThis.__previews ||= []).push(pitch);')
        route.fulfill(response=response, body=body)

    page.route('**/src/core/tool-controller.js', record_preview)
    page.goto(origin + '/piano-roll/' + query, wait_until='domcontentloaded')
    expect(page.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
    expect(page.locator('#tool-app')).not_to_have_attribute('aria-busy', 'true')
    return page


def _previews(page):
    return page.evaluate('globalThis.__previews || []')


def _focused(page, pitch, step):
    state = page.evaluate(FOCUS)
    assert state['inside'] and (state['pitch'], state['step']) == (pitch, step), (state, pitch, step)
    assert state['visible'] and state['stops'] == 1 and state['tab'] == 0, state
    return state


def _press(page, key, pitch, step):
    page.keyboard.press(key)
    _focused(page, pitch, step)


def _single_tab_stop(page, pitch, step):
    page.locator('#clear-notes').focus()
    page.keyboard.press('Tab')
    _focused(page, pitch, step)
    page.keyboard.press('Tab')
    after = page.evaluate(FOCUS)
    assert not after['inside'], f'a second Tab stop inside the grid: {after}'
    page.keyboard.press('Shift+Tab')
    _focused(page, pitch, step)
    page.keyboard.press('Shift+Tab')
    expect(page.locator('#clear-notes')).to_be_focused()


def _walk_every_target(page, low):
    page.keyboard.press('Control+Home')
    _focused(page, low + 24, -1)
    for row, pitch in enumerate(range(low + 24, low - 1, -1)):
        if row:
            _press(page, 'ArrowDown', pitch, 31 if row % 2 else -1)
        for step in (range(30, -2, -1) if row % 2 else range(0, 32)):
            _press(page, 'ArrowLeft' if row % 2 else 'ArrowRight', pitch, step)


def _edges(page, low):
    high = low + 24
    for key, pitch, step in [
        ('Control+Home', high, -1), ('ArrowUp', high, -1), ('ArrowLeft', high, -1),
        ('ArrowRight', high, 0), ('ArrowLeft', high, -1), ('End', high, 31), ('ArrowRight', high, 31),
        ('ArrowUp', high, 31), ('Home', high, 0), ('Control+End', low, 31), ('ArrowDown', low, 31),
        ('Home', low, 0), ('ArrowLeft', low, -1), ('ArrowDown', low, -1), ('ArrowUp', low + 1, -1),
    ]:
        _press(page, key, pitch, step)


def _roles_and_names(page, low):
    grid = page.get_by_role('grid', name='Eight-beat piano roll')
    expect(grid.get_by_role('gridcell')).to_have_count(800)
    expect(grid.get_by_role('rowheader')).to_have_count(25)
    expect(grid.get_by_role('button', name=re.compile('^Audition '))).to_have_count(25)
    octave = low // 12 - 1
    expect(grid.get_by_role('button', name=f'Audition C{octave}', exact=True)).to_have_count(1)
    expect(grid.get_by_role('rowheader', name=f'C{octave}', exact=True)).to_have_count(1)
    assert page.locator('#piano-grid [tabindex="0"]').count() == 1
    # Firefox makes any scroll box a Tab stop of its own unless it opts out.
    assert page.locator('#piano-scroll').get_attribute('tabindex') == '-1'


def _check_desktop(browser, origin):
    context = browser.new_context(accept_downloads=True)
    errors = []
    try:
        page = _open(context, origin, errors)
        project = page.evaluate("""async () => {
            const {createProject} = await import('/src/core/project.js');
            const p = createProject();
            return {...p, name: 'Focus fixture', notes: [], drums: [],
                settings: {...p.settings, autosave: true, autosaveMs: 500}};
        }""")
        page.locator('#project-file').set_input_files({
            'name': 'focus.daewaeb.json', 'mimeType': 'application/json',
            'buffer': json.dumps(project).encode()})
        expect(page.locator('#feedback')).to_contain_text('Project loaded.', timeout=15000)
        expect(page.locator('#piano-save-state')).to_have_text(re.compile(r'^Saved '), timeout=15000)

        def saved_file():
            with page.expect_download() as download:
                page.locator('#save-project').click()
            return Path(download.value.path()).read_bytes()

        bytes_before = saved_file()
        page.wait_for_timeout(1000)
        stored_before = page.evaluate(STORED)
        state_before = page.locator('#piano-save-state').text_content()
        history = lambda: [page.locator(f'#piano-{name}').is_enabled() for name in ('undo', 'redo')]
        history_before = history()

        for low in (48, 60):
            page.locator('#piano-range').focus()
            page.locator('#piano-range').select_option(str(low))
            expect(page.locator('#piano-range')).to_be_focused()
            _roles_and_names(page, low)
            _single_tab_stop(page, 60, 0)
            page.locator('#clear-notes').focus()
            page.keyboard.press('Tab')
            _edges(page, low)
            _single_tab_stop(page, low + 1, -1)
            page.locator('#clear-notes').focus()
            page.keyboard.press('Tab')
            page.keyboard.press('Control+Home')
            page.keyboard.press('Home')
            for _ in range(low + 24 - 60):
                page.keyboard.press('ArrowDown')
            _focused(page, 60, 0)

        for size in ({'width': 400, 'height': 240}, {'width': 854, 'height': 650}):
            page.set_viewport_size(size)
            page.locator('#clear-notes').focus()
            page.keyboard.press('Tab')
            _walk_every_target(page, 60)
            # Scrolled away, then Tab back in: the target is revealed again.
            last = page.evaluate(FOCUS)
            page.locator('#clear-notes').focus()
            page.evaluate("""() => { const s = document.querySelector('#piano-scroll');
                s.scrollTop = 0; s.scrollLeft = 0; scrollTo(0, 0); }""")
            page.keyboard.press('Tab')
            _focused(page, last['pitch'], last['step'])
        page.set_viewport_size({'width': 1280, 'height': 720})

        page.wait_for_timeout(1000)
        assert page.evaluate(STORED) == stored_before, 'focus movement wrote recovery data'
        assert page.locator('#piano-save-state').text_content() == state_before
        assert history() == history_before, 'focus movement changed undo history'
        assert saved_file() == bytes_before, 'focus movement changed the project'
        assert _previews(page) == [], 'focus movement auditioned a key'

        # Range change with focus in the grid keeps the step and clamps the pitch.
        page.locator('#piano-range').select_option('48')
        page.locator('#clear-notes').focus()
        page.keyboard.press('Tab')
        page.keyboard.press('Control+Home')
        page.keyboard.press('ArrowDown')
        page.keyboard.press('Control+End')
        _focused(page, 48, 31)
        page.evaluate("""() => { const s = document.querySelector('#piano-range');
            s.value = '60'; s.dispatchEvent(new Event('change')); }""")
        _focused(page, 60, 31)

        # Audition: exactly one preview per activation, pointer or keyboard, and no edit.
        key = page.locator('#piano-grid').get_by_role('button', name='Audition C4', exact=True)
        key.focus()
        page.keyboard.press('Enter')
        page.keyboard.press('Space')
        key.click()
        expect(page.locator('#engine-state')).to_have_text('running')
        assert _previews(page) == [60, 60, 60], _previews(page)
        _focused(page, 60, -1)
        expect(page.locator('#note-count')).to_have_text('0 notes')

        # Notes: one toggle, one history entry per activation.
        page.keyboard.press('ArrowRight')
        cell = page.locator('.note-cell[data-pitch="60"][data-step="0"]')
        for activation, selected in (('Enter', 'true'), ('Space', 'false')):
            page.keyboard.press(activation)
            expect(cell).to_have_attribute('aria-selected', selected)
        page.locator('#piano-undo').click()
        expect(cell).to_have_attribute('aria-selected', 'true')
        page.locator('#piano-undo').click()
        expect(cell).to_have_attribute('aria-selected', 'false')

        # A pointer click moves the single Tab stop.
        other = page.locator('.note-cell[data-pitch="67"][data-step="3"]')
        other.click()
        expect(other).to_have_attribute('aria-selected', 'true')
        expect(other).to_have_attribute('tabindex', '0')
        _single_tab_stop(page, 67, 3)
        assert not errors, errors
    finally:
        context.close()


def _check_touch_and_embed(browser, browser_name, origin):
    options = {'viewport': {'width': 390, 'height': 780}, 'has_touch': True}
    if browser_name != 'firefox':  # Firefox has no mobile emulation.
        options['is_mobile'] = True
    context = browser.new_context(**options)
    errors = []
    try:
        page = _open(context, origin, errors)
        page.locator('#clear-notes').tap()
        expect(page.locator('#note-count')).to_have_text('0 notes')
        cell = page.locator('.note-cell[data-pitch="60"][data-step="1"]')
        cell.tap()
        expect(cell).to_have_attribute('aria-selected', 'true')
        expect(cell).to_have_attribute('tabindex', '0')
        expect(page.locator('#note-count')).to_have_text('1 notes')
        cell.tap()
        expect(page.locator('#note-count')).to_have_text('0 notes')
        page.locator('#piano-grid').get_by_role('button', name='Audition C4', exact=True).tap()
        page.wait_for_function('(globalThis.__previews || []).length === 1')

        embedded = _open(context, origin, errors, '?embed=1')
        assert embedded.locator('html.dwb-embed').count() == 1
        assert embedded.locator('#piano-grid [tabindex="0"]').count() == 1
        embedded.locator('.note-cell[data-pitch="60"][data-step="0"]').focus()
        _press(embedded, 'ArrowLeft', 60, -1)
        _press(embedded, 'ArrowRight', 60, 0)
        _press(embedded, 'Control+End', 48, 31)
        assert not errors, errors
    finally:
        context.close()


def check_piano_focus(browser, origin):
    _check_desktop(browser, origin)
    _check_touch_and_embed(browser, browser.browser_type.name, origin)
    print('Piano Roll focus: one Tab stop, edge and full traversal, visibility, audition, single toggle, '
          'no focus-only writes, touch and embed: passed', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'])
    parser.add_argument('--origin')
    parser.add_argument('--executable')
    args = parser.parse_args()
    server = None
    origin = args.origin
    if not origin:
        server = subprocess.Popen(['node', 'scripts/serve.mjs'], cwd=ROOT, env={**os.environ, 'PORT': '0'},
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        origin = re.search(r'https?://[^\s/]+:\d+', server.stdout.readline()).group(0)
    try:
        with sync_playwright() as playwright:
            options = {'executable_path': args.executable} if args.executable else {}
            browser = getattr(playwright, args.browser).launch(**options)
            try:
                check_piano_focus(browser, origin)
            finally:
                browser.close()
    finally:
        if server:
            server.terminate()
            server.wait()
