"""Leaving a rack close-up must never drop a running take or a fresh edit.

Uses the real rack, tool pages and IndexedDB. Capture runs on a real AudioWorklet fed by a
synthetic MediaStream, not a physical microphone. The back/forward cache itself is not
exercised (the test server sends no-store): only the page's answer to a restore event is.
"""
import argparse
import json
import re

from playwright.sync_api import expect, sync_playwright

SLOW = 15000
FAKE_INPUT = """() => {
  if (!navigator.mediaDevices) return;
  // On the prototype: WebKit may collect the navigator.mediaDevices object, and what was set on it is gone with it.
  Object.defineProperty(MediaDevices.prototype, 'getUserMedia', { configurable: true, value: async () => {
    const context = new AudioContext(), tone = context.createOscillator(), out = context.createMediaStreamDestination();
    window.__closeupInputContext = context;
    tone.connect(out); tone.start(); await context.resume();
    return out.stream;
  } });
}"""
RELOADED = 'window.closeupGuardMark === undefined'


def check_closeup_guard(browser, origin):
    context = browser.new_context(viewport={'width': 1440, 'height': 1000})
    try:
        context.add_init_script(f'({FAKE_INPUT})()')
        page = context.new_page()
        dialogs, answer = [], {'accept': False}

        def on_dialog(dialog):
            dialogs.append((dialog.type, dialog.message))
            if answer['accept']:
                dialog.accept()
            else:
                dialog.dismiss()

        page.on('dialog', on_dialog)
        check_running_take(context, page, origin, dialogs, answer)
        check_quick_close(context, page, origin, dialogs, answer)
        check_restored_pages(context, origin)
    finally:
        context.close()


def open_bridge(page, origin):
    page.goto(origin + '/bridge/?session=closeup-guard', wait_until='domcontentloaded')
    expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=SLOW)
    page.evaluate('window.__dawRack.ready')


def open_closeup(page, device, ready):
    page.locator(f'.dwb-unit[data-device="{device}"] .dwb-dev-open').click()
    frame = page.frame_locator('.dwb-closeup iframe')
    expect(page.locator('.dwb-closeup__state')).to_be_hidden(timeout=SLOW)
    ready(frame)
    return frame


def overlay_button(page, name):
    return page.locator('.dwb-closeup > header').get_by_role('button', name=re.compile(f'^{name}'))


