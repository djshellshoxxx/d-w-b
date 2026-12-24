"""Plugin settings survive on their own: reload, undo, bypass, export and import, tab close, viewers.

Uses the shipped source-built WebCLAP Gain plugin in the WebCLAP unit, patched between the drum
machine and the mixer. Every edit goes through a real control, STORE is never pressed, and each step
asserts the running plugin's parameter, the stored state and the audio: both units' peaks are read
together, so output over input is the gain the plugin really applies (the median of a few readings,
because a drum hit can start between the two reads of one).
"""
import argparse
import base64
import json
import math
import re
import struct
import tempfile
from pathlib import Path

from playwright.sync_api import TimeoutError as Timeout
from playwright.sync_api import expect, sync_playwright

from rack_smoke_helpers import SLOW, activate_button, close_studio, expect_notice, open_rack, open_studio

GAIN = 'app.daewaeb.gain'
UNIT = '.dwb-unit[data-device="wclap"]'
RUNNING = "() => window.__dawRack.live?.status?.wclap?.state === 'ready'"
# Audio needs a gesture after a reload, and the unit says so. A browser that lets the audio start alone runs the plugin at once.
SETTLED = """() => {
  const title = document.querySelector('.dwb-unit[data-device="wclap"] .c2-host__title')?.textContent;
  if (title === 'Plugin not started') return title;
  const { audio, live } = window.__dawRack ?? {};
  return audio?.context === 'running' && live?.status?.wclap?.state === 'ready' && 'started by the browser';
}"""
PARAM = "() => window.__dawRack.live?.status?.wclap?.params?.find(p => p.id === '0')?.value ?? null"
PATCH = """() => {
  const rack = window.__dawRack, cable = rack.state.cables.find(c => c.from.device === 'drums' && c.to.device === 'mixer');
  return [{ type: 'disconnect', id: cable.id }, { type: 'connect', from: cable.from, to: { device: 'wclap', port: 'in' } },
    { type: 'connect', from: { device: 'wclap', port: 'out' }, to: cable.to }].every(command => rack.dispatch(command).ok);
}"""
MIX = '() => JSON.stringify([window.__dawRack.project.tracks.map(t => [t.id, t.gain, t.pan]), window.__dawRack.project.master])'


METERS = """() => new Promise((done, fail) => {
  const ratios = [], started = performance.now();
  let last = null;
  const look = () => {
    const live = window.__dawRack.live, { drums, wclap } = live?.meters ?? {};
    if (live !== last && drums?.peak > 0.01) { last = live; ratios.push(wclap.peak / drums.peak); }
    if (ratios.length >= 7) done(ratios.sort((a, b) => a - b)[3]);
    else if (performance.now() - started > 15000) fail(new Error(`only ${ratios.length} readings with drums in them`));
    else setTimeout(look, 20);
  };
  setTimeout(look, 150); // let the old level leave the analysers
})"""


def gain_of(state):
    """Gain in dB inside the plugin's state blob: a 4 byte tag, then two doubles (gain, invert)."""
    return None if not state else round(struct.unpack_from('<d', base64.b64decode(state), 4)[0], 2)


def stored(page):
    return gain_of(page.evaluate("() => window.__dawRack.state.devices.find(d => d.id === 'wclap').plugin?.state ?? null"))


def wait_stored(page, expected, what):
    for _ in range(100):
        if stored(page) == expected:
            return
        page.wait_for_timeout(50)
    raise AssertionError(f'{what}: stored {stored(page)} dB, expected {expected} dB')


def wait_running(page, what):
    try:
        page.wait_for_function(RUNNING, timeout=SLOW)
    except Timeout:
        raise AssertionError(f'{what}: the plugin is not running: {page.evaluate("() => window.__dawRack.live?.status?.wclap")}') from None


def assert_running(page, db, what):
    """The running plugin's parameter and the gain it applies to live drum hits are both `db`."""
    try:
        page.wait_for_function(f'db => Math.abs(({PARAM})() - db) < 0.01', arg=db, timeout=SLOW)
    except Timeout:
        raise AssertionError(f'{what}: the running plugin is at {page.evaluate(PARAM)} dB, expected {db} dB') from None
    measured = 20 * math.log10(max(page.evaluate(METERS), 1e-9))
    assert abs(measured - db) < 0.2, f'{what}: the plugin applies {measured:.2f} dB, expected {db} dB'


