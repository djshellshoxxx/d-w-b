"""When the Audio Editor, imported Mixer, Arranger and Recorder ask about unsaved work, in a real browser.

Leaving asks only for work that is in neither local recovery nor a file: not after a save, not for restored work, and
not for undo history. Opening a file (or starting a new take) asks whenever the current work is in no file, also after
local recovery saved it or restored it, and a refusal keeps the work with its undo and redo. That includes audio which was
only imported and work which only redo still holds. Closing a close-up first saves work that only a file holds.
Capture uses a real AudioWorklet and a synthetic MediaStream; this is no microphone or speaker qualification.
"""
import argparse
import re
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from recovery_retry_checks import MICROPHONE, STORAGE, clip, discard_partial, fill, record, trim

SLOW = 15000
# The question that the rack asks before it removes a page. The browser's own question is covered in tests/recovery-retry.test.js.
GUARDED = "!window.dispatchEvent(new Event('beforeunload', {cancelable: true}))"
AT_START = f"document.addEventListener('DOMContentLoaded', () => {{ window.guardedAtStart = {GUARDED}; }})"

# path, id prefix, import field, open field and file name, save button, feedback after opening, status line and its text
# after a save, edit, four values, how the page shows a value
TOOLS = [
    ('/audio-editor/', '#editor-', 'file', 'file', 'Song.daewaeb-edit', 'save-project', 'Editor project reopened', 'recovery-state', 'Local editor recovery saved.',
     trim, ('4000', '3000', '2000', '1000'), lambda page, value: expect(page.locator('#editor-info')).to_contain_text(f' {value} frames')),
    ('/mixer/?media=1', '#media-', 'import', 'open', 'Song.daewaeb-mix', 'save', 'Portable mix opened.', 'recovery-state', 'Local media recovery saved.',
     fill('#media-name'), ('Song', 'Second', 'Third', 'Fourth'), lambda page, value: expect(page.locator('#media-name')).to_have_value(value)),
    ('/arranger/', '#arr-', 'import', 'open', 'Song.daewaeb-arrangement', 'save', 'Portable arrangement opened.', 'recovery', 'Local recovery saved.',
     fill('#arr-start-0'), ('100', '200', '300', '400'), lambda page, value: expect(page.locator('#arr-start-0')).to_have_value(value)),
]


# Keyed by id prefix: the recovery database, and one element per imported file in the tools that hold several.
DATABASES = {'#editor-': 'daewaeb-editor-recovery', '#media-': 'daewaeb-media-recovery', '#arr-': 'daewaeb-arranger-recovery'}
LANES = {'#media-': '#media-tracks .media-strip', '#arr-': '#arr-lanes .arr-lane'}
# Written by the page's own code once its initial restore has ended.
RESTORED = re.compile(r'recovery (ready|restored)\.|No local arrangement saved yet\.|Recovered local arrangement\.')


