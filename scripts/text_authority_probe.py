"""Permanent R236 native regression for project authority during attachment.

Exercise the actual served production module without interception or overlays.
The earlier R235 failure-first experiment remains in Git history. The storage
gate only controls checkpoint timing; native input and session traffic remain.
"""
import json
from pathlib import Path
from playwright.sync_api import expect

from rack_smoke_helpers import open_rack, open_studio

ROOT = Path(__file__).resolve().parents[1]
ATTACK_KNOB = '.dwb-unit[data-device="synth"] [role="slider"][data-param="attack"]'
TEMPO_KNOB = '.dwb-unit[data-device="bridge"] [role="slider"][data-param="tempo"]'

GATE = """async kind => {
  const {SnapshotStore} = await import('/src/core/persistence.js');
  const original = SnapshotStore.prototype.saveIfCurrent;
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  window.r235 = {entered: false, release};
  SnapshotStore.prototype.saveIfCurrent = async function(...args) {
    if (this.key === `tool:${kind}` && !window.r235.entered) {
      window.r235.entered = true;
      SnapshotStore.prototype.saveIfCurrent = original;
      await hold;
    }
    return original.apply(this, args);
  };
}"""

def set_knob_value(knob, value):
    knob.page.bring_to_front()
    knob.press('Enter')
    entry = knob.get_by_role('textbox')
    entry.fill(value)
    entry.press('Enter')


def saved_value(tool, field):
    with tool.expect_download() as info:
        tool.locator('#save-project').click()
    saved = json.loads(Path(info.value.path()).read_text(encoding='utf-8'))
    return str(saved['name'] if field == 'project-name' else saved['transport']['bpm'])

