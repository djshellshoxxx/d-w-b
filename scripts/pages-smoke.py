"""Validate the actual deployable static package at /d-w-b/, not repo root."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


def check_package(parent):
    site = parent / 'd-w-b'
    assert (site / 'index.html').is_file(), 'Missing packaged root'
    assert (site / '.nojekyll').is_file(), 'Missing .nojekyll'
    server = ThreadingHTTPServer(
        ('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory=str(parent))
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    origin = f'http://127.0.0.1:{server.server_port}'
    prefix = origin + '/d-w-b/'
    routes = [
        ('', 'bridge/', '#owner-label', 'Session owner'),
        ('studio/', 'bridge/', '#owner-label', 'Session owner'),
        ('bridge/', 'bridge/', '#owner-label', 'Session owner'),
        ('mixer/', 'mixer/', '#connection-state', 'Standalone'),
        ('piano-roll/', 'piano-roll/', '#connection-state', 'Standalone'),
        ('mixer/?media=1', 'mixer/?media=1', '#media-import', None),
        ('audio-editor/', 'audio-editor/', '#editor-file', None),
        ('effects/', 'effects/', '#layout-status', None),
        ('arranger/', 'arranger/', '#arr-import', None),
        ('export/', 'export/', '#export-file', None),
        ('instruments/', 'instruments/', '#instrument-file', None),
        ('recorder/', 'recorder/', '#rec-start', None),
    ]
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            try:
                for route, destination, selector, label in routes:
                    context = browser.new_context()
                    errors = []
                    try:
                        page = context.new_page()
                        page.on('pageerror', lambda error: errors.append(str(error)))

                        def check_response(response):
                            # Chromium may probe the origin's optional favicon.
                            if urlsplit(response.url).path == '/favicon.ico' and response.request.resource_type == 'other':
                                return
                            if not response.url.startswith(prefix) or response.status >= 400:
                                errors.append(f'{response.status} {response.url}')

                        def check_failed(request):
                            if request.resource_type in ('script', 'stylesheet', 'fetch', 'xhr'):
                                errors.append(f'Failed request: {request.url} ({request.failure})')

                        page.on('response', check_response)
                        page.on('requestfailed', check_failed)
                        page.goto(prefix + route, wait_until='domcontentloaded')
                        page.wait_for_url(prefix + destination, wait_until='load')
                        locator = page.locator(selector)
                        if label is not None:
                            expect(locator).to_have_text(label, timeout=15000)
                        elif selector in ('#editor-file', '#media-import', '#arr-import', '#export-file', '#instrument-file'):
                            expect(locator).to_be_enabled(timeout=15000)
                        elif selector == '#rec-start':
                            expect(locator).to_be_enabled(timeout=15000)
                            expect(page.locator('#rec-state')).to_have_text(
                                'Ready. Microphone permission is requested only when starting.', timeout=15000)
                            expect(page.locator('#rec-recovery')).to_have_text(
                                'No local take saved yet.', timeout=15000)
                            expect(page.locator('#rec-stop')).to_be_disabled()
                            expect(page.locator('#rec-save')).to_be_disabled()
                        elif selector == '#layout-status':
                            expect(locator).not_to_have_text('Preparing the rack…', timeout=15000)
                        else:
                            expect(locator).to_be_visible()
                        hub = page.get_by_role('link', name='Circuit Drift Labs', exact=False)
                        expect(hub).to_have_count(1)
                        expect(hub).to_have_attribute('href', 'https://djshellshoxxx.github.io/circuitdriftlabs/')
                        logo = hub.locator('img')
                        expect(logo).to_be_visible()
                        assert logo.evaluate('(image) => image.complete && image.naturalWidth > 0')
                        assert logo.evaluate('(image) => image.src') == prefix + 'src/cdl-mark.svg'
                        if route == 'bridge/':
                            tools = ['piano-roll', 'mixer', 'effects', 'instruments', 'arranger', 'audio-editor', 'recorder', 'export']
                            for tool in tools:
                                link = page.locator(f'#module-{tool} a.module-open')
                                assert urlsplit(link.evaluate('(link) => link.href')).path == f'/d-w-b/{tool}/'
                            for width in (375, 768, 1440):
                                page.set_viewport_size({'width': width, 'height': 850})
                                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), f'Bridge overflows at {width}px'
                        assert not errors, f'{route or "/"}: {errors}'
                        print(f'Pages project path: {route or "/"} passed', flush=True)
                    finally:
                        context.close()
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('parent', type=Path, help='Parent directory of staged d-w-b site')
    check_package(parser.parse_args().parent.resolve())
