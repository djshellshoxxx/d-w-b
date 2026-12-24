"""Rack at rest and Studio lists: a rack where nothing changes writes nothing, and a row under the pointer stays put.

    python scripts/rack_idle_checks.py ORIGIN

`check_rack_idle(browser, origin)` uses the real /bridge/ page with a real connected Mixer page, real pointer and key
input, and a MutationObserver (no CDP), so it runs in Chromium, Firefox and WebKit.
"""
import argparse
import re

from playwright.sync_api import expect, sync_playwright

SLOW = 15000
REST_MS = 1500
# What may change while nothing happens: only the age ("last seen 1.2 s ago") in the list of connected tools.
AT_REST = ('#peer-list .peer-item .dwb-dim',)

PROBE = """allowed => {
    const log = new Map();
    const reads = { rects: 0, styles: 0 };
    let on = false;
    const rect = Element.prototype.getBoundingClientRect, style = window.getComputedStyle;
    Element.prototype.getBoundingClientRect = function () { if (on) reads.rects++; return rect.call(this); };
    window.getComputedStyle = function (...args) { if (on) reads.styles++; return style.apply(window, args); };
    const text = nodes => [...nodes].map(n => n.textContent).join('');
    // The value a write left behind is the old value of the next write to the same place, or what is there now.
    const take = list => {
        const later = new Map();
        for (const r of [...list].reverse()) {
            const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
            const seen = later.get(r.target) ?? later.set(r.target, {}).get(r.target);
            const slot = r.type === 'attributes' ? r.attributeName : r.type;
            const next = slot in seen ? seen[slot] : r.type === 'attributes' ? r.target.getAttribute(slot) : r.target.data;
            const same = r.type === 'childList'
                ? r.addedNodes.length > 0 && [...r.addedNodes].every(n => n.nodeType === 3) && text(r.addedNodes) === text(r.removedNodes)
                : next === r.oldValue;
            seen[slot] = r.oldValue;
            if (!el || allowed.some(selector => el.closest(selector))) continue;
            const unit = el.closest('.dwb-unit')?.dataset.kind ?? (el.closest('dialog') ? 'studio' : 'page');
            const key = `${same ? 'same ' : ''}${unit} ${el.getAttribute('class') ?? el.id ?? el.localName} ${slot}`;
            log.set(key, (log.get(key) ?? 0) + 1);
        }
    };
    const observer = new MutationObserver(take);
    window.__rackProbe = {
        start() {
            log.clear(); reads.rects = reads.styles = 0; on = true;
            observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, characterDataOldValue: true, attributes: true, attributeOldValue: true });
        },
        stop() {
            take(observer.takeRecords()); observer.disconnect(); on = false;
            return { writes: Object.fromEntries([...log].sort((a, b) => b[1] - a[1])), reads: { ...reads } };
        }
    };
}"""


def _record(page, ms):
    page.evaluate('window.__rackProbe.start()')
    page.wait_for_timeout(ms)
    return page.evaluate('window.__rackProbe.stop()')


def _summary(seen):
    return f"{sum(seen['writes'].values())} writes, {seen['reads']} measurements, most of them {list(seen['writes'].items())[:8]}"


def _assert_rest(page, what, ms=REST_MS, tries=5):
    """More than one try: a compressor that starts up, or sound that rings out, really moves the meters for a moment."""
    for _ in range(tries):
        seen = _record(page, ms)
        if not seen['writes'] and not any(seen['reads'].values()):
            return
    raise AssertionError(f'{what}: {_summary(seen)}')


def _press(page, target):
    """A person's click: the button is held for a quarter of a second."""
    target.scroll_into_view_if_needed()
    box = target.bounding_box()
    page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
    page.mouse.down()
    page.wait_for_timeout(250)
    page.mouse.up()


def _connected_tool(context, page, origin, session):
    mixer = context.new_page()
    mixer.goto(f'{origin}/mixer/?session={session}', wait_until='domcontentloaded')
    expect(mixer.locator('#connection-state')).to_have_text('Standalone', timeout=SLOW)
    expect(mixer.locator('#project-name')).not_to_have_value('')
    mixer.locator('#connect').click()
    expect(mixer.locator('#connection-state')).to_have_text('Bridge connected', timeout=SLOW)
    page.bring_to_front()
    return mixer


def _disconnect(page, mixer):
    row = page.locator('#peer-list .peer-item')
    expect(row).to_have_attribute('data-state', 'connected', timeout=SLOW)
    button = row.get_by_role('button', name=re.compile('^Disconnect Mixer '))
    button.focus()
    button.evaluate('element => { window.__held = element; }')
    page.wait_for_timeout(350)
    held = 'window.__held.isConnected && document.activeElement === window.__held'
    assert page.evaluate(held), 'The Disconnect button was replaced and lost the keyboard focus'
    _press(page, button)
    expect(row).to_have_attribute('data-state', 'disconnected', timeout=2000)
    expect(mixer.locator('#connection-state')).to_have_text('Bridge disconnected', timeout=SLOW)
    expect(row).to_contain_text('disconnected')
    expect(button).to_have_attribute('aria-disabled', 'true')
    page.wait_for_timeout(300)
    assert page.evaluate(held), 'The Disconnect button lost the keyboard focus after it was used'


