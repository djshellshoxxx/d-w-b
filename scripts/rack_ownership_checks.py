"""Rack files regression: write access to the rack follows session ownership, and saved files come back.

What a single tab does while it starts is kept, also when the stored rack cannot be read at first. Two Bridge tabs load
together with one module response held, so that the old boot order split the two locks: one tab owned the session and
the other the rack. Then the rack waits for a held lock, both locks move on Claim control (also away from an owner that
is still open, whose storage fails at first, whose rack was replaced, or whose plugins hold settings that are not stored
yet), a downloaded rack backup imports again, and the Export page takes a composition under the name a browser gives a
repeat download.
"""
import argparse
import json
from pathlib import Path
import tempfile

from playwright.sync_api import expect, sync_playwright

from plugin_persistence_checks import GAIN, UNIT, key, start_audio, wait_running
from rack_smoke_helpers import expect_notice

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
  const {bypassed} = window.__dawRack.state.devices.find(d => d.id === 'eq');
  window.__dawRack.dispatch({type: 'bypass', id: 'eq', value: !bypassed});  // still waiting for its debounced save
  controller.writable = false;
  controller.host.close();
  controller.dispatchEvent(new CustomEvent('change'));
}"""
NOTICE = 'code => window.__dawRack.tray.find(entry => entry.code === code)?.message ?? null'
# The page starts, but does not learn who owns the session before it is let: as long as a slow recovery takes.
HOLD_SESSION = """(() => {
  const { request } = LockManager.prototype;
  const gate = new Promise(open => { window.__openSession = open; });
  LockManager.prototype.request = async function (name, ...rest) {
    if (name.startsWith('daewaeb:bridge:')) await gate;
    return request.call(this, name, ...rest);
  };
})()"""
FAIL_RACK_WRITES = """() => {
  const { put } = IDBObjectStore.prototype;
  window.__heal = () => { IDBObjectStore.prototype.put = put; };
  IDBObjectStore.prototype.put = function (value, key) {
    if (String(key).startsWith('rack:')) throw new DOMException('full', 'QuotaExceededError');
    return put.call(this, value, key);
  };
}"""


FAIL_RACK_READS = """() => {
  const { get } = IDBObjectStore.prototype;
  window.__heal = () => { IDBObjectStore.prototype.get = get; };
  IDBObjectStore.prototype.get = function (key) {
    if (String(key).startsWith('rack:')) throw new DOMException('disk', 'UnknownError');
    return get.call(this, key);
  };
}"""


def state(page):
    return page.evaluate(STATE)


def holders(page):
    return page.evaluate(HOLDERS, [BRIDGE, RACK])


def wait_free(page, name):
    """Wait until nobody holds a lock (wait_for_function takes the promise of an async function for a yes)."""
    for _ in range(SLOW // 50):
        if page.evaluate(HOLDERS, [name]) == [None]:
            return
        page.wait_for_timeout(50)
    raise AssertionError(f'{name} is still held')


def claim(page):
    """Press Claim control in the status tray; a newer message may have moved it under Details."""
    button = page.get_by_role('button', name='Claim control')
    if not button.first.is_visible():
        page.locator('.dwb-tray__toggle').click()
    button.first.click()
    page.wait_for_function('() => window.__dawRack.owner && window.__dawRack.writable', timeout=SLOW)


def check_start_window(context, origin, problems):
    """Rack edits, a flip, the selection and the drawn units survive the moment the page becomes the owner."""
    page = context.new_page()
    page.on('pageerror', lambda error: problems.append(str(error)))
    page.add_init_script(HOLD_SESSION)
    page.goto(f'{origin}/bridge/?session=rack-start', wait_until='domcontentloaded')
    expect(page.locator(UNIT)).to_be_visible(timeout=SLOW)
    result = page.evaluate("""() => {
      const rack = window.__dawRack;
      const ok = [{type: 'bypass', id: 'eq', value: true}, {type: 'setView', view: 'rear'}, {type: 'select', ids: ['comp']}]
        .map(command => rack.dispatch(command).ok);
      const tempo = rack.dispatch({type: 'setParam', id: 'bridge', param: 'tempo', value: 90});
      return {ok, tempo, owner: rack.owner, badge: document.querySelector('#owner-badge').textContent};
    }""")
    assert result['ok'] == [True, True, True] and not result['owner'] and result['badge'] == 'Starting', result
    assert 'still starting' in result['tempo']['error'] and 'Claim' not in result['tempo']['error'], result
    expect(page.locator('.dwb-tray__line')).to_contain_text('still starting')
    assert page.evaluate(HOLDERS, ['daewaeb:rack:rack-start']) == [None], 'the rack lock was taken before the session'
    rear = page.locator('.dwb-unit[data-device="eq"][data-side="rear"]')
    expect(rear).to_be_visible(timeout=SLOW)
    rear.evaluate('element => { window.__drawn = element; }')
    page.evaluate('window.__openSession()')
    page.wait_for_function('() => window.__dawRack.owner && window.__dawRack.writable', timeout=SLOW)
    page.evaluate('window.__dawRack.ready')
    after = page.evaluate("""async () => {
      const rack = window.__dawRack, {view, selection} = rack.state;
      await new Promise(done => requestAnimationFrame(() => setTimeout(done)));
      const same = document.querySelector('.dwb-unit[data-device="eq"]') === window.__drawn && window.__drawn.dataset.side === 'rear';
      return {view, selection, undo: rack.undoDepth.rack, same, tray: rack.tray.map(entry => entry.code)};
    }""")
    assert page.evaluate(BYPASSED), 'the edit made while starting was lost'
    assert (after['view'], after['selection'], after['undo'], after['same']) == ('rear', ['comp'], 1, True), after
    assert not {'read-only-edit', 'rack-discarded'} & set(after['tray']), after
    page.evaluate('window.__dawRack.flush()')
    page.reload(wait_until='domcontentloaded')
    page.wait_for_function('() => window.__dawRack?.state', timeout=SLOW)
    assert page.evaluate(BYPASSED), 'the edit made while starting was not saved'
    page.close()


def check_unreadable_rack(context, origin, problems):
    """The stored rack cannot be read when the page becomes the owner: its edits stay, count as unsaved, and are saved as
    soon as storage works again."""
    page = context.new_page()
    page.on('pageerror', lambda error: problems.append(str(error)))
    page.add_init_script(HOLD_SESSION)
    page.goto(f'{origin}/bridge/?session=rack-start', wait_until='domcontentloaded')  # its rack has eq bypassed
    page.wait_for_function('() => window.__dawRack?.state', timeout=SLOW)
    bypass = "id => window.__dawRack.dispatch({type: 'bypass', id, value: true}).ok"
    codes = '() => window.__dawRack.tray.map(entry => entry.code)'
    asks = "() => !window.dispatchEvent(new Event('beforeunload', {cancelable: true}))"
    assert page.evaluate(bypass, 'comp')
    page.evaluate(FAIL_RACK_READS)
    page.evaluate('window.__openSession()')
    page.wait_for_function('() => window.__dawRack.owner && window.__dawRack.writable', timeout=SLOW)
    assert 'storage-unavailable' in page.evaluate(codes), page.evaluate(codes)
    assert page.evaluate(BYPASSED) and page.evaluate(asks), 'the early edit is gone or counts as saved'
    assert page.evaluate(bypass, 'delay')
    page.evaluate('window.__heal()')
    page.wait_for_function(f"() => !({codes})().includes('storage-unavailable')", timeout=SLOW)
    page.evaluate('window.__dawRack.flush()')
    assert not {'save-failed', 'rack-discarded', 'rack-unsaved'} & set(page.evaluate(codes)), page.evaluate(codes)
    assert not page.evaluate(asks), 'a saved rack counts as unsaved'
    page.reload(wait_until='domcontentloaded')
    page.wait_for_function('() => window.__dawRack?.state', timeout=SLOW)
    kept = page.evaluate("() => window.__dawRack.state.devices.filter(d => ['eq', 'comp', 'delay'].includes(d.id)).map(d => d.bypassed)")
    assert kept == [True, True, True], kept
    page.close()

    # The stored rack could not be read when the page opened either. No further edit is needed to have it read again. What
    # the old Effects page left in this browser takes its place until then, and the page says so for as long as that is true.
    for early in (True, False):
        page = context.new_page()
        page.on('pageerror', lambda error: problems.append(str(error)))
        page.add_init_script(HOLD_SESSION)
        page.add_init_script(f'({FAIL_RACK_READS})()')
        if not early:
            page.add_init_script("try { localStorage.setItem('daewaeb:effects-layout:v1', '{'); } catch {}")
        page.goto(f"{origin}/bridge/?session={'rack-unread' if early else 'rack-start'}", wait_until='domcontentloaded')
        page.wait_for_function('() => window.__dawRack?.state', timeout=SLOW)
        assert not early or page.evaluate(bypass, 'eq')
        page.evaluate('window.__openSession()')
        page.wait_for_function('() => window.__dawRack.owner && window.__dawRack.writable', timeout=SLOW)
        assert 'storage-unavailable' in page.evaluate(codes) and page.evaluate(asks) is early, page.evaluate(codes)
        assert page.evaluate(BYPASSED) is early, 'the page shows a rack it cannot have read'
        assert ('legacy-invalid' in page.evaluate(codes)) is not early, page.evaluate(codes)
        page.evaluate('window.__heal()')
        page.wait_for_function(f"() => !({codes})().includes('storage-unavailable')", timeout=SLOW)
        assert page.evaluate(BYPASSED), 'the stored rack is not shown' if not early else 'the early edit is gone'
        page.evaluate('window.__dawRack.flush()')
        assert not page.evaluate(asks) and not {'rack-discarded', 'legacy-invalid'} & set(page.evaluate(codes)), page.evaluate(codes)
        page.reload(wait_until='domcontentloaded')
        page.wait_for_function('() => window.__dawRack?.state', timeout=SLOW)
        page.evaluate('window.__heal()')
        page.evaluate('window.__openSession()')
        page.wait_for_function(f'() => window.__dawRack.owner && ({BYPASSED})()', timeout=SLOW)
        page.evaluate("localStorage.removeItem('daewaeb:effects-layout:v1')")
        page.close()

    # Without Web Locks nobody owns the session, but the rack is saved all the same.
    page = context.new_page()
    page.on('pageerror', lambda error: problems.append(str(error)))
    page.add_init_script("Object.defineProperty(Navigator.prototype, 'locks', {configurable: true, get: () => undefined})")
    page.add_init_script(f'({FAIL_RACK_READS})()')
    page.goto(f'{origin}/bridge/?session=rack-no-locks', wait_until='domcontentloaded')
    page.wait_for_function('() => window.__dawRack?.state && window.__dawRack.writable', timeout=SLOW)
    assert page.evaluate(bypass, 'eq') and page.evaluate(asks)
    page.evaluate('window.__heal()')
    page.wait_for_function(f"() => !({codes})().includes('storage-unavailable')", timeout=SLOW)
    page.evaluate('window.__dawRack.flush()')
    assert not page.evaluate(asks) and page.evaluate(BYPASSED)
    check_dialog_focus(page)
    check_unit_that_goes(page)
    page.close()


def check_unit_that_goes(page):
    """A unit that goes while it is dragged ends the drag: nothing of it stays, and the next press is one of its own."""
    handle = '.dwb-unit[data-device="{}"] .dwb-ear__btn[data-act="handle"]:visible'
    eq, comp = (page.locator(handle.format(name)).first for name in ('eq', 'comp'))
    eq.scroll_into_view_if_needed()
    eq.hover()
    box = eq.bounding_box()
    page.mouse.down()
    page.mouse.move(box['x'] + 30, box['y'] + 40, steps=4)
    expect(page.locator('.dwb-ghost')).to_have_count(1)
    order = page.evaluate("() => { window.__dawRack.dispatch({type: 'removeDevice', id: 'eq'}); return window.__dawRack.state.cabinets; }")
    expect(page.locator('.dwb-ghost, .dwb-insert')).to_have_count(0)
    page.mouse.move(box['x'] + 40, box['y'] + 60, steps=2)
    page.mouse.up()
    comp.click()
    expect(page.locator('.dwb-menu')).to_have_count(1)
    assert page.evaluate('() => window.__dawRack.state.cabinets') == order, 'the press on another unit moved it'
    page.evaluate("() => window.__dawRack.dispatch({type: 'removeDevice', id: 'comp'})")
    expect(page.locator('.dwb-menu')).to_have_count(0)
    # The same for a move by keyboard.
    page.locator(handle.format('delay')).first.click()
    page.locator('.dwb-menu [data-key="move"]').click()
    expect(page.locator('.dwb-insert')).to_have_count(1)
    page.evaluate("() => window.__dawRack.dispatch({type: 'removeDevice', id: 'delay'})")
    expect(page.locator('.dwb-insert')).to_have_count(0)


def check_dialog_focus(page):
    """A dialog gives the focus back as it closes and leaves it alone after that: its close event comes later, when the
    next key may already belong to another button."""
    studio, undo = page.locator('#studio-open'), page.locator('#rack-undo')
    unit = page.locator('.dwb-unit[data-device="eq"]')
    for opener, key, dialog in [(studio, 'Enter', '#studio'), (unit, 'Delete', '.dwb-dialog[aria-label^="Remove"]')]:
        for moved in (False, True):
            opener.press(key)
            expect(page.locator(dialog)).to_be_visible()
            page.locator(dialog).evaluate("""async (dialog, moved) => {
                const closed = new Promise(resolve => dialog.addEventListener('close', () => setTimeout(resolve)));
                dialog.close();
                if (moved) document.querySelector('#rack-undo').focus();
                await closed;
            }""", moved)
            expect(undo if moved else opener).to_be_focused(timeout=1000)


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
    assert holders(first)[1] is None, 'the rack is read without its lock until the session is won'
    early = first.evaluate("() => window.__dawRack.dispatch({type: 'bypass', id: 'comp', value: true})")
    assert early['ok'], early
    assert not first.evaluate("() => window.__dawRack.dispatch({type: 'setParam', id: 'bridge', param: 'tempo', value: 90})")['ok']
    assert 'still starting' in first.evaluate(NOTICE, 'read-only-edit')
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
    # The other tab won: an edit made before that was known is taken back, and the page says so.
    assert not first.evaluate("() => window.__dawRack.state.devices.find(d => d.id === 'comp').bypassed")
    assert 'not kept' in (first.evaluate(NOTICE, 'rack-discarded') or ''), first.evaluate('window.__dawRack.tray')
    assert first.evaluate(NOTICE, 'read-only-edit') is None, 'the page is no longer starting'
    refused = first.evaluate("() => window.__dawRack.dispatch({type: 'bypass', id: 'eq', value: true})")
    assert refused['ok'] is False and 'Claim control' in refused['error'], refused

    # The owner is still open when it loses the session: it saves its pending edit and lets go of the rack, as soon as
    # its storage works again.
    second.evaluate(TRAP)
    second.wait_for_function('() => window.__controller', timeout=SLOW)
    second.evaluate(FAIL_RACK_WRITES)
    second.evaluate(LOSE)
    second.wait_for_function(f"() => ({NOTICE})('rack-release')?.includes('has not been handed over')", timeout=SLOW)
    assert holders(first)[1], 'a rack that is not saved must not be handed over'
    second.evaluate('window.__heal()')
    wait_free(second, RACK)
    second.wait_for_function(f"() => ({NOTICE})('rack-release') === null", timeout=SLOW)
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
    refused = page.evaluate("() => window.__dawRack.dispatch({type: 'bypass', id: 'eq', value: true})")
    assert 'still holds the rack' in refused['error'] and 'Claim' not in refused['error'], refused
    holder.evaluate('() => window.__free()')
    page.wait_for_function('() => window.__dawRack.writable', timeout=SLOW)
    expect(page.locator('.dwb-tray')).not_to_contain_text('still holds the rack')
    holder.close()
    check_replaced_rack(page)
    page.close()


def check_replaced_rack(page):
    """An owner that loses the session after its stored rack was replaced says that its last edit is not saved."""
    page.evaluate("""async session => {
      const { RackStore } = await import('/src/rack/store.js');
      const { applyCommand } = await import('/src/rack/core/rack-state.js');
      const other = new RackStore({ session, locks: null });  // a page without Web Locks
      await window.__dawRack.flush();
      await other.acquireWriter();
      const { rack } = await other.load();
      await other.save(applyCommand(rack, { type: 'rename', id: 'comp', name: 'Newer' }).state, { immediate: true });
      await other.close();
    }""", SESSION)
    page.evaluate(TRAP)
    page.wait_for_function('() => window.__controller', timeout=SLOW)
    page.evaluate(LOSE)
    page.wait_for_function(f"() => ({NOTICE})('rack-release')", timeout=SLOW)
    message = page.evaluate(NOTICE, 'rack-release')
    assert 'newer rack' in message and 'Export' in message and 'handed over' not in message, message
    wait_free(page, RACK)
    claim(page)
    page.wait_for_function(f"() => ({NOTICE})('rack-release') === null", timeout=SLOW)
    assert 'not kept' in page.evaluate(NOTICE, 'rack-discarded')
    assert page.evaluate("() => window.__dawRack.state.devices.find(d => d.id === 'comp').name") == 'Newer'


def check_plugins_at_loss(context, origin, problems):
    """What two plugins hold and the rack does not is stored at the moment the session is lost, and is there after a claim."""
    page = context.new_page()
    page.on('pageerror', lambda error: problems.append(str(error)))
    page.set_viewport_size({'width': 1500, 'height': 1000})  # start_audio clicks an empty part of the bar
    page.goto(f'{origin}/bridge/?session=rack-plugins', wait_until='domcontentloaded')
    expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=SLOW)
    page.evaluate(TRAP)
    page.evaluate("""async () => {
      const { AudioHost } = await import('/src/rack/app/audio-host.js');
      const { readMeters } = AudioHost.prototype;
      AudioHost.prototype.readMeters = function () { window.__audio = this; return readMeters.call(this); };
    }""")
    page.locator(f'{UNIT} select').select_option(GAIN)
    load = key(page, 'Load')
    load.scroll_into_view_if_needed()
    load.click()
    wait_running(page, 'LOAD')
    start_audio(page)
    other = page.evaluate("""() => {
      const rack = window.__dawRack, known = new Set(rack.state.devices.map(d => d.id));
      const result = rack.dispatch({type: 'duplicate', id: 'wclap'});
      if (!result.ok) throw new Error(result.error);
      return rack.state.devices.find(d => !known.has(d.id)).id;
    }""")
    page.wait_for_function("id => window.__dawRack.live?.status?.[id]?.state === 'ready'", arg=other, timeout=SLOW)
    held, stored = page.evaluate("""async ids => {
      const rack = window.__dawRack, adapter = id => window.__audio.runtime.getAdapter(id);
      for (let turn = 0; turn < 200; turn++) {
        for (const id of ids) rack.actions.run(id, 'plugin-param', {id: '0', value: -20 - turn % 2});
        await new Promise(done => setTimeout(done, 60));
        const held = ids.map(id => adapter(id).unsavedState);
        if (!held.every(text => typeof text === 'string')) continue;  // not reported yet, or stored already
        const { __controller: controller } = window;
        controller.writable = false;
        controller.host.close();
        controller.dispatchEvent(new CustomEvent('change'));
        return [held, ids.map(id => rack.state.devices.find(d => d.id === id).plugin.state)];
      }
      throw new Error('the plugins never held an unsaved state together');
    }""", ['wclap', other])
    assert stored == held, 'the last settings of the plugins did not reach the rack'
    wait_free(page, 'daewaeb:rack:rack-plugins')
    page.reload(wait_until='domcontentloaded')
    expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=SLOW)
    kept = page.evaluate("ids => ids.map(id => window.__dawRack.state.devices.find(d => d.id === id).plugin.state)", ['wclap', other])
    assert kept == held, 'the last settings of the plugins were not saved'
    page.close()


def check_backup_round_trip(context, origin, folder, problems):
    page = context.new_page()
    page.on('pageerror', lambda error: problems.append(str(error)))
    page.on('dialog', lambda dialog: dialog.accept())
    page.goto(f'{origin}/bridge/?session=rack-backup', wait_until='domcontentloaded')
    page.evaluate('window.__dawRack.ready')
    count = 'window.__dawRack.state.devices.length'
    full = page.evaluate(count)
    page.evaluate('window.__dawRack.openStudio()')
    expect(page.locator('#rack-reset')).to_be_enabled(timeout=SLOW)
    # In one step, so the edit cannot have been saved yet: the backup must hold it all the same.
    page.evaluate("""() => {
      window.__dawRack.dispatch({type: 'removeDevice', id: 'eq'});
      document.querySelector('#rack-reset').click();
    }""")
    expect_notice(page, 'The previous rack was kept as a backup.')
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
    # Two files at once: the second waits for the first, which is still being saved, and both can be undone.
    depth = page.evaluate('window.__dawRack.undoDepth.rack')
    page.evaluate("""async text => {
        const { createDefaultRack } = await import('/src/rack/core/rack-state.js');
        const input = document.querySelector('#rack-file');
        for (const [name, content] of [['first.daewaeb-rack', text], ['second.daewaeb-rack', JSON.stringify(createDefaultRack())]]) {
            const transfer = new DataTransfer();
            transfer.items.add(new File([content], name, {type: 'application/json'}));
            input.files = transfer.files;
            input.dispatchEvent(new Event('change', {bubbles: true}));
        }
    }""", bare.read_text())
    page.wait_for_function('depth => window.__dawRack.undoDepth.rack === depth', arg=depth + 2, timeout=SLOW)
    assert page.evaluate(count) == full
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
            check_start_window(context, origin, problems)
            check_unreadable_rack(context, origin, problems)
            check_two_tabs(context, origin, problems)
            check_waits_for_rack(context, origin, problems)
            check_plugins_at_loss(context, origin, problems)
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
