"""Single-clip inspector with original controls, real keyboard focus and portable recovery.

Constant PCM fixtures exercise local project editing; no microphone, physical
touch or speaker qualification is claimed. The inspector deliberately has no
multi-selection, musical-time, transpose, fade or linked-repeat editing.
"""
import argparse
import io
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import wave

from playwright.sync_api import expect, sync_playwright
from smoke_launch import launch_browser

ROOT = Path(__file__).resolve().parents[1]


def _clip(name):
    data=io.BytesIO()
    with wave.open(data,'wb') as writer:
        writer.setnchannels(1);writer.setsampwidth(2);writer.setframerate(8000)
        writer.writeframes(struct.pack('<h',8192)*8000)
    return {'name':name,'mimeType':'audio/wav','buffer':data.getvalue()}


def _save(page):
    with page.expect_download() as pending:
        page.locator('#arr-save').click()
    return Path(pending.value.path()).read_bytes()


def _delay_arranger_recovery(page):
    """Exercise actual import readiness while real IndexedDB recovery is pending."""
    def delay(route):
        response=route.fetch()
        source=response.text()
        anchor='async read() {'
        assert source.count(anchor)==1,'Arranger recovery read seam changed'
        source=source.replace(anchor,anchor+' await new Promise(resolve=>setTimeout(resolve,1500));',1)
        route.fulfill(response=response,body=source)
    page.route('**/src/core/arranger-recovery.js',delay)


def _import_state(page):
    return page.evaluate('''() => ({width:innerWidth,
      fieldsetDisabled:document.querySelector('#arr-controls').disabled,
      importDisabled:document.querySelector('#arr-import').matches(':disabled'),
      feedback:document.querySelector('#arr-feedback').textContent,
      recovery:document.querySelector('#arr-recovery').textContent,
      files:[...document.querySelector('#arr-import').files].map(file=>file.name),
      clips:[...document.querySelectorAll('[id^="arr-select-"]')].map(el=>el.textContent)})''')


