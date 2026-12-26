"""Editor selection drag cancellation in a real browser.

Uses real mouse/pointer capture and viewport resize; the window blur event is
injected explicitly. This checks browser event handling, not physical touch or
operating-system focus behavior. No microphone or speaker qualification.
"""
import argparse
import io
import os
from pathlib import Path
import re
import struct
import subprocess
import wave

from playwright.sync_api import expect, sync_playwright
from smoke_launch import launch_browser

ROOT = Path(__file__).resolve().parents[1]


def _fixture():
    data = io.BytesIO()
    with wave.open(data, 'wb') as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(8000)
        writer.writeframes(struct.pack('<h', 8192) * 8000)
    return {'name': 'constant.wav', 'mimeType': 'audio/wav', 'buffer': data.getvalue()}


def check_editor_interruption(browser, origin):
    for width in [800, 390]:
        for interruption in ['blur', 'resize']:
            context = browser.new_context(viewport={'width': width, 'height': 900})
            try:
                page, errors = context.new_page(), []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.goto(origin + '/audio-editor/', wait_until='domcontentloaded')
                expect(page.locator('#editor-file')).to_be_enabled()
                page.locator('#editor-file').set_input_files(_fixture())
                expect(page.locator('#editor-end')).to_have_value('8000')
                page.locator('#editor-start').fill('1000')
                page.locator('#editor-end').fill('7000')
                canvas = page.locator('#editor-wave')
                canvas.scroll_into_view_if_needed()
                box = canvas.bounding_box()
                assert box and box['width'] > 44, box
                x, y, span = box['x'], box['y'] + box['height'] / 2, box['width']
                page.mouse.move(x + span * .45, y)
                page.mouse.down()
                page.mouse.move(x + span * .7, y)
                # A real in-progress drag must exist before we exercise its cancellation.
                assert page.locator('#editor-start').input_value() != '1000'
                if interruption == 'blur':
                    page.evaluate('window.dispatchEvent(new Event("blur"))')
                else:
                    page.set_viewport_size({'width': width - 40, 'height': 900})
                expect(page.locator('#editor-start')).to_have_value('1000')
                expect(page.locator('#editor-end')).to_have_value('7000')
                page.mouse.up()
                expect(page.locator('#editor-start')).to_have_value('1000')
                expect(page.locator('#editor-end')).to_have_value('7000')
                expect(page.locator('#editor-undo')).to_be_disabled()
                expect(page.locator('#editor-info')).to_contain_text('8000 frames')
                # Cancellation must release the old gesture without disabling the next one.
                box = canvas.bounding_box()
                x, y, span = box['x'], box['y'] + box['height'] / 2, box['width']
                page.mouse.move(x + span * .45, y)
                page.mouse.down()
                page.mouse.move(x + span * .7, y)
                page.mouse.up()
                assert page.locator('#editor-start').input_value() != '1000'
                assert not errors, errors
            finally:
                context.close()
    print('Editor interruption: real pointer drag + viewport resize, injected blur; '
          'restoration, late release and fresh gesture at 800/390 px passed', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'])
    parser.add_argument('--origin')
    args = parser.parse_args()
    server, origin = None, args.origin
    if not origin:
        server = subprocess.Popen(['node', 'scripts/serve.mjs'], cwd=ROOT,
                                  env={**os.environ, 'PORT': '0'}, stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, text=True)
        origin = re.search(r'https?://[^\s/]+:\d+', server.stdout.readline()).group(0)
    try:
        with sync_playwright() as playwright:
            browser = launch_browser(playwright, args.browser)
            try:
                check_editor_interruption(browser, origin)
            finally:
                browser.close()
    finally:
        if server:
            server.terminate()
            server.wait()