def check_running_take(context, page, origin, dialogs, answer):
    overlay = page.locator('.dwb-closeup')
    frame = page.frame_locator('.dwb-closeup iframe')
    frames = lambda: int(frame.locator('#rec-progress').inner_text().split()[0])

    def start_take():
        """A new page and a new take for each question: WebKit 26.0 on Linux stands still after a question for as long as
        the audio of the page had run before it (https://bugs.webkit.org/show_bug.cgi?id=302391)."""
        open_bridge(page, origin)
        open_closeup(page, 'recorder', lambda f: expect(f.locator('#rec-start')).to_be_enabled(timeout=SLOW))
        answer['accept'] = True  # yes, the new take may replace the one before
        frame.locator('#rec-start').click()
        expect(frame.locator('#rec-state')).to_have_text('Recording', timeout=SLOW)
        answer['accept'] = False
        dialogs.clear()
        page.evaluate("document.querySelector('.dwb-closeup iframe').contentWindow.closeupGuardMark = 1")

    def outer_escape():
        overlay_button(page, 'Close').focus()
        page.keyboard.press('Escape')

    def inner_escape():
        frame.locator('#rec-stop').focus()
        page.keyboard.press('Escape')

    ways = {
        'Close button': lambda: overlay_button(page, 'Close').click(),
        'Escape outside the frame': outer_escape,
        'Escape inside the frame': inner_escape,
        'Pop out': lambda: overlay_button(page, 'Pop out').click(),
        'opening another tool': lambda: page.evaluate("window.__dawRack.openTool('mixer')"),
        'closeCloseup()': lambda: page.evaluate('window.__dawRack.closeCloseup()'),
    }
    for name, leave in ways.items():
        start_take()
        closed = leave()
        # The relayed Escape is a posted message: give the question time to appear.
        for _ in range(50):
            if dialogs:
                break
            page.wait_for_timeout(20)
        assert [kind for kind, _ in dialogs] == ['confirm'], f'{name}: {dialogs}'
        assert name != 'closeCloseup()' or closed is False, closed
        expect(overlay).to_have_count(1)
        expect(overlay.locator('.dwb-closeup__state')).to_be_hidden()
        assert page.evaluate("document.querySelector('.dwb-closeup iframe').contentWindow.closeupGuardMark") == 1, f'{name} replaced the page'
        expect(frame.locator('#rec-state')).to_have_text('Recording')
        before = frames()
        try:
            page.wait_for_function("""before => {
              const doc = document.querySelector('.dwb-closeup iframe').contentDocument;
              return parseInt(doc.querySelector('#rec-progress').textContent, 10) > before;
            }""", arg=before, timeout=SLOW)
        except Exception:
            print('Refused close-up recording diagnostics:', name, 'previous frames:', before,
                  frame.locator('body').evaluate('''body => ({
                    state: body.querySelector('#rec-state')?.textContent,
                    progress: body.querySelector('#rec-progress')?.textContent,
                    visibility: document.visibilityState,
                    inputState: window.__closeupInputContext?.state,
                    inputTime: window.__closeupInputContext?.currentTime,
                  })'''), flush=True)
            raise
        assert len(context.pages) == 1, 'a refused Pop out must not open a window'
        assert page.evaluate("window.__dawRack.tray.every(entry => entry.code !== 'closeup-failed')"), 'staying is not an error'
        assert [kind for kind, _ in dialogs] == ['confirm'], f'{name} asked again: {dialogs}'
        frame.locator('#rec-stop').click()
        expect(frame.locator('#rec-recovery')).to_contain_text('Local recovery saved.', timeout=SLOW)

    start_take()
    answer['accept'] = True
    page.evaluate("""() => {
      window.closeupGuardHidden = 0;
      document.querySelector('.dwb-closeup iframe').contentWindow.addEventListener('pagehide', () => { window.closeupGuardHidden++; });
    }""")
    overlay_button(page, 'Close').click()
    expect(overlay).to_have_count(0)
    page.wait_for_timeout(200)
    assert [kind for kind, _ in dialogs] == ['confirm'], f'one question, no second prompt: {dialogs}'
    assert page.evaluate('window.closeupGuardHidden') == 1, 'the closed page still gets pagehide to release its audio'
    print('Close-up with a running take: refused close, Escape, pop out and replacement keep recording; one question to leave: passed', flush=True)