def start_audio(page):
    """A real gesture on the empty part of the bar, then PLAY: the drum pattern feeds the plugin."""
    page.mouse.click(700, 5)
    page.wait_for_function("() => window.__dawRack.audio.phase === 'ready' && window.__dawRack.audio.context === 'running'", timeout=SLOW)
    wait_running(page, 'after the audio started')
    page.evaluate("() => window.__dawRack.actions.run('bridge', 'play', {})")


def key(page, name):
    return page.locator(UNIT).get_by_role('button', name=name, exact=True)


def turn_encoder(page, keys):
    """Turn the unit's first encoder with real key presses."""
    encoder = page.locator(f'{UNIT} .c2-enc [role=slider][aria-label^="Gain, encoder 1"]')
    expect(encoder).to_be_visible(timeout=SLOW)
    encoder.focus()
    for name in keys:
        page.keyboard.press(name)
    return page.evaluate(PARAM)


def saved(page):
    """Wait until the rack is on disk, so that a reload neither warns nor loses anything."""
    page.evaluate('() => window.__dawRack.flush()')


def reload(page):
    saved(page)
    page.reload(wait_until='domcontentloaded')
    expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=SLOW)


# Turn the knob again and again, so that an edit is on its way at any moment, however slow the machine is.
HOLD = """values => { let turn = 0;
  const edit = () => window.__dawRack.actions.run('wclap', 'plugin-param', { id: '0', value: values[turn++ % values.length] });
  edit(); setInterval(edit, 50); }"""