class Questions:
    """Records every dialog of a page and answers the page's own questions with `agree`."""

    def __init__(self, page):
        self.page, self.agree, self.seen = page, False, []
        page.on('dialog', self.answer)

    def answer(self, dialog):
        self.seen.append(dialog.type)
        if self.agree or dialog.type == 'beforeunload':
            dialog.accept()
        else:
            dialog.dismiss()

    def expect(self, count):
        for _ in range(SLOW // 20):
            if len(self.seen) >= count:
                break
            self.page.wait_for_timeout(20)
        assert self.seen == ['confirm'] * count, f'expected {count} questions to replace work and none to leave: {self.seen}'


def check_editing_tool(browser, origin, tool):
    path, prefix, add, open_field, name, save, opened, status, saved, edit, values, shows = tool
    context, errors = browser.new_context(accept_downloads=True), []
    try:
        page = context.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script(AT_START)
        questions = Questions(page)
        part = lambda suffix: page.locator(prefix + suffix)
        page.goto(origin + path, wait_until='domcontentloaded')
        assert page.evaluate('guardedAtStart') is False, path + ' has nothing to lose while it loads'

        def is_saved():
            expect(part(status)).to_contain_text(saved, timeout=SLOW)
            assert not page.evaluate(GUARDED), path + ' is saved locally'

        def pick():
            page.evaluate("id => { document.querySelector(id).textContent = ''; }", prefix + 'feedback')
            part(open_field).set_input_files({'name': name, 'mimeType': 'application/octet-stream', 'buffer': song})

        expect(part(add)).to_be_enabled(timeout=SLOW)
        part(add).set_input_files(clip())
        edit(page, values[0])
        with page.expect_download() as download:
            part(save).click()
        song = Path(download.value.path()).read_bytes()
        for value in values[1:3]:
            edit(page, value)
        # An edit and the question in one task: nothing can have saved it yet.
        assert page.evaluate('id => { document.querySelector(id).click(); return ' + GUARDED + '; }', prefix + 'undo'), path + ' must guard an unsaved edit'
        shows(page, values[1])
        is_saved()

        pick()
        questions.expect(1)
        shows(page, values[1])
        expect(part('undo')).to_be_enabled()
        part('redo').click()
        shows(page, values[2])
        questions.agree = True
        pick()
        questions.expect(2)
        shows(page, values[0])
        pick()
        expect(part('feedback')).to_contain_text(opened, timeout=SLOW)
        questions.expect(2)

        edit(page, values[3])
        is_saved()
        page.reload(wait_until='domcontentloaded')
        shows(page, values[3])
        assert not page.evaluate(GUARDED), path + ' only restored saved work'
        questions.agree = False
        pick()
        questions.expect(3)
        shows(page, values[3])
        assert not errors, errors
        print(f'{path}: leaving asks only before the save; opening a file asks for saved and restored work, and a refusal keeps undo and redo: passed', flush=True)
    finally:
        context.close()


def check_import_and_redo(browser, origin, tool):
    """Opening a file also asks for audio nobody edited since its import, and for work that only redo still holds."""
    path, prefix, add, open_field, name, save, _, status, saved, *_ = tool
    context, errors = browser.new_context(accept_downloads=True), []
    try:
        page = context.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        questions = Questions(page)
        part = lambda suffix: page.locator(prefix + suffix)
        lanes = page.locator(LANES[prefix])
        page.goto(origin + path, wait_until='domcontentloaded')
        expect(part(status)).to_contain_text(RESTORED, timeout=SLOW)
        part(add).set_input_files(clip())
        expect(lanes).to_have_count(1, timeout=SLOW)
        with page.expect_download() as download:
            part(save).click()
        song = {'name': name, 'mimeType': 'application/octet-stream', 'buffer': Path(download.value.path()).read_bytes()}
        part(add).set_input_files(clip())
        expect(lanes).to_have_count(2, timeout=SLOW)
        expect(part(status)).to_contain_text(saved, timeout=SLOW)

        part(open_field).set_input_files(song)
        questions.expect(1)
        expect(lanes).to_have_count(2)
        for left in (1, 0):
            part('undo').click()
            expect(lanes).to_have_count(left)
        part(open_field).set_input_files(song)
        questions.expect(2)
        for back in (1, 2):
            part('redo').click()
            expect(lanes).to_have_count(back)
        assert not errors, errors
        print(f'{path}: opening a file asks for imported audio without an edit and for work that only redo holds: passed', flush=True)
    finally:
        context.close()


def check_closeup_save(browser, origin, tool):
    """The rack's close-up code around the real page: a failed save, a portable file, Close, and the tool opened again."""
    path, prefix, add, _, _, save, _, status, saved, edit, values, shows = tool
    context, errors = browser.new_context(accept_downloads=True), []
    try:
        page = context.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script(STORAGE)
        questions = Questions(page)
        frame = page.frame_locator('.dwb-closeup iframe')
        part = lambda suffix: frame.locator(prefix + suffix)
        # Any page of the app can host the close-up. The long wait keeps a slow machine from being asked.
        page.goto(origin + '/recorder/', wait_until='domcontentloaded')
        page.evaluate("""async () => {
          const {CloseupManager} = await import('/src/rack/ui/closeup.js');
          window.closeup = new CloseupManager({flushMs: 60000});
        }""")

        def open_tool():
            assert page.evaluate("url => closeup.open({tool: 'tool', url, title: 'Tool'})", path) is True
            expect(part(status)).to_contain_text(RESTORED, timeout=SLOW)

        open_tool()
        part(add).set_input_files(clip())
        expect(part(status)).to_contain_text(saved, timeout=SLOW)
        page.evaluate("name => { document.querySelector('.dwb-closeup iframe').contentWindow.failNextWrite = name; }", DATABASES[prefix])
        edit(frame, values[0])
        expect(part(status)).to_contain_text('storage is full. The next edit will try again.', timeout=SLOW)
        with page.expect_download():
            part(save).click()
        assert page.evaluate('async () => await closeup.close()') is True
        questions.expect(0)
        open_tool()
        shows(frame, values[0])
        assert not errors, errors
        print(f'{path}: closing a close-up saves work that only a file holds, without a question: passed', flush=True)
    finally:
        context.close()


def check_recorder_guards(browser, origin):
    context, errors = browser.new_context(accept_downloads=True), []
    try:
        page = context.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        for script in (STORAGE, MICROPHONE):
            page.add_init_script(script)
        questions = Questions(page)
        take = lambda: page.locator('#rec-take').inner_text()
        page.goto(origin + '/recorder/', wait_until='domcontentloaded')
        expect(page.locator('#rec-state')).to_contain_text('Ready.', timeout=SLOW)
        assert not page.evaluate(GUARDED)

        def capture(status):
            record(page, .2)
            assert page.evaluate(GUARDED), 'a running recording'
            assert page.evaluate("() => { document.querySelector('#rec-stop').click(); return " + GUARDED + '; }'), 'a take that is being finalized'
            expect(page.locator('#rec-recovery')).to_contain_text(status, timeout=SLOW)

        capture('Local recovery saved.')
        assert not page.evaluate(GUARDED), 'a saved take'
        first = take()
        page.locator('#rec-start').click()
        questions.expect(1)
        expect(page.locator('#rec-state')).to_have_text('Recording stopped.')
        assert take() == first

        questions.agree = True
        page.evaluate("failNextWrite = 'daewaeb-recorder-recovery'")
        capture('Recovery not saved:')
        questions.expect(2)
        assert page.evaluate(GUARDED), 'a take that is only in this page'
        with page.expect_download():
            page.locator('#rec-save').click()
        assert not page.evaluate(GUARDED), 'a downloaded take'
        asked = 2 + discard_partial(page)
        capture('Local recovery saved.')
        questions.expect(asked)

        last = take()
        questions.agree = False
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#rec-recovery')).to_contain_text('Recovered last locally saved take.', timeout=SLOW)
        expect(page.locator('#rec-start')).to_be_enabled(timeout=SLOW)
        assert take() == last and not page.evaluate(GUARDED), 'a restored take'
        page.locator('#rec-start').click()
        questions.expect(asked + 1)
        assert take() == last
        assert not errors, errors
        print('Recorder: leaving asks while recording, finalizing or unsaved, not for a saved, downloaded or restored take; a new take asks before it replaces one that was not downloaded: passed', flush=True)
    finally:
        context.close()


def check_unsaved_work(browser, origin):
    for tool in TOOLS:
        check_editing_tool(browser, origin, tool)
        if tool[1] in LANES:
            check_import_and_redo(browser, origin, tool)
        check_closeup_save(browser, origin, tool)
    check_recorder_guards(browser, origin)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'])
    parser.add_argument('--origin', required=True)
    parser.add_argument('--executable')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        options = {'executable_path': args.executable} if args.executable else {}
        browser = getattr(playwright, args.browser).launch(**options)
        try:
            check_unsaved_work(browser, args.origin)
        finally:
            browser.close()
