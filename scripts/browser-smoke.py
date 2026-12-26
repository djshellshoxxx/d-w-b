"""Run genuine browser smoke and IndexedDB checks on an isolated local server.

Requires Playwright (see .github/workflows/qualification.yml) and its browser.
Does not bypass managed browser policies or claim physical audio acceptance.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import importlib.util
import json
import os
from pathlib import Path
import queue
import re
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import wave

import greenlet  # Playwright's own dependency
from playwright.sync_api import expect, sync_playwright

from smoke_launch import launch_browser
from workstation_checks import check_workstation_files
from media_loop_checks import check_media_loop_engine
from bridge_loop_checks import check_bridge_media_loop
from bridge_stem_checks import check_bridge_stem_controls
from bridge_transport_checks import check_bridge_urgent_transport
from text_authority_probe import check_held_range_authority, check_pointer_authority, check_text_authority
from recovery_checks import check_recovery_regressions
from rack_faceplate_checks import check_rack_faceplates
from rack_controls_checks import check_rack_controls
from rack_mix_checks import check_rack_mix
from plugin_persistence_checks import check_plugin_persistence
from closeup_guard_checks import check_closeup_guard
from media_autosave_checks import check_media_autosave, check_media_rescue
from plugin_midi_checks import check_plugin_midi
from rack_idle_checks import check_rack_idle
from rack_ownership_checks import check_rack_ownership
from unsaved_work_checks import check_unsaved_work
from recovery_retry_checks import check_recovery_retry
from piano_focus_checks import check_piano_focus
from effects_timing_checks import check_effects_timing
from editor_interruption_checks import check_editor_interruption
from mixer_exact_checks import check_exact_mixer
from tool_history_checks import check_tool_history
from sticky_transport_checks import check_sticky_transport
from arranger_inspector_checks import check_arranger_inspector
from arranger_zoom_checks import check_arranger_zoom
from imported_mixer_exact_checks import check_imported_mixer_exact
from media_exact_checks import check_media_exact, check_media_exact_bridge
from live_silence_checks import check_live_silence_oracle
from mix_automation_checks import check_mix_automation
from engine_start_mix_checks import check_engine_start_mix
from sample_browser_checks import check_sample_browser
from piano_position_checks import check_piano_positions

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


# --- The rack home page (/bridge/ and its alias /studio/) -------------------------------------------------------
# The Bridge is a unit of the rack. Transport keys live on its faceplate; everything else the old Bridge page
# offered (project name, files, checkpoints, recovery, mix, export, session, monitor, MIDI log) sits in the one
# Studio dialog (dialog#studio) under the ids the old page used. The dialog is modal, so the rack is inert while
# it is open, and its fields are refreshed only while it is open: open it before reading its ids, close it before
# using the rack.
BRIDGE_UNIT = '.dwb-unit[data-device="bridge"]'
RACK_UNIT_COUNT = 16
# A recovery-state / ownership expectation polls asynchronous IndexedDB and Web Locks writes; WebKit under load
# needs far more than the 5 s Playwright default (observed failing at 5 s).
SLOW = 15000


def bridge_key(page, action):
    """A key of the Bridge faceplate: play, pause, stop, loop, click, panic, ..."""
    return page.locator(f'{BRIDGE_UNIT} .dwb-btn[data-action="{action}"]')


def bridge_lamp(page, action):
    """The lamp next to a transport key (`data-on` is 1 while lit): play = playing, pause, stop."""
    return page.locator(f'{BRIDGE_UNIT} .dwb-cell:has(> .dwb-btn[data-action="{action}"]) > .dwb-led')


def unit_open_key(page, device):
    """The key that opens a unit's tool: its accessible name starts with "Open" (Open, Open mixer, ...)."""
    return page.locator(f'.dwb-unit[data-device="{device}"]').get_by_role('button', name=re.compile(r'^Open( |$)'))


def open_rack(page, origin, path='/bridge/', session=None, owner=True):
    """Open the rack home page and wait until the app finished booting (rack loaded, ownership decided)."""
    page.goto(origin + path + (f'?session={session}' if session else ''), wait_until='domcontentloaded')
    page.evaluate('window.__dawRack.ready')
    if owner:
        expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=SLOW)


def open_studio(page):
    """Open the Studio dialog (idempotent) and wait until it is shown."""
    dialog = page.locator('dialog#studio')
    if not dialog.evaluate('(element) => element.open'):
        page.locator('#studio-open').click()
    expect(dialog).to_be_visible(timeout=SLOW)


def close_studio(page):
    """Close the Studio dialog (idempotent) so the rack can be used again."""
    dialog = page.locator('dialog#studio')
    if dialog.evaluate('(element) => element.open'):
        page.locator('#studio-close').click()
    expect(dialog).to_be_hidden()


def expect_notice(page, text, timeout=SLOW):
    """The status tray (the old page's #notice) tells the user `text`.

    The tray strip shows only its most severe message, and a standing warning (a read-only viewer) outranks a
    session notice, so look at the full list of standing messages. The tray itself must be on screen.
    """
    expect(page.locator('.dwb-tray')).to_be_visible(timeout=timeout)
    expect(page.locator('.dwb-tray__list li').filter(has_text=re.compile(re.escape(text))).first).to_be_attached(timeout=timeout)



def watch_problems(page):
    """Collect everything that must not happen while a page boots: uncaught errors, console errors, failed or
    erroring script/style/data requests. Returns the live list."""
    problems = []

    def on_console(message):
        if message.type == 'error':
            problems.append(f'console error: {message.text}')

    def on_failed(request):
        if request.resource_type not in ('script', 'stylesheet', 'fetch', 'xhr'):
            return
        try:
            if request.frame.is_detached:  # a close-up frame removed while still loading is not a failure
                return
        except Exception:  # noqa: BLE001 - the frame is already gone
            return
        problems.append(f'request failed: {request.url} ({request.failure})')

    def on_response(response):
        if response.status >= 400:
            problems.append(f'HTTP {response.status}: {response.url}')

    page.on('pageerror', lambda error: problems.append(f'uncaught: {error}'))
    page.on('console', on_console)
    page.on('requestfailed', on_failed)
    page.on('response', on_response)
    return problems


def check_rack_home(browser, origin):
    """The rack is the home page: /bridge/ and its /studio/ alias boot the same 16-unit chassis without errors,
    the Studio dialog opens and closes, tempo and transport reach the real project and engine, and a close-up
    opens a tool page as an embedded iframe (?embed=1)."""
    for path in ('/bridge/', '/studio/'):
        context = browser.new_context()
        try:
            page = context.new_page()
            problems = watch_problems(page)
            session = 'rack-home-' + path.strip('/')
            open_rack(page, origin, path, session=session)
            expect(page.locator('.dwb-unit')).to_have_count(RACK_UNIT_COUNT, timeout=SLOW)
            assert page.evaluate('window.__dawRack.state.devices.length') == RACK_UNIT_COUNT
            assert page.evaluate('window.__dawRack.owner') is True and page.evaluate('window.__dawRack.writable') is True

            # Studio dialog: opens from the bar (keyboard, so focus is deterministic in every engine), shows the
            # session facts, closes on Escape and gives focus back; the Bridge Chkpt key opens it too.
            studio = page.locator('dialog#studio')
            expect(studio).to_be_hidden()
            studio_open = page.locator('#studio-open')
            studio_open.focus()
            studio_open.press('Enter')
            expect(studio).to_be_visible(timeout=SLOW)
            assert page.evaluate('window.__dawRack.studioOpen') is True
            expect(page.locator('#owner-label')).to_have_text('Session owner', timeout=SLOW)
            expect(page.locator('#session-id')).to_have_text(session)
            page.keyboard.press('Escape')
            expect(studio).to_be_hidden()
            assert page.evaluate('window.__dawRack.studioOpen') is False
            expect(studio_open).to_be_focused()
            bridge_key(page, 'checkpoints').click()
            expect(studio).to_be_visible(timeout=SLOW)
            expect(page.locator('#latest-time')).to_be_visible()
            page.locator('#studio-close').click()
            expect(studio).to_be_hidden()

            # Tempo is a knob on the Bridge; one arrow-key step is 2 bpm and lands in the real project.
            tempo = page.locator(f'{BRIDGE_UNIT} [role="slider"][data-param="tempo"]')
            before = page.evaluate('window.__dawRack.project.transport.bpm')
            tempo.focus()
            tempo.press('ArrowUp')
            expect(tempo).to_have_attribute('aria-valuenow', str(before + 2), timeout=SLOW)
            assert page.evaluate('window.__dawRack.project.transport.bpm') == before + 2

            if path == '/bridge/':
                # Transport keys drive the real engine; the lamps report what the engine really does.
                bridge_key(page, 'play').click()
                expect(bridge_lamp(page, 'play')).to_have_attribute('data-on', '1', timeout=SLOW)
                assert page.evaluate('window.__dawRack.stats().playing') is True
                bridge_key(page, 'stop').click()
                expect(bridge_lamp(page, 'play')).to_have_attribute('data-on', '0', timeout=SLOW)
                expect(bridge_lamp(page, 'stop')).to_have_attribute('data-on', '1', timeout=SLOW)
                assert page.evaluate('window.__dawRack.stats().playing') is False

            # Close-up: the Mixer unit opens the tool page inside the rack as an embedded iframe.
            closeup = page.locator('.dwb-closeup')
            expect(closeup).to_have_count(0)
            unit_open_key(page, 'mixer').click()
            expect(closeup).to_be_visible(timeout=SLOW)
            frame_element = closeup.locator('iframe')
            expect(frame_element).to_have_attribute('src', re.compile(r'^/mixer/\?(?=.*\bembed=1\b)(?=.*\bsession=' + session + r'\b)'))
            opened = page.evaluate('window.__dawRack.closeup')
            assert opened['open'] is True and 'embed=1' in opened['src'], opened
            # The loading state clears when the frame's load event (all module scripts included) has fired.
            expect(closeup.locator('.dwb-closeup__state')).to_be_hidden(timeout=SLOW)
            embedded = page.frame_locator('.dwb-closeup iframe')
            expect(embedded.locator('html.dwb-embed')).to_have_count(1, timeout=SLOW)
            expect(embedded.locator('#mixer-workspace')).to_be_visible(timeout=SLOW)
            # The embedded tool finished its own startup (local recovery read) when its project name is filled.
            expect(embedded.locator('#project-name')).not_to_have_value('', timeout=SLOW)
            closeup.get_by_role('button', name=re.compile(r'^Close')).click()
            expect(closeup).to_have_count(0)
            assert page.evaluate('window.__dawRack.closeup') == {'open': False, 'src': None}
            unit_open_key(page, 'mixer').click()
            expect(closeup).to_be_visible(timeout=SLOW)
            expect(closeup.locator('.dwb-closeup__state')).to_be_hidden(timeout=SLOW)
            expect(page.frame_locator('.dwb-closeup iframe').locator('html.dwb-embed')).to_have_count(1, timeout=SLOW)
            expect(page.frame_locator('.dwb-closeup iframe').locator('#project-name')).not_to_have_value('', timeout=SLOW)
            page.keyboard.press('Escape')
            expect(closeup).to_have_count(0, timeout=SLOW)

            expect(page.locator('#owner-badge')).to_have_text('Session owner')
            assert not problems, problems
            print(f'Rack home {path}: {RACK_UNIT_COUNT} units, no console errors, Studio dialog, tempo, transport, embedded close-up: passed', flush=True)
        finally:
            context.close()


def check_rack_signal_routing(browser, origin):
    """Reuse the existing native Rack cable proof in the mandatory matrix."""
    spec = importlib.util.spec_from_file_location('rack_signal_qa', ROOT / 'scripts/rack-app-qa.py')
    qa = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(qa)
    report = qa.Report()
    qa.scenario_cable(browser, origin, report)
    assert report.count('FAIL') == 0 and report.count('SKIP') == 0, report.rows
    assert report.count('PASS') == 6, report.rows
    print('Rack native routing: patched sound, cable-cut/audition silence and Undo restoration passed', flush=True)


def check_attachment(browser, origin):
    """Native Web Locks, BroadcastChannel and IndexedDB in two actual pages."""
    context = browser.new_context()
    try:
        bridge = context.new_page()
        mixer = context.new_page()
        open_rack(bridge, origin, session='qualification')
        open_studio(bridge)
        expect(bridge.locator('#owner-label')).to_have_text('Session owner', timeout=SLOW)
        # The dialog fills its fields on the next rack paint when its first render found the name field focused.
        expect(bridge.locator('#project-name')).not_to_have_value('', timeout=SLOW)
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
        expect(bridge.locator('#project-name')).to_have_value('Connected fixture', timeout=SLOW)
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
        with page.expect_download() as midi_info:
            page.get_by_role('button', name='Export MIDI').click()
        assert midi_info.value.suggested_filename == 'Piano-export-fixture.mid'
        midi = Path(midi_info.value.path()).read_bytes()
        assert midi[:14] == b'MThd' + struct.pack('>IHHH', 6, 1, 3, 480)
        assert bytes([0x90, 60, 102]) in midi and bytes([0x80, 60, 0]) in midi
        print('Piano Roll composition, portable roundtrip, stereo PCM and MIDI downloads: passed', flush=True)
    finally:
        context.close()


def check_tool_startup_gate(browser, origin):
    """Hold only the recovery read; the normal UI must not accept early edits."""
    context = browser.new_context()
    try:
        page = context.new_page()
        def delayed_read(route):
            response = route.fetch()
            body = response.text()
            anchor = 'async read() {'
            assert body.count(anchor) == 1
            body = body.replace(anchor, anchor + '\n    await new Promise(resolve => { globalThis.__releaseRecoveryRead = resolve; });', 1)
            route.fulfill(response=response, body=body)
        page.route('**/src/core/persistence.js', delayed_read)
        page.goto(origin + '/piano-roll/', wait_until='commit')
        page.wait_for_function("typeof globalThis.__releaseRecoveryRead === 'function'", polling=50)
        expect(page.locator('#tool-app')).to_have_attribute('aria-busy', 'true')
        assert page.locator('#tool-app').evaluate('(el) => el.inert')
        assert page.locator('#project-name').evaluate("""el => {
            el.focus(); return document.activeElement !== el;
        }"""), 'startup recovery must prevent user focus and edits'
        page.evaluate('globalThis.__releaseRecoveryRead()')
        expect(page.locator('#connection-state')).to_have_text('Standalone')
        expect(page.locator('#tool-app')).not_to_have_attribute('aria-busy', 'true')
        assert not page.locator('#tool-app').evaluate('(el) => el.inert')
        page.locator('#project-name').focus()
        expect(page.locator('#project-name')).to_be_focused()
        print('Standalone startup: delayed recovery gates edits until initialized: passed', flush=True)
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
                instrument: {...p.instrument, release: 1.5},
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
        # Record the transient voice before the click; a post-click RAF poll can
        # miss it on a busy/headless runner. Require an actual nonzero voice.
        page.bring_to_front()
        page.evaluate("""() => {
            const voices = document.querySelector('#active-voices');
            window.__auditionVoicePeak = 0;
            const observe = () => {
                window.__auditionVoicePeak = Math.max(window.__auditionVoicePeak,
                    Number(voices.textContent) || 0);
            };
            window.__voiceObserver = new MutationObserver(observe);
            window.__voiceObserver.observe(voices, {childList: true, characterData: true, subtree: true});
            observe();
        }""")
        page.locator('#audition').click()
        expect(page.locator('#engine-state')).to_have_text('running')
        try:
            page.wait_for_function("window.__auditionVoicePeak > 0", polling=50, timeout=10000)
        except Exception:
            print('Audition failure telemetry:', page.evaluate("""() => ({
                voicePeak: window.__auditionVoicePeak,
                state: document.querySelector('#engine-state').textContent,
                voices: document.querySelector('#active-voices').textContent,
                feedback: document.querySelector('#feedback').textContent,
                visibility: document.visibilityState,
                rate: document.querySelector('#sample-rate').textContent
            })"""), flush=True)
            raise
        finally:
            page.evaluate("window.__voiceObserver.disconnect()")
        expect(page.locator('#sample-rate')).to_have_text(re.compile(r'kHz$'))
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


def check_standalone_recovery_conflict(browser, origin):
    """Two same-scope pages cannot silently overwrite one another's recovery."""
    context = browser.new_context(accept_downloads=True)
    try:
        first = context.new_page()
        stale = context.new_page()
        for page in (first, stale):
            page.goto(origin + '/piano-roll/', wait_until='domcontentloaded')
            expect(page.locator('#connection-state')).to_have_text('Standalone')
            expect(page.locator('#tool-app')).not_to_have_attribute('aria-busy', 'true')
        first.locator('#project-name').fill('First writer')
        first.locator('#project-name').press('Tab')
        expect(first.locator('#piano-save-state')).to_have_text(re.compile(r'^Saved '), timeout=15000)
        stale.locator('#project-name').fill('Stale writer')
        stale.locator('#project-name').press('Tab')
        expect(stale.locator('#piano-save-state')).to_have_text('Save failed', timeout=15000)
        expect(stale.locator('#feedback')).to_contain_text('Another page changed local recovery')
        expect(stale.locator('#project-name')).to_have_value('Stale writer')
        with stale.expect_download() as backup:
            stale.locator('#save-project').click()
        data = json.loads(Path(backup.value.path()).read_text(encoding='utf-8'))
        assert data['name'] == 'Stale writer', 'Conflict must leave local edits exportable'
        # Deliberately leave the dirty conflicting page after its portable backup.
        stale.once('dialog', lambda dialog: dialog.accept())
        stale.reload(wait_until='domcontentloaded')
        expect(stale.locator('#project-name')).to_have_value('First writer')
        expect(stale.locator('#feedback')).to_contain_text('Recovered the last saved snapshot.')
        print('Standalone recovery: stale writer rejected, local backup preserved, committed project reopened: passed', flush=True)
    finally:
        context.close()


def check_standalone_navigation_guard(browser, origin):
    """Exercise the real UI's cancelable unload handler, not OS dialog behavior."""
    context = browser.new_context()
    try:
        page = context.new_page()
        page.goto(origin + '/piano-roll/', wait_until='domcontentloaded')
        expect(page.locator('#connection-state')).to_have_text('Standalone')
        expect(page.locator('#tool-app')).not_to_have_attribute('aria-busy', 'true')
        def blocked():
            return page.evaluate("""() => {
                const event = new Event('beforeunload', {cancelable: true});
                window.dispatchEvent(event);
                return event.defaultPrevented;
            }""")
        assert not blocked(), 'Clean project must not warn'
        original = page.locator('#project-name').input_value()
        page.locator('#project-name').fill('Uncommitted typing')
        assert blocked(), 'Focused uncommitted text must warn'
        page.locator('#project-name').fill(original)
        assert not blocked(), 'Reverting text before commit must not warn'
        page.locator('#project-name').fill('Navigation guard fixture')
        page.locator('#project-name').press('Tab')
        expect(page.locator('#revision')).to_have_text('1')
        assert blocked(), 'Edited project awaiting checkpoint must warn'
        expect(page.locator('#piano-save-state')).to_have_text(re.compile(r'^Saved '), timeout=15000)
        assert not blocked(), 'Durable checkpoint must remove warning'
        assert page.evaluate("""() => {
            const input = document.querySelector('#attack');
            input.value = '0.5';
            input.dispatchEvent(new Event('input', {bubbles: true}));
            const event = new Event('beforeunload', {cancelable: true});
            window.dispatchEvent(event);
            return event.defaultPrevented;
        }"""), 'Throttled range edit must warn before its command runs'
        expect(page.locator('#revision')).to_have_text('2')
        expect(page.locator('#piano-save-state')).to_have_text(re.compile(r'^Saved '), timeout=15000)
        assert not blocked(), 'Range checkpoint must remove warning'
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#project-name')).to_have_value('Navigation guard fixture')
        expect(page.locator('#attack')).to_have_value('0.5')
        print('Standalone navigation: draft, dirty and throttled edits warn; saved project reopens: passed', flush=True)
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
        # Removing the final track and reopening an empty session can both be undone.
        for name in ('Left.wav', 'Right.wav'):
            page.get_by_role('button', name='Remove ' + name).click()
        expect(tracks).to_have_count(0)
        expect(page.locator('#media-export')).to_be_disabled()
        for count in (1, 2):
            page.locator('#media-undo').click()
            expect(tracks).to_have_count(count)
        with page.expect_download() as restored:
            page.locator('#media-save').click()
        assert restored.value.path().read_bytes() == saved
        page.locator('#media-undo').click()
        expect(tracks).to_have_count(0)
        expect(page.locator('#media-undo')).to_be_disabled()
        page.locator('#media-redo').click()
        expect(tracks).to_have_count(2)
        tracks.first.get_by_role('slider', name='Gain', exact=True).press('Home')
        expect(page.locator('#media-redo')).to_be_disabled()
        page.locator('#media-undo').click()
        expect(tracks.first.get_by_role('slider', name='Gain', exact=True)).to_have_value('1')
        print('Imported mixer history: remove to empty, exact portable undo, redo and branched gain edit: passed', flush=True)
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


