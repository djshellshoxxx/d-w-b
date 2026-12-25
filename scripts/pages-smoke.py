"""Validate the actual deployable static package at /d-w-b/, not repo root.

The staged site is served the way GitHub Pages serves a project site: under /d-w-b/, no cross-origin isolation
headers, `.wasm` as application/wasm. Checks, all in Chromium:

* package: root files, `.nojekyll`, and every plugin registry asset present on disk with its registered size and
  SHA-256 (a file left out of the staging step fails here, before any browser starts);
* routes: every entry path boots at the project path without a failed or erroring request and carries the Circuit
  Drift Labs home link;
* rack: `/`, `/studio/` and `/bridge/` boot the 16-unit chassis, the Studio dialog opens and closes, and every tool
  unit opens its page as a `?embed=1` close-up iframe under the project path;
* plugins: `registry.json` is fetched from the project path, every hash-pinned asset URL resolves and is served with the
  registered byte length and digest, `.wasm` is served as application/wasm and compiles through
  `WebAssembly.compileStreaming` (which refuses any other type), and a bundled WebCLAP and a bundled WAM plugin load
  for real through the rack's plugin host.

All route failures are collected and reported together, so one broken page does not hide the others.
"""
import argparse
import hashlib
import json
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import threading
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from smoke_launch import launch_browser

PROJECT = '/d-w-b/'
HUB_HREF = 'https://djshellshoxxx.github.io/circuitdriftlabs/'
RACK_UNITS = 16
# Booting polls asynchronous IndexedDB / Web Locks work and starts workers; give it far more than the 5 s default.
SLOW = 15000
LOAD = 30000
# Unit kind -> the tool page its close-up opens (src/rack/app/actions.js). The Bridge opens the Studio dialog instead.
TOOL_OF_KIND = {
    'sequencer': 'piano-roll', 'synth': 'instruments', 'mixer': 'mixer', 'contour-eq': 'effects',
    'recorder': 'recorder', 'audio-editor': 'audio-editor', 'arranger': 'arranger', 'export': 'export',
}
# Bundled plugins loaded for real: (rack unit id, registry id, status label of that unit).
PLUGIN_LOADS = [('wclap', 'app.daewaeb.gain', 'WebCLAP'), ('wam', 'com.sequencerParty.simpleDelay', 'WAM 2')]
# Registry paths follow the same rule as src/plugins/registry.js REL_PATH.
REL_PATH = re.compile(r'^(?!.*(?:^|\/)\.\.?(?:\/|$))(?!\/)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$')

# (route, final path(s) after any redirect, selector that proves the page booted, expected text or None)
RACK_ROUTES = [
    ('', ('bridge/',), '#owner-badge', 'Session owner'),
    ('studio/', ('studio/', 'bridge/'), '#owner-badge', 'Session owner'),
    ('bridge/', ('bridge/',), '#owner-badge', 'Session owner'),
]
TOOL_ROUTES = [
    ('mixer/', ('mixer/',), '#connection-state', 'Standalone'),
    ('piano-roll/', ('piano-roll/',), '#connection-state', 'Standalone'),
    ('mixer/?media=1', ('mixer/?media=1',), '#media-import', None),
    ('audio-editor/', ('audio-editor/',), '#editor-file', None),
    ('effects/', ('effects/',), '#layout-status', None),
    ('arranger/', ('arranger/',), '#arr-import', None),
    ('export/', ('export/',), '#export-file', None),
    ('instruments/', ('instruments/',), '#instrument-file', None),
    ('recorder/', ('recorder/',), '#rec-start', None),
]


class PagesHandler(SimpleHTTPRequestHandler):
    """Static handler with the content types GitHub Pages sends (notably application/wasm)."""

    TYPES = {
        '.wasm': 'application/wasm', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
        '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8',
        '.svg': 'image/svg+xml', '.png': 'image/png', '.gz': 'application/gzip', '.txt': 'text/plain; charset=utf-8',
        '.md': 'text/markdown; charset=utf-8',
    }

    def guess_type(self, path):
        return self.TYPES.get(Path(path).suffix.lower()) or super().guess_type(path)

    def log_message(self, *args):  # keep the CI log readable
        pass


