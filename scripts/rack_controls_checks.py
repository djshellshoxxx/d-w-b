"""Rack front-panel controls: undo grouping, fine steps and controls that honestly do nothing.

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
        assert not errors, errors
        print('Rack controls: one undo step per gesture, fine steps at every value, controls without effect stay off and say why: passed', flush=True)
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
