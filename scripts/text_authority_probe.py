"""Permanent R236 native regression for project authority during attachment.

Exercise the actual served production module without interception or overlays.
The earlier R235 failure-first experiment remains in Git history. The storage
gate only controls checkpoint timing; native input and session traffic remain.
"""
import json
from pathlib import Path
from playwright.sync_api import expect

ROOT = Path(__file__).resolve().parents[1]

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
        bridge.goto(origin + '/bridge/?session=r235', wait_until='domcontentloaded')
        expect(bridge.locator('#owner-label')).to_have_text('Session owner', timeout=15000)
        with tool.expect_response(lambda response: response.url == origin + '/src/tools.js') as module:
            tool.goto(origin + '/' + kind + '/?session=r235', wait_until='domcontentloaded')
        assert module.value.status == 200
        assert module.value.body() == source, 'served production source differs from checkout'
        expect(tool.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
        host = bridge.locator('#' + field)
        control = tool.locator('#' + field)
        expect(control).not_to_have_value('')
        host_value, wrong, fresh = ('Remote B', 'Wrong draft', 'Fresh edit') if field == 'project-name' else ('123', '137', '145')
        host.fill(host_value)
        host.press('Tab')
        expect(host).to_have_value(host_value)
        expect(bridge.locator('#undo')).to_be_enabled(timeout=10000)
        tool.evaluate(GATE, kind)
        tool.evaluate("""id => {
          window.r235Events = [];
          const control = document.getElementById(id);
          for (const type of ['focus','input','change','blur'])
            control.addEventListener(type, event => window.r235Events.push([type,event.isTrusted]));
        }""", field)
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
        expect(host).to_have_value(host_value)
        expect(control).to_have_value(host_value)
        assert saved_value(tool, field) == host_value
        control.click()
        control.fill(fresh)
        control.press('Tab')
        expect(host).to_have_value(fresh, timeout=15000)
        expect(control).to_have_value(fresh, timeout=15000)
        assert saved_value(tool, field) == fresh
        assert not errors, errors
        print(json.dumps({'R236': 'production', 'workspace': kind, 'field': field,
                          'input_before_handoff': before, 'trusted_events': events,
                          'result': 'confirmed', 'portable_project_verified': True}), flush=True)
    finally:
        context.close()

def check_text_authority_probe(browser, origin):
    source = (ROOT / 'src/tools.js').read_bytes()
    count = 0
    for kind in ('mixer', 'piano-roll'):
        for field in ('project-name', 'bpm'):
            for before in (True, False):
                run_case(browser, origin, kind, field, before, source)
                count += 1
    assert count == 8
    print('R236: 8/8 native production text-authority regressions passed', flush=True)
    for kind in ('mixer', 'piano-roll'):
        check_held_range_case(browser, origin, kind, source)


def check_held_range_case(browser, origin, kind, source):
    """R239 diagnostic: distinguish trusted continued input from a canceled gesture."""
    from playwright.sync_api import TimeoutError as PlaywrightTimeout
    import hashlib
    blob = hashlib.sha1(f'blob {len(source)}\0'.encode() + source).hexdigest()
    assert blob == '2846eb9842853bd756ba063a0a68cfde21ee89b9', 'R239 diagnostic source pin changed'
    context = browser.new_context(accept_downloads=True, service_workers='block')
    errors = []
    try:
        bridge, tool = context.new_page(), context.new_page()
        for page in (bridge, tool):
            page.on('pageerror', lambda error: errors.append(str(error)))
        bridge.goto(origin + '/bridge/?session=r239', wait_until='domcontentloaded')
        expect(bridge.locator('#owner-label')).to_have_text('Session owner', timeout=15000)
        with tool.expect_response(lambda response: response.url == origin + '/src/tools.js') as module:
            tool.goto(origin + '/' + kind + '/?session=r239', wait_until='domcontentloaded')
        assert module.value.status == 200 and module.value.body() == source
        expect(tool.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
        host, control = bridge.locator('#attack'), tool.locator('#attack')
        # Bridge's shared instrument is inside a collapsed Advanced control panel.
        # Use the real UI disclosure; do not force interaction with a hidden input.
        if not host.is_visible():
            bridge.locator('#advanced > summary').click()
        expect(host).to_be_visible()
        expect(control).to_be_visible()
        host.fill('0.4')
        host.press('Tab')
        expect(bridge.locator('#undo')).to_be_enabled(timeout=10000)
        expect(host).to_have_value('0.4')
        tool.evaluate(GATE, kind)
        tool.evaluate("""() => {
          window.r239Events = [];
          const control = document.getElementById('attack');
          for (const type of ['focus','blur','keydown','keyup','input','change'])
            control.addEventListener(type, e => window.r239Events.push({
              type, trusted:e.isTrusted, key:e.key || null, repeat:!!e.repeat,
              phase:document.getElementById('connection-state').textContent,
              value:Number(control.value)
            }));
        }""")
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
                            e.type === 'keydown' && e.trusted && e.repeat && e.phase === 'Bridge connected') &&
                            window.r239Events.some(e => e.type === 'input' && e.trusted &&
                            e.phase === 'Bridge connected')""", timeout=5000)
                        reached = True
                    except PlaywrightTimeout:
                        reason = 'no trusted continued input'
        finally:
            tool.keyboard.up('ArrowRight')
            tool.evaluate('window.r235.release()')
        if control.evaluate('(el) => document.activeElement === el'):
            control.press('Tab')
        events = tool.evaluate('window.r239Events')
        with tool.expect_download() as info:
            tool.locator('#save-project').click()
        observed = float(json.loads(Path(info.value.path()).read_text(encoding='utf-8'))['instrument']['attack'])
        host_value = float(host.input_value())
        assert abs(observed - host_value) < 1e-8, (observed, host_value)
        # Fresh gesture must still work, even when the held gesture was canceled.
        control.focus()
        control.press('End' if abs(observed - 1) > 1e-8 else 'Home')
        fresh = '1' if abs(observed - 1) > 1e-8 else '0.005'
        control.press('Tab')
        expect(host).to_have_value(fresh, timeout=10000)
        with tool.expect_download() as info:
            tool.locator('#save-project').click()
        assert abs(float(json.loads(Path(info.value.path()).read_text(encoding='utf-8'))['instrument']['attack']) - float(fresh)) < 1e-8
        assert not errors, errors
        result = ('wrong-project-mutation' if abs(observed - 0.4) > 1e-8
                  else 'continued-input-no-mutation' if reached else 'inconclusive')
        print(json.dumps({'R239': 'diagnostic-only', 'workspace': kind,
                          'continued_input_reached': reached, 'reason': reason,
                          'initial': 0.4, 'observed': observed, 'result': result,
                          'portable_project_verified': True, 'fresh_edit_verified': True,
                          'trusted_events': events}), flush=True)
        return result
    finally:
        context.close()