def _readings(page):
    return page.evaluate("""() => {
        const unit = kind => document.querySelector(`.dwb-unit[data-kind="${kind}"]`);
        return {
            playhead: unit('sequencer').querySelector('.dwb-scene path[data-key="play"]').getAttribute('d'),
            counter: unit('bridge').querySelector('.dwb-seg .dwb-sr').textContent,
            meter: unit('monitor').querySelector('.dwb-ladder').getAttribute('aria-valuenow'),
            lamp: unit('bridge').querySelector('.dwb-cell:has(> .dwb-btn[data-action="play"]) > .dwb-led').dataset.on
        };
    }""")


def _play_and_stop(page):
    # The delay repeats itself for half a minute after Stop, and its meter shows that: one repeat is enough here.
    page.evaluate("window.__dawRack.dispatch({ type: 'setParam', id: 'delay', param: 'feedback', value: 0 })")
    rest = _readings(page)
    assert rest['lamp'] == '0', rest
    page.locator('.dwb-unit[data-kind="bridge"] .dwb-btn[data-action="play"]').click()
    page.wait_for_function('() => window.__dawRack.stats().playing && window.__dawRack.stats().beat > 0', timeout=SLOW)
    seen = [_readings(page)]
    for _ in range(3):  # a notice that comes or goes changes the layout once; what the poll does shows every time
        page.evaluate('window.__rackProbe.start()')
        for _ in range(4):
            page.wait_for_timeout(250)
            seen.append(_readings(page))
        written = page.evaluate('window.__rackProbe.stop()')
        again = {key: count for key, count in written['writes'].items() if key.startswith('same ')}
        if not again and not any(written['reads'].values()):
            break
    for name in ('playhead', 'counter', 'meter'):
        assert len({reading[name] for reading in seen}) >= 3, f'The {name} does not move while playing: {seen}'
    assert seen[-1]['lamp'] == '1', seen
    assert not again, f'While playing, values that did not change were written again: {again}'
    assert not any(written['reads'].values()), f'While playing the cables were measured again: {written["reads"]}'
    page.locator('.dwb-unit[data-kind="bridge"] .dwb-btn[data-action="stop"]').click()
    page.wait_for_function('() => !window.__dawRack.stats().playing', timeout=SLOW)
    expect(page.locator('.dwb-unit[data-kind="bridge"] .dwb-cell:has(> .dwb-btn[data-action="play"]) > .dwb-led')).to_have_attribute('data-on', '0')
    _assert_rest(page, 'After Stop, with the audio engine running', ms=700, tries=10)


def _connections(page):
    """The Connections list and its two selects are not rebuilt under the pointer either."""
    page.locator('.dwb-dock [data-act="connections"]').click()
    button = page.locator('#dwb-connections button[data-id]').first
    button.focus()
    kept = page.evaluate("""() => {
        const rack = window.__dawRack, held = document.activeElement;
        const options = [...document.querySelectorAll('#dwb-connections option')];
        rack.dispatch({ type: 'setParam', id: 'delay', param: 'mix', value: 0.4 });
        const kept = options.length > 9 && options.every(option => option.isConnected);
        window.__held = held;
        rack.dispatch({ type: 'rename', id: rack.shown.cables.find(cable => cable.id === held.dataset.id).from.device, name: 'Renamed' });
        return kept;
    }""")
    assert kept, 'Turning a knob rebuilt the choices of the Connections form'
    expect(button).to_have_attribute('aria-label', re.compile('^Disconnect Renamed '), timeout=2000)
    assert page.evaluate('window.__held.isConnected && document.activeElement === window.__held'), 'The Delete button of a connection was replaced and lost the keyboard focus'
    page.keyboard.press('Escape')


def _cable_errors(page):
    """Distance from each drawn cable end to the jack it belongs to, where that jack is inside its cabinet."""
    return page.evaluate("""() => {
        const layer = document.querySelector('.dwb-cables').getBoundingClientRect();
        const showing = jack => (jack.closest('.dwb-unit').dataset.side === 'rear') === Boolean(jack.closest('.dwb-face--rear'));
        let checked = 0, worst = 0;
        for (const cable of window.__dawRack.shown.cables) {
            const group = document.querySelector(`.dwb-cable[data-id="${cable.id}"]`);
            for (const end of ['from', 'to']) {
                const jack = [...document.querySelectorAll(`.dwb-jack[data-device="${cable[end].device}"][data-port="${cable[end].port}"]`)].find(showing);
                const plug = group.querySelector(`.plug.shell[data-end="${end}"]`);
                if (!jack || group.style.display === 'none' || plug.style.display === 'none') continue;
                const r = jack.getBoundingClientRect(), c = jack.closest('.dwb-cabinet').getBoundingClientRect();
                const x = r.left + r.width / 2, y = r.top + r.height / 2;
                if (!r.width || x < c.left + 3 || x > c.right - 3 || y < c.top + 3 || y > c.bottom - 3) continue;
                checked++;
                worst = Math.max(worst, Math.hypot(Number(plug.getAttribute('x1')) + layer.left - x, Number(plug.getAttribute('y1')) + layer.top - y));
            }
        }
        return { checked, worst };
    }""")