def check_quick_close(context, page, origin, dialogs, answer):
    overlay = page.locator('.dwb-closeup')
    dialogs.clear()
    answer['accept'] = False
    count = lambda frame: int(re.search(r'\d+', frame.locator('#note-count').inner_text())[0])

    def ready(frame):
        expect(frame.locator('#connection-state')).to_have_text('Standalone', timeout=SLOW)
        expect(frame.locator('#tool-app')).not_to_have_attribute('aria-busy', 'true', timeout=SLOW)

    def add_note(frame):
        before = count(frame)
        frame.locator('.note-cell[aria-selected="false"]').nth(5).click()
        expect(frame.locator('#note-count')).to_have_text(re.compile(rf'^{before + 1}\b'))
        return before + 1

    frame = open_closeup(page, 'sequencer', ready)
    expected = add_note(frame)
    overlay_button(page, 'Close').click()
    expect(overlay).to_have_count(0, timeout=SLOW)
    frame = open_closeup(page, 'sequencer', ready)
    assert count(frame) == expected, 'Close right after a note keeps it'

    expected = add_note(frame)
    page.keyboard.press('Escape')
    expect(overlay).to_have_count(0, timeout=SLOW)
    frame = open_closeup(page, 'sequencer', ready)
    assert count(frame) == expected, 'Escape right after a note keeps it'

    frame.locator('#project-name').fill('Typed, then closed')
    overlay_button(page, 'Close').click()
    expect(overlay).to_have_count(0, timeout=SLOW)
    frame = open_closeup(page, 'sequencer', ready)
    expect(frame.locator('#project-name')).to_have_value('Typed, then closed')

    expected = add_note(frame)
    with context.expect_page() as opened:
        overlay_button(page, 'Pop out').click()
    window = opened.value
    expect(overlay).to_have_count(0, timeout=SLOW)
    ready(window)
    assert count(window) == expected, 'the popped-out window starts with the last note'
    window.close()
    assert dialogs == [], f'autosaved work needs no question: {dialogs}'

    # Autosave off: nothing is saved behind the user's back, so the user is asked: on a new page, see start_take.
    open_bridge(page, origin)
    frame = open_closeup(page, 'sequencer', ready)
    project = page.evaluate("""async () => {
      const { createProject } = await import(new URL('../src/core/project.js', document.baseURI).href);
      const project = createProject(); project.name = 'Manual save'; project.settings.autosave = false;
      return project;
    }""")
    frame.locator('#project-file').set_input_files({'name': 'manual.json', 'mimeType': 'application/json', 'buffer': json.dumps(project).encode()})
    expect(frame.locator('#project-name')).to_have_value('Manual save', timeout=SLOW)
    expect(frame.locator('#piano-save-state')).to_have_text(re.compile('^Saved '), timeout=SLOW)
    edited = add_note(frame)
    overlay_button(page, 'Close').click()
    expect(overlay).to_have_count(1)
    assert [kind for kind, _ in dialogs] == ['confirm'], dialogs
    assert count(frame) == edited, 'staying keeps the unsaved note'
    expect(frame.locator('#piano-save-state')).to_have_text(re.compile('^Autosave off'))
    answer['accept'] = True
    overlay_button(page, 'Close').click()
    expect(overlay).to_have_count(0)
    assert [kind for kind, _ in dialogs] == ['confirm'] * 2, dialogs
    frame = open_closeup(page, 'sequencer', ready)
    assert count(frame) == edited - 1, 'manual-save work is not saved on its own'
    overlay_button(page, 'Close').click()
    expect(overlay).to_have_count(0)
    assert len(dialogs) == 2, 'a clean close-up closes without a question'
    print('Close-up quick close: a fresh note or name survives Close, Escape and Pop out; autosave off asks: passed', flush=True)


def check_restored_pages(context, origin):
    def ready(page):
        # The Mixer loads its page code late: until the status text is there, "not busy" only means "not started".
        expect(page.locator('#connection-state')).to_have_text('Standalone', timeout=SLOW)
        expect(page.locator('#tool-app')).not_to_have_attribute('aria-busy', 'true', timeout=SLOW)

    for tool in ('piano-roll', 'mixer'):
        page = context.new_page()
        page.goto(origin + f'/{tool}/?session=closeup-guard-restore', wait_until='domcontentloaded')
        ready(page)
        page.evaluate("""() => {
          window.closeupGuardMark = 1;
          window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
        }""")
        page.wait_for_timeout(200)
        assert not page.evaluate(RELOADED), f'{tool}: a normal pageshow must not reload'
        page.evaluate("setTimeout(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })), 0)")
        page.wait_for_function(RELOADED, timeout=SLOW)
        ready(page)
        page.locator('#play').click()
        expect(page.locator('#play')).to_have_attribute('aria-pressed', 'true', timeout=SLOW)
        page.close()
    print('Tool pages restored from the back/forward cache reload and play again (restore event dispatched): passed', flush=True)


if __name__ == '__main__':
    from smoke_launch import launch_browser
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'], nargs='?', default='chromium')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = launch_browser(playwright, args.browser)
        try:
            check_closeup_guard(browser, args.origin)
        finally:
            browser.close()
