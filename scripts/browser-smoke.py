"""Run genuine browser smoke and IndexedDB checks on an isolated local server.

Requires Playwright (see .github/workflows/qualification.yml) and its browser.
Does not bypass managed browser policies or claim physical audio acceptance.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import re
import subprocess
import threading
import struct
import wave

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]


def serve():
    child = subprocess.Popen(
        ['node', 'scripts/serve.mjs'], cwd=ROOT,
        env={**os.environ, 'PORT': '0'}, stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, text=True,
    )
    lines = queue.Queue()

    def read_output():
        for line in child.stdout:
            lines.put(line.rstrip())
        lines.put(None)

    threading.Thread(target=read_output, daemon=True).start()
    return child, lines



def check_attachment(browser, origin):
    """Native Web Locks, BroadcastChannel and IndexedDB in two actual pages."""
    context = browser.new_context()
    try:
        bridge = context.new_page()
        mixer = context.new_page()
        bridge.goto(origin + '/bridge/?session=qualification', wait_until='domcontentloaded')
        expect(bridge.locator('#owner-label')).to_have_text('Session owner', timeout=15000)
        bridge_name = bridge.locator('#project-name').input_value()
        mixer.goto(origin + '/mixer/?session=qualification', wait_until='domcontentloaded')
        expect(mixer.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
        expect(mixer.locator('#project-name')).not_to_have_value('')
        mixer.locator('#project-name').fill('Standalone checkpoint fixture')
        mixer.locator('#project-name').press('Tab')
        expect(mixer.locator('#revision')).to_have_text('1')
        mixer.locator('#connect').click()
        expect(mixer.locator('#connection-state')).to_have_text('Bridge connected', timeout=15000)
        expect(mixer.locator('#project-name')).to_have_value(bridge_name)
        mixer.locator('#project-name').fill('Connected fixture')
        mixer.locator('#project-name').press('Tab')
        expect(bridge.locator('#project-name')).to_have_value('Connected fixture')
        bridge.close()
        expect(mixer.locator('#connection-state')).to_have_text('Bridge disconnected', timeout=25000)
        expect(mixer.locator('#project-name')).to_have_value('Connected fixture')
        mixer.locator('#detach').click()
        expect(mixer.locator('#connection-state')).to_have_text('Standalone')
        expect(mixer.locator('#project-name')).to_have_value('Connected fixture')
        expect(mixer.locator('#play')).to_have_attribute('aria-pressed', 'false')
        mixer.close()
        reopened = context.new_page()
        reopened.goto(origin + '/mixer/?session=qualification', wait_until='domcontentloaded')
        expect(reopened.locator('#project-name')).to_have_value('Standalone checkpoint fixture', timeout=15000)
        print('Two-page Bridge attachment, connected edit, disconnect and local recovery: passed', flush=True)
    finally:
        context.close()


def check_piano_export(browser, origin):
    """Compose via the visible note grid, save/reopen, inspect rendered PCM."""
    context = browser.new_context(accept_downloads=True)
    try:
        page = context.new_page()
        page.goto(origin + '/piano-roll/', wait_until='domcontentloaded')
        expect(page.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
        expect(page.locator('#project-name')).not_to_have_value('')
        project = page.evaluate("""async () => {
            const {createProject} = await import('/src/core/project.js');
            return {...createProject(), name: 'Piano export fixture', notes: [], drums: []};
        }""")
        page.locator('#project-file').set_input_files({
            'name': 'empty.daewaeb.json', 'mimeType': 'application/json',
            'buffer': json.dumps(project).encode(),
        })
        expect(page.locator('#feedback')).to_contain_text('Project loaded.', timeout=15000)
        expect(page.locator('#note-count')).to_have_text('0 notes')
        cell = page.locator('.note-cell[data-pitch="60"][data-step="0"]')
        cell.click()
        expect(cell).to_have_attribute('aria-selected', 'true')
        expect(page.locator('#note-count')).to_have_text('1 notes')
        with page.expect_download() as download_info:
            page.locator('#save-project').click()
        saved = json.loads(Path(download_info.value.path()).read_text(encoding='utf-8'))
        assert len(saved['notes']) == 1 and saved['notes'][0]['pitch'] == 60 and saved['notes'][0]['beat'] == 0
        page.locator('#clear-notes').click()
        expect(page.locator('#note-count')).to_have_text('0 notes')
        page.locator('#project-file').set_input_files({
            'name': 'saved.daewaeb.json', 'mimeType': 'application/json',
            'buffer': json.dumps(saved).encode(),
        })
        expect(page.locator('#note-count')).to_have_text('1 notes')
        expect(cell).to_have_attribute('aria-selected', 'true')
        expect(page.locator('#feedback')).to_contain_text('Project loaded.', timeout=15000)
        with page.expect_download(timeout=30000) as export_info:
            page.locator('#export-wav').click()
        with wave.open(str(export_info.value.path()), 'rb') as audio:
            assert audio.getnchannels() == 2 and audio.getsampwidth() == 2 and audio.getframerate() == 44100
            assert audio.getnframes() >= 44100 * 4
            pcm = audio.readframes(audio.getnframes())
            assert any(abs(value[0]) > 100 for value in struct.iter_unpack('<h', pcm)), 'Rendered note is silent'
        print('Piano Roll composition, portable project roundtrip and non-silent stereo PCM export: passed', flush=True)
    finally:
        context.close()


def check_piano_live_history(browser, origin):
    """Native keyboard editing, history, live audio telemetry and autosave recovery."""
    context = browser.new_context()
    try:
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(origin + '/piano-roll/', wait_until='domcontentloaded')
        expect(page.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
        expect(page.locator('#project-name')).not_to_have_value('')
        project = page.evaluate("""async () => {
            const {createProject} = await import('/src/core/project.js');
            const p = createProject();
            return {...p, name: 'Keyboard recovery fixture', notes: [], drums: [],
                settings: {...p.settings, autosave: true, autosaveMs: 500}};
        }""")
        page.locator('#project-file').set_input_files({
            'name': 'keyboard.daewaeb.json', 'mimeType': 'application/json',
            'buffer': json.dumps(project).encode(),
        })
        expect(page.locator('#feedback')).to_contain_text('Project loaded.')
        expect(page.locator('#note-count')).to_have_text('0 notes')
        first = page.locator('.note-cell[data-pitch="60"][data-step="0"]')
        second = page.locator('.note-cell[data-pitch="61"][data-step="1"]')
        first.focus()
        first.press('Space')
        expect(first).to_have_attribute('aria-selected', 'true')
        first.press('ArrowRight')
        page.keyboard.press('ArrowUp')
        expect(second).to_be_focused()
        expect(second).to_have_attribute('tabindex', '0')
        expect(first).to_have_attribute('tabindex', '-1')
        second.press('Enter')
        expect(second).to_have_attribute('aria-selected', 'true')
        expect(page.locator('#note-count')).to_have_text('2 notes')
        page.locator('#piano-undo').click()
        expect(second).to_have_attribute('aria-selected', 'false')
        expect(page.locator('#note-count')).to_have_text('1 notes')
        page.locator('#piano-redo').click()
        expect(second).to_have_attribute('aria-selected', 'true')
        expect(page.locator('#note-count')).to_have_text('2 notes')
        expect(page.locator('#piano-redo')).to_be_disabled()
        expect(page.locator('#piano-save-state')).to_have_text(re.compile(r'^Saved '), timeout=15000)
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#feedback')).to_contain_text('Recovered the last saved snapshot.')
        expect(first).to_have_attribute('aria-selected', 'true')
        expect(second).to_have_attribute('aria-selected', 'true')
        expect(page.locator('#piano-undo')).to_be_disabled()
        expect(page.locator('#piano-redo')).to_be_disabled()
        expect(page.locator('#play')).to_have_attribute('aria-pressed', 'false')
        page.locator('#audition').click()
        expect(page.locator('#engine-state')).to_have_text('running')
        page.wait_for_function("Number(document.querySelector('#active-voices').textContent) > 0")
        expect(page.locator('#sample-rate')).to_have_text(re.compile(r'kHz
    """Import two actual synthetic WAV files, mix, preview, save/reopen, export."""
    import io
    def fixture(sample):
        out = io.BytesIO()
        with wave.open(out, 'wb') as audio:
            audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(8000)
            audio.writeframes(struct.pack('<h', sample) * 16000)
        return out.getvalue()
    a, b = fixture(16384), fixture(8192)
    context = browser.new_context(accept_downloads=True)
    portable = None
    try:
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(origin + '/mixer/', wait_until='domcontentloaded')
        expect(page.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
        page.get_by_role('link', name='Imported audio mixer').click()
        expect(page.locator('h1')).to_have_text('Imported audio mixer')
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery ready.')
        page.locator('#media-import').set_input_files([
            {'name': 'Left.wav', 'mimeType': 'audio/wav', 'buffer': a},
            {'name': 'Right.wav', 'mimeType': 'audio/wav', 'buffer': b},
        ])
        tracks = page.locator('.media-strip')
        expect(tracks).to_have_count(2)
        tracks.nth(0).get_by_role('slider', name='Pan', exact=False).press('Home')
        tracks.nth(1).get_by_role('slider', name='Pan', exact=False).press('End')
        page.locator('#media-import').set_input_files({'name': 'bad.wav', 'mimeType': 'audio/wav', 'buffer': bytes(44)})
        expect(page.locator('#media-feedback')).to_contain_text('Existing mix retained.')
        expect(tracks).to_have_count(2)
        page.locator('#media-play').click()
        expect(page.locator('#media-play-state')).to_have_text('Playing preview')
        page.locator('#media-stop').click()
        expect(page.locator('#media-play-state')).to_have_text('Stopped')
        with page.expect_download() as saved_info:
            page.locator('#media-save').click()
        saved = Path(saved_info.value.path()).read_bytes()
        assert saved[:8] == b'DWMIX001'
        length = struct.unpack_from('<I', saved, 8)[0]
        manifest = json.loads(saved[12:12+length])
        assert [t['pan'] for t in manifest['tracks']] == [-1, 1]
        assert saved[12+length:] == a+b
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery saved.')
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery restored.')
        expect(tracks).to_have_count(2)
        # Reopen the portable package in a fresh recovery scope (new browser context).
        portable = browser.new_context(accept_downloads=True)
        page = portable.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(origin + '/mixer/?media=1', wait_until='domcontentloaded')
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery ready.')
        tracks = page.locator('.media-strip')
        expect(tracks).to_have_count(0)
        page.locator('#media-open').set_input_files({'name': 'fixture.daewaeb-mix', 'mimeType': 'application/octet-stream', 'buffer': saved})
        expect(tracks).to_have_count(2)
        expect(page.locator('#media-feedback')).to_contain_text('Original media and controls restored.')
        with page.expect_download() as rendered:
            page.locator('#media-export').click()
        with wave.open(str(rendered.value.path()), 'rb') as audio:
            assert (audio.getnchannels(), audio.getsampwidth(), audio.getframerate(), audio.getnframes()) == (2, 2, 8000, 16000)
            left, right = struct.unpack('<hh', audio.readframes(1))
            assert abs(left - 16383) <= 1 and abs(right - 8191) <= 1, (left, right)
        assert not errors, errors
        print('Imported mixer: two WAVs, pan, malformed import preservation, preview start/stop, automatic recovery, exact media roundtrip and stereo export: passed', flush=True)
    finally:
        if portable:
            portable.close()
        context.close()


def check_media_preview_timeout(browser, origin):
    """Injected stalled resume must report an error and permit cancellation."""
    import io
    out = io.BytesIO()
    with wave.open(out, 'wb') as audio:
        audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(8000)
        audio.writeframes(struct.pack('<h', 8192) * 16000)
    context = browser.new_context()
    try:
        context.add_init_script("""(() => {
            const Native = globalThis.AudioContext || globalThis.webkitAudioContext;
            class StalledAudioContext extends Native {
                get state() { return 'suspended'; }
                resume() { return new Promise(() => {}); }
            }
            globalThis.AudioContext = StalledAudioContext;
        })();""")
        page = context.new_page()
        page.goto(origin + '/mixer/?media=1', wait_until='domcontentloaded')
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery ready.')
        page.locator('#media-import').set_input_files({
            'name': 'timeout.wav', 'mimeType': 'audio/wav', 'buffer': out.getvalue(),
        })
        expect(page.locator('.media-strip')).to_have_count(1)
        page.locator('#media-play').click()
        expect(page.locator('#media-play-state')).to_have_text('Starting preview')
        expect(page.locator('#media-feedback')).to_contain_text('Audio preview could not start', timeout=10000)
        expect(page.locator('#media-play-state')).to_have_text('Stopped')
        page.locator('#media-play').click()
        expect(page.locator('#media-play-state')).to_have_text('Starting preview')
        page.locator('#media-stop').click()
        expect(page.locator('#media-play-state')).to_have_text('Stopped')
        page.wait_for_timeout(3300)
        expect(page.locator('#media-play-state')).to_have_text('Stopped')
        expect(page.locator('.media-strip')).to_have_count(1)
        print('Imported preview stalled-device timeout and cancellation (injected): passed', flush=True)
    finally:
        context.close()


def check_media_recovery(browser, origin):
    """Real IndexedDB, stale tab rejection, corrupted latest fallback and empty-state persistence."""
    import io
    out = io.BytesIO()
    with wave.open(out, 'wb') as audio:
        audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(8000)
        audio.writeframes(struct.pack('<h', 4096) * 80)
    fixture = out.getvalue()
    context = browser.new_context(accept_downloads=True)
    try:
        first, stale = context.new_page(), context.new_page()
        for page in (first, stale):
            page.goto(origin + '/mixer/?media=1', wait_until='domcontentloaded')
            expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery ready.')
        first.locator('#media-import').set_input_files({'name': 'First.wav', 'mimeType': 'audio/wav', 'buffer': fixture})
        expect(first.locator('#media-recovery-state')).to_have_text('Local media recovery saved.')
        stale.locator('#media-import').set_input_files({'name': 'Stale.wav', 'mimeType': 'audio/wav', 'buffer': fixture})
        expect(stale.locator('#media-recovery-state')).to_contain_text('Another page changed')
        expect(stale.locator('.media-strip h3')).to_have_text('Stale.wav')
        with stale.expect_download() as backup:
            stale.locator('#media-save').click()
        assert Path(backup.value.path()).read_bytes().endswith(fixture)
        first.locator('.media-strip').get_by_role('slider', name='Pan', exact=False).press('End')
        expect(first.locator('#media-recovery-state')).to_have_text('Local media recovery saved.')
        first.evaluate("""async () => {
            const {MediaRecoveryStore, MEDIA_RECOVERY_STORE} = await import('/src/core/media-recovery.js');
            const store = new MediaRecoveryStore();
            const db = await store.database();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(MEDIA_RECOVERY_STORE, 'readwrite');
                tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
                const table = tx.objectStore(MEDIA_RECOVERY_STORE);
                const get = table.get('standalone');
                get.onsuccess = () => {
                    const record = get.result;
                    record.latest.bytes = new ArrayBuffer(1);
                    table.put(record, 'standalone');
                };
            });
            await store.close();
        }""")
        reopened = context.new_page()
        reopened.goto(origin + '/mixer/?media=1', wait_until='domcontentloaded')
        expect(reopened.locator('#media-recovery-state')).to_contain_text('Recovered previous')
        expect(reopened.locator('.media-strip h3')).to_have_text('First.wav')
        expect(reopened.locator('.media-strip').get_by_role('slider', name='Pan', exact=False)).to_have_value('0')
        reopened.get_by_role('button', name='Remove First.wav').click()
        expect(reopened.locator('#media-recovery-state')).to_have_text('Local media recovery saved.')
        reopened.reload(wait_until='domcontentloaded')
        expect(reopened.locator('#media-recovery-state')).to_have_text('Local media recovery restored.')
        expect(reopened.locator('.media-strip')).to_have_count(0)
        quota = reopened.evaluate("""async () => {
            const {MediaRecoveryStore} = await import('/src/core/media-recovery.js');
            const store = new MediaRecoveryStore();
            const before = await store.read();
            const original = IDBObjectStore.prototype.put;
            let code;
            try {
                IDBObjectStore.prototype.put = function() { throw new DOMException('Injected quota', 'QuotaExceededError'); };
                await store.save({...before.mix, name: 'Uncommitted'}, before.token);
            } catch (error) { code = error.code; }
            finally { IDBObjectStore.prototype.put = original; }
            const after = await store.read();
            await store.close();
            return {code, unchanged: before.token === after.token && before.mix.name === after.mix.name};
        }""")
        assert quota == {'code': 'quota-exceeded', 'unchanged': True}, quota
        print('Native media recovery: stale-tab CAS, original backup, previous fallback, empty snapshot and injected quota abort: passed', flush=True)
    finally:
        context.close()
    denied = browser.new_context(accept_downloads=True)
    try:
        denied.add_init_script("""Object.defineProperty(globalThis, 'indexedDB', {
            configurable: true, get() { throw new DOMException('Test storage denial', 'SecurityError'); }
        });""")
        page = denied.new_page()
        page.goto(origin + '/mixer/?media=1', wait_until='domcontentloaded')
        expect(page.locator('#media-recovery-state')).to_contain_text('Local media recovery unavailable')
        page.locator('#media-import').set_input_files({'name': 'Denied.wav', 'mimeType': 'audio/wav', 'buffer': fixture})
        expect(page.locator('.media-strip h3')).to_have_text('Denied.wav')
        with page.expect_download() as backup:
            page.locator('#media-save').click()
        assert Path(backup.value.path()).read_bytes().endswith(fixture)
        print('Media import and portable backup under injected storage denial: passed', flush=True)
    finally:
        denied.close()


def check_media_keyboard_layout(browser, origin):
    """Viewport and keyboard acceptance; not a physical touch-device test."""
    import io
    out = io.BytesIO()
    with wave.open(out, 'wb') as audio:
        audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(8000)
        audio.writeframes(struct.pack('<h', 4096) * 80)
    context = browser.new_context(viewport={'width': 320, 'height': 700}, reduced_motion='reduce')
    try:
        page = context.new_page()
        page.goto(origin + '/mixer/?media=1', wait_until='domcontentloaded')
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery ready.')
        page.locator('#media-import').set_input_files([
            {'name': 'First-long-audio-filename-for-layout.wav', 'mimeType': 'audio/wav', 'buffer': out.getvalue()},
            {'name': 'Second.wav', 'mimeType': 'audio/wav', 'buffer': out.getvalue()},
        ])
        first = page.get_by_role('group', name='Track 1: First-long-audio-filename-for-layout.wav')
        second = page.get_by_role('group', name='Track 2: Second.wav')
        expect(first).to_be_visible()
        expect(second).to_be_visible()
        for width in (320, 390, 768, 1280):
            page.set_viewport_size({'width': width, 'height': 800})
            assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), width
            assert page.locator('#media-play').bounding_box()['height'] >= 44, width
        page.set_viewport_size({'width': 390, 'height': 800})
        gain = first.get_by_role('slider', name='Gain', exact=True)
        gain.focus()
        gain.press('Home')
        expect(gain).to_have_value('0')
        expect(gain).to_be_focused()
        mute = first.get_by_role('checkbox', name='Mute')
        mute.focus()
        mute.press('Space')
        expect(mute).to_be_checked()
        remove = first.get_by_role('button', name='Remove First-long-audio-filename-for-layout.wav')
        remove.focus()
        remove.press('Enter')
        remaining = page.get_by_role('button', name='Remove Second.wav')
        expect(remaining).to_be_focused()
        remaining.press('Enter')
        expect(page.locator('#media-import')).to_be_focused()
        expect(page.locator('.media-strip')).to_have_count(0)
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery saved.')
        print('Imported mixer: 320/390/768/1280 px layout, keyboard gain/mute, removal focus and empty recovery: passed', flush=True)
    finally:
        context.close()


def run(browser_name):
    child, lines = serve()
    try:
        line = lines.get(timeout=15)
        match = re.fullmatch(r'dæwæb ready: http://localhost:(\d+)/bridge/', line or '')
        if not match:
            raise RuntimeError(f'Server did not announce its listening port: {line!r}')
        origin = f'http://127.0.0.1:{match.group(1)}'
        with sync_playwright() as playwright:
            browser = getattr(playwright, browser_name).launch()
            context = browser.new_context()
            try:
                errors = []
                page = context.new_page()
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.goto(origin + '/bridge/', wait_until='domcontentloaded')
                expect(page.locator('#owner-label')).to_have_text('Session owner', timeout=15000)
                expect(page.locator('#module-piano-roll')).to_be_visible()
                print('Bridge owner and rack: passed', flush=True)
                for route, selector in [('mixer', '#mixer-workspace'), ('piano-roll', '#piano-grid')]:
                    page.goto(origin + '/' + route + '/', wait_until='domcontentloaded')
                    expect(page.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
                    expect(page.locator(selector)).to_be_visible()
                    print(f'{route} standalone smoke: passed', flush=True)
                page.goto(origin + '/effects/', wait_until='domcontentloaded')
                expect(page.locator('#device-rack .rack-device').first).to_be_visible()
                page.locator('#connections-view').click()
                expect(page.locator('#connection-panel')).to_be_visible()
                print('Effects layout and connections: passed', flush=True)
                page.goto(origin + '/tests/persistence-runner.html', wait_until='domcontentloaded')
                expect(page.locator('html')).to_have_attribute('data-test-status', 'passed', timeout=30000)
                expect(page.locator('#results li[data-result="pass"]')).to_have_count(9)
                if errors:
                    raise AssertionError('Unexpected uncaught page errors: ' + '; '.join(errors))
                print(f'{browser_name} {browser.version}: 9 native IndexedDB checks passed', flush=True)
                check_attachment(browser, origin)
                check_piano_export(browser, origin)
                check_piano_live_history(browser, origin)
                check_media_mixer(browser, origin)
                check_media_preview_timeout(browser, origin)
                check_media_recovery(browser, origin)
                check_media_keyboard_layout(browser, origin)
                # Separate deliberate failure injection from genuine native IDB tests.
                denied = browser.new_context()
                try:
                    denied.add_init_script("""Object.defineProperty(globalThis, 'indexedDB', {
                        configurable: true, get() { throw new DOMException('Test storage denial', 'SecurityError'); }
                    });""")
                    denied_page = denied.new_page()
                    denied_page.goto(origin + '/piano-roll/', wait_until='domcontentloaded')
                    expect(denied_page.locator('#feedback')).to_contain_text('recovery unavailable', timeout=15000)
                    project = denied_page.evaluate("""async () => {
                        const {createProject} = await import('/src/core/project.js');
                        return {...createProject(), name: 'Portable recovery fixture'};
                    }""")
                    denied_page.locator('#project-file').set_input_files({
                        'name': 'recovery.daewaeb.json', 'mimeType': 'application/json',
                        'buffer': json.dumps(project).encode(),
                    })
                    expect(denied_page.locator('#project-name')).to_have_value('Portable recovery fixture')
                    expect(denied_page.locator('#feedback')).to_contain_text('Browser recovery unavailable')
                    print('Portable backup opening under injected storage denial: passed', flush=True)
                finally:
                    denied.close()
            finally:
                context.close()
                browser.close()
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        child.stdout.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'])
    run(parser.parse_args().browser)
))
        page.locator('#stop').click()
        expect(page.locator('#active-voices')).to_have_text('0')
        page.locator('#play').click()
        expect(page.locator('#engine-state')).to_have_text('Playing')
        expect(page.locator('#play')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('.note-cell.playhead')).to_have_count(25)
        expect(page.locator('#position')).not_to_have_text('001.1.00')
        page.locator('#pause').click()
        expect(page.locator('#play')).to_have_attribute('aria-pressed', 'false')
        expect(page.locator('.note-cell.playhead')).to_have_count(0)
        page.locator('#stop').click()
        expect(page.locator('#position')).to_have_text('001.1.00')
        expect(page.locator('#active-voices')).to_have_text('0')
        assert not errors, errors
        print('Piano Roll: keyboard composition, undo/redo, native recovery, audition, live transport and stop: passed', flush=True)
    finally:
        context.close()


def check_media_mixer(browser, origin):
    """Import two actual synthetic WAV files, mix, preview, save/reopen, export."""
    import io
    def fixture(sample):
        out = io.BytesIO()
        with wave.open(out, 'wb') as audio:
            audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(8000)
            audio.writeframes(struct.pack('<h', sample) * 16000)
        return out.getvalue()
    a, b = fixture(16384), fixture(8192)
    context = browser.new_context(accept_downloads=True)
    portable = None
    try:
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(origin + '/mixer/', wait_until='domcontentloaded')
        expect(page.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
        page.get_by_role('link', name='Imported audio mixer').click()
        expect(page.locator('h1')).to_have_text('Imported audio mixer')
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery ready.')
        page.locator('#media-import').set_input_files([
            {'name': 'Left.wav', 'mimeType': 'audio/wav', 'buffer': a},
            {'name': 'Right.wav', 'mimeType': 'audio/wav', 'buffer': b},
        ])
        tracks = page.locator('.media-strip')
        expect(tracks).to_have_count(2)
        tracks.nth(0).get_by_role('slider', name='Pan', exact=False).press('Home')
        tracks.nth(1).get_by_role('slider', name='Pan', exact=False).press('End')
        page.locator('#media-import').set_input_files({'name': 'bad.wav', 'mimeType': 'audio/wav', 'buffer': bytes(44)})
        expect(page.locator('#media-feedback')).to_contain_text('Existing mix retained.')
        expect(tracks).to_have_count(2)
        page.locator('#media-play').click()
        expect(page.locator('#media-play-state')).to_have_text('Playing preview')
        page.locator('#media-stop').click()
        expect(page.locator('#media-play-state')).to_have_text('Stopped')
        with page.expect_download() as saved_info:
            page.locator('#media-save').click()
        saved = Path(saved_info.value.path()).read_bytes()
        assert saved[:8] == b'DWMIX001'
        length = struct.unpack_from('<I', saved, 8)[0]
        manifest = json.loads(saved[12:12+length])
        assert [t['pan'] for t in manifest['tracks']] == [-1, 1]
        assert saved[12+length:] == a+b
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery saved.')
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery restored.')
        expect(tracks).to_have_count(2)
        # Reopen the portable package in a fresh recovery scope (new browser context).
        portable = browser.new_context(accept_downloads=True)
        page = portable.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(origin + '/mixer/?media=1', wait_until='domcontentloaded')
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery ready.')
        tracks = page.locator('.media-strip')
        expect(tracks).to_have_count(0)
        page.locator('#media-open').set_input_files({'name': 'fixture.daewaeb-mix', 'mimeType': 'application/octet-stream', 'buffer': saved})
        expect(tracks).to_have_count(2)
        expect(page.locator('#media-feedback')).to_contain_text('Original media and controls restored.')
        with page.expect_download() as rendered:
            page.locator('#media-export').click()
        with wave.open(str(rendered.value.path()), 'rb') as audio:
            assert (audio.getnchannels(), audio.getsampwidth(), audio.getframerate(), audio.getnframes()) == (2, 2, 8000, 16000)
            left, right = struct.unpack('<hh', audio.readframes(1))
            assert abs(left - 16383) <= 1 and abs(right - 8191) <= 1, (left, right)
        assert not errors, errors
        print('Imported mixer: two WAVs, pan, malformed import preservation, preview start/stop, automatic recovery, exact media roundtrip and stereo export: passed', flush=True)
    finally:
        if portable:
            portable.close()
        context.close()


def check_media_preview_timeout(browser, origin):
    """Injected stalled resume must report an error and permit cancellation."""
    import io
    out = io.BytesIO()
    with wave.open(out, 'wb') as audio:
        audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(8000)
        audio.writeframes(struct.pack('<h', 8192) * 16000)
    context = browser.new_context()
    try:
        context.add_init_script("""(() => {
            const Native = globalThis.AudioContext || globalThis.webkitAudioContext;
            class StalledAudioContext extends Native {
                get state() { return 'suspended'; }
                resume() { return new Promise(() => {}); }
            }
            globalThis.AudioContext = StalledAudioContext;
        })();""")
        page = context.new_page()
        page.goto(origin + '/mixer/?media=1', wait_until='domcontentloaded')
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery ready.')
        page.locator('#media-import').set_input_files({
            'name': 'timeout.wav', 'mimeType': 'audio/wav', 'buffer': out.getvalue(),
        })
        expect(page.locator('.media-strip')).to_have_count(1)
        page.locator('#media-play').click()
        expect(page.locator('#media-play-state')).to_have_text('Starting preview')
        expect(page.locator('#media-feedback')).to_contain_text('Audio preview could not start', timeout=10000)
        expect(page.locator('#media-play-state')).to_have_text('Stopped')
        page.locator('#media-play').click()
        expect(page.locator('#media-play-state')).to_have_text('Starting preview')
        page.locator('#media-stop').click()
        expect(page.locator('#media-play-state')).to_have_text('Stopped')
        page.wait_for_timeout(3300)
        expect(page.locator('#media-play-state')).to_have_text('Stopped')
        expect(page.locator('.media-strip')).to_have_count(1)
        print('Imported preview stalled-device timeout and cancellation (injected): passed', flush=True)
    finally:
        context.close()


def check_media_recovery(browser, origin):
    """Real IndexedDB, stale tab rejection, corrupted latest fallback and empty-state persistence."""
    import io
    out = io.BytesIO()
    with wave.open(out, 'wb') as audio:
        audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(8000)
        audio.writeframes(struct.pack('<h', 4096) * 80)
    fixture = out.getvalue()
    context = browser.new_context(accept_downloads=True)
    try:
        first, stale = context.new_page(), context.new_page()
        for page in (first, stale):
            page.goto(origin + '/mixer/?media=1', wait_until='domcontentloaded')
            expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery ready.')
        first.locator('#media-import').set_input_files({'name': 'First.wav', 'mimeType': 'audio/wav', 'buffer': fixture})
        expect(first.locator('#media-recovery-state')).to_have_text('Local media recovery saved.')
        stale.locator('#media-import').set_input_files({'name': 'Stale.wav', 'mimeType': 'audio/wav', 'buffer': fixture})
        expect(stale.locator('#media-recovery-state')).to_contain_text('Another page changed')
        expect(stale.locator('.media-strip h3')).to_have_text('Stale.wav')
        with stale.expect_download() as backup:
            stale.locator('#media-save').click()
        assert Path(backup.value.path()).read_bytes().endswith(fixture)
        first.locator('.media-strip').get_by_role('slider', name='Pan', exact=False).press('End')
        expect(first.locator('#media-recovery-state')).to_have_text('Local media recovery saved.')
        first.evaluate("""async () => {
            const {MediaRecoveryStore, MEDIA_RECOVERY_STORE} = await import('/src/core/media-recovery.js');
            const store = new MediaRecoveryStore();
            const db = await store.database();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(MEDIA_RECOVERY_STORE, 'readwrite');
                tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
                const table = tx.objectStore(MEDIA_RECOVERY_STORE);
                const get = table.get('standalone');
                get.onsuccess = () => {
                    const record = get.result;
                    record.latest.bytes = new ArrayBuffer(1);
                    table.put(record, 'standalone');
                };
            });
            await store.close();
        }""")
        reopened = context.new_page()
        reopened.goto(origin + '/mixer/?media=1', wait_until='domcontentloaded')
        expect(reopened.locator('#media-recovery-state')).to_contain_text('Recovered previous')
        expect(reopened.locator('.media-strip h3')).to_have_text('First.wav')
        expect(reopened.locator('.media-strip').get_by_role('slider', name='Pan', exact=False)).to_have_value('0')
        reopened.get_by_role('button', name='Remove First.wav').click()
        expect(reopened.locator('#media-recovery-state')).to_have_text('Local media recovery saved.')
        reopened.reload(wait_until='domcontentloaded')
        expect(reopened.locator('#media-recovery-state')).to_have_text('Local media recovery restored.')
        expect(reopened.locator('.media-strip')).to_have_count(0)
        quota = reopened.evaluate("""async () => {
            const {MediaRecoveryStore} = await import('/src/core/media-recovery.js');
            const store = new MediaRecoveryStore();
            const before = await store.read();
            const original = IDBObjectStore.prototype.put;
            let code;
            try {
                IDBObjectStore.prototype.put = function() { throw new DOMException('Injected quota', 'QuotaExceededError'); };
                await store.save({...before.mix, name: 'Uncommitted'}, before.token);
            } catch (error) { code = error.code; }
            finally { IDBObjectStore.prototype.put = original; }
            const after = await store.read();
            await store.close();
            return {code, unchanged: before.token === after.token && before.mix.name === after.mix.name};
        }""")
        assert quota == {'code': 'quota-exceeded', 'unchanged': True}, quota
        print('Native media recovery: stale-tab CAS, original backup, previous fallback, empty snapshot and injected quota abort: passed', flush=True)
    finally:
        context.close()
    denied = browser.new_context(accept_downloads=True)
    try:
        denied.add_init_script("""Object.defineProperty(globalThis, 'indexedDB', {
            configurable: true, get() { throw new DOMException('Test storage denial', 'SecurityError'); }
        });""")
        page = denied.new_page()
        page.goto(origin + '/mixer/?media=1', wait_until='domcontentloaded')
        expect(page.locator('#media-recovery-state')).to_contain_text('Local media recovery unavailable')
        page.locator('#media-import').set_input_files({'name': 'Denied.wav', 'mimeType': 'audio/wav', 'buffer': fixture})
        expect(page.locator('.media-strip h3')).to_have_text('Denied.wav')
        with page.expect_download() as backup:
            page.locator('#media-save').click()
        assert Path(backup.value.path()).read_bytes().endswith(fixture)
        print('Media import and portable backup under injected storage denial: passed', flush=True)
    finally:
        denied.close()


def check_media_keyboard_layout(browser, origin):
    """Viewport and keyboard acceptance; not a physical touch-device test."""
    import io
    out = io.BytesIO()
    with wave.open(out, 'wb') as audio:
        audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(8000)
        audio.writeframes(struct.pack('<h', 4096) * 80)
    context = browser.new_context(viewport={'width': 320, 'height': 700}, reduced_motion='reduce')
    try:
        page = context.new_page()
        page.goto(origin + '/mixer/?media=1', wait_until='domcontentloaded')
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery ready.')
        page.locator('#media-import').set_input_files([
            {'name': 'First-long-audio-filename-for-layout.wav', 'mimeType': 'audio/wav', 'buffer': out.getvalue()},
            {'name': 'Second.wav', 'mimeType': 'audio/wav', 'buffer': out.getvalue()},
        ])
        first = page.get_by_role('group', name='Track 1: First-long-audio-filename-for-layout.wav')
        second = page.get_by_role('group', name='Track 2: Second.wav')
        expect(first).to_be_visible()
        expect(second).to_be_visible()
        for width in (320, 390, 768, 1280):
            page.set_viewport_size({'width': width, 'height': 800})
            assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), width
            assert page.locator('#media-play').bounding_box()['height'] >= 44, width
        page.set_viewport_size({'width': 390, 'height': 800})
        gain = first.get_by_role('slider', name='Gain', exact=True)
        gain.focus()
        gain.press('Home')
        expect(gain).to_have_value('0')
        expect(gain).to_be_focused()
        mute = first.get_by_role('checkbox', name='Mute')
        mute.focus()
        mute.press('Space')
        expect(mute).to_be_checked()
        remove = first.get_by_role('button', name='Remove First-long-audio-filename-for-layout.wav')
        remove.focus()
        remove.press('Enter')
        remaining = page.get_by_role('button', name='Remove Second.wav')
        expect(remaining).to_be_focused()
        remaining.press('Enter')
        expect(page.locator('#media-import')).to_be_focused()
        expect(page.locator('.media-strip')).to_have_count(0)
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery saved.')
        print('Imported mixer: 320/390/768/1280 px layout, keyboard gain/mute, removal focus and empty recovery: passed', flush=True)
    finally:
        context.close()


def run(browser_name):
    child, lines = serve()
    try:
        line = lines.get(timeout=15)
        match = re.fullmatch(r'dæwæb ready: http://localhost:(\d+)/bridge/', line or '')
        if not match:
            raise RuntimeError(f'Server did not announce its listening port: {line!r}')
        origin = f'http://127.0.0.1:{match.group(1)}'
        with sync_playwright() as playwright:
            browser = getattr(playwright, browser_name).launch()
            context = browser.new_context()
            try:
                errors = []
                page = context.new_page()
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.goto(origin + '/bridge/', wait_until='domcontentloaded')
                expect(page.locator('#owner-label')).to_have_text('Session owner', timeout=15000)
                expect(page.locator('#module-piano-roll')).to_be_visible()
                print('Bridge owner and rack: passed', flush=True)
                for route, selector in [('mixer', '#mixer-workspace'), ('piano-roll', '#piano-grid')]:
                    page.goto(origin + '/' + route + '/', wait_until='domcontentloaded')
                    expect(page.locator('#connection-state')).to_have_text('Standalone', timeout=15000)
                    expect(page.locator(selector)).to_be_visible()
                    print(f'{route} standalone smoke: passed', flush=True)
                page.goto(origin + '/effects/', wait_until='domcontentloaded')
                expect(page.locator('#device-rack .rack-device').first).to_be_visible()
                page.locator('#connections-view').click()
                expect(page.locator('#connection-panel')).to_be_visible()
                print('Effects layout and connections: passed', flush=True)
                page.goto(origin + '/tests/persistence-runner.html', wait_until='domcontentloaded')
                expect(page.locator('html')).to_have_attribute('data-test-status', 'passed', timeout=30000)
                expect(page.locator('#results li[data-result="pass"]')).to_have_count(9)
                if errors:
                    raise AssertionError('Unexpected uncaught page errors: ' + '; '.join(errors))
                print(f'{browser_name} {browser.version}: 9 native IndexedDB checks passed', flush=True)
                check_attachment(browser, origin)
                check_piano_export(browser, origin)
                check_media_mixer(browser, origin)
                check_media_preview_timeout(browser, origin)
                check_media_recovery(browser, origin)
                check_media_keyboard_layout(browser, origin)
                # Separate deliberate failure injection from genuine native IDB tests.
                denied = browser.new_context()
                try:
                    denied.add_init_script("""Object.defineProperty(globalThis, 'indexedDB', {
                        configurable: true, get() { throw new DOMException('Test storage denial', 'SecurityError'); }
                    });""")
                    denied_page = denied.new_page()
                    denied_page.goto(origin + '/piano-roll/', wait_until='domcontentloaded')
                    expect(denied_page.locator('#feedback')).to_contain_text('recovery unavailable', timeout=15000)
                    project = denied_page.evaluate("""async () => {
                        const {createProject} = await import('/src/core/project.js');
                        return {...createProject(), name: 'Portable recovery fixture'};
                    }""")
                    denied_page.locator('#project-file').set_input_files({
                        'name': 'recovery.daewaeb.json', 'mimeType': 'application/json',
                        'buffer': json.dumps(project).encode(),
                    })
                    expect(denied_page.locator('#project-name')).to_have_value('Portable recovery fixture')
                    expect(denied_page.locator('#feedback')).to_contain_text('Browser recovery unavailable')
                    print('Portable backup opening under injected storage denial: passed', flush=True)
                finally:
                    denied.close()
            finally:
                context.close()
                browser.close()
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        child.stdout.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'])
    run(parser.parse_args().browser)