def _cables_follow(page):
    """The cables are measured when something moves them, so every kind of movement has to be noticed."""
    page.locator('.dwb-dock [data-act="rear"]').click()
    page.wait_for_function("() => !document.querySelector('.dwb-rack').dataset.flipping && document.querySelector('.dwb-cable:not([style*=\"none\"])')", timeout=SLOW)

    def follows(what):
        for _ in range(20):
            page.wait_for_timeout(150)
            seen = _cable_errors(page)
            if seen['checked'] >= 4 and seen['worst'] < 1.5:
                return
        raise AssertionError(f'Cables do not end at their jacks after {what}: {seen}')

    follows('the flip to the rear')
    page.locator('.dwb-cabinet__scroll').first.evaluate('element => { element.scrollTop = 90; }')
    follows('scrolling a cabinet')
    page.set_viewport_size({'width': 1180, 'height': 860})
    follows('resizing the window')
    page.evaluate("window.__dawRack.dispatch({ type: 'collapse', id: 'synth' })")
    page.wait_for_timeout(800)
    follows('collapsing a unit')
    page.locator('.dwb-face--rear .dwb-padgroup:has(.dwb-jack)').first.evaluate("element => { element.style.minWidth = `${element.getBoundingClientRect().width + 24}px`; }")
    follows('a panel laid out anew')
    _assert_rest(page, 'Rear view', ms=1100)


PATHS = "() => [...document.querySelectorAll('.dwb-cable')].map(group => group.querySelector('path').getAttribute('d'))"


def _turned_out_of_view(page):
    """The browser pauses the turn of a unit that is out of view. Its cables must not stay at jacks in mid-turn."""
    def dispatch(command):
        page.evaluate('command => { window.__dawRack.dispatch(command); }', command)
        page.wait_for_timeout(700)
        page.wait_for_function("() => !document.querySelector('.dwb-rack').dataset.flipping", timeout=SLOW)

    dispatch({'type': 'collapse', 'id': 'bridge', 'value': True})
    page.set_viewport_size({'width': 390, 'height': 800})
    dispatch({'type': 'setView', 'view': 'front'})
    dispatch({'type': 'moveDevice', 'id': 'bridge', 'cabinet': page.evaluate('() => window.__dawRack.shown.cabinets.at(-1).id'), 'index': 0})
    dispatch({'type': 'setView', 'view': 'rear'})
    dispatch({'type': 'collapse', 'id': 'bridge', 'value': False})
    drawn = page.evaluate(PATHS)
    # Every redraw measures the jacks, which moves a paused turn on.
    for _ in range(8):
        page.evaluate("() => { document.querySelector('.dwb-rack').dispatchEvent(new Event('scroll')); }")
        page.wait_for_timeout(80)
    wrong = sum(before != after for before, after in zip(drawn, page.evaluate(PATHS), strict=True))
    assert drawn and not wrong, f'{wrong} of {len(drawn)} cables were drawn to a unit in mid-turn'


def check_rack_idle(browser, origin):
    session = 'rack-idle'
    context = browser.new_context(viewport={'width': 1400, 'height': 1000})
    try:
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(f'{origin}/bridge/?session={session}', wait_until='domcontentloaded')
        expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=SLOW)
        page.evaluate('window.__dawRack.ready')
        page.evaluate(PROBE, list(AT_REST))
        mixer = _connected_tool(context, page, origin, session)
        page.locator('#studio-open').press('Enter')
        expect(page.locator('dialog#studio')).to_be_visible(timeout=SLOW)
        expect(page.locator('#peer-list .peer-item')).to_have_count(1, timeout=SLOW)
        _assert_rest(page, 'Stopped rack with Studio open and a connected tool')
        _disconnect(page, mixer)
        mixer.close()
        page.keyboard.press('Escape')
        expect(page.locator('dialog#studio')).to_be_hidden()
        _play_and_stop(page)
        _connections(page)
        _cables_follow(page)
        _turned_out_of_view(page)
        assert not errors, errors
        print('Rack at rest: no writes and no measuring while nothing changes, live readings while playing, cables follow every move, a tool is disconnected with a real click and keeps the focus: passed', flush=True)
    finally:
        context.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('origin')
    with sync_playwright() as playwright:
        instance = playwright.chromium.launch()
        try:
            check_rack_idle(instance, parser.parse_args().origin.rstrip('/'))
        finally:
            instance.close()
