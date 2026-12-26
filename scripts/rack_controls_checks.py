"""Rack front-panel controls: undo grouping, fine steps, quick keys and controls that honestly do nothing.

    python scripts/rack_controls_checks.py ORIGIN

`check_rack_controls(browser, origin)` uses the real /bridge/ page with real pointer, wheel and key input.
"""
import argparse

from playwright.sync_api import expect, sync_playwright


def _slider(page, kind, param):
    return page.locator(f'.dwb-unit[data-kind="{kind}"]').first.locator(f'[role=slider][data-param="{param}"]').first


def _center(control):
    control.scroll_into_view_if_needed()
    box = control.bounding_box()
    return box['x'] + box['width'] / 2, box['y'] + box['height'] / 2


def _drag(page, control, dy):
    x, y = _center(control)
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x, y + dy, steps=6)
    page.mouse.up()


def _value(control):
    return float(control.get_attribute('aria-valuenow'))


def _undo_grouping(page):
    knob = _slider(page, 'mixer', 'aux1-return')
    start = _value(knob)
    _drag(page, knob, -40)
    first = _value(knob)
    page.wait_for_timeout(900)
    _drag(page, knob, 60)
    second = _value(knob)
    assert len({start, first, second}) == 3, (start, first, second)
    for expected in (first, start):
        page.keyboard.press('Control+z')
        expect(knob).to_have_attribute('aria-valuenow', f'{expected:g}')


def _smallest_steps(page):
    attack = _slider(page, 'synth', 'attack')
    attack.focus()
    before = _value(attack)
    attack.press('ArrowUp')
    raised = _value(attack)
    assert raised > before, ('Attack ignores the arrow keys', before, raised)
    attack.press('ArrowDown')
    assert _value(attack) < raised, 'Attack cannot be lowered again'
    tempo = _slider(page, 'bridge', 'tempo')
    tempo.focus()
    before = _value(tempo)
    tempo.press('Shift+ArrowUp')
    expect(tempo).to_have_attribute('aria-valuenow', f'{before + 1:g}')
    page.mouse.move(*_center(tempo))
    page.keyboard.down('Control')
    page.mouse.wheel(0, -100)
    page.keyboard.up('Control')
    expect(tempo).to_have_attribute('aria-valuenow', f'{before + 2:g}')


def _no_effect(page):
    unit = page.locator('.dwb-unit[data-kind="sequencer"]').first
    knobs = [_slider(page, 'recorder', 'monitor'), _slider(page, 'bridge', 'hp-level'),
             *(unit.locator(f'[role=slider][aria-label="{name}"]') for name in ('Snap', 'Velocity'))]
    depth = 'JSON.stringify(window.__dawRack.undoDepth)'
    for knob in knobs:
        before, undo = _value(knob), page.evaluate(depth)
        _drag(page, knob, -60)
        page.mouse.wheel(0, -100)
        knob.focus()
        for key in ('ArrowUp', 'PageUp', 'End', 'Home', 'Delete', 'Enter'):
            knob.press(key)
        knob.dblclick(force=True)
        name = knob.get_attribute('aria-label')
        assert _value(knob) == before and page.evaluate(depth) == undo, f'{name} changed although it has no effect'
        assert knob.locator('input').count() == 0, f'{name} opened a value entry'
        assert knob.get_attribute('aria-disabled') == 'true' and knob.get_attribute('title'), f'{name} does not say why it is off'
    for tool in ('select', 'draw', 'erase'):
        key = unit.locator(f'[data-action="tool-{tool}"]')
        pressed = key.get_attribute('aria-pressed')
        key.click(force=True)
        assert key.get_attribute('aria-pressed') == pressed and key.get_attribute('aria-disabled') == 'true' and key.get_attribute('title')
    for kind in ('bridge', 'recorder'):
        jack = page.locator(f'.dwb-unit[data-kind="{kind}"] button.dwb-jack[data-port="headphone"]').first
        assert 'No feed' in (jack.get_attribute('title') or ''), f'{kind} Phones jack does not say that it carries nothing'


# Keys that are waiting while the page is busy arrive one after the other, before any of its timers.
KEYS_AT_ONCE = """keys => {
    for (const key of keys) document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {bubbles: true, cancelable: true, ...key}));
}"""


