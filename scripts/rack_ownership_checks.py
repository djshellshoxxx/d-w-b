"""Rack files regression: write access to the rack follows session ownership, and saved files come back.

Two Bridge tabs load together with one module response held, so that the old boot order split the two locks: one tab
owned the session and the other the rack. Then the rack waits for a held lock, both locks move on Claim control (also
away from an owner that is still open), a downloaded rack backup imports again, and the Export page takes a
composition under the name a browser gives a repeat download.
"""
import argparse
import json
from pathlib import Path
import tempfile

from playwright.sync_api import expect, sync_playwright

SLOW = 15000
SESSION = 'rack-own'
RACK, BRIDGE = f'daewaeb:rack:{SESSION}', f'daewaeb:bridge:{SESSION}'
STATE = """async () => {
  const r = window.__dawRack;
  return {owner: r.owner, writable: r.writable, badge: document.querySelector('#owner-badge').textContent};
}"""
HOLDERS = """async names => {
  const { held } = await navigator.locks.query();
  return names.map(name => held.find(lock => lock.name === name)?.clientId ?? null);
}"""
BYPASSED = "() => window.__dawRack.state.devices.find(d => d.id === 'eq').bypassed === true"
# Lose the session the way a failed recovery migration does: no longer writable, host closed, observers told.
TRAP = """async () => {
  const { BridgeController } = await import('/src/core/bridge-controller.js');
  const stats = BridgeController.prototype.getStats;
  BridgeController.prototype.getStats = function () { window.__controller = this; return stats.call(this); };
}"""
LOSE = """() => {
  const controller = window.__controller;
  window.__dawRack.dispatch({type: 'bypass', id: 'eq', value: true});  // still waiting for its debounced save
  controller.writable = false;
  controller.host.close();
  controller.dispatchEvent(new CustomEvent('change'));
}"""


def state(page):
    return page.evaluate(STATE)


def holders(page):
    return page.evaluate(HOLDERS, [BRIDGE, RACK])


def claim(page):
    """Press Claim control in the status tray; a newer message may have moved it under Details."""
    button = page.get_by_role('button', name='Claim control')
    if not button.first.is_visible():
        page.locator('.dwb-tray__toggle').click()
    button.first.click()
    page.wait_for_function('() => window.__dawRack.owner && window.__dawRack.writable', timeout=SLOW)


def check_two_tabs(context, origin, problems):
    url = f'{origin}/bridge/?session={SESSION}'
    first, second, held = context.new_page(), context.new_page(), []
    for page in (first, second):
        page.on('pageerror', lambda error: problems.append(str(error)))
    first.route('**/plugin-controller.js*', lambda route: held.append(route))
    first.goto(url, wait_until='domcontentloaded')
    for _ in range(150):
        if held:
            break
        first.wait_for_timeout(100)
    assert held, 'the module response was not requested'
    second.goto(url, wait_until='domcontentloaded')
    expect(second.locator('#owner-badge')).to_have_text('Session owner', timeout=SLOW)
    held[0].continue_()
    expect(first.locator('#owner-badge')).to_have_text('Viewer (read-only)', timeout=SLOW)
    first.evaluate('window.__dawRack.ready')
    second.evaluate('window.__dawRack.ready')
    assert state(second) == {'owner': True, 'writable': True, 'badge': 'Session owner'}, state(second)
    assert state(first) == {'owner': False, 'writable': False, 'badge': 'Viewer (read-only)'}, state(first)
    session_holder, rack_holder = holders(first)
    assert session_holder and session_holder == rack_holder, (session_holder, rack_holder)
    refused = first.evaluate("() => window.__dawRack.dispatch({type: 'bypass', id: 'eq', value: true})")
    assert refused['ok'] is False, refused

    # The owner is still open when it loses the session: it saves its pending edit and lets go of the rack.
    second.evaluate(TRAP)
    second.wait_for_function('() => window.__controller', timeout=SLOW)
    second.evaluate(LOSE)
    second.wait_for_function(
        'async name => !(await navigator.locks.query()).held.some(lock => lock.name === name)', arg=RACK, timeout=SLOW)
    assert state(second)['writable'] is False, state(second)
    claim(first)
    assert first.evaluate(BYPASSED), "the previous owner's last edit was not loaded"
    session_after, rack_after = holders(first)
    assert session_after == rack_after and session_after != session_holder, (session_holder, session_after, rack_after)

    # And from an owner that is closed.
    first.evaluate("async () => { window.__dawRack.dispatch({type: 'bypass', id: 'comp', value: true}); await window.__dawRack.flush(); }")
    first.close()
    claim(second)
    assert second.evaluate("() => window.__dawRack.state.devices.find(d => d.id === 'comp').bypassed === true")
    session_back, rack_back = holders(second)
    assert session_back and session_back == rack_back, (session_back, rack_back)
    second.close()