def check_editor_accessibility(browser, origin):
    """Viewport/keyboard/mouse acceptance plus injected pointer cancellation, not physical touch."""
    import io
    fixture = io.BytesIO()
    with wave.open(fixture, 'wb') as wav:
        wav.setnchannels(1); wav.setsampwidth(2); wav.setframerate(8000)
        wav.writeframes(struct.pack('<h', 4096) * 80)
    context = browser.new_context(viewport={'width': 320, 'height': 800}, reduced_motion='reduce')
    try:
        page = context.new_page()
        page.goto(origin+'/audio-editor/', wait_until='domcontentloaded')
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery ready.')
        page.locator('#editor-file').set_input_files({'name':'Long-editor-filename-for-mobile-layout-and-recovery.wav','mimeType':'audio/wav','buffer':fixture.getvalue()})
        expect(page.locator('#editor-info')).to_contain_text('80 frames')
        for width in (320,390,768,1280):
            page.set_viewport_size({'width':width,'height':800})
            assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), width
            for selector in ('#editor-start','#editor-end','#editor-trim','#editor-play','#editor-save-project'):
                box = page.locator(selector).bounding_box()
                assert box['height'] >= 44 and box['width'] >= 44, (width,selector,box)
        # The generic rack panel must not override the editor's dark surface.
        assert page.locator('.editor-panel').evaluate("(el) => getComputedStyle(el).backgroundColor === 'rgb(36, 41, 41)' && getComputedStyle(el).backgroundImage === 'none'")
        page.set_viewport_size({'width':390,'height':800})
        start = page.get_by_role('spinbutton',name='Start frame',exact=True)
        end = page.get_by_role('spinbutton',name='End frame (exclusive)',exact=True)
        start.focus()
        start.press('ArrowUp')
        expect(start).to_have_value('1')
        expect(start).to_be_focused()
        end.focus()
        end.press('ArrowDown')
        expect(end).to_have_value('79')
        canvas = page.locator('#editor-wave')
        canvas.scroll_into_view_if_needed()
        box = canvas.bounding_box()
        def move(frac):
            page.mouse.move(box['x']+box['width']*frac,box['y']+box['height']/2)
        move(.25); page.mouse.down(); move(.75); page.mouse.up()
        expect(start).to_have_value('20')
        expect(end).to_have_value('60')
        # Cancellation is injected into an actual mouse gesture; no physical touchscreen claim.
        canvas.evaluate("""el => el.addEventListener('pointerdown', e => {
            el.dataset.testPointerId=String(e.pointerId);
        })""")
        move(.125); page.mouse.down(); move(.875)
        expect(start).to_have_value('10')
        expect(end).to_have_value('70')
        canvas.evaluate("""el => el.dispatchEvent(new PointerEvent('pointercancel',
            {pointerId:Number(el.dataset.testPointerId),bubbles:true}))""")
        page.mouse.up()
        expect(start).to_have_value('20')
        expect(end).to_have_value('60')
        move(.125); page.mouse.down(); move(.875)
        page.keyboard.press('Escape')
        page.mouse.up()
        expect(start).to_have_value('20')
        expect(end).to_have_value('60')
        trim = page.get_by_role('button',name='Trim to selection')
        trim.focus()
        trim.press('Enter')
        expect(page.locator('#editor-info')).to_contain_text('40 frames')
        expect(trim).to_be_focused()
        page.get_by_role('button',name='Undo',exact=True).press('Enter')
        expect(page.locator('#editor-info')).to_contain_text('80 frames')
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        print('Editor 320/390/768/1280 px, dark panel, keyboard frames, drag/cancel/Escape, trim/undo focus: passed',flush=True)
    finally:
        context.close()