class Problems:
    """Everything that must not happen while a page runs: uncaught errors, console errors, a failed or erroring request,
    or a response from outside the project path."""

    def __init__(self, page, prefix):
        self.items = []
        self.prefix = prefix
        page.on('pageerror', lambda error: self.items.append(f'uncaught: {error}'))
        page.on('console', self.console)
        page.on('response', self.response)
        page.on('requestfailed', self.failed)

    def console(self, message):
        if message.type == 'error':
            self.items.append(f'console error: {message.text}')

    def response(self, response):
        # Chromium may probe the origin's optional favicon.
        if urlsplit(response.url).path == '/favicon.ico' and response.request.resource_type == 'other':
            return
        if not response.url.startswith(self.prefix) or response.status >= 400:
            self.items.append(f'{response.status} {response.url}')

    def failed(self, request):
        if request.resource_type not in ('script', 'stylesheet', 'fetch', 'xhr'):
            return
        try:
            if request.frame.is_detached:  # a close-up frame removed while it was still loading is not a failure
                return
        except Exception:  # noqa: BLE001 - the frame is already gone
            return
        self.items.append(f'Failed request: {request.url} ({request.failure})')


def sha256_of(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def registry_assets(registry):
    """(label, relative path, expected bytes, expected sha256) for every hash-pinned plugin asset."""
    for entry in registry['plugins']:
        yield entry['id'], entry['url'], entry['bytes'], entry['sha256']
        for file in entry.get('files', []):
            sibling = str(Path(entry['url']).parent / file['path'])
            yield f"{entry['id']}:{file['path']}", sibling, file['bytes'], file['sha256']
    sdk = registry.get('runtime', {}).get('wamSdk')
    if sdk:
        yield 'runtime.wamSdk', sdk['url'], sdk['bytes'], sdk['sha256']


def check_package_files(site):
    """The staged tree holds the root files, and every registry asset exists with its registered size and digest."""
    assert (site / 'index.html').is_file(), 'Missing packaged root'
    assert (site / '.nojekyll').is_file(), 'Missing .nojekyll'
    for notice in ('LICENSE', 'THIRD-PARTY-NOTICES.md'):  # the licence notices travel with the bundled plugins
        assert (site / notice).is_file() and (site / notice).stat().st_size > 0, f'Missing or empty packaged {notice}'
    for route in ('bridge', 'studio', 'piano-roll', 'mixer', 'audio-editor', 'effects', 'arranger', 'export', 'instruments', 'recorder'):
        assert (site / route / 'index.html').is_file(), f'Missing packaged route {route}/'
    plugins = site / 'src' / 'plugins'
    registry = json.loads((plugins / 'registry.json').read_text(encoding='utf-8'))
    count = 0
    for label, relative, size, digest in registry_assets(registry):
        assert REL_PATH.match(relative), f'{label}: unsafe registry path {relative!r}'
        path = (plugins / relative).resolve()
        assert plugins.resolve() in path.parents, f'{label}: {relative} escapes the plugin directory'
        assert path.is_file(), f'{label}: {relative} is missing from the package'
        assert path.stat().st_size == size, f'{label}: {relative} is {path.stat().st_size} bytes, registry says {size}'
        assert sha256_of(path) == digest, f'{label}: {relative} does not match its registered SHA-256'
        count += 1
    assert count >= 3, f'Registry lists only {count} assets'
    print(f'Pages package: root files and licence notices, 10 routes and {count} hash-pinned plugin assets present with registered size and SHA-256', flush=True)
    return registry, count


def check_hub_link(page, prefix):
    """Every page links home to Circuit Drift Labs with a loaded local logo."""
    hub = page.get_by_role('link', name='Circuit Drift Labs', exact=False)
    expect(hub).to_have_count(1)
    expect(hub).to_have_attribute('href', HUB_HREF)
    logo = hub.locator('img')
    expect(logo).to_be_visible()
    assert logo.evaluate('(image) => image.complete && image.naturalWidth > 0')
    assert logo.evaluate('(image) => image.src') == prefix + 'src/cdl-mark.svg'


def check_tool_route(page, selector, label):
    """The tool page's own readiness signal."""
    locator = page.locator(selector)
    if label is not None:
        expect(locator).to_have_text(label, timeout=SLOW)
    elif selector in ('#editor-file', '#media-import', '#arr-import', '#export-file', '#instrument-file'):
        expect(locator).to_be_enabled(timeout=SLOW)
    elif selector == '#rec-start':
        expect(locator).to_be_enabled(timeout=SLOW)
        expect(page.locator('#rec-state')).to_have_text(
            'Ready. Microphone permission is requested only when starting.', timeout=SLOW)
        expect(page.locator('#rec-recovery')).to_have_text('No local take saved yet.', timeout=SLOW)
        expect(page.locator('#rec-stop')).to_be_disabled()
        expect(page.locator('#rec-save')).to_be_disabled()
    elif selector == '#layout-status':
        expect(locator).not_to_have_text('Preparing the rack…', timeout=SLOW)
    else:
        expect(locator).to_be_visible()


def check_rack_page(page, prefix, route):
    """The rack home page at the project path: chassis, Studio dialog, tool close-ups, overflow."""
    page.evaluate('window.__dawRack.ready')
    expect(page.locator('.dwb-unit')).to_have_count(RACK_UNITS, timeout=SLOW)
    assert page.evaluate('window.__dawRack.state.devices.length') == RACK_UNITS
    assert page.evaluate('window.__dawRack.owner') is True and page.evaluate('window.__dawRack.writable') is True
    assert page.evaluate('window.__dawRack.session') == 'main'

    studio = page.locator('dialog#studio')
    expect(studio).to_be_hidden()
    page.locator('#studio-open').click()
    expect(studio).to_be_visible(timeout=SLOW)
    expect(page.locator('#owner-label')).to_have_text('Session owner', timeout=SLOW)
    page.locator('#studio-close').click()
    expect(studio).to_be_hidden()

    if route != 'bridge/':
        return
    # Close-ups: each tool unit opens its page as an embedded iframe under the project path. (The old Bridge page had
    # one module link per tool; the rack opens the same eight tools from the units.)
    kinds = page.evaluate('window.__dawRack.state.devices.map(device => [device.id, device.kind])')
    first_of_kind = {}
    for device_id, kind in kinds:
        first_of_kind.setdefault(kind, device_id)
    opened = []
    for kind, tool in TOOL_OF_KIND.items():
        assert kind in first_of_kind, f'Default rack has no {kind} unit'
        assert page.evaluate('([id]) => window.__dawRack.openTool(id)', [first_of_kind[kind]]) is True
        closeup = page.locator('.dwb-closeup')
        expect(closeup).to_be_visible(timeout=SLOW)
        src = page.evaluate('window.__dawRack.closeup.src')
        parts = urlsplit(src)
        assert parts.path == f'{PROJECT}{tool}/', f'{kind} close-up opened {src!r}, expected {PROJECT}{tool}/'
        assert 'embed=1' in parts.query.split('&') and 'session=main' in parts.query.split('&'), src
        expect(closeup.locator('.dwb-closeup__state')).to_be_hidden(timeout=LOAD)
        frame_element = closeup.locator('iframe')
        expect(page.frame_locator('.dwb-closeup iframe').locator('html.dwb-embed')).to_have_count(1, timeout=SLOW)
        # Let the tool finish its own startup (dynamic imports, recovery read) before the frame is removed.
        frame = frame_element.element_handle().content_frame()
        frame.wait_for_load_state('networkidle')
        closeup.get_by_role('button', name=re.compile(r'^Close')).click()
        expect(closeup).to_have_count(0)
        opened.append(tool)
    assert len(set(opened)) == 8, opened
    # The Bridge unit opens the Studio dialog, not an iframe.
    assert page.evaluate("window.__dawRack.openTool('bridge')") is True
    expect(studio).to_be_visible(timeout=SLOW)
    page.locator('#studio-close').click()
    expect(studio).to_be_hidden()
    for width in (375, 768, 1440):
        page.set_viewport_size({'width': width, 'height': 850})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), f'Rack overflows at {width}px'