def check_arranger_inspector(browser, origin):
    for width in [1280,320]:
        context=browser.new_context(viewport={'width':width,'height':900},accept_downloads=True)
        try:
            page,errors=context.new_page(),[]
            page.on('pageerror',lambda error:errors.append(str(error)))
            page.on('dialog',lambda dialog:dialog.accept())
            _delay_arranger_recovery(page)
            page.goto(origin+'/arranger/',wait_until='domcontentloaded')
            # A fieldset's enabled assertion does not prove that its children
            # are ready. File injection can fire change even while recovery
            # legitimately keeps this actual input disabled.
            expect(page.locator('#arr-import')).to_be_enabled(timeout=15000)
            assert page.locator('#arr-controls').evaluate('el=>!el.disabled')
            expect(page.locator('#arr-inspector-summary')).to_contain_text('No clip selected')
            before_import=_import_state(page)
            page.locator('#arr-import').set_input_files([_clip(name) for name in ['First.wav','Second.wav','Third.wav']])
            try:
                expect(page.locator('#arr-select-2')).to_have_text('Third.wav')
            except Exception as error:
                raise AssertionError('Arranger import qualification failed: '+json.dumps({'before':before_import,'after':_import_state(page),'pageErrors':errors})) from error
            original=_save(page)
            page.locator('#arr-select-0').focus()
            page.keyboard.press('Enter')
            expect(page.locator('#arr-inspector-title')).to_be_focused()
            expect(page.locator('#arr-inspector-title')).to_have_text('Selected clip: First.wav')
            assert page.locator('#arr-inspector-controls #arr-start-0').count()==1
            assert page.locator('#arr-start-0').count()==1
            page.keyboard.press('Tab')
            expect(page.locator('#arr-clear-selection')).to_be_focused()
            page.keyboard.press('Tab')
            expect(page.locator('#arr-gain-0')).to_be_focused()
            page.locator('#arr-clear-selection').click()
            expect(page.locator('#arr-select-0')).to_be_focused()
            expect(page.locator('#arr-inspector-summary')).to_contain_text('No clip selected')
            page.keyboard.press('Enter')
            # A source-range draft has no Apply yet. Selecting another clip restores it.
            page.locator('#arr-trim-from-0').fill('100')
            page.locator('#arr-select-1').click()
            expect(page.locator('#arr-trim-from-0')).to_have_value('0')
            expect(page.locator('#arr-inspector-title')).to_have_text('Selected clip: Second.wav')
            assert _save(page)==original,'selection alone must not alter the portable project'
            for cycle in range(50):
                page.locator('#arr-select-'+str(cycle%3)).click()
                assert page.locator('#arr-inspector-controls > .arr-edit').count()==1
                assert page.locator('#arr-inspector-controls > .arr-mix').count()==1
                assert page.locator('[id^="arr-start-"]').count()==3
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'),'horizontal overflow'
            page.locator('#arr-select-1').click()
            page.locator('#arr-start-1').fill('400')
            page.locator('#arr-start-1').press('Tab')
            expect(page.locator('#arr-inspector-summary')).to_contain_text('Start 400 frames')
            expect(page.locator('#arr-trim-from-1')).to_be_focused()
            page.evaluate('window.liveStart=document.querySelector("#arr-start-1")')
            page.locator('#arr-select-2').click()
            for repeat in range(10):
                page.evaluate('liveStart.value="500";liveStart.dispatchEvent(new Event("input"));liveStart.dispatchEvent(new Event("change"))')
                expect(page.locator('#arr-start-1')).to_have_value('400')
            page.locator('#arr-start-1').press('ArrowUp')
            expect(page.locator('#arr-start-1')).to_have_value('401')
            page.locator('#arr-start-1').press('ArrowDown')
            expect(page.locator('#arr-start-1')).to_have_value('400')
            page.locator('#arr-select-1').click()
            page.locator('#arr-undo').click()
            expect(page.locator('#arr-start-1')).to_have_value('401')
            expect(page.locator('#arr-inspector-title')).to_have_text('Selected clip: Second.wav')
            page.locator('#arr-redo').click()
            expect(page.locator('#arr-start-1')).to_have_value('400')
            page.locator('#arr-trim-from-1').fill('100')
            page.locator('#arr-trim-apply-1').click()
            expect(page.locator('#arr-trim-apply-1')).to_be_focused()
            expect(page.locator('#arr-inspector-title')).to_have_text('Selected clip: Second.wav')
            expect(page.locator('#arr-inspector-summary')).to_contain_text('length 7900 frames')
            page.locator('#arr-undo').click()
            expect(page.locator('#arr-trim-from-1')).to_have_value('0')
            page.locator('#arr-split-1').click()
            expect(page.locator('[id^="arr-start-"]')).to_have_count(4)
            expect(page.locator('#arr-inspector-title')).to_have_text('Selected clip: Second.wav')
            expect(page.locator('#arr-start-2')).to_be_focused()
            page.locator('#arr-undo').click()
            expect(page.locator('[id^="arr-start-"]')).to_have_count(3)
            saved=_save(page)
            # Real portable load clears UI-only selection but keeps the edit and original media.
            page.locator('#arr-open').set_input_files({'name':'song.daewaeb-arrangement','mimeType':'application/octet-stream','buffer':saved})
            expect(page.locator('#arr-feedback')).to_have_text('Portable arrangement opened.')
            expect(page.locator('#arr-inspector-summary')).to_contain_text('No clip selected')
            expect(page.locator('#arr-start-1')).to_have_value('400')
            assert _save(page)==saved
            # A retained native node from a previous render must not edit the new occupant of its index.
            page.evaluate('window.retiredStart=document.querySelector("#arr-start-1")')
            page.locator('#arr-remove-0').click()
            page.evaluate('retiredStart.value="999";retiredStart.dispatchEvent(new Event("change"))')
            expect(page.locator('#arr-start-1')).to_have_value('0')
            expect(page.locator('#arr-feedback')).to_contain_text('Stale edit refused')
            page.locator('#arr-select-0').click()
            page.locator('#arr-remove-0').click()
            expect(page.locator('#arr-inspector-summary')).to_contain_text('No clip selected')
            page.locator('#arr-undo').click()
            expect(page.locator('#arr-inspector-summary')).to_contain_text('No clip selected')
            assert not errors,errors
        finally:
            context.close()
    print('Arranger single-clip inspector: delayed-recovery import readiness, keyboard selection, original controls, 100 selections, '
          'draft cancellation, history, exact portable roundtrip and stale-node refusal at1280/320px passed',flush=True)


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser',choices=['chromium','firefox','webkit']);parser.add_argument('--origin')
    args=parser.parse_args();server,origin=None,args.origin
    if not origin:
        server=subprocess.Popen(['node','scripts/serve.mjs'],cwd=ROOT,env={**os.environ,'PORT':'0'},stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
        origin=re.search(r'https?://[^\s/]+:\d+',server.stdout.readline()).group(0)
    try:
        with sync_playwright() as playwright:
            browser=launch_browser(playwright,args.browser)
            try:check_arranger_inspector(browser,origin)
            finally:browser.close()
    finally:
        if server:server.terminate();server.wait()