def check_waits_for_rack(context, origin, problems):
    """An owner whose rack lock is still taken waits for it, says so, and takes it when it is freed."""
    holder = context.new_page()
    holder.goto(origin + '/README.md', wait_until='domcontentloaded')
    holder.evaluate("name => { navigator.locks.request(name, () => new Promise(free => { window.__free = free; })); }", RACK)
    page = context.new_page()
    page.on('pageerror', lambda error: problems.append(str(error)))
    page.goto(f'{origin}/bridge/?session={SESSION}', wait_until='domcontentloaded')
    expect(page.locator('.dwb-tray__line')).to_contain_text('still holds the rack', timeout=SLOW)
    assert state(page) == {'owner': True, 'writable': False, 'badge': 'Session owner'}, state(page)
    holder.evaluate('() => window.__free()')
    page.wait_for_function('() => window.__dawRack.writable', timeout=SLOW)
    expect(page.locator('.dwb-tray')).not_to_contain_text('still holds the rack')
    holder.close()
    page.close()


def check_backup_round_trip(context, origin, folder, problems):
    page = context.new_page()
    page.on('pageerror', lambda error: problems.append(str(error)))
    page.on('dialog', lambda dialog: dialog.accept())
    page.goto(f'{origin}/bridge/?session=rack-backup', wait_until='domcontentloaded')
    page.evaluate('window.__dawRack.ready')
    count = 'window.__dawRack.state.devices.length'
    full = page.evaluate(count)
    # Saved before the reset: the backup is taken from the stored rack.
    page.evaluate("async () => { window.__dawRack.dispatch({type: 'removeDevice', id: 'eq'}); await window.__dawRack.flush(); }")
    page.evaluate('window.__dawRack.openStudio()')
    page.locator('#rack-reset').click()
    page.wait_for_function(f'() => {count} === {full}', timeout=SLOW)
    page.evaluate('window.__dawRack.flush()')
    page.reload(wait_until='domcontentloaded')
    page.evaluate('window.__dawRack.ready')
    assert page.evaluate('window.__dawRack.undoDepth.rack') == 0

    def restore(path):
        page.locator('#rack-file').set_input_files(path)
        page.wait_for_function(f'() => {count} === {full - 1}', timeout=SLOW)
        assert not page.evaluate("() => window.__dawRack.state.devices.some(d => d.id === 'eq')")
        assert page.evaluate("() => window.__dawRack.undo()")
        page.wait_for_function(f'() => {count} === {full}', timeout=SLOW)

    page.evaluate('window.__dawRack.openStudio()')
    with page.expect_download() as download:
        page.get_by_role('button', name='Download rack backup 1').click()
    assert download.value.suggested_filename == 'daewaeb-rack-backup-1.daewaeb-rack', download.value.suggested_filename
    saved = folder / download.value.suggested_filename
    download.value.save_as(saved)
    restore(saved)
    # What earlier builds downloaded: the bare rack text, as .txt.
    bare = folder / 'daewaeb-rack-backup-1.txt'
    bare.write_text(json.dumps(json.loads(saved.read_text())['rack']))
    assert '.txt' in page.locator('#rack-file').get_attribute('accept')
    restore(bare)
    page.close()


def check_numbered_export(context, origin, problems):
    page = context.new_page()
    page.on('pageerror', lambda error: problems.append(str(error)))
    page.goto(origin + '/export/', wait_until='domcontentloaded')
    project = page.evaluate("async () => JSON.stringify((await import('/src/core/project.js')).createProject())")
    expect(page.locator('#export-file')).to_be_enabled(timeout=SLOW)
    page.locator('#export-file').set_input_files(
        {'name': 'First-light.daewaeb (1).json', 'mimeType': 'application/json', 'buffer': project.encode()})
    expect(page.locator('#export-lcd-kind')).to_have_text('Composition')
    page.locator('#export-render').click()
    expect(page.locator('#export-status')).to_have_text('Composition ready. Choose Download rendered WAV.', timeout=SLOW)
    page.close()


def check_rack_ownership(browser, origin):
    problems = []
    context = browser.new_context(accept_downloads=True)
    try:
        with tempfile.TemporaryDirectory() as folder:
            check_two_tabs(context, origin, problems)
            check_waits_for_rack(context, origin, problems)
            check_backup_round_trip(context, origin, Path(folder), problems)
            check_numbered_export(context, origin, problems)
        assert not problems, problems
    finally:
        context.close()
    print('Rack files: ownership of session and rack stays together, backups import, numbered compositions export: passed', flush=True)


if __name__ == '__main__':
    from smoke_launch import launch_browser
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'], nargs='?', default='chromium')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = launch_browser(playwright, args.browser)
        try:
            check_rack_ownership(browser, args.origin)
        finally:
            browser.close()
