"""Validate the actual deployable static package at /d-w-b/, not repo root."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright
from smoke_launch import launch_browser


def check_rack(page, prefix, *, closeups=False):
    """Qualify the current Rack entry and its actual tool controls under /d-w-b/."""
    page.wait_for_function('window.__dawRack !== undefined', timeout=15000)
    page.evaluate('window.__dawRack.ready')
    expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=15000)
    expect(page.locator('.dwb-unit')).to_have_count(16)
    page.locator('#studio-open').click()
    expect(page.locator('dialog#studio')).to_be_visible()
    expect(page.locator('#owner-label')).to_have_text('Session owner')
    expect(page.locator('#save-bundle')).to_be_enabled()
    page.locator('#studio-close').click()
    expect(page.locator('dialog#studio')).not_to_be_visible()
    for width in (375, 768, 1440):
        page.set_viewport_size({'width': width, 'height': 850})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), f'Rack overflows at {width}px'
    if not closeups:
        return
    tools = [
        ('sequencer', 'piano-roll', '.dwb-dev-open'),
        ('mixer', 'mixer', 'button[aria-label="Open mixer"]'),
        ('eq', 'effects', '.c2-hot'),
        ('synth', 'instruments', '.dwb-dev-open'),
        ('arranger', 'arranger', '.c2-hot'),
        ('editor', 'audio-editor', '.c2-hot'),
        ('recorder', 'recorder', '.dwb-dev-open'),
        ('export', 'export', '.c2-hot'),
    ]
    for device, tool, control in tools:
        page.locator(f'.dwb-unit[data-device="{device}"]').locator(control).first.click()
        frame = page.locator('.dwb-closeup iframe')
        expect(frame).to_have_count(1)
        source = frame.evaluate('(frame) => frame.src')
        parts = urlsplit(source)
        assert parts.path == f'/d-w-b/{tool}/', source
        assert source.startswith(prefix), source
        assert parse_qs(parts.query).get('embed') == ['1'], source
        assert parse_qs(parts.query).get('session') == ['main'], source
        page.wait_for_function('''() => {
            const frame = document.querySelector('.dwb-closeup iframe');
            const state = document.querySelector('.dwb-closeup__state');
            return frame?.contentDocument?.readyState === 'complete' && state?.hidden;
        }''', timeout=15000)
        page.locator('.dwb-closeup button', has_text='Close').first.click()
        expect(page.locator('.dwb-closeup')).to_have_count(0)


def check_package(parent):
    site = parent / 'd-w-b'
    assert (site / 'index.html').is_file(), 'Missing packaged root'
    assert (site / '.nojekyll').is_file(), 'Missing .nojekyll'
    assert (site / 'THIRD-PARTY-NOTICES.md').is_file(), 'Missing redistribution notices'
    for quarantined in (
        'src/plugins/assets/wam',
        'src/plugins/assets/wclap/clack',
        'src/plugins/assets/wclap/signalsmith-basics',
        'src/plugins/assets/wclap/signalsmith-clap-cpp',
    ):
        assert not (site / quarantined).exists(), f'Unqualified redistribution input in package: {quarantined}'
    assert (site / 'src/plugins/assets/wclap/daewaeb-basics/basics.wclap.wasm').is_file()
    server = ThreadingHTTPServer(
        ('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory=str(parent))
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    origin = f'http://127.0.0.1:{server.server_port}'
    prefix = origin + '/d-w-b/'
    routes = [
        ('', 'bridge/', '#owner-badge', 'Session owner'),
        ('studio/', 'studio/', '#owner-badge', 'Session owner'),
        ('bridge/', 'bridge/', '#owner-badge', 'Session owner'),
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
            browser = launch_browser(playwright, 'chromium')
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
                            # Tool close-ups create local audio previews. WebKit
                            # reports their object URLs as responses; they have no
                            # project-path prefix. Permit successful same-origin
                            # media/images only, never blob scripts or remote origins.
                            if response.url.startswith('blob:'):
                                embedded = urlsplit(response.url[5:])
                                source = urlsplit(origin)
                                if (embedded.scheme, embedded.netloc) == (source.scheme, source.netloc) and \
                                        response.request.resource_type in ('media', 'image') and response.status == 200:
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
                        rack = selector == '#owner-badge'
                        if rack:
                            check_rack(page, prefix, closeups=route == 'bridge/')
                        hub = page.get_by_role('link', name='Circuit Drift Labs', exact=False)
                        expect(hub).to_have_count(1)
                        expect(hub).to_have_attribute('href', 'https://djshellshoxxx.github.io/circuitdriftlabs/')
                        logo = hub.locator('img')
                        expect(logo).to_be_visible()
                        assert logo.evaluate('(image) => image.complete && image.naturalWidth > 0')
                        assert logo.evaluate('(image) => image.src') == prefix + 'src/cdl-mark.svg'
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