def check_routes(browser, prefix, failures):
    """Open every entry path in a fresh context; collect failures per route."""
    rack_paths = {route for route, *_ in RACK_ROUTES}
    for route, finals, selector, label in RACK_ROUTES + TOOL_ROUTES:
        context = browser.new_context()
        try:
            page = context.new_page()
            problems = Problems(page, prefix)
            page.goto(prefix + route, wait_until='domcontentloaded')
            page.wait_for_url(re.compile('^' + '|'.join(re.escape(prefix + final) for final in finals) + '$'), wait_until='load')
            name = route or '/'
            mark = len(failures)

            def attempt(what, run):
                try:
                    run()
                except Exception as error:  # noqa: BLE001 - report every broken page, not just the first
                    failures.append(f'{name}: {what}: {str(error).strip().splitlines()[0][:300]}')
                    print(f'Pages project path: {name}: {what} FAILED', flush=True)
                else:
                    print(f'Pages project path: {name}: {what} ok', flush=True)

            if route in rack_paths:
                attempt('rack boot', lambda: expect(page.locator(selector)).to_have_text(label, timeout=SLOW))
                attempt('rack page', lambda: check_rack_page(page, prefix, route))
            else:
                attempt('tool boot', lambda: check_tool_route(page, selector, label))
            attempt('Circuit Drift Labs home link', lambda: check_hub_link(page, prefix))
            if problems.items:
                failures.append(f'{name}: {problems.items}')
            if len(failures) == mark:
                print(f'Pages project path: {name} passed', flush=True)
            else:
                print(f'Pages project path: {name} FAILED', flush=True)
        finally:
            context.close()