def run_case(browser, origin, kind, field, before, source):
    context = browser.new_context(accept_downloads=True, service_workers='block')
    errors = []
    try:
        bridge, tool = context.new_page(), context.new_page()
        for page in (bridge, tool):
            page.on('pageerror', lambda error: errors.append(str(error)))
        open_rack(bridge, origin, session='r235')
        with tool.expect_response(lambda response: response.url == origin + '/src/tools.js') as module:
            tool.goto(origin + '/' + kind + '/?session=r235', wait_until='domcontentloaded')
        assert module.value.status == 200
        assert module.value.body() == source, 'served production source differs from checkout'
        expect(tool.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
        control = tool.locator('#' + field)
        expect(control).not_to_have_value('')
        host_value, wrong, fresh = ('Remote B', 'Wrong draft', 'Fresh edit') if field == 'project-name' else ('123', '137', '145')
        if field == 'project-name':
            open_studio(bridge)
            host = bridge.locator('#project-name')
            host.fill(host_value)
            host.press('Tab')
        else:
            host = bridge.locator(TEMPO_KNOB)
            set_knob_value(host, host_value)

        def expect_host_value(value, timeout=5000):
            if field == 'project-name':
                expect(host).to_have_value(value, timeout=timeout)
            else:
                expect(host).to_have_attribute('aria-valuenow', value, timeout=timeout)

        expect_host_value(host_value)
        expect(bridge.locator('#rack-undo')).to_be_enabled(timeout=10000)
        tool.evaluate(GATE, kind)
        tool.evaluate("""id => {
          window.r235Events = [];
          const control = document.getElementById(id);
          for (const type of ['focus','input','change','blur'])
            control.addEventListener(type, event => window.r235Events.push([type,event.isTrusted]));
        }""", field)
        tool.bring_to_front()
        tool.locator('#connect').click()
        tool.wait_for_function('window.r235.entered === true', timeout=10000)
        expect(tool.locator('#connection-state')).to_have_text('Connecting…')
        control.click()
        expect(control).to_be_focused()
        if before:
            control.fill(wrong)
        tool.evaluate('window.r235.release()')
        expect(tool.locator('#connection-state')).to_have_text('Bridge connected', timeout=15000)
        expect(control).to_be_focused()
        if not before:
            control.fill(wrong)
        control.press('Tab')
        tool.wait_for_function("window.r235Events.some(e => e[0] === 'change' && e[1])", timeout=5000)
        events = tool.evaluate('window.r235Events')
        for event_type in ('focus', 'input', 'change', 'blur'):
            assert [event_type, True] in events, events
        expect(tool.locator('#feedback')).to_contain_text('Project ownership changed', timeout=5000)
        expect_host_value(host_value)
        expect(control).to_have_value(host_value)
        assert saved_value(tool, field) == host_value
        control.click()
        control.fill(fresh)
        control.press('Tab')
        expect_host_value(fresh, timeout=15000)
        expect(control).to_have_value(fresh, timeout=15000)
        assert saved_value(tool, field) == fresh
        assert not errors, errors
        print(json.dumps({'R236': 'production', 'workspace': kind, 'field': field,
                          'input_before_handoff': before, 'trusted_events': events,
                          'result': 'confirmed', 'portable_project_verified': True}), flush=True)
    finally:
        context.close()

def check_text_authority(browser, origin):
    """R236: typed project names and tempos."""
    source = (ROOT / 'src/tools.js').read_bytes()
    count = 0
    for kind in ('mixer', 'piano-roll'):
        for field in ('project-name', 'bpm'):
            for before in (True, False):
                run_case(browser, origin, kind, field, before, source)
                count += 1
    assert count == 8
    print('R236: 8/8 native production text-authority regressions passed', flush=True)


def check_held_range_authority(browser, origin):
    """R242 and R246: a held knob, overlapping keys and focus re-entry."""
    source = (ROOT / 'src/tools.js').read_bytes()
    for kind in ('mixer', 'piano-roll'):
        check_held_range_case(browser, origin, kind, source)
    for kind in ('mixer', 'piano-roll'):
        for variant in ('overlap', 'refocus'):
            check_keyboard_boundary_case(browser, origin, kind, source, variant)


def check_pointer_authority(browser, origin):
    """R249: a drag across attach and detach."""
    source = (ROOT / 'src/tools.js').read_bytes()
    for kind in ('mixer', 'piano-roll'):
        for transition in ('attach', 'detach'):
            for mixed in (False, True):
                check_pointer_boundary_case(browser, origin, kind, source, transition, mixed)


def check_held_range_case(browser, origin, kind, source):
    """R242/R246: require a trusted continued key, canceled default, and no cross-project mutation."""
    from playwright.sync_api import TimeoutError as PlaywrightTimeout
    import hashlib
    blob = hashlib.sha1(f'blob {len(source)}\0'.encode() + source).hexdigest()
    context = browser.new_context(accept_downloads=True, service_workers='block')
    errors = []
    try:
        bridge, tool = context.new_page(), context.new_page()
        for page in (bridge, tool):
            page.on('pageerror', lambda error: errors.append(str(error)))
        open_rack(bridge, origin, session='r239')
        with tool.expect_response(lambda response: response.url == origin + '/src/tools.js') as module:
            tool.goto(origin + '/' + kind + '/?session=r239', wait_until='domcontentloaded')
        assert module.value.status == 200 and module.value.body() == source
        expect(tool.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
        host, control = bridge.locator(ATTACK_KNOB), tool.locator('#attack')
        expect(host).to_be_visible()
        expect(control).to_be_visible()
        set_knob_value(host, '0.4')
        expect(bridge.locator('#rack-undo')).to_be_enabled(timeout=10000)
        expect(host).to_have_attribute('aria-valuenow', '0.4')
        tool.evaluate(GATE, kind)
        tool.evaluate("""() => {
          window.r239Events = [];
          const control = document.getElementById('attack');
          for (const type of ['focus','blur','keydown','keyup','input','change'])
            control.addEventListener(type, e => window.r239Events.push({
              type, trusted:e.isTrusted, key:e.key || null, repeat:!!e.repeat,
              canceled:e.defaultPrevented,
              phase:document.getElementById('connection-state').textContent,
              value:Number(control.value)
            }));
        }""")
        tool.bring_to_front()
        tool.locator('#connect').click()
        tool.wait_for_function('window.r235.entered === true', timeout=10000)
        expect(tool.locator('#connection-state')).to_have_text('Connecting…')
        control.focus()
        expect(control).to_be_focused()
        tool.keyboard.down('ArrowRight')
        reached, reason = False, None
        try:
            try:
                tool.wait_for_function("""window.r239Events.some(e =>
                    e.type === 'input' && e.trusted && e.phase === 'Connecting…')""", timeout=5000)
            except PlaywrightTimeout:
                reason = 'no trusted pre-handoff input'
            tool.evaluate('window.r235.release()')
            expect(tool.locator('#connection-state')).to_have_text('Bridge connected', timeout=15000)
            if reason is None:
                if not control.evaluate('(el) => document.activeElement === el'):
                    reason = 'focus lost during transition'
                else:
                    tool.keyboard.down('ArrowRight')
                    try:
                        tool.wait_for_function("""window.r239Events.some(e =>
                            e.type === 'keydown' && e.trusted && e.repeat && e.canceled &&
                            e.key === 'ArrowRight' && e.phase === 'Bridge connected')""", timeout=5000)
                        reached = True
                    except PlaywrightTimeout:
                        reason = 'no trusted canceled continued keydown'
        finally:
            tool.keyboard.up('ArrowRight')
            tool.evaluate('window.r235.release()')
        if control.evaluate('(el) => document.activeElement === el'):
            control.press('Tab')
        events = tool.evaluate('window.r239Events')
        with tool.expect_download() as info:
            tool.locator('#save-project').click()
        observed = float(json.loads(Path(info.value.path()).read_text(encoding='utf-8'))['instrument']['attack'])
        host_value = float(host.get_attribute('aria-valuenow'))
        assert abs(observed - host_value) < 1e-8, (observed, host_value)
        assert reached, (kind, reason, events)
        assert not any(e['type'] == 'input' and e['trusted'] and
                       e['phase'] == 'Bridge connected' for e in events), events
        assert abs(observed - 0.4) < 1e-8, ('stale gesture modified Bridge', kind, observed, events)
        expect(control).to_have_value('0.4')
        # Fresh gesture must still work, even when the held gesture was canceled.
        control.focus()
        control.press('End' if abs(observed - 1) > 1e-8 else 'Home')
        fresh = '1' if abs(observed - 1) > 1e-8 else '0.005'
        control.press('Tab')
        expect(host).to_have_attribute('aria-valuenow', fresh, timeout=10000)
        with tool.expect_download() as info:
            tool.locator('#save-project').click()
        assert abs(float(json.loads(Path(info.value.path()).read_text(encoding='utf-8'))['instrument']['attack']) - float(fresh)) < 1e-8
        assert not errors, errors
        result = 'continued-key-canceled-no-mutation'
        print(json.dumps({'R242': 'production', 'source_blob': blob, 'workspace': kind,
                          'continued_key_reached': reached, 'default_prevented': reached, 'reason': reason,
                          'initial': 0.4, 'observed': observed, 'result': result,
                          'portable_project_verified': True, 'fresh_edit_verified': True,
                          'trusted_events': events}), flush=True)
        return result
    finally:
        context.close()


def check_keyboard_boundary_case(browser, origin, kind, source, variant):
    """R246: strict production regression for overlap and focus re-entry."""
    import hashlib
    assert variant in ('overlap', 'refocus')
    blob = hashlib.sha1(f'blob {len(source)}\0'.encode() + source).hexdigest()
    context = browser.new_context(accept_downloads=True, service_workers='block')
    errors = []
    try:
        bridge, tool = context.new_page(), context.new_page()
        for page in (bridge, tool):
            page.on('pageerror', lambda error: errors.append(str(error)))
        open_rack(bridge, origin, session='r245')
        with tool.expect_response(lambda response: response.url == origin + '/src/tools.js') as module:
            tool.goto(origin + '/' + kind + '/?session=r245', wait_until='domcontentloaded')
        assert module.value.status == 200 and module.value.body() == source
        expect(tool.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
        host, control = bridge.locator(ATTACK_KNOB), tool.locator('#attack')
        expect(host).to_be_visible()
        expect(control).to_be_visible()
        set_knob_value(host, '0.4')
        expect(bridge.locator('#rack-undo')).to_be_enabled(timeout=10000)
        expect(host).to_have_attribute('aria-valuenow', '0.4')
        tool.evaluate(GATE, kind)
        tool.evaluate("""() => {
          window.r245Events = [];
          const control = document.getElementById('attack');
          for (const type of ['focus','blur','keydown','keyup','input','change'])
            control.addEventListener(type, e => window.r245Events.push({
              type, trusted:e.isTrusted, key:e.key || null, repeat:!!e.repeat,
              canceled:e.defaultPrevented,
              phase:document.getElementById('connection-state').textContent,
              value:Number(control.value)
            }));
        }""")
        tool.bring_to_front()
        tool.locator('#connect').click()
        tool.wait_for_function('window.r235.entered === true', timeout=10000)
        expect(tool.locator('#connection-state')).to_have_text('Connecting…')
        control.focus()
        expect(control).to_be_focused()
        try:
            tool.keyboard.down('ArrowRight')
            tool.wait_for_function("""window.r245Events.some(e => e.type === 'input' &&
                e.trusted && e.phase === 'Connecting…')""", timeout=5000)
            tool.evaluate('window.r235.release()')
            expect(tool.locator('#connection-state')).to_have_text('Bridge connected', timeout=15000)
            expect(control).to_be_focused()
            if variant == 'overlap':
                # New key is intentional, but the original right key remains held.
                tool.keyboard.press('ArrowLeft')
                expect(host).to_have_attribute('aria-valuenow', '0.395', timeout=10000)
                baseline = 0.395
            else:
                # Genuine focus traversal while the original key remains held.
                tool.keyboard.press('Tab')
                expect(control).not_to_be_focused()
                tool.keyboard.press('Shift+Tab')
                expect(control).to_be_focused()
                expect(host).to_have_attribute('aria-valuenow', '0.4')
                baseline = 0.4
            expect(control).to_have_value(str(baseline))
            prior = tool.evaluate('window.r245Events')
            tool.keyboard.down('ArrowRight')
        finally:
            tool.keyboard.up('ArrowRight')
            tool.evaluate('window.r235.release()')
        events = tool.evaluate('window.r245Events')
        recent = events[len(prior):]
        assert any(e['type'] == 'keydown' and e['trusted'] and e['repeat'] and
                   e['key'] == 'ArrowRight' and e['canceled'] and
                   e['phase'] == 'Bridge connected' for e in recent), events
        if variant == 'overlap':
            assert any(e['type'] == 'keydown' and e['trusted'] and not e['repeat'] and
                       e['key'] == 'ArrowLeft' and e['phase'] == 'Bridge connected' for e in prior), prior
        else:
            for event_type in ('blur', 'focus'):
                assert any(e['type'] == event_type and e['trusted'] and
                           e['phase'] == 'Bridge connected' for e in prior), prior
        # Save flushes queued edits and awaits the command chain; do not infer
        # project integrity from the local slider display alone.
        with tool.expect_download() as info:
            tool.locator('#save-project').click()
        observed = float(json.loads(Path(info.value.path()).read_text(encoding='utf-8'))['instrument']['attack'])
        expect(host).to_have_attribute('aria-valuenow', format(observed, 'g'), timeout=10000)
        trusted_input = any(e['type'] == 'input' and e['trusted'] for e in recent)
        assert not trusted_input, ('stale repeat emitted trusted input', kind, variant, recent)
        assert abs(observed - baseline) < 1e-8, ('stale repeat changed portable project', kind, variant, observed, baseline)
        expect(host).to_have_attribute('aria-valuenow', format(baseline, 'g'), timeout=10000)
        expect(control).to_have_value(str(baseline))
        result = 'preserved'
        # Positive control: a released key must not poison subsequent gestures.
        control.focus()
        control.press('End')
        control.press('Tab')
        expect(host).to_have_attribute('aria-valuenow', '1', timeout=10000)
        with tool.expect_download() as info:
            tool.locator('#save-project').click()
        assert float(json.loads(Path(info.value.path()).read_text(encoding='utf-8'))['instrument']['attack']) == 1
        assert not errors, errors
        print(json.dumps({'R246': 'production', 'source_blob': blob, 'workspace': kind,
                          'variant': variant, 'baseline': baseline, 'observed': observed,
                          'result': result, 'trusted_repeat': True, 'default_prevented': True, 'trusted_input': trusted_input,
                          'portable_project_verified': True, 'fresh_edit_verified': True,
                          'trusted_events': events}), flush=True)
    finally:
        context.close()


def check_pointer_boundary_case(browser, origin, kind, source, transition, mixed):
    """R249: enforce state preservation and stale mixed-key cancellation; record drag-input reach separately."""
    import hashlib
    context = browser.new_context(accept_downloads=True, service_workers='block')
    errors = []
    try:
        bridge, tool = context.new_page(), context.new_page()
        for page in (bridge, tool):
            page.on('pageerror', lambda error: errors.append(str(error)))
        open_rack(bridge, origin, session='r248')
        with tool.expect_response(lambda response: response.url == origin + '/src/tools.js') as module:
            tool.goto(origin + '/' + kind + '/?session=r248', wait_until='domcontentloaded')
        assert module.value.status == 200 and module.value.body() == source
        expect(tool.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
        host, control = bridge.locator(ATTACK_KNOB), tool.locator('#attack')
        expect(host).to_be_visible()
        expect(control).to_be_visible()
        set_knob_value(host, '0.4')
        expect(host).to_have_attribute('aria-valuenow', '0.4')
        expect(bridge.locator('#rack-undo')).to_be_enabled(timeout=10000)
        if transition == 'attach':
            tool.evaluate(GATE, kind)
        tool.evaluate("""() => {
          window.r248Events = [];
          const el = document.getElementById('attack');
          for (const type of ['pointerdown','pointermove','pointerup','pointercancel',
             'gotpointercapture','lostpointercapture','focus','blur','keydown','keyup','input','change'])
            el.addEventListener(type, e => window.r248Events.push({type, trusted:e.isTrusted,
              key:e.key || null, canceled:e.defaultPrevented, buttons:e.buttons ?? null,
              pointerType:e.pointerType || null, phase:document.getElementById('connection-state').textContent,
              value:Number(el.value)}));
        }""")
        tool.bring_to_front()
        tool.locator('#connect').click()
        if transition == 'attach':
            tool.wait_for_function('window.r235.entered === true', timeout=10000)
            expect(tool.locator('#connection-state')).to_have_text('Connecting…')
        else:
            expect(tool.locator('#connection-state')).to_have_text('Bridge connected', timeout=15000)
        control.scroll_into_view_if_needed()
        box = control.bounding_box()
        assert box and box['width'] > 20
        tool.mouse.move(box['x'] + box['width'] * 0.25, box['y'] + box['height'] / 2)
        try:
            tool.mouse.down()
            tool.wait_for_function("window.r248Events.some(e => e.type === 'pointerdown' && e.trusted)", timeout=5000)
            if transition == 'attach':
                tool.evaluate('window.r235.release()')
                expect(tool.locator('#connection-state')).to_have_text('Bridge connected', timeout=15000)
                baseline = 0.4
                phase = 'Bridge connected'
            else:
                # Ensure the old-project pointer edit is reflected before detaching.
                expect(host).to_have_attribute('aria-valuenow', control.input_value(), timeout=10000)
                baseline = float(host.get_attribute('aria-valuenow'))
                tool.locator('#detach').focus()
                tool.keyboard.press('Enter')
                expect(tool.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
                phase = 'Standalone'
            before = tool.evaluate('window.r248Events.length')
            if mixed:
                control.focus()
                tool.keyboard.press('ArrowLeft')
            # Use current geometry: focus or the transition can scroll the page.
            control.scroll_into_view_if_needed()
            box = control.bounding_box()
            assert box and box['width'] > 20
            before_drag = tool.evaluate('window.r248Events.length')
            tool.mouse.move(box['x'] + box['width'] * 0.8, box['y'] + box['height'] / 2, steps=4)
        finally:
            tool.mouse.up()
            if transition == 'attach':
                tool.evaluate('window.r235.release()')
        events = tool.evaluate('window.r248Events')
        recent = events[before_drag:]
        key_inputs = [e['value'] for e in events[before:before_drag] if e['type'] == 'input' and e['trusted'] and e['phase'] == phase]
        key_target = key_inputs[-1] if key_inputs else baseline
        reached = any(e['type'] == 'pointermove' and e['trusted'] and e['buttons'] == 1 and
                      e['phase'] == phase for e in recent)
        native_input = any(e['type'] == 'input' and e['trusted'] and e['phase'] == phase for e in recent)
        with tool.expect_download() as info:
            tool.locator('#save-project').click()
        observed = float(json.loads(Path(info.value.path()).read_text(encoding='utf-8'))['instrument']['attack'])
        bridge.bring_to_front()
        if transition == 'attach':
            expect(host).to_have_attribute('aria-valuenow', format(observed, 'g'), timeout=10000)
        else:
            expect(host).to_have_attribute('aria-valuenow', format(baseline, 'g'), timeout=10000)
        changed = abs(observed - baseline) > 1e-8
        if changed and reached and native_input and abs(observed - key_target) > 1e-8:
            result = 'unexpected-drag-edit'
        elif changed:
            result = 'changed-keyboard-or-ambiguous'
        elif reached and native_input:
            result = 'preserved-with-input'
        else:
            result = 'inconclusive-no-input'
        # Enforce the previously diagnostic ownership boundary. No-input
        # drag outcomes are recorded separately, not evidence of rejection.
        assert reached, ('held pointer did not reach new authority', events)
        assert not changed, ('stale gesture changed the project', baseline, observed, events)
        if mixed:
            assert any(e['type'] == 'keydown' and e['key'] == 'ArrowLeft' and
                       e['trusted'] and e['canceled'] and e['phase'] == phase
                       for e in events[before:before_drag]), ('stale mixed key was not canceled', events)
            assert not key_inputs, ('stale mixed key generated trusted input', key_inputs, events)
        assert abs(float(control.input_value()) - baseline) < 1e-8, ('range display not restored', events)
        # Positive control after the original pointer is released.
        tool.bring_to_front()
        control.focus()
        fresh = '1' if observed != 1 else '0.005'
        control.press('End' if observed != 1 else 'Home')
        control.press('Tab')
        with tool.expect_download() as info:
            tool.locator('#save-project').click()
        assert abs(float(json.loads(Path(info.value.path()).read_text(encoding='utf-8'))['instrument']['attack']) - float(fresh)) < 1e-8
        bridge.bring_to_front()
        if transition == 'attach':
            expect(host).to_have_attribute('aria-valuenow', fresh, timeout=10000)
        else:
            expect(host).to_have_attribute('aria-valuenow', format(baseline, 'g'), timeout=10000)
        assert not errors, errors
        blob = hashlib.sha1(f'blob {len(source)}\0'.encode() + source).hexdigest()
        print(json.dumps({'R249': 'production', 'source_blob': blob, 'workspace': kind,
                          'transition': transition, 'mixed': mixed, 'baseline': baseline,
                          'observed': observed, 'key_target': key_target, 'result': result, 'held_pointer_reached': reached,
                          'native_input': native_input, 'portable_project_verified': True,
                          'fresh_edit_verified': True, 'trusted_events': events}), flush=True)
    finally:
        context.close()
