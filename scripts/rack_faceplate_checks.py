"""Faceplate layout regression: no readout or key may be cut off by its own panel.

Measures rendered geometry at common desktop and phone widths; lamps in a row must not overlap either. Scrollable rails
(the mixer strips) are exempt: content beyond their edge is reachable.
"""
import argparse

from playwright.sync_api import expect, sync_playwright

WIDTHS = ((1920, 1080), (1440, 900), (1366, 768), (1280, 800), (1024, 768), (390, 844))

CLIPPED = """deviceId => {
  const seen = new Set(), out = [];
  const targets = 'button, select, input:not([type=file]), .dwb-seg, .dwb-dev-vfdrow span:not(.name), svg.dwb-scene, .dwb-lcd, .dwb-dev-outlet';
  for (const unit of document.querySelectorAll('.dwb-unit')) {
    if (deviceId && unit.dataset.device !== deviceId) continue;
    for (const el of unit.querySelectorAll(targets)) {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height || getComputedStyle(el).visibility === 'hidden') continue;
      for (let parent = el.parentElement; parent && unit.contains(parent); parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        const scrolls = /auto|scroll/.test(style.overflowX + style.overflowY);
        if (scrolls) break;
        if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
        const edge = parent.getBoundingClientRect();
        const cut = Math.max(edge.left - box.left, box.right - edge.right, edge.top - box.top, box.bottom - edge.bottom);
        if (cut > 1.5) {
          const name = el.getAttribute('aria-label') || el.textContent.trim() || el.getAttribute('class');
          const key = unit.dataset.device + ': ' + name.slice(0, 40);
          if (!seen.has(key)) { seen.add(key); out.push(key + ' cut by ' + cut.toFixed(1) + 'px'); }
          break;
        }
      }
    }
    const lamps = [...unit.querySelectorAll('.dwb-dev-ledcell > :first-child')].map(el => el.getBoundingClientRect());
    lamps.slice(1).forEach((box, i) => {
      const last = lamps[i], over = last.right - box.left;
      if (box.width && box.top < last.bottom && last.top < box.bottom && box.left > last.left && over > .5) {
        out.push(unit.dataset.device + ': lamp ' + (i + 2) + ' covers its neighbour by ' + over.toFixed(1) + 'px');
      }
    });
  }
  return out;
}"""


def check_rack_faceplates(browser, origin):
    page = browser.new_page(viewport={'width': WIDTHS[0][0], 'height': WIDTHS[0][1]})
    try:
        page.goto(origin + '/bridge/?session=faceplates', wait_until='domcontentloaded')
        expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=15000)
        page.evaluate('window.__dawRack.ready')
        failures = {}
        for width, height in WIDTHS:
            page.set_viewport_size({'width': width, 'height': height})
            layout = 'compact' if width in (1024, 390) else 'rack'
            expect(page.locator('.dwb-cabinet').first).to_have_attribute('data-layout', layout)
            # The rack recomputes its unit scale on the next frames after a resize.
            page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
            # Rack units use content-visibility:auto. Offscreen descendants can
            # retain skipped/intrinsic geometry, particularly after a resize.
            # Qualify every panel while it is actually rendered, never waive a
            # clipped key merely because its unit was originally offscreen.
            clipped = []
            units = page.locator('.dwb-unit')
            measured = set()
            assert units.count() > 0, 'The rack must contain panels to qualify'
            for index in range(units.count()):
                unit = units.nth(index)
                device_id = unit.get_attribute('data-device')
                assert device_id, 'Every measured unit must have a stable device identity'
                assert device_id not in measured, f'Duplicate panel identity: {device_id}'
                measured.add(device_id)
                unit.scroll_into_view_if_needed()
                page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
                clipped.extend(page.evaluate(CLIPPED, device_id))
            if clipped:
                failures[width] = clipped
            counter = page.locator('.dwb-unit[data-device="bridge"] .dwb-screen .dwb-seg')
            expect(counter).to_be_visible()
        assert not failures, failures
        print('Rack faceplates at six widths: bar/beat counter, keys, readouts and plugin controls all inside their panels: passed', flush=True)
    finally:
        page.close()


if __name__ == '__main__':
    from smoke_launch import launch_browser
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'], nargs='?', default='chromium')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = launch_browser(playwright, args.browser)
        try:
            check_rack_faceplates(browser, args.origin)
        finally:
            browser.close()
