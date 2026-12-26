"""Single sticky transport, responsive focus clearance and native Play/Stop.

The default hosted check requires advancing native playback. --layout-only is an
explicit local diagnostic when no audio output is available, never a playback pass.
"""
import argparse
import os
from pathlib import Path
import re
import subprocess

from playwright.sync_api import expect, sync_playwright
from smoke_launch import launch_browser

ROOT = Path(__file__).resolve().parents[1]
STATE = """() => {
  const p = document.querySelector('.transport-panel'), r = p.getBoundingClientRect();
  const b = document.querySelector('#stop').getBoundingClientRect();
  return {top: r.top, height: r.height, stopTop: b.top, stopBottom: b.bottom,
    width: innerWidth, heightLimit: innerHeight, overflow: document.documentElement.scrollWidth > innerWidth,
    count: document.querySelectorAll('#stop').length, padding: parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop)};
}"""


def _assert_visible(page):
    state = page.evaluate(STATE)
    assert abs(state['top'] - 8) <= 1, state
    assert state['height'] <= state['heightLimit'] / 2 + 1, state
    assert state['stopTop'] >= state['top'] - 1 and state['stopBottom'] <= state['top'] + state['height'] + 1, state
    assert not state['overflow'] and state['count'] == 1, state
    assert state['padding'] >= state['height'] + 15, state


def check_sticky_transport(browser, origin, playback=True):
    for tool in ['piano-roll', 'mixer']:
        for width, height, embedded in [(1280, 900, False), (390, 844, False), (320, 480, False), (320, 240, False), (320, 480, True)]:
            context = browser.new_context(viewport={'width': width, 'height': height})
            try:
                page, errors = context.new_page(), []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.goto(origin + '/' + tool + '/' + ('?embed=1' if embedded else ''), wait_until='domcontentloaded')
                expect(page.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
                assert page.locator('.project-panel > .tool-projectbar').count() == 1
                assert page.locator('.tool-rack > .transport-panel > .tool-transport').count() == 1
                page.evaluate('scrollTo(0, 900)')
                page.wait_for_function('Math.abs(document.querySelector(".transport-panel").getBoundingClientRect().top - 8) <= 1')
                _assert_visible(page)
                # Secondary controls remain reachable inside a short toolbar; Stop stays in its sticky row.
                for position in [10000, 0]:
                    page.evaluate('value => document.querySelector(".transport-panel").scrollTop = value', position)
                    _assert_visible(page)
                for target in ['#bpm', '#position']:
                    page.locator(target).scroll_into_view_if_needed()
                    box = page.locator(target).bounding_box()
                    assert box and box['y'] >= 0 and box['y'] + box['height'] <= height, (target, box)
                    assert page.locator(target).evaluate('(e) => { const r=e.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===e; }'), target + ' covered by toolbar'
                if width == 320 and height == 480 and not embedded:
                    # Repeated reflow must not clone the transport or leave stale focus clearance.
                    for cycle in range(20):
                        page.set_viewport_size({'width': 320 + cycle % 2 * 40, 'height': height})
                        page.evaluate('scrollTo(0, 900)')
                        page.wait_for_function("""() => {
                            const r=document.querySelector('.transport-panel').getBoundingClientRect();
                            return Math.abs(r.top-8)<=1 && parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop)>=r.height+15;
                        }""")
                        _assert_visible(page)
                focus = '.note-cell[data-pitch="60"][data-step="0"]' if tool == 'piano-roll' else '#keys-mute'
                page.locator(focus).focus()
                page.wait_for_timeout(20)
                focused = page.evaluate("""() => {
                    const e = document.activeElement, r = e.getBoundingClientRect();
                    return {top: r.top, bottom: r.bottom, visible: document.elementFromPoint(r.x+r.width/2, r.y+r.height/2) === e,
                      toolbar: document.querySelector('.transport-panel').getBoundingClientRect().bottom};
                }""")
                assert focused['top'] >= focused['toolbar'] - 1 and focused['visible'], focused
                if playback and width == 1280:
                    page.locator('#play').click()
                    page.wait_for_function('document.querySelector("#position").textContent !== "001.1.00"', timeout=15000)
                    page.locator('#stop').click()
                    expect(page.locator('#position')).to_have_text('001.1.00')
                # A native top-layer dialog must remain above the sticky panel and retain focus.
                page.evaluate("""() => {
                    const d = document.createElement('dialog'); d.innerHTML = '<input aria-label="Dialog value">';
                    document.body.append(d); d.showModal(); d.querySelector('input').focus();
                }""")
                assert page.evaluate('document.activeElement.closest("dialog") !== null')
                page.keyboard.press('Escape')
                expect(page.locator('dialog[open]')).to_have_count(0)
                assert not errors, errors
            finally:
                context.close()
    print('Sticky transport: single controls, 1280/390/320px + embed and 240px short height, keyboard clearance, '
          'short toolbar reachability, 40 reflows and top-layer dialog passed; '
          + ('native Play/Stop passed' if playback else 'native Play/Stop UNRUN (layout-only)'), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'])
    parser.add_argument('--origin')
    parser.add_argument('--layout-only', action='store_true')
    args = parser.parse_args()
    server, origin = None, args.origin
    if not origin:
        server = subprocess.Popen(['node', 'scripts/serve.mjs'], cwd=ROOT,
                                  env={**os.environ, 'PORT': '0'}, stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, text=True)
        origin = re.search(r'https?://[^\s/]+:\d+', server.stdout.readline()).group(0)
    try:
        with sync_playwright() as playwright:
            browser = launch_browser(playwright, args.browser)
            try:
                check_sticky_transport(browser, origin, playback=not args.layout_only)
            finally:
                browser.close()
    finally:
        if server:
            server.terminate()
            server.wait()
