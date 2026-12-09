"""R235: source-pinned, failure-first native browser experiment.

The production checkout is unchanged. The corrected context intercepts only
the pinned tools.js module, after checking the original HTTP response bytes.
This is a diagnostic gate, not qualification of a committed runtime fix.
"""
import hashlib
import json
from pathlib import Path
from playwright.sync_api import expect

BASE_BLOB = 'e6d7f0171200f464b8760283c8094c5e23615e7d'
OLD = "$('project-name').addEventListener('change', event => enqueue({ type: 'project.rename', name: event.target.value }));\n$('bpm').addEventListener('change', event => enqueue({ type: 'transport.set', values: { bpm: Number(event.target.value) } }));\nfor (const [id, current] of [['project-name', () => controller.project.name], ['bpm', () => String(controller.project.transport.bpm)]]) {\n  $(id).addEventListener('input', () => {\n    if ($(id).value === current()) textDrafts.delete(id);\n    else textDrafts.add(id);\n    syncUnloadGuard();\n  });\n  // Existing change handlers enqueue the edit before this listener runs.\n  $(id).addEventListener('change', () => { textDrafts.delete(id); syncUnloadGuard(); });\n}\n"
FIXED = "for (const [id, current, command] of [\n  ['project-name', () => controller.project.name, value => ({ type: 'project.rename', name: value })],\n  ['bpm', () => String(controller.project.transport.bpm), value => ({ type: 'transport.set', values: { bpm: Number(value) } })],\n]) {\n  let focusedAuthority = null;\n  $(id).addEventListener('focus', () => { focusedAuthority = editAuthority(); });\n  $(id).addEventListener('input', () => {\n    const live = editAuthority();\n    const authority = focusedAuthority ?? live;\n    const draft = textDrafts.get(id);\n    // Keep the original authority for the lifetime of a draft, including\n    // further typing after the visible project has changed.\n    if (draft && !sameEditAuthority(draft, live)) { syncUnloadGuard(); return; }\n    if ($(id).value === current() && sameEditAuthority(authority, live)) textDrafts.delete(id);\n    else if (!draft) textDrafts.set(id, authority);\n    syncUnloadGuard();\n  });\n  $(id).addEventListener('change', event => {\n    const authority = textDrafts.get(id) ?? focusedAuthority ?? editAuthority();\n    const value = event.target.value;\n    textDrafts.delete(id);\n    if (!['standalone', 'connected'].includes(authority.mode) || !sameEditAuthority(authority, editAuthority())) {\n      event.target.value = current();\n      if (focusedAuthority) focusedAuthority = editAuthority();\n      feedback('Project ownership changed or is unavailable. Retry the edit in the current workspace.', true);\n      syncUnloadGuard();\n      return;\n    }\n    enqueue(command(value), undefined, authority);\n    syncUnloadGuard();\n  });\n  $(id).addEventListener('blur', () => {\n    focusedAuthority = null;\n    textDrafts.delete(id);\n    syncUnloadGuard();\n  });\n}\n"
ROOT = Path(__file__).resolve().parents[1]

def git_blob(data):
    return hashlib.sha1(f'blob {len(data)}\0'.encode() + data).hexdigest()

def proposal(data):
    if git_blob(data) != BASE_BLOB:
        raise AssertionError('R235 baseline source pin changed; requalify the experiment')
    source = data.decode('utf-8')
    declaration = 'const textDrafts = new Set();'
    if source.count(declaration) != 1 or source.count(OLD) != 1:
        raise AssertionError('R232 patch anchors not unique')
    return source.replace(declaration, 'const textDrafts = new Map();').replace(OLD, FIXED).encode('utf-8')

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

def run_case(browser, origin, kind, field, before, variant, baseline, corrected):
    context = browser.new_context(accept_downloads=True, service_workers='block')
    served = []
    errors = []
    try:
        def pinned_module(route):
            response = route.fetch()
            if response.status != 200 or response.body() != baseline:
                route.abort()
                return
            served.append(variant)
            route.fulfill(status=200, content_type='text/javascript; charset=utf-8',
                          body=baseline if variant == 'baseline' else corrected)
        context.route(origin + '/src/tools.js', pinned_module)
        bridge, tool = context.new_page(), context.new_page()
        for page in (bridge, tool):
            page.on('pageerror', lambda error: errors.append(str(error)))
        bridge.goto(origin + '/bridge/?session=r235', wait_until='domcontentloaded')
        expect(bridge.locator('#owner-label')).to_have_text('Session owner', timeout=15000)
        tool.goto(origin + '/' + kind + '/?session=r235', wait_until='domcontentloaded')
        expect(tool.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
        assert served == [variant], served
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
        assert ['input', True] in events, events
        if variant == 'baseline':
            expect(host).to_have_value(wrong, timeout=5000)
            expect(control).to_have_value(wrong, timeout=5000)
            assert saved_value(tool, field) == wrong
        else:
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
        print(json.dumps({'R235': variant, 'workspace': kind, 'field': field,
                          'input_before_handoff': before, 'trusted_events': events,
                          'result': 'confirmed', 'portable_project_verified': True}), flush=True)
    finally:
        context.close()

def check_text_authority_probe(browser, origin):
    baseline = (ROOT / 'src/tools.js').read_bytes()
    corrected = proposal(baseline)
    print('R235 baseline blob:', git_blob(baseline), 'overlay blob:', git_blob(corrected), flush=True)
    count = 0
    for kind in ('mixer', 'piano-roll'):
        for field in ('project-name', 'bpm'):
            for before in (True, False):
                for variant in ('baseline', 'corrected'):
                    run_case(browser, origin, kind, field, before, variant, baseline, corrected)
                    count += 1
    assert count == 16
    print('R235: 16/16 native diagnostic scenarios confirmed; runtime fix NOT committed', flush=True)