def check_plugin_persistence(browser, origin):
    context = browser.new_context(viewport={'width': 1500, 'height': 1000}, accept_downloads=True)
    problems, prompts = [], []

    def watch(page):
        page.on('pageerror', lambda error: problems.append(str(error)))

        def answer(dialog):
            prompts.append(dialog.type)
            dialog.accept()
        page.on('dialog', answer)
        return page

    try:
        def leave(page):
            """Reload from inside the page: it may ask first, and the answer is yes."""
            page.evaluate("() => { window.leaving = true; setTimeout(() => location.reload(), 0); }")
            page.wait_for_function('() => !window.leaving && window.__dawRack', timeout=SLOW)
            expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=SLOW)

        page = watch(context.new_page())
        open_rack(page, origin, session='plugin-persistence')
        page.evaluate("""() => {
          const { project, editProject } = window.__dawRack;
          editProject({ type: 'track.set', id: project.tracks[0].id, values: { gain: 0.123, pan: -0.5 } });
          editProject({ type: 'master.set', values: { gain: 0.321 } });
        }""")
        mix = page.evaluate(MIX)

        # Choosing a plugin and pressing LOAD is the first thing that happens on this page: it also starts the audio.
        page.locator(f'{UNIT} select').select_option(GAIN)
        load = key(page, 'Load')
        load.scroll_into_view_if_needed()
        load.click()
        wait_running(page, 'LOAD as the first gesture')
        assert page.evaluate(MIX) == mix, 'loading a plugin changed the mix of the project'
        assert page.evaluate(PATCH), 'the plugin could not be patched in'
        start_audio(page)
        assert_running(page, 0, 'a new plugin')
        reload(page)
        start_audio(page)
        assert_running(page, 0, 'a plugin without stored settings after a reload')
        expect(page.locator(f'{UNIT} .c2-host__title')).to_have_text(re.compile('Gain'))
        assert stored(page) is None, 'loading and reloading is not an edit'

        # An encoder edit is stored on its own, as one undo step.
        depth = page.evaluate('() => window.__dawRack.undoDepth.rack')
        db = turn_encoder(page, ['End'] + ['ArrowDown'] * 12)
        assert 0 < db < 24, db
        wait_stored(page, round(db, 2), 'an encoder edit')
        assert page.evaluate('() => window.__dawRack.undoDepth.rack') == depth + 1, 'one gesture is one undo step'
        assert_running(page, db, 'an encoder edit')

        # Reload: no prompt, an honest face before the audio starts, then the same plugin with the same settings and working keys.
        reload(page)
        assert prompts == [], prompts
        settled = page.wait_for_function(SETTLED, timeout=SLOW).json_value()
        assert settled in ('Plugin not started', 'started by the browser'), settled
        start_audio(page)
        assert_running(page, db, 'after a reload')
        expect(page.locator(f'{UNIT} .c2-host__title')).to_have_text(re.compile('Gain'))
        assert stored(page) == round(db, 2)
        assert page.evaluate(MIX) == mix, 'the reload changed the mix of the project'

        # An edit inside the open editor is stored while it stays open.
        activate_button(key(page, 'Open'))
        panel = page.locator(f'{UNIT} .c2-host__mount')
        expect(panel).to_be_visible(timeout=SLOW)
        page.wait_for_function("() => ['open', 'params'].includes(window.__dawRack.live.status.wclap.editor)", timeout=SLOW)
        frames = panel.locator('iframe')
        slider = (panel.frame_locator('iframe') if frames.count() else panel).locator('input[type=range]').first
        slider.focus()
        page.keyboard.press('Home')
        wait_stored(page, -60, 'an edit in the open editor')
        assert page.evaluate("() => window.__dawRack.live.status.wclap.editor") != 'closed', 'storing closed the editor'
        assert_running(page, -60, 'an edit in the open editor')
        activate_button(key(page, 'Close'))

        # Undo and redo reach the running plugin, and nothing writes the undone value back.
        activate_button(page.locator('#rack-undo'))
        assert_running(page, db, 'undo')
        page.wait_for_timeout(1300)
        assert stored(page) == round(db, 2), 'the undone settings came back'
        activate_button(page.locator('#rack-redo'))
        assert_running(page, -60, 'redo')
        activate_button(page.locator('#rack-undo'))
        assert_running(page, db, 'undo again')

        # Undo right after an edit takes back that edit, not the one before it.
        turn_encoder(page, ['End'])
        page.keyboard.press('Control+z')
        assert_running(page, db, 'undo of an edit that was not stored yet')

        # Bypass passes the drums through and changes no settings.
        page.evaluate("() => window.__dawRack.dispatch({ type: 'bypass', id: 'wclap', value: true })")
        turn_encoder(page, ['End'])
        wait_stored(page, 24, 'an edit while bypassed')
        page.evaluate("() => window.__dawRack.dispatch({ type: 'bypass', id: 'wclap', value: false })")
        assert_running(page, 24, 'after bypass')

        # An export right after an edit holds that edit; importing the file brings the running plugin back to it; undo goes back again.
        db = -20
        open_studio(page)
        with page.expect_download() as download, tempfile.TemporaryDirectory() as folder:
            page.evaluate("""db => {  // both in one step, before anything can have been stored
              window.__dawRack.actions.run('wclap', 'plugin-param', { id: '0', value: db });
              document.querySelector('#rack-export').click();
            }""", db)
            path = Path(folder) / 'rack.json'
            download.value.save_as(path)
            text = path.read_text()
        exported = next(d for d in json.loads(text)['rack']['devices'] if d['id'] == 'wclap')
        assert gain_of(exported['plugin'].get('state')) == db, f'the exported rack holds {gain_of(exported["plugin"].get("state"))} dB, not {db} dB'
        close_studio(page)
        turn_encoder(page, ['Home'])
        open_studio(page)
        page.locator('#rack-file').set_input_files({'name': 'rack.json', 'mimeType': 'application/json', 'buffer': text.encode()})
        expect_notice(page, 'Rack imported')
        close_studio(page)
        assert_running(page, db, 'after an import')
        page.wait_for_timeout(700)
        assert stored(page) == round(db, 2), 'the old settings were written over the imported ones'
        activate_button(page.locator('#rack-undo'))
        assert_running(page, -60, 'undo of the import')
        activate_button(page.locator('#rack-redo'))
        assert_running(page, db, 'redo of the import')

        # A second page is a viewer: it shows the plugin as not started, and neither its keys nor its exit write anything.
        saved(page)
        before = page.evaluate('() => JSON.stringify(window.__dawRack.state)')
        viewer = watch(context.new_page())
        open_rack(viewer, origin, session='plugin-persistence', owner=False)
        expect(viewer.locator('#owner-badge')).to_have_text('Viewer (read-only)', timeout=SLOW)
        viewer.mouse.click(700, 5)
        expect(viewer.locator(f'{UNIT} .c2-host__title')).to_have_text('Plugin not started', timeout=SLOW)
        viewer.evaluate("() => window.__dawRack.actions.run('wclap', 'plugin-param', { id: '0', value: 3 })")
        viewer.evaluate("() => window.__dawRack.actions.run('wclap', 'plugin-save', {})")
        viewer.wait_for_timeout(500)
        assert not [entry for entry in viewer.evaluate('() => window.__dawRack.tray') if entry['code'] in ('read-only-edit', 'save-failed')]
        viewer.close()
        assert page.evaluate('() => JSON.stringify(window.__dawRack.state)') == before, 'the viewer changed the rack'
        page.bring_to_front()

        # Going to the background stores at once; leaving with an edit still on its way asks first.
        assert prompts == [], prompts
        tries = []
        for db in (-41, -42, -43):
            before, after, took = page.evaluate("""async db => {
              const started = performance.now();
              // A held control: the plugin has long reported its new state, and the autosave still waits for a pause.
              for (let i = 0; i < 8; i++) {
                window.__dawRack.actions.run('wclap', 'plugin-param', { id: '0', value: db });
                await new Promise(done => setTimeout(done, 80));
              }
              const state = () => window.__dawRack.state.devices.find(d => d.id === 'wclap').plugin.state, before = state();
              Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
              document.dispatchEvent(new Event('visibilitychange'));
              const after = state();
              delete document.visibilityState;
              document.dispatchEvent(new Event('visibilitychange'));
              return [before, after, performance.now() - started];
            }""", db)
            if gain_of(before) != db and gain_of(after) == db:
                break  # a machine that stalls for a quarter of a second lets the autosave in first: try again
            tries.append((db, gain_of(before), gain_of(after), round(took)))
            wait_stored(page, db, 'an edit around a visibility change')
        else:
            raise AssertionError(f'a page that goes to the background does not store the edit at once (edit, before, after, ms): {tries}')
        # A fresh page for the question: WebKit 26.0 on Linux stands still after one for as long as the audio had run
        # before it (https://bugs.webkit.org/show_bug.cgi?id=302391), and here that is the length of this whole check.
        page.wait_for_function("() => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))", timeout=SLOW)
        reload(page)
        assert prompts == [], prompts
        start_audio(page)
        page.evaluate(HOLD, [-50, -55])
        leave(page)
        assert prompts == ['beforeunload'], f'leaving with an unstored edit must ask once, got {prompts}'
        start_audio(page)
        assert_running(page, stored(page), 'after leaving in the middle of an edit')
        # In the task after the edit went into the rack its write to disk has only just started: leaving now has to ask as well.
        asked = page.evaluate("""async () => {
          const state = () => window.__dawRack.state.devices.find(d => d.id === 'wclap').plugin.state;
          const task = () => new Promise(done => { const { port1, port2 } = new MessageChannel(); port1.onmessage = done; port2.postMessage(0); });
          const before = state(), started = performance.now();
          window.__dawRack.actions.run('wclap', 'plugin-param', { id: '0', value: -9 });
          while (state() === before && performance.now() - started < 10000) await task();
          const leaving = new Event('beforeunload', { cancelable: true });
          window.dispatchEvent(leaving);
          return state() !== before && leaving.defaultPrevented;
        }""")
        assert asked, 'leaving while an edit is being written to disk does not ask'
        # Whatever the moment (still in the plugin, on its way into the rack, being written to disk): the edit is kept or the page asks.
        for db, wait in ((-11, 220), (-12, 290), (-13, 330), (-14, 370)):
            prompts.clear()
            page.evaluate("""([db, wait]) => new Promise(done => {
              window.__dawRack.actions.run('wclap', 'plugin-param', { id: '0', value: db });
              setTimeout(done, wait);
            })""", [db, wait])
            leave(page)
            assert prompts or stored(page) == db, f'an edit was lost without a warning {wait} ms after it was made'
            start_audio(page)

        # UNLOAD works after a reload and undo brings the plugin back with its settings.
        db = stored(page)
        activate_button(key(page, 'Unload'))
        expect(page.locator(f'{UNIT} .c2-host__title')).to_have_text('No plugin loaded', timeout=SLOW)
        activate_button(page.locator('#rack-undo'))
        wait_running(page, 'undo of UNLOAD')
        assert_running(page, db, 'undo of UNLOAD')
        assert not problems, problems
        print('Plugin settings without STORE: encoder and editor edits, reload, undo/redo, bypass, export/import, viewer, background and tab close, with the live audio gain measured each time: passed', flush=True)
    finally:
        context.close()


if __name__ == '__main__':
    from smoke_launch import launch_browser
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'], nargs='?', default='chromium')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = launch_browser(playwright, args.browser)
        try:
            check_plugin_persistence(browser, args.origin)
        finally:
            browser.close()