def _quick_keys(page):
    """The next key or press reaches the control the user went to, however quickly it comes."""
    low, mid = (_slider(page, 'contour-eq', param) for param in ('low', 'mid'))
    for leave in (lambda: page.keyboard.press('Tab'), lambda: mid.evaluate('knob => knob.focus()')):
        low.press('Enter')
        page.keyboard.type('3')
        leave()
        expect(low).to_have_attribute('aria-valuenow', '3')
        expect(low).not_to_be_focused()
        low.press('Delete')
    order = 'JSON.stringify(window.__dawRack.state.cabinets)'
    unit = page.locator('.dwb-unit[data-kind="contour-eq"]')
    handle = unit.locator('.dwb-ear__btn[data-act="handle"]:visible')
    start = page.evaluate(order)
    handle.focus()
    page.evaluate(KEYS_AT_ONCE, [{'key': 'ArrowDown', 'altKey': True}])
    moved = page.evaluate(order)
    assert moved != start
    page.evaluate(KEYS_AT_ONCE, [{'key': 'ArrowUp', 'altKey': True}, {'key': 'ArrowDown', 'altKey': True}])
    assert page.evaluate(order) == moved, 'the second of two quick moves was lost'
    expect(handle).to_be_focused()
    handle.click()
    page.locator('.dwb-menu [data-key="move"]').click()
    page.evaluate(KEYS_AT_ONCE, [{'key': 'ArrowUp'}, {'key': 'Enter'}, {'key': 'm'}])
    expect(page.locator('.dwb-menu')).to_have_count(1)
    page.keyboard.press('Escape')
    assert page.evaluate(order) == start
    # The same on the rear, once the unit has turned. Upwards it is this unit that moves in the page.
    page.evaluate(KEYS_AT_ONCE, [{'key': 'f'}])
    expect(unit).to_have_attribute('data-side', 'rear')
    front = unit.locator('.dwb-face--front .dwb-ear__btn[data-act="handle"]')
    page.wait_for_function("handle => getComputedStyle(handle).visibility === 'hidden'", arg=front.element_handle())
    expect(handle).to_have_count(1)
    handle.focus()
    page.evaluate(KEYS_AT_ONCE, [{'key': 'ArrowUp', 'altKey': True}, {'key': 'ArrowDown', 'altKey': True}])
    expect(handle).to_be_focused()
    assert page.evaluate(order) == start
    unit.press('f')
    expect(unit).to_have_attribute('data-side', 'front')