def check_audio_editor(browser, origin):
    import io
    import struct
    import wave
    context = browser.new_context(accept_downloads=True)
    try:
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        open_rack(page, origin)
        # A modifier-click on a unit's Open key pops the standalone tool out into its named session window.
        with page.expect_popup() as opened:
            unit_open_key(page, 'editor').click(modifiers=['Shift'])
        page = opened.value
        page.on('pageerror', lambda error: errors.append(str(error)))
        expect(page.locator('#editor-file')).to_be_visible()
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery ready.')
        assert page.locator('#editor-controls').evaluate('(el) => el.disabled'), 'Editor fieldset must be disabled before import'
        expect(page.locator('#editor-trim')).to_be_disabled()
        expect(page.locator('#editor-play')).to_be_disabled()
        expect(page.locator('#editor-export')).to_be_disabled()
        stream = io.BytesIO()
        values = [-32768, 32767, -1, 1, 12345, -23456] * 8000
        with wave.open(stream, 'wb') as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(8000)
            wav.writeframes(struct.pack('<' + 'h' * len(values), *values))
        page.locator('#editor-file').set_input_files({'name': 'fixture.wav', 'mimeType': 'audio/wav', 'buffer': stream.getvalue()})
        expect(page.locator('#editor-info')).to_contain_text('48000 frames')
        page.locator('#editor-file').set_input_files({'name': 'bad.wav', 'mimeType': 'audio/wav', 'buffer': b'invalid WAV'})
        expect(page.locator('#editor-feedback')).to_contain_text('Existing audio retained')
        expect(page.locator('#editor-info')).to_contain_text('48000 frames')
        page.locator('#editor-start').fill('1')
        page.locator('#editor-end').fill('32001')
        page.locator('#editor-trim').click()
        expect(page.locator('#editor-info')).to_contain_text('32000 frames')
        page.locator('#editor-undo').click()
        expect(page.locator('#editor-info')).to_contain_text('48000 frames')
        page.locator('#editor-redo').click()
        expect(page.locator('#editor-info')).to_contain_text('32000 frames')
        page.locator('#editor-play').click()
        expect(page.locator('#editor-play-state')).to_have_text('Playing preview', timeout=5000)
        page.locator('#editor-stop').click()
        expect(page.locator('#editor-play-state')).to_have_text('Stopped')
        with page.expect_download() as output:
            page.locator('#editor-export').click()
        with wave.open(str(output.value.path()), 'rb') as wav:
            assert wav.getnchannels() == 1 and wav.getframerate() == 8000
            assert wav.getnframes() == 32000
            assert wav.readframes(32000) == struct.pack('<' + 'h' * 32000, *values[1:32001])
        with page.expect_download() as project:
            page.locator('#editor-save-project').click()
        saved = Path(project.value.path()).read_bytes()
        assert saved.endswith(stream.getvalue())
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        other_context = browser.new_context(accept_downloads=True)
        other = other_context.new_page()
        other.goto(origin + '/audio-editor/', wait_until='domcontentloaded')
        expect(other.locator('#editor-recovery-state')).to_have_text('Local editor recovery ready.')
        other.locator('#editor-file').set_input_files({'name': 'fixture.daewaeb-edit', 'mimeType': 'application/octet-stream', 'buffer': saved})
        expect(other.locator('#editor-info')).to_contain_text('32000 frames')
        # Ask in the same task as the edit, before local recovery can save it; once it is saved, leaving is free.
        guarded = "!window.dispatchEvent(new Event('beforeunload', {cancelable: true}))"
        assert other.evaluate("() => { document.querySelector('#editor-undo').click(); return " + guarded + '; }')
        expect(other.locator('#editor-info')).to_contain_text('48000 frames')
        expect(other.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        assert not other.evaluate(guarded)
        other.locator('#editor-redo').click()
        expect(other.locator('#editor-info')).to_contain_text('32000 frames')
        other.locator('#editor-file').set_input_files({'name': 'broken.daewaeb-edit', 'mimeType': 'application/octet-stream', 'buffer': saved[:-1]})
        expect(other.locator('#editor-feedback')).to_contain_text('Existing audio retained')
        expect(other.locator('#editor-info')).to_contain_text('32000 frames')
        with other.expect_download() as reopened:
            other.locator('#editor-export').click()
        assert Path(reopened.value.path()).read_bytes() == Path(output.value.path()).read_bytes()
        other_context.close()
        print('Portable editor project: original bytes, history, malformed retention and exact reopened export: passed', flush=True)
        assert not errors, errors
        print('Standalone audio editor: exact PCM trim, undo/redo, preview and export: passed', flush=True)
    finally:
        context.close()


def check_editor_effects(browser, origin):
    import io
    output = io.BytesIO()
    with wave.open(output, 'wb') as wav:
        wav.setnchannels(1); wav.setsampwidth(2); wav.setframerate(8000)
        wav.writeframes(struct.pack('<hhhh', 8192, 8192, 8192, 8192))
    context = browser.new_context(accept_downloads=True)
    try:
        page = context.new_page()
        page.goto(origin + '/audio-editor/', wait_until='domcontentloaded')
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery ready.')
        page.locator('#editor-file').set_input_files({'name':'effects.wav','mimeType':'audio/wav','buffer':output.getvalue()})
        expect(page.locator('#editor-info')).to_contain_text('4 frames')
        page.locator('#editor-gain-value').fill('50')
        page.locator('#editor-gain-apply').click()
        page.locator('#editor-end').fill('3')
        page.locator('#editor-fade-in').click()
        def assert_export(expected):
            with page.expect_download() as result:
                page.locator('#editor-export').click()
            with wave.open(str(result.value.path()), 'rb') as wav:
                assert wav.readframes(4) == struct.pack('<hhhh', *expected)
        assert_export([0, 2048, 4096, 4096])
        page.locator('#editor-undo').click()
        assert_export([4096]*4)
        page.locator('#editor-redo').click()
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        with page.expect_download() as project:
            page.locator('#editor-save-project').click()
        saved = Path(project.value.path()).read_bytes()
        assert saved.startswith(b'DWAEDIT2') and saved.endswith(output.getvalue())
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery restored.')
        assert_export([0, 2048, 4096, 4096])
        expect(page.locator('#editor-split-left')).to_be_disabled()
        expect(page.locator('#editor-split-right')).to_be_disabled()
        page.locator('#editor-start').fill('2')
        with page.expect_download() as selection:
            page.locator('#editor-export-selection').click()
        with wave.open(str(selection.value.path()), 'rb') as wav:
            assert wav.getnframes() == 2
            assert wav.readframes(2) == struct.pack('<hh', 4096, 4096)
        for side, samples in [('left', [0,2048]), ('right', [4096,4096])]:
            with page.expect_download() as split:
                page.locator('#editor-split-'+side).click()
            split_bytes = Path(split.value.path()).read_bytes()
            assert split.value.suggested_filename.endswith('-'+side+'.daewaeb-edit')
            assert split_bytes.startswith(b'DWAEDIT2') and split_bytes.endswith(output.getvalue())
            fork_context = browser.new_context(accept_downloads=True)
            try:
                fork = fork_context.new_page()
                fork.goto(origin + '/audio-editor/', wait_until='domcontentloaded')
                expect(fork.locator('#editor-recovery-state')).to_have_text('Local editor recovery ready.')
                fork.locator('#editor-file').set_input_files({'name':side+'.daewaeb-edit','mimeType':'application/octet-stream','buffer':split_bytes})
                expect(fork.locator('#editor-info')).to_contain_text('2 frames')
                with fork.expect_download() as exported:
                    fork.locator('#editor-export').click()
                with wave.open(str(exported.value.path()), 'rb') as wav:
                    assert wav.getnframes() == 2
                    assert wav.readframes(2) == struct.pack('<hh', *samples)
                fork.locator('#editor-undo').click()
                expect(fork.locator('#editor-info')).to_contain_text('4 frames')
                with fork.expect_download() as restored:
                    fork.locator('#editor-export').click()
                with wave.open(str(restored.value.path()), 'rb') as wav:
                    assert wav.readframes(4) == struct.pack('<hhhh', 0,2048,4096,4096)
            finally:
                fork_context.close()
        expect(page.locator('#editor-start')).to_have_value('2')
        assert_export([0, 2048, 4096, 4096])
        page.locator('#editor-undo').click()
        assert_export([4096]*4)
        print('Editor nondestructive gain/fade: exact PCM, history, V2 backup and native recovery: passed', flush=True)
        print('Editor selection WAV and independent split projects: exact PCM, original bytes, reversible splits and unchanged parent: passed', flush=True)
    finally:
        context.close()


def check_editor_recovery(browser, origin):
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
            page.goto(origin + '/audio-editor/', wait_until='domcontentloaded')
            expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery ready.')
        first.locator('#editor-file').set_input_files({'name':'First.wav','mimeType':'audio/wav','buffer':fixture})
        expect(first.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        stale.locator('#editor-file').set_input_files({'name':'Stale.wav','mimeType':'audio/wav','buffer':fixture})
        expect(stale.locator('#editor-recovery-state')).to_contain_text('Another page changed')
        expect(stale.locator('#editor-info')).to_contain_text('Stale.wav')
        with stale.expect_download() as backup:
            stale.locator('#editor-save-project').click()
        assert Path(backup.value.path()).read_bytes().endswith(fixture)
        first.locator('#editor-end').fill('40')
        first.locator('#editor-trim').click()
        expect(first.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        first.locator('#editor-undo').click()
        expect(first.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        token = """async () => {
            const {EditorRecoveryStore} = await import('/src/core/editor-recovery.js');
            const store = new EditorRecoveryStore();
            try { return (await store.read()).token; } finally { await store.close(); }
        }"""
        before_noop = first.evaluate(token)
        first.locator('#editor-trim').click()
        expect(first.locator('#editor-feedback')).to_have_text('The selection already covers the whole clip.')
        expect(first.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        assert first.evaluate(token) == before_noop
        restored = context.new_page()
        restored.goto(origin + '/audio-editor/', wait_until='domcontentloaded')
        expect(restored.locator('#editor-recovery-state')).to_have_text('Local editor recovery restored.')
        expect(restored.locator('#editor-info')).to_contain_text('80 frames')
        expect(restored.locator('#editor-redo')).to_be_enabled()
        restored.locator('#editor-redo').click()
        expect(restored.locator('#editor-info')).to_contain_text('40 frames')
        expect(restored.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        restored.evaluate("""async () => {
            const {EditorRecoveryStore, EDITOR_RECOVERY_STORE} = await import('/src/core/editor-recovery.js');
            const store = new EditorRecoveryStore(), db = await store.database();
            await new Promise((resolve,reject) => {
                const tx = db.transaction(EDITOR_RECOVERY_STORE,'readwrite');
                tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
                const table = tx.objectStore(EDITOR_RECOVERY_STORE), get = table.get('standalone');
                get.onsuccess = () => {
                    const record = get.result; record.latest.bytes = new ArrayBuffer(1);
                    table.put(record,'standalone');
                };
            });
            await store.close();
        }""")
        fallback = context.new_page()
        fallback.goto(origin + '/audio-editor/', wait_until='domcontentloaded')
        expect(fallback.locator('#editor-recovery-state')).to_contain_text('Recovered previous')
        expect(fallback.locator('#editor-info')).to_contain_text('80 frames')
        expect(fallback.locator('#editor-redo')).to_be_enabled()
        quota = fallback.evaluate("""async () => {
            const {EditorRecoveryStore} = await import('/src/core/editor-recovery.js');
            const store = new EditorRecoveryStore(), before = await store.read();
            const original = IDBObjectStore.prototype.put;
            let code;
            try {
                IDBObjectStore.prototype.put = function() { throw new DOMException('Injected quota','QuotaExceededError'); };
                await store.save(before.project,before.token);
            } catch(error) { code=error.code; }
            finally { IDBObjectStore.prototype.put=original; }
            const after = await store.read(); await store.close();
            return {code, unchanged: before.token===after.token && after.recoveredPrevious};
        }""")
        assert quota == {'code':'quota-exceeded','unchanged':True}, quota
        print('Native editor recovery: stale tab, original backup, redo-only reload, previous fallback and quota abort: passed', flush=True)
    finally:
        context.close()
    denied = browser.new_context(accept_downloads=True)
    try:
        denied.add_init_script("""Object.defineProperty(globalThis,'indexedDB',{
            configurable:true,get(){throw new DOMException('Test storage denial','SecurityError');}
        });""")
        page=denied.new_page()
        page.goto(origin+'/audio-editor/',wait_until='domcontentloaded')
        expect(page.locator('#editor-recovery-state')).to_contain_text('Local editor recovery unavailable')
        page.locator('#editor-file').set_input_files({'name':'Denied.wav','mimeType':'audio/wav','buffer':fixture})
        expect(page.locator('#editor-info')).to_contain_text('80 frames')
        with page.expect_download() as backup:
            page.locator('#editor-save-project').click()
        assert Path(backup.value.path()).read_bytes().endswith(fixture)
        print('Editor portable backup under injected storage denial: passed',flush=True)
    finally:
        denied.close()


def check_recorder_preview_interruption(browser, origin):
    """Native audition interruption with a long synthetic saved take, not hardware."""
    context=browser.new_context(accept_downloads=True)
    try:
        page=context.new_page()
        page.add_init_script("""(() => {
          const C=globalThis.AudioContext||globalThis.webkitAudioContext;
          const create=C.prototype.createBufferSource;
          window.previewProbe=[];
          C.prototype.createBufferSource=function(...args){
            const source=create.apply(this,args);
            window.previewProbe.push({context:this,source});
            return source;
          };
        })()""")
        page.goto(origin+'/recorder/',wait_until='domcontentloaded')
        expect(page.locator('#rec-state')).to_contain_text('Ready.')
        digest=page.evaluate("""async () => {
          const {RecorderRecoveryStore}=await import('/src/core/recorder-recovery.js');
          const {RecorderTake}=await import('/src/core/recorder-take.js');
          const store=new RecorderRecoveryStore(), before=await store.read();
          const take=new RecorderTake(8000);
          for(let i=0;i<80;i++)take.append([new Float32Array(2000).fill(.125)]);
          const wav=await take.finish().wav.arrayBuffer();
          await store.save(wav,before.token);await store.close();
          return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',wav)),
            b=>b.toString(16).padStart(2,'0')).join('');
        }""")
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#rec-recovery')).to_contain_text('Recovered last locally saved take.')
        expect(page.locator('#rec-take')).to_contain_text('160000 frames')
        page.locator('#rec-play').click()
        expect(page.locator('#rec-feedback')).to_have_text('Auditioning last take.')
        assert page.evaluate('window.previewProbe.length===1 && window.previewProbe[0].context.state==="running"')
        page.evaluate("""async () => {
          window.oldPreview=window.previewProbe[0];
          window.oldHandler=window.oldPreview.context.onstatechange;
          await window.oldPreview.context.suspend();
        }""")
        page.wait_for_function('window.oldPreview.context.state==="closed"',timeout=10000)
        expect(page.locator('#rec-pause')).to_be_disabled()
        expect(page.locator('#rec-feedback')).to_contain_text('Audio preview interrupted.')
        assert page.evaluate("""async () => {
          const {context,source}=window.oldPreview;
          return context.onstatechange===null && source.onended===null &&
            await context.resume().then(()=>false,()=>true);
        }""")
        page.locator('#rec-play').click()
        expect(page.locator('#rec-feedback')).to_have_text('Auditioning last take.')
        assert page.evaluate("""() => {
          const next=window.previewProbe[1];
          window.oldHandler();
          return window.previewProbe.length===2 && next.context!==window.oldPreview.context &&
            next.source!==window.oldPreview.source && next.context.state==='running';
        }""")
        expect(page.locator('#rec-pause')).to_be_enabled()
        page.locator('#rec-pause').click()
        page.wait_for_function('window.previewProbe[1].context.state==="closed"',timeout=10000)
        expect(page.locator('#rec-pause')).to_be_disabled()
        with page.expect_download() as downloaded:
            page.locator('#rec-save').click()
        import hashlib
        assert hashlib.sha256(downloaded.value.path().read_bytes()).hexdigest()==digest
        print('Recorder native audition interruption, explicit restart, stale callback isolation and exact retained WAV: passed',flush=True)
    finally:
        context.close()


def heard_frames(page):
    """Wait until the recorder shows sound, and return the frames it shows then. The stream starts with silence while the
    synthetic input gets going, on a slow machine for longer than the first chunk of frames."""
    page.wait_for_function("() => document.querySelector('#rec-level').value > 0", timeout=15000)
    return int(page.locator('#rec-progress').inner_text().split()[0])


def check_recorder(browser, origin):
    """Native AudioWorklet graph using synthetic MediaStream input, not physical microphone."""
    context=browser.new_context(accept_downloads=True)
    try:
        page=context.new_page()
        fixture = """() => {
          window.fixtureRequests=0;
          window.fixtureGetUserMedia=async()=>{
            window.fixtureRequests++;
            if(window.denyRecording){
              window.fixtureDenied=true;
              // A plain named Error avoids engine-specific DOMException message normalization.
              throw Object.assign(new Error('Fixture denied'),{name:'NotAllowedError'});
            }
            const c=new AudioContext();window.fixtureContext=c;
            const oscillator=c.createOscillator(),gain=c.createGain(),dest=c.createMediaStreamDestination();
            gain.gain.value=.2;oscillator.frequency.value=440;
            oscillator.connect(gain).connect(dest);oscillator.start();await c.resume();
            window.fixtureTracks=dest.stream.getTracks();
            if(window.holdRecording)await new Promise(resolve=>{window.fixtureRelease=resolve;});
            return dest.stream;
          };
          // On the prototype: WebKit may collect the navigator.mediaDevices object, and what was set on it is gone with it.
          Object.defineProperty(MediaDevices.prototype,'getUserMedia',{
            configurable:true,value:window.fixtureGetUserMedia
          });
        }"""
        page.add_init_script('('+fixture+')()')
        page.goto(origin+'/recorder/',wait_until='domcontentloaded')
        expect(page.locator('#rec-state')).to_contain_text('Ready.')
        assert page.evaluate('typeof window.fixtureTracks === "undefined" && window.fixtureRequests===0')
        assert page.evaluate('navigator.mediaDevices.getUserMedia===window.fixtureGetUserMedia')
        page.locator('#rec-start').click()
        expect(page.locator('#rec-state')).to_have_text('Recording',timeout=15000)
        heard_frames(page)
        page.locator('#rec-stop').click()
        expect(page.locator('#rec-state')).to_have_text('Recording stopped.',timeout=10000)
        assert page.evaluate('window.fixtureTracks.every(t=>t.readyState==="ended")')
        page.evaluate('window.fixtureContext.close()')
        with page.expect_download() as download:
            page.locator('#rec-save').click()
        with wave.open(str(download.value.path()),'rb') as wav:
            assert wav.getnchannels() in (1,2)
            assert 8000<=wav.getframerate()<=48000
            assert wav.getsampwidth()==2 and wav.getnframes()>0
            pcm=wav.readframes(wav.getnframes())
            assert any(pcm), 'synthetic input must yield non-silent PCM'
        original=download.value.path().read_bytes()
        expect(page.locator('#rec-recovery')).to_contain_text('Local recovery saved.',timeout=15000)
        prior=page.locator('#rec-take').inner_text()
        page.on('dialog',lambda dialog:dialog.accept())
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#rec-recovery')).to_contain_text('Recovered last locally saved take.',timeout=15000)
        expect(page.locator('#rec-take')).to_have_text(prior)
        with page.expect_download() as restored:
            page.locator('#rec-save').click()
        assert restored.value.path().read_bytes()==original, 'recovered WAV bytes must be identical'
        # Install the synthetic permission boundary explicitly in the new document.
        # Verify the intended fixture is reached instead of accepting an unrelated native error.
        assert page.evaluate('typeof window.fixtureTracks === "undefined"')
        page.evaluate(fixture)
        assert page.evaluate('navigator.mediaDevices.getUserMedia===window.fixtureGetUserMedia')
        page.evaluate('window.denyRecording=true')
        page.locator('#rec-start').click()
        expect(page.locator('#rec-feedback')).to_contain_text('Fixture denied',timeout=10000)
        assert page.evaluate('window.fixtureDenied===true && window.fixtureRequests===1')
        expect(page.locator('#rec-take')).to_have_text(prior)
        page.evaluate('window.denyRecording=false; window.holdRecording=true')
        page.locator('#rec-start').click()
        page.wait_for_function('typeof window.fixtureRelease==="function"',timeout=15000)
        page.locator('#rec-stop').click()
        expect(page.locator('#rec-state')).to_have_text('Recording canceled.')
        page.evaluate('window.fixtureRelease()')
        page.wait_for_function('window.fixtureTracks.every(t=>t.readyState==="ended")',timeout=10000)
        page.evaluate('window.fixtureContext.close()')
        expect(page.locator('#rec-take')).to_have_text(prior)
        with page.expect_download() as after_cancel:
            page.locator('#rec-save').click()
        assert after_cancel.value.path().read_bytes()==original, 'canceled permission must preserve prior WAV'
        print('Recorder delayed permission cancellation, late track release and exact prior take: passed',flush=True)
        page.locator('#rec-play').click()
        expect(page.locator('#rec-feedback')).to_have_text('Auditioning last take.')
        print('Recorder native worklet synthetic input, non-silent WAV, track release, denial retention and audition: passed',flush=True)
        print('Recorder local recovery and exact restored WAV bytes: passed',flush=True)
        # Commit a distinct, deterministic take from another document using real IndexedDB.
        # The original page still owns its older observed revision.
        other=context.new_page()
        other.goto(origin+'/recorder/',wait_until='domcontentloaded')
        expect(other.locator('#rec-recovery')).to_contain_text('Recovered last locally saved take.')
        committed=bytes(other.evaluate("""async () => {
            const {RecorderRecoveryStore}=await import('/src/core/recorder-recovery.js');
            const {RecorderTake}=await import('/src/core/recorder-take.js');
            const store=new RecorderRecoveryStore(), before=await store.read();
            const take=new RecorderTake(8000);
            take.append([Float32Array.of(.25,-.5,.75,0)]);
            const wav=await take.finish().wav.arrayBuffer();
            await store.save(wav,before.token); await store.close();
            return Array.from(new Uint8Array(wav));
        }"""))
        other.close()
        page.bring_to_front()
        page.evaluate('window.holdRecording=false')
        page.locator('#rec-start').click()
        expect(page.locator('#rec-state')).to_have_text('Recording',timeout=15000)
        heard_frames(page)
        # Explicitly exercise a retained partial checkpoint, not a race against
        # the first-second threshold when finalized recovery rejects this writer.
        expect(page.locator('#rec-draft-status')).to_contain_text('Active recovery saved:',timeout=15000)
        page.locator('#rec-stop').click()
        expect(page.locator('#rec-state')).to_have_text('Recording stopped.',timeout=10000)
        expect(page.locator('#rec-recovery')).to_contain_text('Another page changed recorder recovery',timeout=15000)
        assert page.evaluate('window.fixtureTracks.every(t=>t.readyState==="ended")')
        page.evaluate('window.fixtureContext.close()')
        with page.expect_download() as conflict_backup:
            page.locator('#rec-save').click()
        with wave.open(str(conflict_backup.value.path()),'rb') as audio:
            assert audio.getnframes()>0 and any(audio.readframes(audio.getnframes()))
        assert conflict_backup.value.path().read_bytes()!=committed
        expect(page.locator('#rec-draft-status')).to_contain_text('Recovered active recording:',timeout=15000)
        expect(page.locator('#rec-start')).to_be_disabled()
        with page.expect_download() as conflict_partial:
            page.locator('#rec-draft-download').click()
        conflict_partial_bytes=conflict_partial.value.path().read_bytes()
        with wave.open(str(conflict_partial.value.path()),'rb') as audio:
            assert audio.getnframes()>=audio.getframerate() and any(audio.readframes(audio.getnframes()))
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#rec-recovery')).to_contain_text('Recovered last locally saved take.')
        with page.expect_download() as winner:
            page.locator('#rec-save').click()
        assert winner.value.path().read_bytes()==committed, 'stale capture must not overwrite winning take'
        expect(page.locator('#rec-draft-status')).to_contain_text('Recovered active recording:',timeout=15000)
        expect(page.locator('#rec-start')).to_be_disabled()
        with page.expect_download() as reopened_conflict_partial:
            page.locator('#rec-draft-download').click()
        assert reopened_conflict_partial.value.path().read_bytes()==conflict_partial_bytes
        page.locator('#rec-draft-discard').click()
        expect(page.locator('#rec-draft-status')).to_have_text('No active recovery pending.')
        expect(page.locator('#rec-start')).to_be_enabled()
        # Corrupt only the newest snapshot using a native transaction; the previous original must survive.
        page.evaluate("""async () => {
            const {RecorderRecoveryStore,RECORDER_RECOVERY_STORE}=await import('/src/core/recorder-recovery.js');
            const store=new RecorderRecoveryStore(),db=await store.database();
            await new Promise((resolve,reject)=>{
                const tx=db.transaction(RECORDER_RECOVERY_STORE,'readwrite');
                tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
                const table=tx.objectStore(RECORDER_RECOVERY_STORE),get=table.get('standalone');
                get.onsuccess=()=>{const record=get.result;record.latest.bytes=new ArrayBuffer(1);table.put(record,'standalone');};
            });
            await store.close();
        }""")
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#rec-recovery')).to_contain_text('Recovered previous valid take')
        with page.expect_download() as fallback:
            page.locator('#rec-save').click()
        assert fallback.value.path().read_bytes()==original
        quota=page.evaluate("""async () => {
            const {RecorderRecoveryStore}=await import('/src/core/recorder-recovery.js');
            const store=new RecorderRecoveryStore(),before=await store.read();
            const put=IDBObjectStore.prototype.put;let code;
            try {
                IDBObjectStore.prototype.put=function(){throw new DOMException('Injected quota','QuotaExceededError');};
                await store.save(await before.take.wav.arrayBuffer(),before.token);
            } catch(error){code=error.code;}
            finally{IDBObjectStore.prototype.put=put;}
            const after=await store.read();await store.close();
            const a=new Uint8Array(before.snapshot.bytes),b=new Uint8Array(after.snapshot.bytes);
            return {code,unchanged:before.token===after.token&&after.recoveredPrevious&&
              a.length===b.length&&a.every((v,i)=>v===b[i])};
        }""")
        assert quota=={'code':'quota-exceeded','unchanged':True},quota
        print('Recorder native recovery: stale writer rejected, portable WAV retained, previous snapshot and injected quota rollback: passed',flush=True)
        # Exercise a real suspended capture AudioContext and injected track-ended event.
        # Capture the actual application context, not the fixture oscillator context.
        page.evaluate(fixture)
        page.evaluate("""() => {
            const proto=AudioContext.prototype, create=proto.createMediaStreamSource;
            proto.createMediaStreamSource=function(stream){
                window.captureContext=this;
                return create.call(this,stream);
            };
        }""")
        page.locator('#rec-start').click()
        expect(page.locator('#rec-state')).to_have_text('Recording',timeout=15000)
        minimum=heard_frames(page)
        page.evaluate('window.captureContext.suspend()')
        expect(page.locator('#rec-state')).to_have_text('Recording interrupted; captured portion retained.',timeout=2500)
        assert page.evaluate('window.fixtureTracks.every(t=>t.readyState==="ended")')
        page.evaluate('window.fixtureContext.close()')
        expect(page.locator('#rec-feedback')).to_contain_text('Audio device interrupted')
        expect(page.locator('#rec-recovery')).to_contain_text('Local recovery saved.',timeout=15000)
        with page.expect_download() as interrupted:
            page.locator('#rec-save').click()
        with wave.open(str(interrupted.value.path()),'rb') as audio:
            assert audio.getnframes()>=minimum and any(audio.readframes(audio.getnframes()))
        # Repeat with the input track's ended event; stop() itself does not dispatch ended.
        page.locator('#rec-start').click()
        expect(page.locator('#rec-state')).to_have_text('Recording',timeout=15000)
        minimum=heard_frames(page)
        page.evaluate("""() => {
            const track=window.fixtureTracks[0];
            track.stop();track.dispatchEvent(new Event('ended'));
        }""")
        expect(page.locator('#rec-state')).to_have_text('Recording interrupted; captured portion retained.',timeout=10000)
        assert page.evaluate('window.fixtureTracks.every(t=>t.readyState==="ended")')
        page.evaluate('window.fixtureContext.close()')
        expect(page.locator('#rec-feedback')).to_contain_text('Input disconnected')
        expect(page.locator('#rec-recovery')).to_contain_text('Local recovery saved.',timeout=15000)
        with page.expect_download() as disconnected:
            page.locator('#rec-save').click()
        with wave.open(str(disconnected.value.path()),'rb') as audio:
            assert audio.getnframes()>=minimum and any(audio.readframes(audio.getnframes()))
        print('Recorder native context suspension and injected input-ended event retain confirmed PCM and release tracks: passed',flush=True)
        # Explicit stop() does not require an ended event. Verify the state watchdog
        # independently of event delivery, without weakening the injected-event case.
        page.locator('#rec-start').click()
        expect(page.locator('#rec-state')).to_have_text('Recording',timeout=15000)
        minimum=heard_frames(page)
        page.evaluate('window.fixtureTracks.forEach(t=>t.stop())')
        assert page.evaluate('window.fixtureTracks.every(t=>t.readyState==="ended")')
        expect(page.locator('#rec-state')).to_have_text('Recording interrupted; captured portion retained.',timeout=2500)
        expect(page.locator('#rec-feedback')).to_contain_text('Input disconnected')
        page.evaluate('window.fixtureContext.close()')
        expect(page.locator('#rec-recovery')).to_contain_text('Local recovery saved.',timeout=15000)
        with page.expect_download() as stopped_track:
            page.locator('#rec-save').click()
        with wave.open(str(stopped_track.value.path()),'rb') as audio:
            assert audio.getnframes()>=minimum and any(audio.readframes(audio.getnframes()))
        print('Recorder stopped input without ended event retains confirmed PCM: passed',flush=True)
        # Deny only recorder database opens in a new document, then prove the
        # committed take survives while a new take remains independently downloadable.
        denied=context.new_page()
        denied.add_init_script('('+fixture+')()')
        denied.add_init_script("""(() => {
            const open=IDBFactory.prototype.open;
            IDBFactory.prototype.open=function(name,...args){
                if(name==='daewaeb-recorder-recovery'){
                    window.recorderStorageDenied=true;
                    throw new DOMException('Injected storage denial','SecurityError');
                }
                return open.call(this,name,...args);
            };
        })()""")
        denied.goto(origin+'/recorder/',wait_until='domcontentloaded')
        expect(denied.locator('#rec-state')).to_contain_text('Ready.')
        expect(denied.locator('#rec-recovery')).to_contain_text('Local recovery unavailable')
        assert denied.evaluate('window.recorderStorageDenied===true')
        denied.evaluate(fixture)
        denied.locator('#rec-start').click()
        expect(denied.locator('#rec-state')).to_have_text('Recording',timeout=15000)
        heard_frames(denied)
        # Finalized storage denial does not deny the separate active draft store.
        # Require the draft to exist instead of depending on a sub-second capture.
        expect(denied.locator('#rec-draft-status')).to_contain_text('Active recovery saved:',timeout=15000)
        denied.locator('#rec-stop').click()
        expect(denied.locator('#rec-state')).to_have_text('Recording stopped.',timeout=10000)
        expect(denied.locator('#rec-recovery')).to_contain_text('stored audio has not been overwritten')
        assert denied.evaluate('window.fixtureTracks.every(t=>t.readyState==="ended")')
        denied.evaluate('window.fixtureContext.close()')
        with denied.expect_download() as portable:
            denied.locator('#rec-save').click()
        with wave.open(str(portable.value.path()),'rb') as audio:
            assert audio.getnframes()>0 and any(audio.readframes(audio.getnframes()))
        expect(denied.locator('#rec-draft-status')).to_contain_text('Recovered active recording:',timeout=15000)
        expect(denied.locator('#rec-start')).to_be_disabled()
        with denied.expect_download() as denied_partial:
            denied.locator('#rec-draft-download').click()
        denied_partial_bytes=denied_partial.value.path().read_bytes()
        with wave.open(str(denied_partial.value.path()),'rb') as audio:
            assert audio.getnframes()>=audio.getframerate() and any(audio.readframes(audio.getnframes()))
        denied.close()
        page.bring_to_front()
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#rec-recovery')).to_contain_text('Recovered last locally saved take.')
        with page.expect_download() as unchanged:
            page.locator('#rec-save').click()
        assert unchanged.value.path().read_bytes()==stopped_track.value.path().read_bytes()
        expect(page.locator('#rec-draft-status')).to_contain_text('Recovered active recording:',timeout=15000)
        expect(page.locator('#rec-start')).to_be_disabled()
        with page.expect_download() as reopened_denied_partial:
            page.locator('#rec-draft-download').click()
        assert reopened_denied_partial.value.path().read_bytes()==denied_partial_bytes
        page.locator('#rec-draft-discard').click()
        expect(page.locator('#rec-draft-status')).to_have_text('No active recovery pending.')
        expect(page.locator('#rec-start')).to_be_enabled()
        print('Recorder UI under injected storage denial: new portable WAV and unchanged committed take: passed',flush=True)
        print('Recorder failed finalized writes: retained partial WAV across reload, explicit discard and start gate: passed',flush=True)
        # Close the recorder without Stop after an acknowledged partial checkpoint.
        # A separate local checkpoint must not overwrite the previous finalized take.
        page.evaluate(fixture)
        page.locator('#rec-start').click()
        expect(page.locator('#rec-state')).to_have_text('Recording',timeout=15000)
        expect(page.locator('#rec-draft-status')).to_contain_text('Active recovery saved:',timeout=15000)
        page.close(run_before_unload=False)
        recovered=context.new_page()
        recovered.on('dialog',lambda dialog: dialog.accept())
        recovered.goto(origin+'/recorder/',wait_until='domcontentloaded')
        expect(recovered.locator('#rec-draft-status')).to_contain_text('Recovered active recording:',timeout=15000)
        expect(recovered.locator('#rec-start')).to_be_disabled()
        with recovered.expect_download() as old_take:
            recovered.locator('#rec-save').click()
        assert old_take.value.path().read_bytes()==stopped_track.value.path().read_bytes()
        with recovered.expect_download() as partial:
            recovered.locator('#rec-draft-download').click()
        with wave.open(str(partial.value.path()),'rb') as audio:
            assert audio.getnframes()>=audio.getframerate() and any(audio.readframes(audio.getnframes()))
        await_token=recovered.evaluate("""async () => {
            const {RecorderDraftStore}=await import('/src/core/recorder-draft.js');
            const store=new RecorderDraftStore();
            const result=await store.read();
            window.oldDraftToken=result.token;
            window.oldDraftBytes=await result.take.wav.arrayBuffer();
            await store.close();
            return !!window.oldDraftToken;
        }""")
        assert await_token
        recovered.locator('#rec-draft-discard').click()
        expect(recovered.locator('#rec-draft-status')).to_have_text('No active recovery pending.')
        assert recovered.evaluate("""async () => {
            const {RecorderDraftStore,RECORDER_DRAFT_DB,RECORDER_DRAFT_STORE}=await import('/src/core/recorder-draft.js');
            const store=new RecorderDraftStore();
            let rejected=false;
            try{await store.save(window.oldDraftBytes,window.oldDraftToken);}catch(e){rejected=e.code==='conflict';}
            const db=await store.database();
            const raw=await new Promise((resolve,reject)=>{
                const r=db.transaction(RECORDER_DRAFT_STORE).objectStore(RECORDER_DRAFT_STORE).get('standalone');
                r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
            });
            const result=await store.read();await store.close();
            return rejected && result.take===null && raw.latest.bytes===null && raw.previous===null;
        }""")
        recovered.reload(wait_until='domcontentloaded')
        expect(recovered.locator('#rec-draft-status')).to_have_text('No active recovery pending.')
        expect(recovered.locator('#rec-start')).to_be_enabled()
        print('Recorder partial recovery after closing capture: exact previous finalized WAV, non-silent partial WAV, explicit discard and stale-token rejection: passed',flush=True)
        # Hold partial cleanup after a successful finalized write. Its completion
        # acknowledgement must not allow a reload into a stale partial checkpoint.
        recovered.evaluate(fixture)
        recovered.evaluate("""async () => {
            const {RecorderDraftStore}=await import('/src/core/recorder-draft.js');
            const discard=RecorderDraftStore.prototype.discard;
            RecorderDraftStore.prototype.discard=async function(...args){
                await new Promise(resolve=>{window.releaseDraftCleanup=resolve;});
                return discard.apply(this,args);
            };
        }""")
        recovered.locator('#rec-start').click()
        expect(recovered.locator('#rec-state')).to_have_text('Recording',timeout=15000)
        expect(recovered.locator('#rec-draft-status')).to_contain_text('Active recovery saved:',timeout=15000)
        recovered.locator('#rec-stop').click()
        recovered.wait_for_function("typeof window.releaseDraftCleanup==='function'",timeout=15000)
        expect(recovered.locator('#rec-recovery')).to_have_text('Saving local recovery…')
        expect(recovered.locator('#rec-start')).to_be_disabled()
        recovered.evaluate('window.releaseDraftCleanup()')
        expect(recovered.locator('#rec-recovery')).to_contain_text('Local recovery saved.',timeout=15000)
        expect(recovered.locator('#rec-draft-status')).to_have_text('No active recovery pending.')
        expect(recovered.locator('#rec-start')).to_be_enabled()
        recovered.reload(wait_until='domcontentloaded')
        expect(recovered.locator('#rec-draft-status')).to_have_text('No active recovery pending.')
        expect(recovered.locator('#rec-start')).to_be_enabled()
        print('Recorder finalized recovery acknowledgement waits for partial cleanup: passed',flush=True)
        # Fail final WAV creation while the first active checkpoint is in flight.
        # The new recording gate must remain closed until its partial is visible.
        recovered.evaluate(fixture)
        with recovered.expect_download() as before_failure:
            recovered.locator('#rec-save').click()
        finalized_bytes=before_failure.value.path().read_bytes()
        recovered.evaluate("""async () => {
            const {RecorderDraftStore}=await import('/src/core/recorder-draft.js');
            const {RecorderTake}=await import('/src/core/recorder-take.js');
            const save=RecorderDraftStore.prototype.save;
            RecorderDraftStore.prototype.save=async function(bytes,...args){
                if(bytes!==null)await new Promise(resolve=>{window.releaseFailedDraft=resolve;});
                return save.call(this,bytes,...args);
            };
            RecorderTake.prototype.finish=function(){throw new Error('Injected finalization failure');};
        }""")
        recovered.locator('#rec-start').click()
        expect(recovered.locator('#rec-state')).to_have_text('Recording',timeout=15000)
        recovered.wait_for_function("typeof window.releaseFailedDraft==='function'",timeout=15000)
        recovered.locator('#rec-stop').click()
        expect(recovered.locator('#rec-state')).to_have_text('Recording could not be finalized.',timeout=10000)
        expect(recovered.locator('#rec-feedback')).to_have_text('Injected finalization failure')
        expect(recovered.locator('#rec-start')).to_be_disabled()
        assert recovered.evaluate('window.fixtureTracks.every(t=>t.readyState==="ended")')
        recovered.evaluate('window.fixtureContext.close()')
        recovered.evaluate('window.releaseFailedDraft()')
        expect(recovered.locator('#rec-draft-status')).to_contain_text('Recovered active recording:',timeout=15000)
        expect(recovered.locator('#rec-start')).to_be_disabled()
        with recovered.expect_download() as failed_partial:
            recovered.locator('#rec-draft-download').click()
        partial_bytes=failed_partial.value.path().read_bytes()
        with wave.open(str(failed_partial.value.path()),'rb') as audio:
            assert audio.getnframes()>=audio.getframerate() and any(audio.readframes(audio.getnframes()))
        with recovered.expect_download() as preserved_final:
            recovered.locator('#rec-save').click()
        assert preserved_final.value.path().read_bytes()==finalized_bytes
        recovered.reload(wait_until='domcontentloaded')
        expect(recovered.locator('#rec-draft-status')).to_contain_text('Recovered active recording:',timeout=15000)
        with recovered.expect_download() as reopened_failed_partial:
            recovered.locator('#rec-draft-download').click()
        assert reopened_failed_partial.value.path().read_bytes()==partial_bytes
        with recovered.expect_download() as reopened_final:
            recovered.locator('#rec-save').click()
        assert reopened_final.value.path().read_bytes()==finalized_bytes
        recovered.locator('#rec-draft-discard').click()
        expect(recovered.locator('#rec-start')).to_be_enabled()
        print('Recorder finalization failure retains pending partial and exact finalized WAV: passed',flush=True)

        # A later checkpoint can fail after an older draft was acknowledged.
        # The available actions and instructions must agree, and reload must
        # recover the exact acknowledged bytes, not the rejected newer draft.
        recovered.evaluate(fixture)
        recovered.evaluate("""async () => {
            const {RecorderDraftStore}=await import('/src/core/recorder-draft.js');
            const {RecorderTake}=await import('/src/core/recorder-take.js');
            const save=RecorderDraftStore.prototype.save;
            let writes=0;
            RecorderDraftStore.prototype.save=async function(bytes,...args){
                if(bytes!==null && ++writes>1)throw new Error('Injected later draft failure');
                const token=await save.call(this,bytes,...args);
                if(bytes!==null)window.acknowledgedDraftDigest=Array.from(
                    new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
                    b=>b.toString(16).padStart(2,'0')).join('');
                return token;
            };
            RecorderTake.prototype.finish=function(){throw new Error('Injected finalization failure');};
        }""")
        recovered.locator('#rec-start').click()
        expect(recovered.locator('#rec-state')).to_have_text('Recording',timeout=15000)
        expect(recovered.locator('#rec-draft-status')).to_contain_text('Active recovery saved:',timeout=15000)
        expect(recovered.locator('#rec-draft-status')).to_contain_text('Injected later draft failure',timeout=20000)
        recovered.locator('#rec-stop').click()
        expect(recovered.locator('#rec-state')).to_have_text('Recording could not be finalized.',timeout=10000)
        expect(recovered.locator('#rec-draft-status')).to_contain_text('Download this partial recording before reloading.')
        expect(recovered.locator('#rec-draft-status')).to_contain_text('Discard is unavailable in this page.')
        expect(recovered.locator('#rec-draft-discard')).to_be_disabled()
        expect(recovered.locator('#rec-start')).to_be_disabled()
        expect(recovered.locator('#rec-draft-download')).to_be_enabled()
        assert recovered.evaluate('window.fixtureTracks.every(t=>t.readyState==="ended")')
        recovered.evaluate('window.fixtureContext.close()')
        import hashlib
        with recovered.expect_download() as acknowledged:
            recovered.locator('#rec-draft-download').click()
        acknowledged_bytes=acknowledged.value.path().read_bytes()
        assert hashlib.sha256(acknowledged_bytes).hexdigest()==recovered.evaluate('window.acknowledgedDraftDigest')
        with recovered.expect_download() as unchanged_final:
            recovered.locator('#rec-save').click()
        assert unchanged_final.value.path().read_bytes()==finalized_bytes
        recovered.reload(wait_until='domcontentloaded')
        expect(recovered.locator('#rec-draft-status')).to_contain_text('Download or explicitly discard before recording again.')
        expect(recovered.locator('#rec-draft-discard')).to_be_enabled()
        with recovered.expect_download() as acknowledged_reopen:
            recovered.locator('#rec-draft-download').click()
        assert acknowledged_reopen.value.path().read_bytes()==acknowledged_bytes
        recovered.locator('#rec-draft-discard').click()
        expect(recovered.locator('#rec-start')).to_be_enabled()
        print('Recorder later draft write failure: available actions, exact partial and finalized WAV, reload and discard: passed',flush=True)

    finally:
        context.close()


def check_arranger_preview_interruption(browser, origin):
    """Native Arranger interruption and explicit replay, with synthetic audio."""
    import hashlib
    import io
    import struct
    context = browser.new_context(accept_downloads=True)
    try:
        page = context.new_page()
        page.add_init_script("""(() => {
          const C=globalThis.AudioContext||globalThis.webkitAudioContext;
          const create=C.prototype.createBufferSource;
          window.arrPreviewProbe=[];
          C.prototype.createBufferSource=function(...args){
            const source=create.apply(this,args);
            window.arrPreviewProbe.push({context:this,source});
            return source;
          };
        })()""")
        page.goto(origin + '/arranger/', wait_until='domcontentloaded')
        output=io.BytesIO()
        with wave.open(output, 'wb') as wav:
            wav.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
            wav.writeframes(struct.pack('<h', 4096)*160000)
        expect(page.locator('#arr-import')).to_be_enabled(timeout=15000)
        page.locator('#arr-import').set_input_files({
            'name':'preview.wav', 'mimeType':'audio/wav', 'buffer':output.getvalue(),
        })
        expect(page.locator('#arr-info')).to_contain_text('160000 frames')
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.',timeout=15000)
        with page.expect_download() as before:
            page.locator('#arr-export').click()
        digest=hashlib.sha256(before.value.path().read_bytes()).hexdigest()
        page.locator('#arr-play').click()
        expect(page.locator('#arr-state')).to_have_text('Playing')
        assert page.evaluate('window.arrPreviewProbe.length===1 && window.arrPreviewProbe[0].context.state==="running"')
        page.evaluate("""async () => {
          window.arrOld=window.arrPreviewProbe[0];
          window.arrOldHandler=window.arrOld.context.onstatechange;
          await window.arrOld.context.suspend();
        }""")
        page.wait_for_function('window.arrOld.context.state==="closed"',timeout=10000)
        expect(page.locator('#arr-stop')).to_be_disabled()
        expect(page.locator('#arr-state')).to_have_text('Stopped')
        expect(page.locator('#arr-feedback')).to_contain_text('Audio preview interrupted.')
        assert page.evaluate("""async () => {
          const {context,source}=window.arrOld;
          return context.onstatechange===null && source.onended===null &&
            await context.resume().then(()=>false,()=>true);
        }""")
        page.locator('#arr-play').click()
        expect(page.locator('#arr-state')).to_have_text('Playing')
        assert page.evaluate("""() => {
          const next=window.arrPreviewProbe[1];
          window.arrOldHandler();
          return window.arrPreviewProbe.length===2 && next.context!==window.arrOld.context &&
            next.source!==window.arrOld.source && next.context.state==='running';
        }""")
        expect(page.locator('#arr-stop')).to_be_enabled()
        page.locator('#arr-stop').click()
        page.wait_for_function('window.arrPreviewProbe[1].context.state==="closed"',timeout=10000)
        expect(page.locator('#arr-stop')).to_be_disabled()
        with page.expect_download() as after:
            page.locator('#arr-export').click()
        assert hashlib.sha256(after.value.path().read_bytes()).hexdigest()==digest
        print('Arranger native preview interruption, explicit restart, stale callback isolation and exact WAV: passed',flush=True)
    finally:
        context.close()


def check_arranger(browser, origin):
    import io
    import struct
    context = browser.new_context(accept_downloads=True)
    try:
        page = context.new_page()
        # Opening a file over an arrangement that is in no file asks first; this check always agrees.
        asked = []
        def agree(dialog):
            asked.append(dialog.type)
            dialog.accept()
        context.on('dialog', agree)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(origin + '/arranger/', wait_until='domcontentloaded')
        def clip(value, name):
            output = io.BytesIO()
            with wave.open(output, 'wb') as wav:
                wav.setnchannels(1)
                wav.setsampwidth(2)
                wav.setframerate(8000)
                wav.writeframes(struct.pack('<h', value) * 8000)
            return {'name': name, 'mimeType': 'audio/wav', 'buffer': output.getvalue()}
        expect(page.locator('#arr-import')).to_be_enabled(timeout=15000)
        page.locator('#arr-import').set_input_files([clip(8192, 'a.wav'), clip(8192, 'b.wav')])
        expect(page.locator('#arr-info')).to_contain_text('2 clip(s)')
        page.locator('#arr-start-1').fill('4000')
        page.locator('#arr-start-1').press('Tab')
        expect(page.locator('#arr-info')).to_contain_text('12000 frames')
        with page.expect_download() as wav_download:
            page.locator('#arr-export').click()
        original = wav_download.value.path().read_bytes()
        with wave.open(io.BytesIO(original), 'rb') as wav:
            assert wav.getnframes() == 12000 and wav.getnchannels() == 2
            assert wav.getframerate() == 8000
            pcm = struct.unpack('<' + 'h' * 24000, wav.readframes(12000))
            assert pcm[0] > 0 and abs(pcm[8000] - pcm[0] * 2) <= 1
            assert pcm[16000] == pcm[0]
        page.locator('#arr-undo').click()
        expect(page.locator('#arr-start-1')).to_have_value('0')
        expect(page.locator('#arr-info')).to_contain_text('8000 frames')
        page.locator('#arr-start-1').fill('0')
        page.locator('#arr-start-1').press('Tab')
        expect(page.locator('#arr-redo')).to_be_enabled()
        page.locator('#arr-redo').click()
        expect(page.locator('#arr-start-1')).to_have_value('4000')
        # One timeline lane can be mixed without altering the other clip or its source.
        gain = page.get_by_role('slider', name='Gain for b.wav')
        pan = page.get_by_role('slider', name='Pan for b.wav')
        with page.expect_download() as dry_project:
            page.locator('#arr-save').click()
        gain.press('ArrowLeft')
        pan.press('End')
        page.get_by_role('button', name='Solo b.wav').click()
        expect(gain).to_have_attribute('aria-valuetext', '99%')
        expect(pan).to_have_attribute('aria-valuetext', '100% right')
        with page.expect_download() as mixed_audio:
            page.locator('#arr-export').click()
        with wave.open(str(mixed_audio.value.path()), 'rb') as wav:
            assert wav.getnframes() == 12000
            assert wav.readframes(4000) == bytes(4 * 4000)
            left, right = struct.unpack('<hh', wav.readframes(1))
            assert (left, right) == (0, int(8192 * .99 * 32767 / 32768)), (left, right)
        page.get_by_role('button', name='Mute b.wav').click()
        with page.expect_download() as muted:
            page.locator('#arr-export').click()
        with wave.open(str(muted.value.path()), 'rb') as wav:
            assert wav.readframes(12000) == bytes(4 * 12000)
        with page.expect_download() as mixed_project:
            page.locator('#arr-save').click()
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#arr-recovery')).to_contain_text('Recovered local arrangement.')
        expect(gain).to_have_value('99')
        expect(pan).to_have_value('100')
        expect(page.get_by_role('button', name='Mute b.wav')).to_have_attribute('aria-pressed', 'true')
        expect(page.get_by_role('button', name='Solo b.wav')).to_have_attribute('aria-pressed', 'true')
        gain.press('End')
        page.locator('#arr-undo').click()
        expect(gain).to_have_value('99')
        page.locator('#arr-redo').click()
        expect(gain).to_have_value('100')
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        page.locator('#arr-open').set_input_files(str(mixed_project.value.path()))
        expect(gain).to_have_value('99')
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        page.locator('#arr-open').set_input_files(str(dry_project.value.path()))
        expect(gain).to_have_value('100')
        expect(pan).to_have_value('0')
        with page.expect_download() as reset_mix:
            page.locator('#arr-export').click()
        assert reset_mix.value.path().read_bytes() == original
        print('Arranger clip mix: gain, pan, mute, solo, exact PCM, history, recovery and portable reopen: passed', flush=True)
        page.get_by_role('button', name='Remove b.wav').click()
        expect(page.locator('#arr-info')).to_contain_text('1 clip(s)')
        page.locator('#arr-undo').click()
        expect(page.locator('#arr-start-1')).to_have_value('4000')
        with page.expect_download() as undone:
            page.locator('#arr-export').click()
        assert undone.value.path().read_bytes() == original
        page.locator('#arr-start-1').fill('5000')
        page.locator('#arr-start-1').press('Tab')
        expect(page.locator('#arr-redo')).to_be_disabled()
        page.locator('#arr-undo').click()
        expect(page.locator('#arr-start-1')).to_have_value('4000')
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        print('Arranger history: offsets, no-op redo retention, remove/undo, exact PCM and branching: passed', flush=True)
        # Trim source frames without rewriting original WAV or moving the timeline start.
        page.locator('#arr-trim-from-1').fill('2000')
        page.locator('#arr-trim-to-1').fill('6000')
        page.locator('#arr-trim-apply-1').click()
        expect(page.locator('#arr-start-1')).to_have_value('4000')
        expect(page.locator('#arr-info')).to_contain_text('8000 frames')
        expect(page.locator('#arr-clip-1 svg')).to_have_attribute('data-from','2000')
        expect(page.locator('#arr-clip-1 svg')).to_have_attribute('data-to','6000')
        with page.expect_download() as trim_export:
            page.locator('#arr-export').click()
        trimmed = trim_export.value.path().read_bytes()
        with wave.open(io.BytesIO(trimmed), 'rb') as audio, wave.open(io.BytesIO(original), 'rb') as source_audio:
            assert audio.getnframes() == 8000
            assert audio.readframes(8000) == source_audio.readframes(8000)
        with page.expect_download() as trim_backup:
            page.locator('#arr-save').click()
        assert trim_backup.value.path().read_bytes().startswith(b'DWARR002')
        page.locator('#arr-undo').click()
        with page.expect_download() as trim_undone:
            page.locator('#arr-export').click()
        assert trim_undone.value.path().read_bytes() == original
        page.locator('#arr-redo').click()
        expect(page.locator('#arr-trim-from-1')).to_have_value('2000')
        expect(page.locator('#arr-trim-to-1')).to_have_value('6000')
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#arr-recovery')).to_contain_text('Recovered local arrangement.')
        expect(page.locator('#arr-trim-from-1')).to_have_value('2000')
        expect(page.locator('#arr-trim-to-1')).to_have_value('6000')
        with page.expect_download() as trim_restored:
            page.locator('#arr-export').click()
        assert trim_restored.value.path().read_bytes() == trimmed
        page.locator('#arr-open').set_input_files(str(trim_backup.value.path()))
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        page.locator('#arr-import').set_input_files(clip(4096,'c.wav'))
        expect(page.locator('#arr-info')).to_contain_text('3 clip(s)')
        expect(page.locator('#arr-trim-from-1')).to_have_value('2000')
        expect(page.locator('#arr-trim-to-1')).to_have_value('6000')
        page.locator('#arr-undo').click()
        expect(page.locator('#arr-info')).to_contain_text('2 clip(s)')
        page.locator('#arr-trim-to-1').fill('1000')
        page.locator('#arr-trim-apply-1').click()
        expect(page.locator('#arr-feedback')).to_contain_text('Invalid clip source range.')
        with page.expect_download() as trim_invalid:
            page.locator('#arr-export').click()
        assert trim_invalid.value.path().read_bytes() == trimmed
        page.locator('#arr-trim-from-1').fill('0')
        page.locator('#arr-trim-to-1').fill('8000')
        page.locator('#arr-trim-apply-1').click()
        expect(page.locator('#arr-info')).to_contain_text('12000 frames')
        with page.expect_download() as trim_reset:
            page.locator('#arr-export').click()
        assert trim_reset.value.path().read_bytes() == original
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        print('Arranger trim: anchored range, exact PCM, undo/redo, V2 recovery, import retention, invalid range and reset: passed', flush=True)
        # Split the second clip at an interior source frame; adjacency must sound identical.
        page.locator('#arr-split-frame-1').fill('4000')
        page.locator('#arr-split-1').click()
        expect(page.locator('#arr-info')).to_contain_text('3 clip(s)')
        expect(page.locator('#arr-start-2')).to_have_value('8000')
        expect(page.locator('#arr-trim-from-2')).to_have_value('4000')
        expect(page.locator('#arr-clip-1 svg')).to_have_attribute('data-to','4000')
        expect(page.locator('#arr-clip-2 svg')).to_have_attribute('data-from','4000')
        with page.expect_download() as split_export:
            page.locator('#arr-export').click()
        assert split_export.value.path().read_bytes() == original
        with page.expect_download() as split_backup:
            page.locator('#arr-save').click()
        split_bytes=split_backup.value.path().read_bytes()
        assert split_bytes.startswith(b'DWARR003')
        page.locator('#arr-undo').click()
        expect(page.locator('#arr-info')).to_contain_text('2 clip(s)')
        page.locator('#arr-redo').click()
        expect(page.locator('#arr-info')).to_contain_text('3 clip(s)')
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#arr-recovery')).to_contain_text('Recovered local arrangement.')
        expect(page.locator('#arr-info')).to_contain_text('3 clip(s)')
        with page.expect_download() as split_restored:
            page.locator('#arr-save').click()
        assert split_restored.value.path().read_bytes() == split_bytes
        page.locator('#arr-import').set_input_files(clip(4096,'split-import.wav'))
        expect(page.locator('#arr-info')).to_contain_text('4 clip(s)')
        expect(page.locator('#arr-trim-from-2')).to_have_value('4000')
        page.locator('#arr-undo').click()
        expect(page.locator('#arr-info')).to_contain_text('3 clip(s)')
        page.locator('#arr-split-frame-2').fill('4000')
        page.locator('#arr-split-2').click()
        expect(page.locator('#arr-feedback')).to_contain_text('Split must be inside')
        with page.expect_download() as split_invalid:
            page.locator('#arr-export').click()
        assert split_invalid.value.path().read_bytes() == original
        # Return to the original two-clip fixture for later recovery assertions.
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        page.locator('#arr-open').set_input_files(str(trim_backup.value.path()))
        expect(page.locator('#arr-info')).to_contain_text('2 clip(s)')
        page.locator('#arr-trim-from-1').fill('0')
        page.locator('#arr-trim-to-1').fill('8000')
        page.locator('#arr-trim-apply-1').click()
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        print('Arranger split: shared source, exact PCM, history, V3 recovery, import and boundary rejection: passed', flush=True)
        # View controls are non-editing: show actual source waveform and keep PCM/history identical.
        expect(page.locator('#arr-clip-1 svg')).to_have_attribute('data-from','0')
        expect(page.locator('#arr-clip-1 svg')).to_have_attribute('data-to','8000')
        peaks = page.locator('#arr-clip-1 .arr-wave-peaks')
        before_path = peaks.get_attribute('d')
        assert before_path and before_path.count('M') == 512
        fit_width = page.locator('#arr-clip-1').evaluate('(el) => parseFloat(el.style.width)')
        undo_before = page.locator('#arr-undo').is_enabled()
        redo_before = page.locator('#arr-redo').is_enabled()
        page.locator('#arr-view').select_option('5')
        expect(page.locator('#arr-view-status')).to_contain_text('0.000–5.000 s')
        assert page.locator('#arr-clip-1').evaluate('(el) => parseFloat(el.style.width)') < fit_width
        page.locator('#arr-view-start').press('End')
        expect(page.locator('#arr-view-status')).to_contain_text('55.000–60.000 s')
        assert page.locator('#arr-clip-1').evaluate('(el) => parseFloat(el.style.left)') < 0
        page.locator('#arr-view').select_option('fit')
        expect(page.locator('#arr-view-start')).to_be_disabled()
        assert peaks.get_attribute('d') == before_path
        assert page.locator('#arr-undo').is_enabled() == undo_before
        assert page.locator('#arr-redo').is_enabled() == redo_before
        assert abs(page.locator('#arr-clip-1').evaluate('(el) => parseFloat(el.style.width)') - fit_width) < 1e-6
        with page.expect_download() as view_export:
            page.locator('#arr-export').click()
        assert view_export.value.path().read_bytes() == original
        print('Arranger waveform/zoom: 512 bounded source peaks, fit, keyboard pan, exact unchanged audio and history: passed', flush=True)
        # Real mouse movement previews only; cancel and release use the same frame scale.
        page.locator('#arr-view').select_option('5')
        drag_clip=page.locator('#arr-clip-1')
        drag_clip.scroll_into_view_if_needed()
        box=drag_clip.bounding_box()
        x=int(box['x']+box['width']/2)
        y=int(box['y']+box['height']/2)
        width=drag_clip.evaluate('(el) => el.parentElement.clientWidth')
        expected=4000+int(40*40000/width+.5)
        left=drag_clip.evaluate('(el) => el.style.left')
        page.mouse.move(x,y)
        page.mouse.down()
        page.mouse.move(x+40,y,steps=4)
        expect(drag_clip).to_have_class('arr-clip arr-dragging')
        assert drag_clip.evaluate('(el) => el.style.left') != left
        expect(page.locator('#arr-start-1')).to_have_value('4000')
        page.keyboard.press('Escape')
        page.mouse.up()
        expect(drag_clip).to_have_class('arr-clip')
        assert drag_clip.evaluate('(el) => el.style.left') == left
        expect(page.locator('#arr-start-1')).to_have_value('4000')
        # Cancel a second gesture through the browser pointer-cancel path.
        page.evaluate("""() => document.addEventListener('pointerdown',e=>{window.arrTestPointer=e.pointerId},{once:true,capture:true})""")
        page.mouse.move(x,y)
        page.mouse.down()
        page.mouse.move(x+40,y,steps=4)
        expect(drag_clip).to_have_class('arr-clip arr-dragging')
        drag_clip.evaluate("""el => el.dispatchEvent(new PointerEvent('pointercancel',{pointerId:window.arrTestPointer,bubbles:true}))""")
        expect(drag_clip).to_have_class('arr-clip')
        page.mouse.up()
        assert drag_clip.evaluate('(el) => el.style.left') == left
        expect(page.locator('#arr-start-1')).to_have_value('4000')
        with page.expect_download() as cancelled_drag:
            page.locator('#arr-export').click()
        assert cancelled_drag.value.path().read_bytes() == original
        # A completed multi-event drag must produce exactly one undo entry.
        # Download controls may have scrolled the clip out of the viewport.
        drag_clip.scroll_into_view_if_needed()
        box=drag_clip.bounding_box()
        x=int(box['x']+box['width']/2)
        y=int(box['y']+box['height']/2)
        assert drag_clip.evaluate('(el) => el.parentElement.clientWidth') == width
        page.mouse.move(x,y)
        page.mouse.down()
        page.mouse.move(x+40,y,steps=4)
        page.mouse.up()
        expect(page.locator('#arr-start-1')).to_have_value(str(expected))
        with page.expect_download() as dragged:
            page.locator('#arr-export').click()
        dragged_bytes=dragged.value.path().read_bytes()
        assert dragged_bytes != original
        page.locator('#arr-undo').click()
        expect(page.locator('#arr-start-1')).to_have_value('4000')
        with page.expect_download() as drag_undo:
            page.locator('#arr-export').click()
        assert drag_undo.value.path().read_bytes() == original
        page.locator('#arr-redo').click()
        expect(page.locator('#arr-start-1')).to_have_value(str(expected))
        with page.expect_download() as drag_redo:
            page.locator('#arr-export').click()
        assert drag_redo.value.path().read_bytes() == dragged_bytes
        page.locator('#arr-undo').click()
        expect(page.locator('#arr-start-1')).to_have_value('4000')
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        page.locator('#arr-view').select_option('fit')
        print('Arranger drag: preview, Escape/pointercancel rollback, one-step undo/redo and exact WAV parity: passed', flush=True)
        # Resize during an actual captured gesture; neither history nor audio may change.
        desktop = page.viewport_size
        page.locator('#arr-view').select_option('5')
        drag_clip.scroll_into_view_if_needed()
        box = drag_clip.bounding_box()
        x, y = int(box['x']+box['width']/2), int(box['y']+box['height']/2)
        undo_before = page.locator('#arr-undo').is_enabled()
        redo_before = page.locator('#arr-redo').is_enabled()
        page.mouse.move(x,y)
        page.mouse.down()
        page.mouse.move(x+30,y,steps=3)
        expect(drag_clip).to_have_class('arr-clip arr-dragging')
        page.set_viewport_size({'width':390,'height':800})
        expect(drag_clip).to_have_class('arr-clip')
        page.mouse.up()
        expect(page.locator('#arr-start-1')).to_have_value('4000')
        assert page.locator('#arr-undo').is_enabled() == undo_before
        assert page.locator('#arr-redo').is_enabled() == redo_before
        with page.expect_download() as resize_cancelled:
            page.locator('#arr-export').click()
        assert resize_cancelled.value.path().read_bytes() == original
        # Narrow rack: visible controls fit the viewport and retain 44px hit targets.
        for width in (320,390,768,1280):
            page.set_viewport_size({'width':width,'height':800})
            assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), width
            for selector in ('#arr-start-1','#arr-trim-from-1','#arr-trim-to-1',
                             '#arr-split-frame-1','#arr-trim-apply-1','#arr-view',
                             '#arr-view-start','#arr-export','#arr-save',
                             '#arr-gain-1','#arr-pan-1','#arr-mute-1','#arr-solo-1'):
                box=page.locator(selector).bounding_box()
                assert box and box['width'] >= 44 and box['height'] >= 44, (width,selector,box)
                assert box['x'] >= -1 and box['x']+box['width'] <= width+1, (width,selector,box)
        page.set_viewport_size({'width':390,'height':800})
        start = page.get_by_role('spinbutton',name='Start frame for b.wav',exact=True)
        expect(start).to_have_attribute('aria-describedby','arr-position-help')
        start.focus()
        start.press('ArrowUp')
        expect(start).to_have_value('4001')
        expect(start).to_be_focused()
        start.press('Tab')
        expect(page.locator('#arr-info')).to_contain_text('12001 frames')
        with page.expect_download() as keyboard_move:
            page.locator('#arr-export').click()
        assert keyboard_move.value.path().read_bytes() != original
        page.get_by_role('button',name='Undo',exact=True).press('Enter')
        expect(page.locator('#arr-start-1')).to_have_value('4000')
        with page.expect_download() as keyboard_undo:
            page.locator('#arr-export').click()
        assert keyboard_undo.value.path().read_bytes() == original
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        page.set_viewport_size(desktop)
        page.locator('#arr-view').select_option('fit')
        print('Arranger 320/390/768/1280 px, resize cancellation, hit targets, keyboard move and exact undo: passed', flush=True)
        # Chromium CDP touch emulation exercises trusted browser pointer events,
        # not physical touchscreen hardware. Separate storage from desktop fixture.
        if browser.browser_type.name == 'chromium':
            touch = browser.new_context(viewport={'width':390,'height':800},has_touch=True,accept_downloads=True)
            try:
                tp=touch.new_page()
                tp.on('pageerror', lambda error: errors.append(str(error)))
                tp.goto(origin+'/arranger/',wait_until='domcontentloaded')
                expect(tp.locator('#arr-import')).to_be_enabled(timeout=15000)
                tp.locator('#arr-import').set_input_files([clip(8192,'touch-a.wav'),clip(8192,'touch-b.wav')])
                expect(tp.locator('#arr-info')).to_contain_text('2 clip(s)')
                tp.locator('#arr-start-1').fill('4000')
                tp.locator('#arr-start-1').press('Tab')
                expect(tp.locator('#arr-info')).to_contain_text('12000 frames')
                with tp.expect_download() as touch_baseline:
                    tp.locator('#arr-export').click()
                assert touch_baseline.value.path().read_bytes() == original
                tp.locator('#arr-view').select_option('5')
                target=tp.locator('#arr-clip-1')
                target.scroll_into_view_if_needed()
                box=target.bounding_box()
                tx,ty=int(box['x']+box['width']/2),int(box['y']+box['height']/2)
                track_width=target.evaluate('(el) => el.parentElement.clientWidth')
                touch_expected=4000+int(30*40000/track_width+.5)
                target.evaluate("""el => el.addEventListener('pointerdown', e => {
                    el.dataset.testTouchType=e.pointerType;el.dataset.testTouchTrusted=String(e.isTrusted);
                })""")
                cdp=touch.new_cdp_session(tp)
                def gesture(kind,dx=0):
                    points=[] if kind in ('touchEnd','touchCancel') else [{'x':tx+dx,'y':ty,'id':1}]
                    cdp.send('Input.dispatchTouchEvent',{'type':kind,'touchPoints':points})
                gesture('touchStart')
                expect(target).to_have_attribute('data-test-touch-type','touch')
                expect(target).to_have_attribute('data-test-touch-trusted','true')
                gesture('touchMove',30)
                expect(target).to_have_class('arr-clip arr-dragging')
                expect(tp.locator('#arr-start-1')).to_have_value('4000')
                gesture('touchCancel')
                expect(target).to_have_class('arr-clip')
                expect(tp.locator('#arr-start-1')).to_have_value('4000')
                gesture('touchStart')
                gesture('touchMove',30)
                gesture('touchEnd')
                expect(tp.locator('#arr-start-1')).to_have_value(str(touch_expected))
                tp.locator('#arr-undo').click()
                expect(tp.locator('#arr-start-1')).to_have_value('4000')
                with tp.expect_download() as touch_undo:
                    tp.locator('#arr-export').click()
                assert touch_undo.value.path().read_bytes() == original
                print('Arranger Chromium emulated trusted touch: drag/cancel/commit/undo WAV parity: passed',flush=True)
            finally:
                touch.close()
        page.locator('#arr-play').click()
        expect(page.locator('#arr-state')).to_have_text('Playing', timeout=5000)
        page.locator('#arr-stop').click()
        expect(page.locator('#arr-state')).to_have_text('Stopped')
        with page.expect_download() as saved:
            page.locator('#arr-save').click()
        expect(page.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        reopened = context.new_page()
        reopened.on('pageerror', lambda error: errors.append(str(error)))
        reopened.goto(origin + '/arranger/', wait_until='domcontentloaded')
        expect(reopened.locator('#arr-recovery')).to_contain_text('Recovered local arrangement.')
        expect(reopened.locator('#arr-start-1')).to_have_value('4000')
        with reopened.expect_download() as recovered:
            reopened.locator('#arr-export').click()
        assert recovered.value.path().read_bytes() == original
        reopened.locator('#arr-open').set_input_files(str(saved.value.path()))
        expect(reopened.locator('#arr-start-1')).to_have_value('4000')
        with reopened.expect_download() as second:
            reopened.locator('#arr-export').click()
        assert second.value.path().read_bytes() == original
        assert not errors, errors
        print('Arranger: two clips, exact overlap timing, native preview and portable WAV parity: passed', flush=True)
        expect(reopened.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        reopened.locator('#arr-start-1').fill('6000')
        reopened.locator('#arr-start-1').press('Tab')
        expect(reopened.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        page.locator('#arr-start-1').fill('2000')
        page.locator('#arr-start-1').press('Tab')
        expect(page.locator('#arr-recovery')).to_contain_text('Another page changed', timeout=15000)
        with page.expect_download() as stale:
            page.locator('#arr-export').click()
        with wave.open(str(stale.value.path()), 'rb') as wav:
            assert wav.getnframes() == 10000
        with page.expect_download() as stale_backup:
            page.locator('#arr-save').click()
        assert stale_backup.value.path().read_bytes().startswith(b'DWARR001')
        with reopened.expect_download() as winning:
            reopened.locator('#arr-export').click()
        winner = winning.value.path().read_bytes()
        fresh = context.new_page()
        fresh.on('pageerror', lambda error: errors.append(str(error)))
        fresh.goto(origin + '/arranger/', wait_until='domcontentloaded')
        expect(fresh.locator('#arr-start-1')).to_have_value('6000')
        with fresh.expect_download() as recovered_winner:
            fresh.locator('#arr-export').click()
        assert recovered_winner.value.path().read_bytes() == winner
        fresh.get_by_role('button', name='Remove a.wav').click()
        fresh.get_by_role('button', name='Remove b.wav').click()
        expect(fresh.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        fresh.reload(wait_until='domcontentloaded')
        expect(fresh.locator('#arr-recovery')).to_contain_text('Recovered local arrangement.')
        expect(fresh.locator('#arr-info')).to_have_text('Import audio to begin.')
        expect(fresh.locator('#arr-export')).to_be_disabled()
        assert not errors, errors
        print('Arranger recovery: exact restored audio, stale writer rejected, winning bytes and empty checkpoint: passed', flush=True)
        denied = context.new_page()
        denied.on('pageerror', lambda error: errors.append(str(error)))
        denied.add_init_script("""Object.defineProperty(IDBFactory.prototype, 'open', {
            configurable:true, value(){throw new DOMException('Injected denial','SecurityError');}
        })""")
        denied.goto(origin + '/arranger/', wait_until='domcontentloaded')
        expect(denied.locator('#arr-recovery')).to_contain_text('Local recovery unavailable:')
        expect(denied.locator('#arr-import')).to_be_enabled()
        denied.locator('#arr-import').set_input_files(clip(8192,'manual.wav'))
        expect(denied.locator('#arr-info')).to_contain_text('1 clip(s)')
        with denied.expect_download() as manual:
            denied.locator('#arr-save').click()
        assert manual.value.path().read_bytes().startswith(b'DWARR001')
        with denied.expect_download() as audio:
            denied.locator('#arr-export').click()
        with wave.open(str(audio.value.path()), 'rb') as wav:
            assert wav.getnframes() == 8000 and any(wav.readframes(8000))
        fresh.reload(wait_until='domcontentloaded')
        expect(fresh.locator('#arr-info')).to_have_text('Import audio to begin.')
        expect(fresh.locator('#arr-recovery')).to_contain_text('Recovered local arrangement.')
        assert not errors, errors
        print('Arranger storage denial: portable backup and audio export remain available; committed empty state unchanged: passed', flush=True)
        # Commit two distinct snapshots, then corrupt the newest with a real IDB transaction.
        fresh.locator('#arr-open').set_input_files(str(saved.value.path()))
        expect(fresh.locator('#arr-start-1')).to_have_value('4000')
        expect(fresh.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        fresh.locator('#arr-start-1').fill('6000')
        fresh.locator('#arr-start-1').press('Tab')
        expect(fresh.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        corrupt_token = fresh.evaluate("""async () => {
            const {ArrangementRecoveryStore, ARRANGER_RECOVERY_STORE} =
                await import('/src/core/arranger-recovery.js');
            const store = new ArrangementRecoveryStore(), db = await store.database();
            let token;
            await new Promise((resolve, reject) => {
                const tx = db.transaction(ARRANGER_RECOVERY_STORE, 'readwrite');
                tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
                const table = tx.objectStore(ARRANGER_RECOVERY_STORE), get = table.get('standalone');
                get.onsuccess = () => {
                    const record = get.result;
                    token = record.token;
                    record.latest.bytes = new ArrayBuffer(1);
                    table.put(record, 'standalone');
                };
            });
            await store.close();
            return token;
        }""")
        assert corrupt_token
        fresh.reload(wait_until='domcontentloaded')
        expect(fresh.locator('#arr-recovery')).to_contain_text('Recovered previous valid arrangement')
        expect(fresh.locator('#arr-start-1')).to_have_value('4000')
        with fresh.expect_download() as fallback:
            fresh.locator('#arr-export').click()
        assert fallback.value.path().read_bytes() == original
        with fresh.expect_download() as fallback_portable:
            fresh.locator('#arr-save').click()
        assert fallback_portable.value.path().read_bytes() == saved.value.path().read_bytes()
        # Inject quota failure into the UI write, not merely the storage adapter.
        fresh.evaluate("""() => {
            const put = IDBObjectStore.prototype.put;
            IDBObjectStore.prototype.put = function(...args) {
                if (this.name === 'arrangements')
                    throw new DOMException('Injected quota', 'QuotaExceededError');
                return put.apply(this, args);
            };
        }""")
        fresh.locator('#arr-start-1').fill('2000')
        fresh.locator('#arr-start-1').press('Tab')
        expect(fresh.locator('#arr-recovery')).to_contain_text('Local media recovery storage is full.', timeout=15000)
        with fresh.expect_download() as quota_wav:
            fresh.locator('#arr-export').click()
        with wave.open(str(quota_wav.value.path()), 'rb') as audio:
            assert audio.getnframes() == 10000 and any(audio.readframes(10000))
        with fresh.expect_download() as quota_portable:
            fresh.locator('#arr-save').click()
        assert quota_portable.value.path().read_bytes().startswith(b'DWARR001')
        verifier = context.new_page()
        verifier.on('pageerror', lambda error: errors.append(str(error)))
        verifier.goto(origin + '/arranger/', wait_until='domcontentloaded')
        expect(verifier.locator('#arr-recovery')).to_contain_text('Recovered previous valid arrangement')
        expect(verifier.locator('#arr-start-1')).to_have_value('4000')
        assert verifier.evaluate("""async token => {
            const {ArrangementRecoveryStore} = await import('/src/core/arranger-recovery.js');
            const store = new ArrangementRecoveryStore(), result = await store.read();
            await store.close();
            return result.token === token && result.recoveredPrevious;
        }""", corrupt_token)
        with verifier.expect_download() as unchanged:
            verifier.locator('#arr-export').click()
        assert unchanged.value.path().read_bytes() == original
        # A successful new checkpoint after fallback must fence the corrupt revision and repair latest.
        verifier.locator('#arr-start-1').fill('2000')
        verifier.locator('#arr-start-1').press('Tab')
        expect(verifier.locator('#arr-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        verifier.reload(wait_until='domcontentloaded')
        expect(verifier.locator('#arr-recovery')).to_contain_text('Recovered local arrangement.')
        expect(verifier.locator('#arr-start-1')).to_have_value('2000')
        with verifier.expect_download() as repaired:
            verifier.locator('#arr-export').click()
        assert repaired.value.path().read_bytes() == quota_wav.value.path().read_bytes()
        assert not errors, errors
        assert asked.count('confirm') == 4, asked  # not for a file opened right after another file, nor over an empty page
        print('Arranger native fault recovery: exact prior WAV and package, UI quota rollback, unchanged token and successful repair: passed', flush=True)
    finally:
        context.close()

def check_bridge_portable_bundle(browser, origin):
    """Exercise Bridge bundle roundtrips, guarded attachment, locked reload and peer completeness."""
    context = browser.new_context(accept_downloads=True)
    try:
        errors = []
        page = context.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        open_rack(page, origin, session='portable-bundle')
        open_studio(page)
        expect(page.locator('#owner-label')).to_have_text('Session owner', timeout=SLOW)
        page.locator('#project-name').fill('Portable bundle fixture')
        page.locator('#project-name').press('Tab')
        with page.expect_download() as saved:
            page.locator('#save-bundle').click()
        assert saved.value.suggested_filename.endswith('.daewaeb-bridge')
        original = saved.value.path().read_bytes()
        assert original.startswith(b'DWBRG001')
        assert struct.unpack_from('<I', original, 12)[0] == 0
        page.locator('#project-name').fill('Later project edit')
        page.locator('#project-name').press('Tab')
        page.locator('#bundle-file').set_input_files({
            'name':'backup.daewaeb-bridge', 'mimeType':'application/octet-stream', 'buffer':original})
        expect_notice(page, 'Project-only bundle loaded.')
        expect(page.locator('#project-name')).to_have_value('Portable bundle fixture')
        with page.expect_download() as reopened:
            page.locator('#save-bundle').click()
        assert reopened.value.path().read_bytes() == original
        # Real nested media fixture, not an invalid empty media section.
        media = bytes(page.evaluate("""async () => {
            const {createProject} = await import('/src/core/project.js');
            const {encodeBridgeBundle} = await import('/src/core/bridge-bundle.js');
            const {bridgeMediaFixture} = await import('/tests/bridge-media-fixture.js');
            return Array.from(new Uint8Array(encodeBridgeBundle(createProject(), await bridgeMediaFixture())));
        }"""))
        for invalid, message in [(media, 'contains audio media'), (original[:-1], 'Invalid Bridge bundle')]:
            page.locator('#bundle-file').set_input_files({
                'name':'unsupported.daewaeb-bridge', 'mimeType':'application/octet-stream', 'buffer':invalid})
            expect_notice(page, message)
            expect(page.locator('#project-name')).to_have_value('Portable bundle fixture')
        with page.expect_download() as preserved:
            page.locator('#save-bundle').click()
        assert preserved.value.path().read_bytes() == original
        # Undo is the rack bar's one affordance; the modal dialog keeps the rack inert, so close it first.
        close_studio(page)
        page.locator('#rack-undo').click()
        open_studio(page)
        expect(page.locator('#project-name')).to_have_value('Later project edit', timeout=SLOW)
        assert not errors, errors
        print('Bridge project-only bundle UI: exact portable roundtrip, media/corruption rejection, preserved undo: passed', flush=True)
        page.locator('#checkpoint').click()
        expect(page.locator('#migrate-recovery')).to_be_enabled()
        page.once('dialog', lambda dialog: dialog.dismiss())
        page.locator('#migrate-recovery').click()
        expect(page.locator('#migrate-recovery')).to_be_enabled()
        page.once('dialog', lambda dialog: dialog.accept())
        page.locator('#migrate-recovery').click()
        expect_notice(page, 'Recovery migrated.')
        expect(page.locator('#migrate-recovery')).to_be_hidden()
        expect(page.locator('#project-name')).to_have_value('Later project edit')
        expect(page.locator('#latest-time')).to_contain_text('time unavailable', timeout=SLOW)
        assert not errors, errors
        print('Bridge migration UI: cancel, confirm and combined authority indicator: passed', flush=True)

        # Loop is a toggle key on the Bridge faceplate (aria-pressed); a mix can only attach with loop off.
        close_studio(page)
        expect(bridge_key(page, 'loop')).to_have_attribute('aria-pressed', 'true')
        bridge_key(page, 'loop').click()
        expect(bridge_key(page, 'loop')).to_have_attribute('aria-pressed', 'false')
        open_studio(page)
        expect(page.locator('#attach-mix')).to_be_enabled(timeout=SLOW)
        mix = bytes(page.evaluate("""async () => {
            const {bridgeMediaFixture} = await import('/tests/bridge-media-fixture.js');
            return Array.from(new Uint8Array(await bridgeMediaFixture()));
        }"""))
        page.locator('#mix-file').set_input_files({
            'name':'Imported.daewaeb-mix', 'mimeType':'application/octet-stream','buffer':mix})
        expect_notice(page, 'Mix attached.')
        expect(page.locator('#save')).to_be_disabled(timeout=SLOW)
        close_studio(page)
        # The cumulative media-loop implementation supports native-speed looping
        # with attached media. Prove that the real Rack key reaches that contract,
        # then restore the original state for the byte-exact bundle checks below.
        loop_key = bridge_key(page, 'loop')
        expect(loop_key).not_to_have_attribute('aria-disabled', 'true', timeout=SLOW)
        loop_key.click()
        expect(loop_key).to_have_attribute('aria-pressed', 'true')
        assert page.evaluate('window.__dawRack.project.transport.loop') is True
        loop_key.click()
        expect(loop_key).to_have_attribute('aria-pressed', 'false')
        assert page.evaluate('window.__dawRack.project.transport.loop') is False
        open_studio(page)
        peer = context.new_page()
        peer.goto(origin + '/mixer/?session=portable-bundle', wait_until='domcontentloaded')
        expect(peer.locator('#connection-state')).to_have_text('Standalone')
        peer.locator('#connect').click()
        expect(peer.locator('#connection-state')).to_have_text('Bridge connected')
        expect(peer.locator('#detach')).to_be_disabled()
        expect(peer.locator('#save-project')).to_be_disabled()
        expect(peer.locator('#export-wav')).to_be_disabled()
        # Keep the native start path and the real playing assertion. Retain
        # evidence if a headless audio device remains suspended, startup fails,
        # or this short non-looping fixture finishes before the UI is observed.
        page.evaluate("""async () => {
            const {AudioEngine} = await import('/src/core/engine.js');
            const start = AudioEngine.prototype.start;
            AudioEngine.prototype.start = function (...args) {
                AudioEngine.prototype.start = start;
                const engine = window.bridgePlaybackEngine = this;
                const events = window.bridgePlaybackEvents = [];
                const record = (phase, error = null) => {
                    const stats = engine.getStats();
                    events.push({phase, error, at:performance.now(),
                        contextState:engine.context?.state ?? null,
                        currentTime:engine.context?.currentTime ?? null,
                        playing:stats.playing, beat:stats.beat,
                        scheduledEvents:stats.scheduledEvents});
                    if (events.length > 32) events.shift();
                };
                engine.addEventListener('statechange', () => record('engine-statechange'));
                record('start-requested');
                const result = start.apply(this, args);
                record('start-returned');
                engine.context?.addEventListener('statechange', () => record('context-statechange'));
                result.then(() => record('start-resolved'), error => record('start-rejected', error.message));
                return result;
            };
        }""")
        # Transport lives on the Bridge faceplate; the modal Studio dialog would keep the rack inert.
        close_studio(page)
        bridge_key(page, 'play').click()
        try:
            expect(bridge_lamp(page, 'play')).to_have_attribute('data-on', '1', timeout=SLOW)
        except AssertionError:
            diagnostics = page.evaluate("""() => ({
                visibility:document.visibilityState, focused:document.hasFocus(),
                tray:window.__dawRack.tray, badge:document.getElementById('owner-badge')?.textContent,
                audio:window.__dawRack.audio, rackStats:window.__dawRack.stats(),
                lamps:Object.fromEntries(['play','pause','stop'].map(action => [action,
                    document.querySelector('.dwb-unit[data-device="bridge"] .dwb-cell:has(> .dwb-btn[data-action="' + action + '"]) > .dwb-led')?.dataset.on])),
                stats:window.bridgePlaybackEngine?.getStats(),
                events:window.bridgePlaybackEvents ?? []
            })""")
            print('Bridge native playback failure diagnostics: ' + json.dumps(diagnostics), flush=True)
            raise
        bridge_key(page, 'stop').click()
        open_studio(page)
        with page.expect_download() as backup:
            page.locator('#save-bundle').click()
        attached = backup.value.path().read_bytes()
        assert struct.unpack_from('<I', attached, 12)[0] == len(mix) and attached.endswith(mix)
        with page.expect_download() as current_wav:
            page.locator('#export-wav').click()
        with page.expect_download() as bundle_wav:
            page.locator('#render-bundle-file').set_input_files({
                'name':'Saved.daewaeb-bridge', 'mimeType':'application/octet-stream','buffer':attached})
        assert current_wav.value.path().read_bytes() == bundle_wav.value.path().read_bytes()

        page.reload(wait_until='domcontentloaded')
        page.evaluate('window.__dawRack.ready')
        expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=SLOW)
        open_studio(page)
        expect(page.locator('#owner-label')).to_have_text('Session owner', timeout=SLOW)
        expect(page.locator('#detach-mix')).to_be_enabled(timeout=SLOW)
        expect(bridge_lamp(page, 'play')).to_have_attribute('data-on', '0')
        with page.expect_download() as recovered:
            page.locator('#save-bundle').click()
        assert recovered.value.path().read_bytes() == attached
        # The closing document may not deliver its BroadcastChannel 'closed'
        # message on reload (observed on Firefox). The client's default 8 s
        # heartbeat timeout is checked every 1 s; a 5 s locator wait cannot
        # qualify that supported fallback. Keep the disconnect assertion.
        expect(peer.locator('#connection-state')).to_have_text('Bridge disconnected', timeout=12000)
        expect(peer.locator('#detach')).to_be_disabled()
        expect(peer.locator('#save-project')).to_be_disabled()
        expect(peer.locator('#export-wav')).to_be_disabled()
        peer.locator('#connect').click()
        expect(peer.locator('#connection-state')).to_have_text('Bridge connected')
        page.locator('#detach-mix').click()
        expect_notice(page, 'Mix detached.')
        expect(peer.locator('#detach')).to_be_enabled()
        close_studio(page)
        page.locator('#rack-undo').click()
        expect(peer.locator('#detach')).to_be_disabled()
        page.locator('#rack-redo').click()
        expect(peer.locator('#detach')).to_be_enabled()
        peer.locator('#detach').click()
        expect(peer.locator('#connection-state')).to_have_text('Standalone')
        open_studio(page)
        page.locator('#bundle-file').set_input_files({
            'name':'Saved.daewaeb-bridge', 'mimeType':'application/octet-stream','buffer':attached})
        expect_notice(page, 'Media bundle loaded.')
        with page.expect_download() as reopened:
            page.locator('#save-bundle').click()
        assert reopened.value.path().read_bytes() == attached
        assert not errors, errors
        print('Bridge media: attach, play, byte-exact portable and reload, WAV, peer guards, detach and undo/redo passed', flush=True)
    finally:
        context.close()


def check_live_media_engine(browser, origin):
    """Exercise native one-pass media scheduling directly on the shared engine."""
    context = browser.new_context()
    try:
        page = context.new_page()
        page.goto(origin + '/instruments/', wait_until='domcontentloaded')
        page.evaluate("""async () => {
            const {AudioEngine} = await import('/src/core/engine.js');
            const {createProject} = await import('/src/core/project.js');
            const {encodeMediaMix} = await import('/src/core/media-mix.js');
            const {encodeWav} = await import('/src/core/synthesis.js');
            const pcm = new Float32Array(48000).fill(0.25);
            const bytes = await encodeWav({numberOfChannels:1,sampleRate:8000,length:pcm.length,getChannelData:()=>pcm}).arrayBuffer();
            const media = encodeMediaMix({name:'Live fixture',masterGain:1,tracks:[
                {id:'a',name:'a.wav',gain:1,pan:-1,mute:false,solo:false,bytes},
                {id:'b',name:'b.wav',gain:0.5,pan:1,mute:false,solo:false,bytes}
            ]});
            const p = createProject();
            p.notes=[]; p.drums=[]; p.transport.loop=false; p.transport.metronome=false;
            p.transport.bpm=240; p.master.gain=0.5;
            const engine = new AudioEngine();
            engine.setProject(p,media);
            engine.seek(7.5);
            window.testMediaEngine=engine;
            const button=document.createElement('button');
            button.id='native-media-start'; button.textContent='Start test audio';
            button.onclick=()=>engine.start().catch(e=>window.testMediaError=e.message);
            document.body.prepend(button);
        }""")
        page.locator('#native-media-start').click()
        page.wait_for_function("""() => {
            const s=window.testMediaEngine.getStats();
            return window.testMediaError || (s.playing && s.beat>8.2 && s.peak>0.05);
        }""", timeout=10000)
        assert page.evaluate("() => !window.testMediaError"), page.evaluate("() => window.testMediaError")
        assert page.evaluate("""async () => {
            const e=window.testMediaEngine;
            if (e._voices.size!==1) return false;
            e.pause();
            if (e._voices.size || e.getStats().playing) return false;
            await e.start();
            if (e._voices.size!==1) return false;
            e.stop();
            const ok=!e.getStats().playing && e.getStats().beat===0 && e._voices.size===0;
            return ok;
        }""")
        # Interrupt an actual running AudioContext with both media and a live
        # synth voice. Resuming the device must not resume the transport or MIDI.
        page.evaluate("""async () => {
            const e=window.testMediaEngine;
            window.testMediaMidi=[];
            e.addEventListener('midi',event=>window.testMediaMidi.push(event.detail.data));
            await e.start();
            await e.preview(60,0.8,5);
            const button=document.createElement('button');
            button.id='native-media-resume-context';
            button.textContent='Resume test audio device';
            button.onclick=()=>e.context.resume().catch(error=>window.testMediaResumeError=error.message);
            document.body.prepend(button);
        }""")
        page.wait_for_function("""() => {
            const e=window.testMediaEngine;
            return e.playing && e._voices.size===2 && e.getStats().peak>0.05 &&
                window.testMediaMidi.some(data=>data[0]===0x90 && data[1]===60);
        }""",timeout=10000)
        page.evaluate('window.testMediaEngine.context.suspend()')
        page.wait_for_function("""() => {
            const e=window.testMediaEngine;
            return e.context.state==='suspended' && !e.playing &&
                e._voices.size===0 && e._midiQueue.length===0;
        }""",timeout=10000)
        assert page.evaluate("""() => {
            const e=window.testMediaEngine;
            const panic=window.testMediaMidi.slice(-2);
            window.interruptedBeat=e.getStats().beat;
            window.interruptedTime=e.context.currentTime;
            window.interruptedMidiCount=window.testMediaMidi.length;
            return JSON.stringify(panic)===JSON.stringify([[0xb0,123,0],[0xb9,123,0]]);
        }"""), 'interruption must send both all-notes-off messages'
        page.locator('#native-media-resume-context').click()
        page.wait_for_function("""() => {
            const e=window.testMediaEngine;
            return window.testMediaResumeError ||
                (e.context.state==='running' && e.context.currentTime>=window.interruptedTime+0.25);
        }""",timeout=10000)
        assert page.evaluate("""() => {
            const e=window.testMediaEngine,s=e.getStats();
            return !window.testMediaResumeError && !s.playing &&
                s.beat===window.interruptedBeat && e._voices.size===0 &&
                e._midiQueue.length===0 && window.testMediaMidi.length===window.interruptedMidiCount &&
                s.peak<0.00001;
        }"""), 'resumed device must remain stopped and silent without replaying MIDI'
        page.locator('#native-media-start').click()
        page.wait_for_function("""() => {
            const e=window.testMediaEngine;
            return window.testMediaError || (e.playing && e.getStats().peak>0.05);
        }""",timeout=10000)
        assert page.evaluate("""async () => {
            const e=window.testMediaEngine;
            const ok=!window.testMediaError && e._voices.size===1;
            e.stop();
            await e.close();
            return ok && !e.playing && e._voices.size===0 && e.getStats().state==='closed';
        }"""), 'explicit restart must use one media source and cleanly close'
        print('Live media engine: native output after sequence EOF, pause/resume single source, interruption, silent device resume, explicit restart and stop: passed', flush=True)
    finally:
        context.close()


def check_standalone_effects(browser, origin):
    import io
    context = browser.new_context(accept_downloads=True)
    try:
        layout = {'version':1,'view':'front','devices':[{'id':'delay-fixture','kind':'delay','bypassed':False,
                   'params':{'time':50,'feedback':0,'width':1,'mix':1}}],'chain':['delay-fixture']}
        context.add_init_script("localStorage.setItem('daewaeb:effects-layout:v1', " + json.dumps(json.dumps(layout)) + ");")
        page = context.new_page()
        page.goto(origin + '/effects/')
        output = io.BytesIO()
        with wave.open(output, 'wb') as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(8000)
            wav.writeframes(struct.pack('<1600h', -8192, *([0]*1599)))
        original = output.getvalue()
        page.locator('#fx-file').set_input_files({'name':'impulse.wav','mimeType':'audio/wav','buffer':original})
        page.locator('#fx-render').click()
        expect(page.locator('#fx-download')).to_be_visible(timeout=15000)
        with page.expect_download() as rendered:
            page.locator('#fx-download').click()
        with wave.open(str(rendered.value.path()), 'rb') as wav:
            assert (wav.getnchannels(),wav.getframerate(),wav.getnframes()) == (1,8000,1600)
            samples = struct.unpack('<1600h',wav.readframes(1600))
        assert abs(samples[0]) <= 1 and max(abs(x) for x in samples[398:403]) >= 8000, 'wet delay must shift the impulse by 50 ms'
        page.locator('#fx-original').click()
        expect(page.locator('#fx-status')).to_have_text('Original audio selected.')
        page.locator('#fx-processed').click()
        expect(page.locator('#fx-status')).to_have_text('Processed audio selected.')
        page.locator('[data-id="delay-fixture"] [data-action="bypass"]').click()
        expect(page.locator('#fx-download')).to_be_hidden()
        page.locator('#fx-render').click()
        expect(page.locator('#fx-download')).to_be_visible(timeout=15000)
        with page.expect_download() as bypass:
            page.locator('#fx-download').click()
        assert bypass.value.path().read_bytes() == original
        page.locator('#fx-file').set_input_files({'name':'bad.wav','mimeType':'audio/wav','buffer':b'bad'})
        expect(page.locator('#fx-download')).to_be_hidden()
        page.locator('#fx-render').click()
        expect(page.locator('#fx-status')).to_contain_text('Render failed')
        expect(page.locator('#fx-download')).to_be_hidden()
        # Exercise the actual native processors separately with stable signals.
        assert page.evaluate("""async () => {
            const { renderEffectsWav } = await import('/src/core/effects-render.js');
            const { encodeWav } = await import('/src/core/synthesis.js');
            const { decodePcm16Wav } = await import('/src/core/media.js');
            const rate = 44100, frames = rate;
            const device = (kind, params) => ({id:kind,kind,params,bypassed:false});
            const make = channels => encodeWav({sampleRate:rate,length:frames,
                numberOfChannels:channels.length,getChannelData:i=>channels[i]});
            const render = async (file, devices) => {
                const result = await renderEffectsWav(file,{version:1,devices,chain:devices.map(d=>d.id)});
                return decodePcm16Wav(await result.processed.arrayBuffer()).channels;
            };
            const rms = a => Math.sqrt(a.subarray(rate/2).reduce((sum,x)=>sum+x*x,0)/(rate/2));
            const tone = Float32Array.from({length:frames},(_,i)=>0.1*Math.sin(2*Math.PI*1000*i/rate));
            const boosted = (await render(make([tone]),[device('eq',{low:0,mid:12,high:0})]))[0];
            const ratio = rms(boosted)/rms(tone);
            if (!(ratio>2.5 && ratio<5)) return false;
            const loud = Float32Array.from(tone,x=>x*8);
            const compressed = (await render(make([loud]),[device('compressor',{threshold:-30,ratio:8,attack:5,release:100})]))[0];
            if (!(rms(compressed)>0.001 && rms(compressed)<rms(loud)*0.75)) return false;
            const left = new Float32Array(frames), right = new Float32Array(frames);
            left[0]=-0.5;
            const stereo = await render(make([left,right]),[device('delay',{time:50,feedback:0,width:0,mix:1})]);
            const peak = a => Math.max(...a.subarray(2200,2211).map(Math.abs));
            if (!(stereo.length===2 && peak(stereo[0])>0.2 && Math.abs(peak(stereo[0])-peak(stereo[1]))<0.002)) return false;
            const silence = await render(make([right]),[device('eq',{low:12,mid:12,high:12}),
                device('compressor',{threshold:-48,ratio:12,attack:1,release:20}),
                device('delay',{time:50,feedback:0.9,width:1,mix:1})]);
            return silence[0].every(x=>x===0);
        }"""), 'native EQ gain, compressor reduction, stereo width and silence must be correct'
        print('Standalone effects: native delay impulse, original/processed selection, exact bypass and stale output rejection, EQ/compression/width/silence: passed', flush=True)
    finally:
        context.close()


def check_standalone_instruments(browser, origin):
    context = browser.new_context(accept_downloads=True)
    try:
        context.add_init_script("""Object.defineProperty(globalThis, 'indexedDB', {
            configurable: true, get() { throw new Error('Instrument must not use recovery storage'); }
        });""")
        page = context.new_page()
        page.goto(origin + '/instruments/')
        expect(page.locator('#instrument-file')).to_be_enabled()
        page.locator('#instrument-waveform').select_option('square')
        page.locator('#instrument-cutoff').fill('3200')
        page.locator('#instrument-cutoff').press('Tab')
        with page.expect_download() as download:
            page.locator('#instrument-save').click()
        saved = download.value.path().read_bytes()
        preset = json.loads(saved)
        assert preset['instrument']['waveform'] == 'square' and preset['instrument']['cutoff'] == 3200
        page.locator('#instrument-reset').click()
        expect(page.locator('#instrument-waveform')).to_have_value('triangle')
        page.locator('#instrument-file').set_input_files({'name':'sound.daewaeb-instrument','mimeType':'application/json','buffer':saved})
        expect(page.locator('#instrument-waveform')).to_have_value('square')
        expect(page.locator('#instrument-cutoff')).to_have_value('3200')
        page.locator('#instrument-file').set_input_files({'name':'bad.daewaeb-instrument','mimeType':'application/json','buffer':b'{}'})
        expect(page.locator('#instrument-status')).to_contain_text('Preset rejected')
        expect(page.locator('#instrument-waveform')).to_have_value('square')
        page.get_by_role('button', name='C4', exact=True).click()
        expect(page.locator('#instrument-status')).to_have_text('Audition: C4')
        page.wait_for_function("document.querySelector('#instrument-peak').value > 0", timeout=10000)
        page.locator('#instrument-stop').click()
        expect(page.locator('#instrument-status')).to_have_text('Sound stopped.')
        page.wait_for_function("document.querySelector('#instrument-peak').value === 0", timeout=10000)
        print('Standalone instruments: preset roundtrip, invalid preset rejection, native audio peak and stop: passed', flush=True)
    finally:
        context.close()


def check_standalone_export(browser, origin):
    """Render actual source files with no Bridge owner or storage requirement."""
    context = browser.new_context(accept_downloads=True)
    try:
        context.add_init_script("""Object.defineProperty(globalThis, 'indexedDB', {
            configurable: true, get() { throw new Error('Export must not use recovery storage'); }
        });""")
        page = context.new_page()
        page.goto(origin + '/export/')
        expect(page.locator('#export-file')).to_be_enabled()
        expect(page.locator('#export-render')).to_be_disabled()
        mix = bytes(page.evaluate("""async () => {
            const {encodeWav} = await import('/src/core/synthesis.js');
            const {encodeMediaMix} = await import('/src/core/media-mix.js');
            const samples = new Float32Array([0.25,-0.5,0.125,0]);
            const bytes = await encodeWav({numberOfChannels:1,sampleRate:8000,length:4,getChannelData:()=>samples}).arrayBuffer();
            return Array.from(new Uint8Array(encodeMediaMix({name:'Fixture',masterGain:0.5,tracks:[
                {id:'one',name:'one',gain:0.5,pan:-1,mute:false,solo:false,bytes}]})));
        }"""))
        page.locator('#export-file').set_input_files({'name':'fixture.daewaeb-mix','mimeType':'application/octet-stream','buffer':mix})
        page.locator('#export-render').click()
        expect(page.locator('#export-status')).to_contain_text('Media mix ready')
        with page.expect_download() as download:
            page.locator('#export-download').click()
        assert download.value.suggested_filename == 'Fixture-export.wav'
        with wave.open(str(download.value.path()), 'rb') as audio:
            assert (audio.getnchannels(),audio.getframerate(),audio.getnframes(),audio.getsampwidth()) == (2,8000,4,2)
            frames = struct.unpack('<8h', audio.readframes(4))
        assert frames[0] == 2047 and frames[1] == 0 and frames[2] == -4096, frames
        page.locator('#export-file').set_input_files({'name':'invalid.daewaeb-mix','mimeType':'application/octet-stream','buffer':mix[:-1]})
        expect(page.locator('#export-download')).to_be_hidden()
        page.locator('#export-render').click()
        expect(page.locator('#export-status')).to_contain_text('Render failed')
        expect(page.locator('#export-download')).to_be_hidden()
        print('Standalone Export: native file selection and exact WAV samples; stale result removed; storage denied: passed',flush=True)
    finally:
        context.close()


def check_bridge_recovery_rescue(browser, origin):
    """A corrupt latest generation leaves valid previous media available for exact rescue."""
    context = browser.new_context(accept_downloads=True)
    try:
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        # The site root meta-refreshes into Bridge, which can interrupt the
        # asynchronous fixture import/IndexedDB transaction. Seed from a stable
        # same-origin standalone page before opening the target Bridge session.
        page.goto(origin + '/effects/', wait_until='domcontentloaded')
        expect(page.locator('#effects-main')).to_be_visible()
        fixture = page.evaluate("""async () => {
            const {BridgeCombinedStore, BRIDGE_COMBINED_DB, BRIDGE_COMBINED_STORE} =
                await import('/src/core/bridge-combined-store.js');
            const {encodeBridgeBundle} = await import('/src/core/bridge-bundle.js');
            const {createProject} = await import('/src/core/project.js');
            const {bridgeMediaFixture} = await import('/tests/bridge-media-fixture.js');
            const store = new BridgeCombinedStore('rescue-media');
            const a = {...createProject(),name:'Recovery latest'};
            const b = {...a,name:'Recovery previous'};
            const latest = encodeBridgeBundle(a, await bridgeMediaFixture());
            const previous = encodeBridgeBundle(b,await bridgeMediaFixture());
            try {
                const token = await store.initializePair(latest,previous);
                // A loop-enabled bundle is supported. Corrupt the actual latest
                // stored bytes instead, keeping the valid previous generation
                // and CAS token intact so claim must require explicit review.
                await new Promise((resolve,reject) => {
                    const request = indexedDB.open(BRIDGE_COMBINED_DB,1);
                    request.onerror = () => reject(request.error);
                    request.onsuccess = () => {
                        const db = request.result;
                        const tx = db.transaction(BRIDGE_COMBINED_STORE,'readwrite');
                        const records = tx.objectStore(BRIDGE_COMBINED_STORE);
                        const read = records.get('rescue-media');
                        read.onsuccess = () => {
                            const record = read.result;
                            record.latest.bytes = record.latest.bytes.slice(0,-1);
                            records.put(record,'rescue-media');
                        };
                        tx.oncomplete = () => {db.close();resolve();};
                        tx.onabort = tx.onerror = () => {db.close();reject(tx.error);};
                    };
                });
                return {token,latest:Array.from(new Uint8Array(latest)),previous:Array.from(new Uint8Array(previous))};
            } finally { await store.close(); }
        }""")
        # The latest generation is damaged, so this page must not take ownership: it boots as a read-only viewer.
        open_rack(page, origin, session='rescue-media', owner=False)
        expect(page.locator('#owner-badge')).to_have_text('Viewer (read-only)', timeout=SLOW)
        expect_notice(page, 'explicit review')
        open_studio(page)
        expect(page.locator('#owner-label')).to_have_text('Session unavailable', timeout=SLOW)
        expect(page.locator('#save-bundle')).to_be_disabled()
        expect(page.locator('#rescue-latest')).to_be_hidden()
        with page.expect_download() as downloaded:
            page.locator('#rescue-previous').click()
        assert downloaded.value.path().read_bytes() == bytes(fixture['previous'])
        assert downloaded.value.suggested_filename.endswith('.daewaeb-bridge')
        assert page.evaluate("""async token => {
            const {BridgeCombinedStore} = await import('/src/core/bridge-combined-store.js');
            const store = new BridgeCombinedStore('rescue-media');
            try { return (await store.read()).token === token; }
            finally { await store.close(); }
        }""", fixture['token'])

        # Explicit offline render of a different portable file while ownership
        # remains blocked. A five-second 8kHz fixture outlasts the composition;
        # assert real resampled samples, master/track gain, pan, mute/solo and
        # a built-in note in the same output (not a mocked audio graph).
        bundle = bytes(page.evaluate("""async () => {
            const {createProject} = await import('/src/core/project.js');
            const {encodeBridgeBundle} = await import('/src/core/bridge-bundle.js');
            const {encodeMediaMix} = await import('/src/core/media-mix.js');
            const {encodeWav} = await import('/src/core/synthesis.js');
            const p = createProject();
            p.name = 'Combined render fixture';
            p.transport.bpm = 120; p.transport.metronome = true;
            p.master.gain = 0.5; p.drums = [];
            p.notes = [{id:'fixture-note',beat:4,pitch:69,duration:0.5,velocity:0.8}];
            p.tracks.forEach(t => {t.mute=false;t.solo=false;t.pan=0;});
            const pcm = new Float32Array(40000).fill(0.5);
            const bytes = await encodeWav({numberOfChannels:1,sampleRate:8000,
                length:pcm.length,getChannelData:()=>pcm}).arrayBuffer();
            const track = (id,pan,mute,solo) => ({id,name:id,gain:0.5,pan,mute,solo,bytes});
            const mix = encodeMediaMix({name:'Combined',masterGain:0.5,tracks:[
                track('left',-1,false,true),track('muted',1,true,true),track('not-solo',1,false,false)]});
            return Array.from(new Uint8Array(encodeBridgeBundle(p,mix)));
        }"""))
        expect(page.locator('#render-bundle')).to_be_enabled()
        with page.expect_download(timeout=20000) as wav:
            page.locator('#render-bundle-file').set_input_files({
                'name':'render.daewaeb-bridge','mimeType':'application/octet-stream','buffer':bundle})
        assert wav.value.suggested_filename.endswith('-bundle-mix.wav')
        with wave.open(str(wav.value.path()), 'rb') as audio:
            assert audio.getnchannels() == 2 and audio.getsampwidth() == 2
            assert audio.getframerate() == 44100 and audio.getnframes() == 220500
            frames = audio.readframes(audio.getnframes())
        def sample(second, channel):
            return struct.unpack_from('<h', frames, (int(second * 44100) * 2 + channel) * 2)[0] / 32768
        for second in (0.2, 4.8):
            assert 0.060 < sample(second,0) < 0.065, sample(second,0)
            assert abs(sample(second,1)) < 0.001, sample(second,1)
        assert max(abs(sample(2.05 + n / 44100,1)) for n in range(4000)) > 0.01
        expect_notice(page, 'Current project and recovery are unchanged')
        expect(page.locator('#owner-label')).to_have_text('Session unavailable')
        expect(page.locator('#save-bundle')).to_be_disabled()
        page.locator('#render-bundle-file').set_input_files({
            'name':'invalid.daewaeb-bridge','mimeType':'application/octet-stream','buffer':bundle[:-1]})
        expect_notice(page, 'Invalid Bridge bundle')
        print('Bridge bundle offline render: real mixed WAV, resampling, gains, pan, solo/mute, full duration, no adoption: passed', flush=True)
        assert page.evaluate("""async token => {
            const {BridgeCombinedStore} = await import('/src/core/bridge-combined-store.js');
            const store = new BridgeCombinedStore('rescue-media');
            try { return (await store.read()).token === token; }
            finally { await store.close(); }
        }""", fixture['token'])
        # Holding the same lock means a new claim cannot inspect the record;
        # it must clear the older rescue controls instead of presenting them.
        page.evaluate("""() => new Promise(resolve => {
            navigator.locks.request('daewaeb:bridge:rescue-media', async () => {
                await new Promise(release => { window.releaseRescueLock = release; resolve(); });
            });
        })""")
        try:
            page.locator('#claim').click()
            expect_notice(page, 'Another Bridge controls')
            expect(page.locator('#rescue-latest')).to_be_hidden()
            expect(page.locator('#rescue-previous')).to_be_hidden()
        finally:
            page.evaluate("() => window.releaseRescueLock()")
        assert not errors, errors
        print('Bridge blocked recovery UI: exact media-inclusive backups, no writes, stale controls cleared: passed', flush=True)
    finally:
        context.close()


def check_bridge_core(browser, origin):
    context = browser.new_context()
    try:
        errors = []
        page = context.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        open_rack(page, origin)
        open_studio(page)
        expect(page.locator('#owner-label')).to_have_text('Session owner', timeout=SLOW)
        close_studio(page)
        # The piano roll module of the old page is the sequencer unit of the rack.
        expect(page.locator('.dwb-unit[data-kind="sequencer"]')).to_be_visible()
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
        expect(page.locator('#results li[data-result="pass"]')).to_have_count(15)
        if errors:
            raise AssertionError('Unexpected uncaught page errors: ' + '; '.join(errors))
        print(f'{browser.browser_type.name} {browser.version}: 15 native IndexedDB checks passed', flush=True)
        assert page.evaluate("""async () => {
            const {createProject} = await import('/src/core/project.js');
            const {encodeBridgeBundle, readBridgeBundle} = await import('/src/core/bridge-bundle.js');
            const {bridgeMediaFixture} = await import('/tests/bridge-media-fixture.js');
            const project = createProject();
            const media = await bridgeMediaFixture();
            const encoded = encodeBridgeBundle(project, media);
            const restored = await readBridgeBundle(new Blob([encoded]));
            const expected = new Uint8Array(media);
            const actual = new Uint8Array(restored.mediaBytes);
            return JSON.stringify(restored.project) === JSON.stringify(project) &&
                restored.mix.tracks.length === 2 && actual.length === expected.length &&
                expected.every((byte, i) => byte === actual[i]);
        }"""), 'Portable Bridge bundle must preserve project and exact media bytes'
        print('Portable Bridge bundle native Blob roundtrip: passed', flush=True)
        assert page.evaluate("""async () => {
            const {BridgeController} = await import('/src/core/bridge-controller.js');
            const {SessionClient} = await import('/src/core/session.js');
            const {createProject} = await import('/src/core/project.js');
            const session = 'claim-' + crypto.randomUUID();
            const bridge = new BridgeController(session);
            const client = new SessionClient('mixer', session);
            let release, entered;
            const boundary = new Promise(resolve => { entered = resolve; });
            bridge.store.read = () => new Promise(resolve => { release = resolve; entered(); });
            const recovered = {...createProject(), name:'Locked recovery fixture'};
            try {
                const claim = bridge.claim();
                await boundary;
                const competing = await navigator.locks.request('daewaeb:bridge:' + session,
                    {ifAvailable:true}, lock => Boolean(lock));
                const gated = !competing && !bridge.writable && !bridge.host.active && !bridge.host.channel;
                release({latest:{project:recovered,savedAt:new Date().toISOString()},previous:null});
                const started = await claim;
                const received = new Promise(resolve => client.addEventListener('snapshot',
                    e => resolve(e.detail.project), {once:true}));
                await client.connect();
                return gated && started && (await received).name === recovered.name &&
                    !bridge.getStats().playing;
            } finally {
                release?.({latest:null,previous:null});
                client.close();
                bridge.close();
            }
        }"""), 'Bridge must not advertise an owner before locked recovery completes'
        print('Bridge locked recovery before peer handshake: passed', flush=True)
        assert page.evaluate("""async () => {
            const {BridgeController} = await import('/src/core/bridge-controller.js');
            const {BridgeCombinedStore} = await import('/src/core/bridge-combined-store.js');
            const {SnapshotStore} = await import('/src/core/persistence.js');
            const {encodeBridgeBundle} = await import('/src/core/bridge-bundle.js');
            const {createProject} = await import('/src/core/project.js');
            const {bridgeMediaFixture} = await import('/tests/bridge-media-fixture.js');
            const session = 'live-combined-' + crypto.randomUUID();
            const combined = new BridgeCombinedStore(session);
            const legacy = new SnapshotStore('bridge:' + session);
            const owner = new BridgeController(session);
            const successor = new BridgeController(session);
            const a = {...createProject(),name:'Combined previous'};
            const b = {...a,name:'Combined latest'};
            const old = {...a,name:'Legacy must stay untouched'};
            const mediaSession = 'live-media-' + crypto.randomUUID();
            const mediaStore = new BridgeCombinedStore(mediaSession);
            const mediaOwner = new BridgeController(mediaSession);
            try {
                await legacy.save(old);
                const oldPair = JSON.stringify(await legacy.read());
                const token = await combined.initializePair(encodeBridgeBundle(b,null),encodeBridgeBundle(a,null));
                if (!await owner.claim() || owner.project.name !== b.name || owner.snapshots.previous.project.name !== a.name ||
                    owner.snapshots.latest.mediaBytes !== null || owner.snapshots.previous.mediaBytes !== null) return false;
                await owner.checkpoint();
                if ((await combined.read()).token !== token || owner.snapshots.previous.project.name !== a.name) return false;
                await owner.dispatch({type:'project.rename',name:'Combined edit'});
                await owner.checkpoint();
                if ((await combined.read()).bundle.project.name !== 'Combined edit' ||
                    owner.snapshots.latest.mediaBytes !== null || owner.snapshots.previous.mediaBytes !== null) return false;
                await owner.restore('previous');
                if (owner.project.name !== b.name || (await combined.read()).bundle.project.name !== b.name) return false;
                owner.close();
                await navigator.locks.request('daewaeb:bridge:' + session, () => {});
                if (!await successor.claim() || successor.project.name !== b.name ||
                    successor.getStats().playing || JSON.stringify(await legacy.read()) !== oldPair) return false;
                const mediaBytes = await bridgeMediaFixture();
                const bytes = encodeBridgeBundle(a,mediaBytes);
                const mediaToken = await mediaStore.initializePair(bytes);
                const claimed = await mediaOwner.claim();
                const restored = mediaOwner.captureCheckpoint(mediaOwner.combinedStore);
                const recovered = claimed && mediaOwner.writable && mediaOwner.host.active &&
                    mediaOwner.project.transport.loop && !mediaOwner.getStats().playing &&
                    mediaOwner.getStats().beat === 0 && mediaOwner.hasAttachedMix && mediaOwner.engine.hasMedia &&
                    restored.mediaBytes?.byteLength === mediaBytes.byteLength &&
                    new Uint8Array(mediaBytes).every((byte,i) => byte === new Uint8Array(restored.mediaBytes)[i]);
                const retained = await mediaStore.read();
                return recovered && retained.token === mediaToken &&
                    new Uint8Array(bytes).every((byte,i) => byte === new Uint8Array(retained.bytes)[i]);
            } finally {
                owner.close(); successor.close(); mediaOwner.close();
                await Promise.allSettled([legacy.close(),combined.close(),mediaStore.close()]);
            }
        }"""), 'Combined authority must recover project-only and looped media states while stopped, without legacy writes or media loss'
        print('Bridge combined project and looped media recovery: exact bytes, stopped ownership and unchanged legacy storage passed', flush=True)
        assert page.evaluate("""async () => {
            const {BridgeController} = await import('/src/core/bridge-controller.js');
            const {BridgeCombinedStore} = await import('/src/core/bridge-combined-store.js');
            const {SnapshotStore} = await import('/src/core/persistence.js');
            const {createProject} = await import('/src/core/project.js');
            const session = 'migration-' + crypto.randomUUID();
            const legacy = new SnapshotStore('bridge:' + session);
            const combined = new BridgeCombinedStore(session);
            const owner = new BridgeController(session);
            const successor = new BridgeController(session);
            try {
                const a = {...createProject(), name:'Migration previous'};
                const b = {...a, name:'Migration latest'};
                await legacy.save(a);
                await legacy.save(b);
                const reviewed = await legacy.read();
                if (!await owner.claim() || !owner.canMigrateRecovery()) return false;
                const stale = structuredClone(reviewed);
                stale.latest.project.name = 'Wrong review';
                if (!await owner.migrateRecovery(stale).then(() => false, () => true) ||
                    (await combined.read()).token !== null) return false;
                const operation = owner.migrateRecovery(reviewed);
                const blocked = await owner.dispatch({type:'project.rename',name:'Must not edit during migration'})
                    .then(() => false, () => true);
                await operation;
                const migrated = await combined.readPair();
                if (!blocked || owner.store !== owner.combinedStore || owner.canMigrateRecovery() ||
                    migrated.latest.bundle.project.name !== b.name || migrated.previous.bundle.project.name !== a.name ||
                    owner.snapshots.latest.mediaBytes !== null || owner.snapshots.previous.mediaBytes !== null ||
                    JSON.stringify(await legacy.read()) !== JSON.stringify(reviewed)) return false;
                await owner.dispatch({type:'project.rename',name:'After migration'});
                await owner.checkpoint();
                owner.close();
                await navigator.locks.request('daewaeb:bridge:' + session, () => {});
                return await successor.claim() && successor.project.name === 'After migration' &&
                    successor.snapshots.previous.project.name === b.name &&
                    JSON.stringify(await legacy.read()) === JSON.stringify(reviewed);
            } finally {
                owner.close(); successor.close();
                await Promise.allSettled([legacy.close(),combined.close()]);
            }
        }"""), 'Explicit reviewed migration preserves both legacy generations, blocks edits and switches live authority'
        print('Bridge explicit reviewed migration and successor recovery: passed', flush=True)
        assert page.evaluate("""async () => {
            const {BridgeController} = await import('/src/core/bridge-controller.js');
            const {BridgeRecoveryAuthority} = await import('/src/core/bridge-recovery-authority.js');
            const {BridgeCombinedStore} = await import('/src/core/bridge-combined-store.js');
            const {SnapshotStore} = await import('/src/core/persistence.js');
            const {createProject} = await import('/src/core/project.js');
            const {encodeBridgeBundle} = await import('/src/core/bridge-bundle.js');
            const session = 'migration-close-' + crypto.randomUUID();
            const lockName = 'daewaeb:bridge:' + session;
            const legacy = new SnapshotStore('bridge:' + session);
            const combined = new BridgeCombinedStore(session);
            const owner = new BridgeController(session);
            const successor = new BridgeController(session);
            const original = BridgeRecoveryAuthority.prototype.migrate;
            let release, entered;
            const boundary = new Promise(resolve => { entered = resolve; });
            let pending;
            try {
                const a = {...createProject(),name:'Pre-migration'};
                await legacy.save(a);
                const reviewed = await legacy.read();
                if (!await owner.claim()) return false;
                BridgeRecoveryAuthority.prototype.migrate = async function(...args) {
                    const result = await original.apply(this,args);
                    await new Promise(resolve => { release = resolve; entered(); });
                    return result;
                };
                pending = owner.migrateRecovery(reviewed).then(() => false, () => true);
                await Promise.race([boundary, pending]);
                if (!release) return false;
                owner.close();
                const held = !await navigator.locks.request(lockName,{ifAvailable:true},lock => Boolean(lock));
                release();
                if (!held || !await pending || owner.store !== owner.legacyStore) return false;
                await navigator.locks.request(lockName, () => {});
                if (!await successor.claim() || successor.store !== successor.combinedStore ||
                    successor.project.name !== a.name || JSON.stringify(await legacy.read()) !== JSON.stringify(reviewed)) return false;
                successor.close();
                await navigator.locks.request(lockName, () => {});
                const conflictSession = 'migration-conflict-' + crypto.randomUUID();
                const oldStore = new SnapshotStore('bridge:' + conflictSession);
                const newStore = new BridgeCombinedStore(conflictSession);
                const conflicted = new BridgeController(conflictSession);
                const recovered = new BridgeController(conflictSession);
                try {
                    await oldStore.save(a);
                    const old = await oldStore.read();
                    if (!await conflicted.claim()) return false;
                    const remote = {...a,name:'Competing combined authority'};
                    const token = await newStore.initializePair(encodeBridgeBundle(remote,null));
                    const rejected = await conflicted.migrateRecovery(old).then(() => false, () => true);
                    await navigator.locks.request('daewaeb:bridge:' + conflictSession, () => {});
                    return rejected && !conflicted.writable && await recovered.claim() &&
                        recovered.project.name === remote.name && (await newStore.read()).token === token &&
                        JSON.stringify(await oldStore.read()) === JSON.stringify(old);
                } finally {
                    conflicted.close(); recovered.close();
                    await Promise.allSettled([oldStore.close(),newStore.close()]);
                }
            } finally {
                release?.();
                if (pending) await pending;
                BridgeRecoveryAuthority.prototype.migrate = original;
                owner.close(); successor.close();
                await Promise.allSettled([legacy.close(),combined.close()]);
            }
        }"""), 'Committed migration must survive owner close without stale adoption; competing authority must block legacy writes'
        print('Bridge migration close-drain and competing authority refusal: passed', flush=True)
        assert page.evaluate("""async () => {
            const {BridgeController} = await import('/src/core/bridge-controller.js');
            const session = 'checkpoint-' + crypto.randomUUID();
            const owner = new BridgeController(session);
            const successor = new BridgeController(session);
            const lockName = 'daewaeb:bridge:' + session;
            let finish, entered;
            const boundary = new Promise(resolve => { entered = resolve; });
            const original = owner.store.saveIfCurrent.bind(owner.store);
            let writes = 0;
            owner.store.saveIfCurrent = async (...args) => {
                writes++;
                await new Promise(resolve => { finish = resolve; entered(); });
                return original(...args);
            };
            try {
                if (!await owner.claim()) return false;
                await owner.dispatch({type:'project.rename',name:'Drained owner checkpoint'});
                const active = owner.checkpoint();
                await boundary;
                const queued = owner.checkpoint().then(() => false, error => /viewer/.test(error.message));
                owner.close();
                owner.close();
                const gated = !owner.host.active && !owner.writable &&
                    !await navigator.locks.request(lockName,{ifAvailable:true},lock => Boolean(lock));
                finish();
                await active;
                const rejected = await queued;
                // Wait for the actual lock release, not an arbitrary sleep.
                await navigator.locks.request(lockName, () => {});
                const claimed = await successor.claim();
                return gated && rejected && writes === 1 && claimed &&
                    successor.project.name === 'Drained owner checkpoint' && !successor.getStats().playing;
            } finally {
                finish?.();
                owner.close();
                successor.close();
            }
        }"""), 'Bridge must drain an active checkpoint before a successor can recover'
        print('Bridge checkpoint ownership drain and queued write rejection: passed', flush=True)
        assert page.evaluate("""async () => {
            const {BridgeController} = await import('/src/core/bridge-controller.js');
            const {SessionClient} = await import('/src/core/session.js');
            const bridge = new BridgeController('stale-read-' + crypto.randomUUID());
            const client = new SessionClient('mixer', bridge.session);
            let release, entered;
            const delayed = new Promise(resolve => { release = resolve; });
            const boundary = new Promise(resolve => { entered = resolve; });
            try {
                if (!await bridge.claim()) return false;
                await client.connect();
                const incoming = JSON.stringify({...bridge.project,name:'Portable input'});
                const pending = bridge.load({
                    size:new TextEncoder().encode(incoming).byteLength,
                    text:() => { entered(); return delayed; }
                }).then(() => false, error => /changed.*try again/i.test(error.message));
                await boundary;
                const beforePeer = JSON.stringify(bridge.project);
                await client.request('command',{type:'project.rename',name:'New peer edit'});
                const revision = bridge.revision;
                const undoDepth = bridge.undoDepth, redoDepth = bridge.redoDepth;
                release(incoming);
                if (!await pending || bridge.project.name !== 'New peer edit' ||
                    bridge.revision !== revision || bridge.undoDepth !== undoDepth || bridge.redoDepth !== redoDepth) return false;
                await bridge.undo();
                if (JSON.stringify(bridge.project) !== beforePeer || bridge.redoDepth !== redoDepth + 1) return false;
                await bridge.redo();
                if (bridge.project.name !== 'New peer edit' || bridge.undoDepth !== undoDepth || bridge.redoDepth !== redoDepth) return false;
                await bridge.checkpoint();
                const stored = await bridge.store.read();
                if (stored.latest?.project.name !== 'New peer edit') return false;
                await bridge.load(new Blob([incoming]));
                return bridge.project.name === 'Portable input' && !bridge.getStats().playing &&
                    (await bridge.store.read()).latest?.project.name === 'Portable input';
            } finally {
                release?.('');
                client.close();
                bridge.close();
            }
        }"""), 'Delayed file read must not replace a newer connected edit'
        print('Bridge stale project read rejection and portable load: passed', flush=True)
    finally:
        context.close()


def check_storage_denied(browser, origin):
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


# Every check opens its own contexts and sessions, so each can run in a process of its own. The slowest come first.
SLOW_CHECKS = (
    check_pointer_authority,
    check_text_authority,
    check_bridge_core,
    check_bridge_stem_controls,
    check_plugin_persistence,
    check_plugin_midi,
    check_held_range_authority,
)
CHECKS = SLOW_CHECKS + (
    check_rack_home,
    check_rack_faceplates,
    check_rack_controls,
    check_tool_history,
    check_sticky_transport,
    check_arranger_inspector,
    check_arranger_zoom,
    check_imported_mixer_exact,
    check_media_exact,
    check_media_exact_bridge,
    check_live_silence_oracle,
    check_mix_automation,
    check_engine_start_mix,
    check_sample_browser,
    check_piano_positions,
    check_rack_mix,
    check_closeup_guard,
    check_rack_ownership,
    check_rack_idle,
    check_media_autosave,
    check_media_rescue,
    check_unsaved_work,
    check_rack_signal_routing,
    check_bridge_portable_bundle,
    check_bridge_recovery_rescue,
    check_standalone_export,
    check_standalone_instruments,
    check_standalone_effects,
    check_effects_timing,
    check_workstation_files,
    check_live_media_engine,
    check_media_loop_engine,
    check_bridge_media_loop,
    check_bridge_urgent_transport,
    check_attachment,
    check_piano_export,
    check_tool_startup_gate,
    check_piano_live_history,
    check_piano_focus,
    check_standalone_recovery_conflict,
    check_standalone_navigation_guard,
    check_media_mixer,
    check_media_preview_timeout,
    check_media_recovery,
    check_recovery_retry,
    check_media_keyboard_layout,
    check_exact_mixer,
    check_audio_editor,
    check_editor_accessibility,
    check_editor_interruption,
    check_editor_recovery,
    check_editor_effects,
    check_recorder,
    check_recovery_regressions,
    check_recorder_preview_interruption,
    check_arranger,
    check_arranger_preview_interruption,
    check_storage_denied,
)
CHECK_TIMEOUT = 480


def own_processes():
    """This process and all it started, one `ps` line each: whether they run, wait (and in which kernel call) or are gone."""
    listed = subprocess.run(['ps', '-eo', 'pid,ppid,stat,time,wchan:24,args'], capture_output=True, text=True).stdout.splitlines()[1:]
    lines = {int(line.split()[0]): line for line in listed}
    parents = {pid: int(line.split()[1]) for pid, line in lines.items()}
    family = {os.getpid()}
    while more := {pid for pid, parent in parents.items() if parent in family} - family:
        family |= more
    return [re.sub(r'\S*/', '', lines[pid], count=1)[:150] for pid in sorted(family & lines.keys())]


def report_stall(seconds):
    """Say where a check stands when it is still not done after `seconds`: a page that never answers leaves no error."""
    check = greenlet.getcurrent()  # While it waits, Playwright's event loop runs in another greenlet and hides these frames.

    def report():
        print(f'No result after {seconds} s. The check stands at:', flush=True)
        traceback.print_stack(check.gr_frame, file=sys.stdout)
        print('Its processes (pid, parent, state, CPU time, waiting in, command):', *own_processes(), sep='\n', flush=True)

    timer = threading.Timer(seconds, report)
    timer.daemon = True
    timer.start()


def run(browser_name, checks):
    child, lines = serve()
    try:
        line = lines.get(timeout=15)
        match = re.fullmatch(r'dæwæb ready: http://localhost:(\d+)/bridge/', line or '')
        if not match:
            raise RuntimeError(f'Server did not announce its listening port: {line!r}')
        origin = f'http://127.0.0.1:{match.group(1)}'
        with sync_playwright() as playwright:
            browser = launch_browser(playwright, browser_name)
            try:
                for check in checks:
                    check(browser, origin)
            finally:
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


def run_isolated(browser_name, check):
    """One check with its own server and browser process. Returns (name, seconds, exit code, output)."""
    started = time.monotonic()
    command = [sys.executable, '-u', __file__, browser_name, '--only', check.__name__]
    with tempfile.TemporaryFile('w+', encoding='utf-8') as output:
        # Its own process group, so that a timeout also ends the server and the browser.
        worker = subprocess.Popen(command, stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            code = worker.wait(timeout=CHECK_TIMEOUT)
        except subprocess.TimeoutExpired:
            os.killpg(worker.pid, signal.SIGKILL)
            worker.wait()
            code = f'no result after {CHECK_TIMEOUT} s'
        output.seek(0)
        return check.__name__, time.monotonic() - started, code, output.read()


def run_all(browser_name, jobs):
    """Run every check, also after a failure, and report them all."""
    started, failed, results = time.monotonic(), [], []
    with ThreadPoolExecutor(jobs) as pool:
        for done in as_completed([pool.submit(run_isolated, browser_name, check) for check in CHECKS]):
            name, seconds, code, output = done.result()
            results.append(name)
            print(output, end='')
            print(f'[{len(results)}/{len(CHECKS)}] {name}: {"passed" if code == 0 else f"FAILED ({code})"} in {seconds:.0f} s', flush=True)
            if code != 0:
                failed.append(name)
    assert sorted(results) == sorted(check.__name__ for check in CHECKS), 'Every check must report a result'
    print(f'{browser_name}: {len(CHECKS) - len(failed)} of {len(CHECKS)} checks passed in {time.monotonic() - started:.0f} s', flush=True)
    if failed:
        raise SystemExit('Failed: ' + ', '.join(failed))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'])
    parser.add_argument('--only', choices=[check.__name__ for check in CHECKS], metavar='CHECK', help='run one check, with its traceback')
    parser.add_argument('--jobs', type=int, default=2, help='checks to run at the same time (default 2)')
    options = parser.parse_args()
    if options.only:
        report_stall(CHECK_TIMEOUT - 20)
        run(options.browser, [check for check in CHECKS if check.__name__ == options.only])
    else:
        run_all(options.browser, max(1, options.jobs))