def check_plugins(browser, prefix, registry, failures):
    """Registry and hash-pinned asset URLs served under the project path, wasm MIME, real plugin loads."""
    context = browser.new_context()
    try:
        page = context.new_page()
        problems = Problems(page, prefix)
        seen = {}
        page.on('response', lambda response: seen.__setitem__(response.url, response.headers.get('content-type', '')))
        page.goto(prefix + 'bridge/?session=pages-plugins', wait_until='domcontentloaded')
        page.evaluate('window.__dawRack.ready')
        expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=SLOW)
        probed = page.evaluate("""async (prefix) => {
            const {getRegistry} = await import(prefix + 'src/plugins/registry.js');
            const registry = await getRegistry();
            const hex = async buffer => [...new Uint8Array(await crypto.subtle.digest('SHA-256', buffer))]
                .map(byte => byte.toString(16).padStart(2, '0')).join('');
            const rows = [];
            const probe = async (id, url, expected) => {
                const response = await fetch(url, {credentials: 'omit', cache: 'no-store'});
                const buffer = await response.arrayBuffer();
                let compiled = null;
                if (new URL(url).pathname.endsWith('.wasm')) {
                    try { await WebAssembly.compileStreaming(await fetch(url, {cache: 'no-store'})); compiled = true; }
                    catch (error) { compiled = String(error?.message ?? error); }
                }
                rows.push({id, url, status: response.status, type: response.headers.get('content-type') || '',
                    bytes: buffer.byteLength, sha256: await hex(buffer), compiled, expected});
            };
            for (const entry of registry.list({includeDevOnly: true})) {
                await probe(entry.id, registry.assetUrl(entry), entry);
                for (const file of entry.files ?? []) await probe(entry.id + ':' + file.path, registry.siblingUrl(entry, file.path), file);
            }
            if (registry.wamSdk) await probe('runtime.wamSdk', registry.wamSdk.assetUrl, registry.wamSdk);
            return {entries: registry.data.plugins.length, rows};
        }""", prefix)
        registry_url = prefix + 'src/plugins/registry.json'
        assert registry_url in seen, f'registry.json was not fetched from {registry_url}'
        assert 'json' in seen[registry_url], f'registry.json served as {seen[registry_url]!r}'
        assert probed['entries'] == len(registry['plugins']), (probed['entries'], len(registry['plugins']))
        wasm = 0
        for row in probed['rows']:
            where = row['id']
            assert row['url'].startswith(prefix + 'src/plugins/'), f'{where}: resolved outside the plugin directory: {row["url"]}'
            assert row['status'] == 200, f'{where}: HTTP {row["status"]} for {row["url"]}'
            assert row['bytes'] == row['expected']['bytes'], f'{where}: served {row["bytes"]} bytes, registry says {row["expected"]["bytes"]}'
            assert row['sha256'] == row['expected']['sha256'], f'{where}: served bytes do not match the registered SHA-256'
            if row['url'].endswith('.wasm'):
                wasm += 1
                assert row['type'].split(';')[0].strip().lower() == 'application/wasm', f'{where}: .wasm served as {row["type"]!r}'
                assert row['compiled'] is True, f'{where}: WebAssembly.compileStreaming failed: {row["compiled"]}'
        assert wasm >= 1, 'No .wasm asset was probed'
        print(f'Pages plugin assets: registry.json from the project path, {len(probed["rows"])} hash-pinned URLs resolve '
              f'with registered bytes and SHA-256, {wasm} .wasm responses are application/wasm and compile: passed', flush=True)

        # Real loads through the rack's plugin host (hash check, compile, worklet) from the project path. The first user
        # gesture creates the AudioContext; the plugin host needs the runtime that follows it.
        page.locator('.dwb-bar__brand').click()
        page.wait_for_function("window.__dawRack.audio.phase === 'ready'", timeout=SLOW)
        for unit, plugin_id, fmt in PLUGIN_LOADS:
            loaded = page.evaluate('([unit, id]) => window.__dawRack.actions.run(unit, "plugin-load", {pluginId: id})', [unit, plugin_id])
            assert loaded is True, f'{plugin_id}: the plugin host refused the load'
            page.wait_for_function('(unit) => window.__dawRack.live?.status?.[unit]?.state === "ready"', arg=unit, timeout=LOAD)
            status = page.evaluate('([unit]) => window.__dawRack.live.status[unit]', [unit])
            assert status['format'] == fmt and status['params'], f'{plugin_id}: unexpected status {status}'
            print(f'Pages plugin load: {plugin_id} ({fmt}) running in unit {unit} with {len(status["params"])} parameters: passed', flush=True)
        if problems.items:
            failures.append(f'plugins: {problems.items}')
    except Exception as error:  # noqa: BLE001
        failures.append(f'plugins: {str(error).strip().splitlines()[0][:400]}')
    finally:
        context.close()


def check_package(parent):
    site = parent / 'd-w-b'
    registry, _ = check_package_files(site)
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(PagesHandler, directory=str(parent)))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    origin = f'http://127.0.0.1:{server.server_port}'
    prefix = origin + PROJECT
    failures = []
    try:
        with sync_playwright() as playwright:
            browser = launch_browser(playwright, 'chromium')
            try:
                check_routes(browser, prefix, failures)
                check_plugins(browser, prefix, registry, failures)
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
    if failures:
        raise AssertionError('Pages package smoke failed:\n  ' + '\n  '.join(failures))
    print('Pages package smoke: all routes, the rack, plugin assets and plugin loads passed', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('parent', type=Path, help='Parent directory of staged d-w-b site')
    check_package(parser.parse_args().parent.resolve())