def _quick_edits_from_effects(page, origin):
    """A linked Effects page shows an edit when the rack does; edits made before that are kept and count on from it."""
    fx = page.context.new_page()
    # Drop one real command explicitly instead of racing navigation against the client's lost-host timer.
    # The rest still uses native BroadcastChannel delivery and real controls; the probe observes host identity.
    fx.add_init_script("""(() => {
        const post = BroadcastChannel.prototype.postMessage;
        window.__rackCommandProbe = {dropNext: false, dropped: 0, host: null};
        BroadcastChannel.prototype.postMessage = function(message) {
            const probe = window.__rackCommandProbe;
            if (probe.dropNext && message?.app === 'daewaeb' && message.proto === 'rack'
                && message.session === 'rack-controls' && message.type === 'rack-command') {
                probe.dropNext = false;
                probe.dropped++;
                return;
            }
            return post.call(this, message);
        };
        const channel = new BroadcastChannel('daewaeb-rack:rack-controls');
        channel.onmessage = ({data}) => {
            if (data?.app === 'daewaeb' && data.proto === 'rack' && data.session === 'rack-controls'
                && data.type === 'rack-state') window.__rackCommandProbe.host = data.sender;
        };
        window.addEventListener('pagehide', () => channel.close(), {once: true});
    })();""")
    errors = []
    fx.on('pageerror', lambda error: errors.append(str(error)))
    fx.goto(origin + '/effects/?session=rack-controls', wait_until='domcontentloaded')
    expect(fx.locator('body')).to_have_attribute('data-rack-link', 'connected', timeout=15000)
    row = fx.locator('#device-rack [data-kind="eq"]')
    bypass, gain = row.locator('[data-action="bypass"]'), row.locator('input[data-parameter="low"]')
    rack = "() => { const d = window.__dawRack.state.devices.find(d => d.kind === 'contour-eq'); return [d.bypassed, d.params.low]; }"
    off, start = page.evaluate(rack)
    undo = page.evaluate('window.__dawRack.undoDepth.rack')
    bypass.focus()
    bypass.evaluate("""button => { for (let i = 0; i < 2; i++) document.querySelector('#device-rack [data-kind="eq"] [data-action="bypass"]').click(); }""")
    page.wait_for_function('n => window.__dawRack.undoDepth.rack === n', arg=undo + 2, timeout=5000)
    assert page.evaluate(rack) == [off, start]
    expect(bypass).to_have_attribute('aria-pressed', str(off).lower())
    for state in (not off, off):
        bypass.press('Enter')
        gain.focus()
        for _ in range(5):
            fx.keyboard.press('ArrowRight')
            fx.wait_for_timeout(60)
        start += 2.5
        page.wait_for_function(f'state => JSON.stringify(({rack})()) === JSON.stringify(state)', arg=[state, start], timeout=5000)
        expect(bypass).to_have_attribute('aria-pressed', str(state).lower())
        expect(bypass).to_have_text('Bypassed' if state else 'On')
        expect(gain).to_have_value(f'{start:g}')
        expect(gain).to_be_focused()
    # The page draws its rack again itself, before the rack has answered: nothing of an edit is lost.
    for button in ('[data-kind="eq"] [data-action="collapse"]', '[data-kind="eq"] [data-action="collapse"]', '[data-kind="eq"] [data-action="route"]', '#front-view'):
        gain.evaluate("""(input, button) => {
            input.stepUp();
            for (const type of ['input', 'change']) input.dispatchEvent(new Event(type, {bubbles: true}));
            document.querySelector(button).click();
        }""", button)
        start += .5
        expect(gain).to_have_value(f'{start:g}', timeout=100)
    page.wait_for_function(f'state => JSON.stringify(({rack})()) === JSON.stringify(state)', arg=[off, start], timeout=5000)
    # A press that no rack answers any more counts for nothing once another one does.
    page.evaluate('window.__dawRack.flush()')
    old_host = fx.evaluate('window.__rackCommandProbe.host')
    assert old_host, 'The connected owner must have sent a real rack state'
    fx.evaluate('window.__rackCommandProbe.dropNext = true')
    bypass.click()
    assert fx.evaluate('window.__rackCommandProbe.dropped') == 1, 'The unanswered press must send a command'
    page.goto('about:blank')
    page.goto(origin + '/bridge/?session=rack-controls', wait_until='domcontentloaded')
    page.evaluate('window.__dawRack.ready')
    expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=15000)
    fx.wait_for_function('old => window.__rackCommandProbe.host && window.__rackCommandProbe.host !== old', arg=old_host, timeout=15000)
    expect(fx.locator('body')).to_have_attribute('data-rack-link', 'connected', timeout=15000)
    expect(bypass).to_be_enabled(timeout=15000)
    assert page.evaluate(rack)[0] == off, 'An unanswered press must not change the restored rack'
    assert page.evaluate('window.__dawRack.undoDepth.rack') == 0, 'The replacement owner must not replay the unanswered press'
    expect(bypass).to_have_attribute('aria-pressed', str(off).lower())
    bypass.click()
    page.wait_for_function(f'off => ({rack})()[0] === !off', arg=off, timeout=5000)
    assert page.evaluate('window.__dawRack.undoDepth.rack') == 1, 'The fresh press must make exactly one undo step'
    assert not errors, errors
    fx.close()


def check_rack_controls(browser, origin):
    context = browser.new_context(viewport={'width': 1400, 'height': 1000})
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    try:
        page.goto(origin + '/bridge/?session=rack-controls', wait_until='domcontentloaded')
        expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=15000)
        page.evaluate('window.__dawRack.ready')
        _undo_grouping(page)
        _smallest_steps(page)
        _no_effect(page)
        _quick_keys(page)
        _quick_edits_from_effects(page, origin)
        assert not errors, errors
        print('Rack controls: one undo step per gesture, fine steps at every value, controls without effect stay off and say why, quick keys arrive: passed', flush=True)
    finally:
        context.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('origin')
    with sync_playwright() as playwright:
        instance = playwright.chromium.launch()
        try:
            check_rack_controls(instance, parser.parse_args().origin.rstrip('/'))
        finally:
            instance.close()
