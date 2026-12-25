#!/usr/bin/env python3
"""Browser QA for recording in THE RACK (src/rack/app/recorder-host.js + src/recorder-core.js) in real Chromium.

Drives the real rack page (bridge/) with Chrome's fake media device (--use-fake-device-for-media-stream
--use-fake-ui-for-media-stream), plain (scripts/serve.mjs) and under the GitHub Pages prefix /d-w-b/
(scripts/serve-prefix.mjs). Everything goes through the real Rec / Stop keys of the Recorder unit.

  record     Rec arms the microphone, a second Rec records 2 s, Stop commits: live telemetry (state, elapsed, peaks, REAL
             analyser peak), the take in local recovery (IndexedDB, decoded and non-silent), the take in the project as
             one media-mix track = ONE project undo step (Undo detaches, Redo restores), survives a reload
  denied     a refused microphone permission: explained in the tray, state DENIED, nothing recorded; a later grant works
  cable      a cabled line input records without any microphone request (getUserMedia never called); the take carries
             the rack's own audio
  lost       the input device is unplugged mid-take: the part captured so far is kept and committed, with the reason
  unattached no migrated recovery: the take is saved to local recovery, the project is untouched, the tray says why and
             offers a real WAV download that decodes and is non-silent
  viewer     a read-only second tab cannot arm or record and never asks for the microphone
  hidden     the tab becoming hidden during a take does not stop it

Plain capture only: no latency compensation, no alignment is measured or claimed (ROADMAP DW-050 stays Planned). The 60 s cap,
finalize timeout, stop-with-no-data and hostile worklet data are covered by tests/recorder-core.test.js, not here.

Usage: python3 scripts/rack-recorder-qa.py [--modes plain,prefix] [--only name,name] [--shots DIR]
Needs Playwright with Chromium (falls back to any installed Chromium with --no-sandbox). Exit status is non-zero when a
check fails. INFO rows record observed facts and are not pass/fail. MIT licence.
"""
import argparse
import importlib.util
import json
import math
from pathlib import Path
import struct
import sys
import tempfile
import wave

from playwright.sync_api import sync_playwright

SCRIPTS = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS))
from smoke_launch import chromium_fallbacks  # noqa: E402


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


qa = load('rack_app_qa', 'rack-app-qa.py')
integration = load('rack_integration_qa', 'rack-integration-qa.py')
Report, open_rack, api, wait, poke, unit, sample_peak, RUN = qa.Report, qa.open_rack, qa.api, qa.wait, qa.poke, qa.unit, qa.sample_peak, qa.RUN
start_server, Mode, PREFIX = integration.start_server, integration.Mode, integration.PREFIX


def write_fake_microphone(path, seconds=1, rate=48000, hz=440, amplitude=0.5):
    """A continuous mono tone for Chrome's fake microphone (a whole number of cycles, so the loop is seamless).

    Chrome's default fake device only beeps for a few milliseconds twice a second. The rack's meters are instantaneous
    analyser readings taken every 100 ms, a period that divides the beep period, so in some runs the poll never lands on
    a beep and the "real analyser agrees" check read 0 for the whole take (about one run in three here). That was the
    check's fixture, not the meter, so the device plays a steady tone instead.
    """
    frames = b''.join(struct.pack('<h', round(32767 * amplitude * math.sin(2 * math.pi * hz * n / rate))) for n in range(seconds * rate))
    with wave.open(str(path), 'wb') as out:
        out.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
        out.writeframes(frames)
    return path


FAKE_MICROPHONE = write_fake_microphone(Path(tempfile.gettempdir()) / 'dwb-qa-fake-microphone.wav')
FLAGS = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', f'--use-file-for-fake-audio-capture={FAKE_MICROPHONE}']
SCENARIOS = ['record', 'denied', 'cable', 'lost', 'unattached', 'viewer', 'hidden']
DEFAULT_SHOTS = str(Path(tempfile.gettempdir()) / 'dwb-qa-shots' / 'recorder')

# Count every microphone request and keep the streams, so the QA can prove when none was made and can unplug a device.
MEDIA_PROBE = '''(() => {
  const md = navigator.mediaDevices; if (!md || window.__gumPatched) return; window.__gumPatched = true;
  const real = md.getUserMedia.bind(md);
  window.__gum = { calls: 0, streams: [], deny: false };
  md.getUserMedia = async constraints => {
    window.__gum.calls++;
    if (window.__gum.deny) throw new DOMException('Permission denied by the QA', 'NotAllowedError');
    const stream = await real(constraints); window.__gum.streams.push(stream); return stream;
  };
})();'''

READ_RECOVERY = '''async () => {
  const module = await import(new URL('../src/core/recorder-recovery.js', location.href).href);
  const result = await new module.RecorderRecoveryStore().read();
  const take = result.take;
  if (!take) return null;
  let peak = 0, sumSquares = 0, n = 0;
  for (const channel of take.channels) for (let i = 0; i < take.frames; i++) { const v = Math.abs(channel[i]); if (v > peak) peak = v; sumSquares += v * v; n++; }
  return { frames: take.frames, sampleRate: take.sampleRate, channels: take.channels.length, peak, rms: Math.sqrt(sumSquares / Math.max(1, n)), wavBytes: take.wav.size };
}'''


def launch(playwright):
    try:
        return playwright.chromium.launch(args=FLAGS)
    except Exception as error:  # noqa: BLE001 - the pinned build may be missing on a workstation
        for path in chromium_fallbacks():
            try:
                browser = playwright.chromium.launch(executable_path=str(path), args=FLAGS + ['--no-sandbox'])
                print(f'pinned Chromium unavailable ({str(error).splitlines()[0][:100]}); using {path}', flush=True)
                return browser
            except Exception:  # noqa: BLE001
                continue
        raise


class Rows:
    def __init__(self, report, mode):
        self.report, self.mode = report, mode

    def check(self, group, name, ok, detail=''):
        return self.report.check(f'{self.mode.name}/{group}', name, ok, '' if ok and not detail else str(detail))

    def info(self, group, name, detail=''):
        self.report.add(f'{self.mode.name}/{group}', name, 'INFO', str(detail))


# ---------------------------------------------------------------- helpers

def new_context(browser, viewport=(1600, 1100)):
    context = browser.new_context(viewport={'width': viewport[0], 'height': viewport[1]})
    context.add_init_script(MEDIA_PROBE)
    return context


def accept_dialogs(page):
    page.on('dialog', lambda dialog: dialog.accept())


def migrate_recovery(page):
    """The one-time step that makes attached audio possible: a Studio checkpoint, then Migrate recovery."""
    page.evaluate("window.__dawRack.openStudio('checkpoints')")
    page.wait_for_selector('dialog#studio[open]')
    page.locator('#checkpoint').click()
    page.wait_for_function("document.querySelector('#migrate-recovery') && !document.querySelector('#migrate-recovery').disabled", timeout=10000)
    page.locator('#migrate-recovery').click()
    page.wait_for_function("document.querySelector('#migrate-recovery')?.hidden === true", timeout=15000)
    page.keyboard.press('Escape')
    page.wait_for_function("!document.querySelector('dialog#studio[open]')", timeout=5000)


def loop_off(page):
    if api(page, 'r.project.transport.loop'):
        api(page, "r.actions.run('bridge', 'loop')")
        wait(page, 'r.project.transport.loop === false')


def key(page, device, name):
    return unit(page, device).locator(f'.dwb-btn[data-action="{name}"]').first


def tel(page, device='recorder'):
    return api(page, f'r.live.telemetry["{device}"]')


def tray_messages(page):
    return api(page, 'r.tray.map(t => t.message)')


def last_take(page):
    return api(page, 'r.recorder.lastTake')


def wait_take_done(page, timeout=20000):
    """The take ended, was written (or not) to local recovery, and the attach decision was made."""
    wait(page, "r.recorder.phase === 'idle' && !r.recorder.busy && r.recorder.lastTake !== null && r.recorder.lastTake.committed !== null && r.recorder.lastTake.attached !== null", timeout)


def read_recovery(page):
    return page.evaluate(READ_RECOVERY)


LEVELS = """async ([minMs, maxMs]) => {
  // The fake microphone plays a steady tone: watch at least minMs, and up to maxMs until both readings have seen it.
  let analyser = 0, chunk = 0; const start = performance.now();
  for (;;) {
    const waited = performance.now() - start;
    const t = window.__dawRack.live?.telemetry?.recorder, m = window.__dawRack.live?.meters?.recorder;
    if (m && m.peak > analyser) analyser = m.peak;
    if (t) for (const k of ['peak', 'peakL', 'peakR']) if (t[k] > chunk) chunk = t[k];
    if (waited >= maxMs || (waited >= minMs && analyser > 0.05 && chunk > 0.05)) break;
    await new Promise(r => setTimeout(r, 30));
  }
  return { analyser, chunk, watchedMs: Math.round(performance.now() - start) };
}"""


def record_for(page, seconds):
    """Rec (arm if the microphone is not hot yet), Rec (record), wait until audio flows, then watch `seconds`.
    Returns the telemetry at the end and the largest levels seen (real analyser and the chunk peaks of the unit)."""
    if tel(page).get('state') not in ('armed', 'stopped'):
        key(page, 'recorder', 'rec').click()
        wait(page, "r.live.telemetry.recorder && r.live.telemetry.recorder.state === 'armed'", 15000)
    key(page, 'recorder', 'rec').click()
    wait(page, "r.live.telemetry.recorder && r.live.telemetry.recorder.state === 'recording'", 15000)
    # The first take of a cold browser needs a moment before the audio thread delivers its first chunk.
    wait(page, "r.live.telemetry.recorder.elapsedSec > 0.2", 15000)
    levels = page.evaluate(LEVELS, [int(seconds * 1000), int(seconds * 1000) + 4000])
    return tel(page), levels


def wav_stats(path):
    """Peak and frames of a PCM16 WAV file read with the standard library only."""
    data = Path(path).read_bytes()
    assert data[:4] == b'RIFF' and data[8:12] == b'WAVE', 'not a RIFF/WAVE file'
    pos, fmt, samples = 12, None, b''
    while pos + 8 <= len(data):
        tag, size = data[pos:pos + 4], struct.unpack('<I', data[pos + 4:pos + 8])[0]
        body = data[pos + 8:pos + 8 + size]
        if tag == b'fmt ':
            fmt = struct.unpack('<HHIIHH', body[:16])
        elif tag == b'data':
            samples = body
        pos += 8 + size + (size & 1)
    assert fmt and fmt[0] == 1 and fmt[5] == 16, f'unexpected WAV format {fmt}'
    values = struct.unpack(f'<{len(samples) // 2}h', samples[:len(samples) // 2 * 2])
    return {'channels': fmt[1], 'sampleRate': fmt[2], 'frames': len(values) // fmt[1], 'peak': max(map(abs, values)) / 32768 if values else 0}


# ---------------------------------------------------------------- scenarios

def scenario_record(browser, mode, rows, shots):
    G = 'record'
    context = new_context(browser)
    page, watch = open_rack(context, mode.base, f'rec{RUN}-{mode.name}')
    accept_dialogs(page)
    wait(page, 'r.owner === true')
    migrate_recovery(page)
    loop_off(page)
    rows.check(G, 'Recorder unit has Rec and Stop keys', key(page, 'recorder', 'rec').count() == 1 and key(page, 'recorder', 'stop').count() == 1)
    rows.check(G, 'no microphone request before the first Rec press', page.evaluate('window.__gum.calls') == 0)
    project_undo = api(page, 'r.undoDepth.project')
    key(page, 'recorder', 'rec').click()
    wait(page, "r.live.telemetry.recorder && r.live.telemetry.recorder.state === 'armed'", 15000)
    rows.check(G, 'first Rec press arms the microphone (state ARMED, one request, nothing recording)', page.evaluate('window.__gum.calls') == 1 and api(page, "r.recorder.phase") == 'idle', json.dumps(tel(page)))
    rows.check(G, 'tray says how to continue', any('Press Rec again' in m for m in tray_messages(page)), json.dumps(tray_messages(page)))
    seen, levels = record_for(page, 2.0)
    rows.check(G, 'second Rec press records: state RECORDING with 2 channels', seen.get('state') == 'recording' and seen.get('channels') == 2, json.dumps(seen))
    rows.check(G, 'elapsed time is sample-counted and about the time watched', 1.5 <= seen.get('elapsedSec', 0) <= 7.0, str(seen.get('elapsedSec')))
    rows.check(G, 'the unit reports a non-zero level while recording, and the real analyser agrees', levels['chunk'] > 0.05 and levels['analyser'] > 0.05, json.dumps(levels))
    rows.check(G, 'one microphone request in total', page.evaluate('window.__gum.calls') == 1)
    key(page, 'recorder', 'stop').click()
    wait_take_done(page)
    take = last_take(page)
    rows.check(G, 'Stop commits the take', take['committed'] is True and take['attached'] is True, json.dumps(take))
    rows.check(G, 'the take is about 2 s of 2-channel audio at the context rate', 1.8 <= take['seconds'] <= 8.0 and take['channels'] == 2 and take['sampleRate'] in (44100, 48000), json.dumps(take))
    rows.check(G, 'the take is not silent', take['peak'] > 0.05, str(take['peak']))
    after = tel(page)
    rows.check(G, 'telemetry shows STOPPED with the take length', after.get('state') == 'stopped' and abs(after.get('elapsedSec', 0) - take['seconds']) < 0.01, json.dumps(after))
    recovered = read_recovery(page)
    rows.check(G, 'the same take is in local recovery (IndexedDB), decoded and non-silent', bool(recovered) and recovered['frames'] == take['frames'] and recovered['peak'] > 0.05 and recovered['rms'] > 0.001, json.dumps(recovered))
    rows.check(G, 'the take is attached to the project (media mix Attached)', api(page, 'r.live.telemetry.bridge.attachedMix') == 'Attached', str(api(page, 'r.live.telemetry.bridge.attachedMix')))
    rows.check(G, 'a committed take is ONE project undo step', api(page, 'r.undoDepth.project') == project_undo + 1, f"{project_undo} -> {api(page, 'r.undoDepth.project')}")
    rows.check(G, 'the tray names the track and does not claim an aligned overdub', any('"Rack take 1"' in m and 'no latency alignment' in m for m in tray_messages(page)) and not any('overdub' in m.lower() for m in tray_messages(page)), json.dumps(tray_messages(page)))
    rows.check(G, 'no rack edit was made (rack undo depth unchanged)', api(page, 'r.undoDepth.rack') == 0)
    api(page, 'r.undo()')
    wait(page, f'r.undoDepth.project === {project_undo}', 10000)
    rows.check(G, 'Undo takes the track out of the project in one step', api(page, 'r.live.telemetry.bridge.attachedMix') != 'Attached', str(api(page, 'r.live.telemetry.bridge.attachedMix')))
    rows.check(G, 'the take itself stays in local recovery after the project Undo', bool(read_recovery(page)))
    api(page, 'r.redo()')
    wait(page, f'r.undoDepth.project === {project_undo + 1}', 10000)
    rows.check(G, 'Redo puts the track back', api(page, 'r.live.telemetry.bridge.attachedMix') == 'Attached')
    # Second take: joins the same mix as another track, again one step.
    record_for(page, 1.0)
    key(page, 'recorder', 'stop').click()
    wait(page, "r.recorder.lastTake && r.recorder.lastTake.note.includes('Rack take 2')", 20000)
    rows.check(G, 'a second take becomes "Rack take 2" and one more project step', last_take(page)['attached'] is True and api(page, 'r.undoDepth.project') == project_undo + 2)
    shot = Path(shots) / f'{mode.name}-record.png' if shots else None
    if shot:
        page.screenshot(path=str(shot))
    api(page, 'r.flush && r.flush()')
    page.reload()
    page.wait_for_function('window.__dawRack !== undefined', timeout=15000)
    page.evaluate('window.__dawRack.ready')
    wait(page, 'r.owner === true')
    page.wait_for_timeout(1500)
    rows.check(G, 'after a reload the media mix is still attached to the project', api(page, 'r.live.telemetry.bridge.attachedMix') == 'Attached', str(api(page, 'r.live.telemetry.bridge.attachedMix')))
    again = read_recovery(page)
    rows.check(G, 'after a reload the latest take is still in local recovery and non-silent', bool(again) and again['peak'] > 0.05, json.dumps(again))
    rows.check(G, 'after a reload the unit is idle (no recording is claimed)', tel(page).get('state') in (None, 'idle'), json.dumps(tel(page)))
    rows.check(G, 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_denied(browser, mode, rows, shots):
    G = 'denied'
    context = new_context(browser)
    page, watch = open_rack(context, mode.base, f'den{RUN}-{mode.name}')
    wait(page, 'r.owner === true')
    page.evaluate('window.__gum.deny = true')
    key(page, 'recorder', 'rec').click()
    wait(page, "r.live.telemetry.recorder && r.live.telemetry.recorder.state === 'denied'", 15000)
    rows.check(G, 'a refused permission shows DENIED on the unit', tel(page).get('state') == 'denied', json.dumps(tel(page)))
    rows.check(G, 'the tray explains it', any('denied' in m.lower() for m in tray_messages(page)), json.dumps(tray_messages(page)))
    key(page, 'recorder', 'rec').click()
    page.wait_for_timeout(800)
    rows.check(G, 'a second Rec press asks again and records nothing', page.evaluate('window.__gum.calls') == 2 and api(page, 'r.recorder.phase') == 'idle' and last_take(page) is None)
    key(page, 'recorder', 'stop').click()
    page.evaluate('window.__gum.deny = false')
    key(page, 'recorder', 'rec').click()
    wait(page, "r.live.telemetry.recorder && r.live.telemetry.recorder.state === 'armed'", 15000)
    rows.check(G, 'after the permission is granted the next Rec arms normally', tel(page).get('state') == 'armed', json.dumps(tel(page)))
    rows.check(G, 'no take, no project edit', last_take(page) is None and api(page, 'r.undoDepth.project') == 0)
    rows.check(G, 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_cable(browser, mode, rows, shots):
    G = 'cable'
    context = new_context(browser)
    page, watch = open_rack(context, mode.base, f'cab{RUN}-{mode.name}')
    accept_dialogs(page)
    wait(page, 'r.owner === true')
    migrate_recovery(page)
    loop_off(page)
    result = api(page, "r.dispatch({type: 'connect', from: {device: 'synth', port: 'out'}, to: {device: 'recorder', port: 'in'}})")
    rows.check(G, 'the synth output is cabled to the recorder line input', result.get('ok') is True, json.dumps(result))
    wait(page, "r.live.telemetry.recorder && r.live.telemetry.recorder.inputs === 1", 5000)
    rows.check(G, 'the unit counts the cabled input', tel(page).get('inputs') == 1, json.dumps(tel(page)))
    key(page, 'bridge', 'play').click()
    wait(page, 'r.stats() && r.stats().playing === true', 10000)
    key(page, 'recorder', 'rec').click()
    wait(page, "r.live.telemetry.recorder && r.live.telemetry.recorder.state === 'recording'", 15000)
    rows.check(G, 'a single Rec press records from the cable', tel(page).get('state') == 'recording')
    wait(page, "r.live.telemetry.recorder.elapsedSec > 0.2", 15000)
    rows.check(G, 'no microphone request was made', page.evaluate('window.__gum.calls') == 0)
    page.wait_for_timeout(2000)
    key(page, 'recorder', 'stop').click()
    wait_take_done(page)
    take = last_take(page)
    rows.check(G, 'the take carries the rack audio (not silent) and joined the project', take['peak'] > 0.01 and take['attached'] is True and take['committed'] is True, json.dumps(take))
    recovered = read_recovery(page)
    rows.check(G, 'the same take is in local recovery', bool(recovered) and recovered['frames'] == take['frames'] and recovered['peak'] > 0.01, json.dumps(recovered))
    rows.check(G, 'Stop ended the take only: the input stays patched', tel(page).get('inputs') == 1)
    key(page, 'bridge', 'stop').click()
    rows.check(G, 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_lost(browser, mode, rows, shots):
    G = 'lost'
    context = new_context(browser)
    page, watch = open_rack(context, mode.base, f'lost{RUN}-{mode.name}')
    accept_dialogs(page)
    wait(page, 'r.owner === true')
    migrate_recovery(page)
    loop_off(page)
    record_for(page, 1.6)
    # A real unplug stops the track and fires "ended".
    page.evaluate("for (const s of window.__gum.streams) for (const t of s.getAudioTracks()) { t.stop(); t.dispatchEvent(new Event('ended')); }")
    wait_take_done(page)
    take = last_take(page)
    rows.check(G, 'the part recorded before the device went away is kept and committed', take['committed'] is True and take['seconds'] > 0.5 and take['peak'] > 0.05, json.dumps(take))
    rows.check(G, 'the reason is recorded and told to the user', 'disconnected' in str(take['reason']).lower() and any('interrupted (input disconnected)' in m.lower() for m in tray_messages(page)), json.dumps([take['reason'], tray_messages(page)]))
    rows.check(G, 'the unit does not claim a clean STOPPED', tel(page).get('state') != 'stopped', json.dumps(tel(page)))
    rows.check(G, 'the take is in local recovery', bool(read_recovery(page)))
    key(page, 'recorder', 'rec').click()
    wait(page, "r.live.telemetry.recorder && r.live.telemetry.recorder.state === 'armed'", 15000)
    rows.check(G, 'Rec arms the microphone again afterwards', page.evaluate('window.__gum.calls') == 2, str(page.evaluate('window.__gum.calls')))
    rows.check(G, 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_unattached(browser, mode, rows, shots):
    G = 'unattached'
    context = new_context(browser)
    page, watch = open_rack(context, mode.base, f'una{RUN}-{mode.name}')
    wait(page, 'r.owner === true')
    record_for(page, 1.5)
    key(page, 'recorder', 'stop').click()
    wait_take_done(page)
    take = last_take(page)
    rows.check(G, 'without migrated recovery the take is saved to local recovery', take['committed'] is True and take['attached'] is False, json.dumps(take))
    rows.check(G, 'the project is untouched (no edit, no media mix)', api(page, 'r.undoDepth.project') == 0 and api(page, 'r.live.telemetry.bridge.attachedMix') != 'Attached')
    rows.check(G, 'the reason is explained (Migrate recovery)', 'Migrate recovery' in take['note'], take['note'])
    warning = api(page, "r.tray.find(t => t.code === 'recorder') ?? null")
    rows.check(G, 'the tray carries a warning for the take', bool(warning) and warning['severity'] == 'warning', json.dumps(warning))
    rows.check(G, 'the tray offers a visible Download WAV button', page.locator('.dwb-tray button', has_text='Download WAV').first.is_visible())
    with page.expect_download(timeout=15000) as download:
        page.locator('.dwb-tray button', has_text='Download WAV').first.click()
    path = download.value.path()
    stats = wav_stats(path)
    rows.check(G, 'the downloaded file is the take: PCM16 WAV, same length, not silent', download.value.suggested_filename.endswith('.wav') and stats['frames'] == take['frames'] and stats['peak'] > 0.05, f"{download.value.suggested_filename} {stats}")
    rows.check(G, 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


def scenario_viewer(browser, mode, rows, shots):
    G = 'viewer'
    context = new_context(browser)
    session = f'view{RUN}-{mode.name}'
    owner, watch_owner = open_rack(context, mode.base, session)
    wait(owner, 'r.owner === true')
    viewer, watch_viewer = open_rack(context, mode.base, session)
    wait(viewer, 'r.owner === false')
    key(viewer, 'recorder', 'rec').click()
    viewer.wait_for_timeout(800)
    rows.check(G, 'a viewer tab cannot arm or record and says why', any('viewer' in m.lower() for m in tray_messages(viewer)), json.dumps(tray_messages(viewer)))
    rows.check(G, 'the viewer never asked for the microphone and made no take', viewer.evaluate('window.__gum.calls') == 0 and api(viewer, 'r.recorder.phase') == 'idle' and last_take(viewer) is None)
    rows.check(G, 'the viewer shows no recording state', tel(viewer).get('state') in (None, 'idle'), json.dumps(tel(viewer)))
    rows.check(G, 'no console or page errors', not watch_owner.errors and not watch_viewer.errors, '; '.join((watch_owner.errors + watch_viewer.errors)[:3]))
    context.close()


def scenario_hidden(browser, mode, rows, shots):
    G = 'hidden'
    context = new_context(browser)
    page, watch = open_rack(context, mode.base, f'hid{RUN}-{mode.name}')
    accept_dialogs(page)
    wait(page, 'r.owner === true')
    migrate_recovery(page)
    loop_off(page)
    record_for(page, 0.5)
    before = tel(page).get('elapsedSec', 0)
    page.evaluate("""() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); }""")
    page.wait_for_timeout(1200)
    rows.check(G, 'a hidden tab keeps recording', tel(page).get('state') == 'recording' and tel(page).get('elapsedSec', 0) > before + 0.5, f"{before} -> {tel(page).get('elapsedSec')}")
    page.evaluate("""() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); document.dispatchEvent(new Event('visibilitychange')); }""")
    key(page, 'recorder', 'stop').click()
    wait_take_done(page)
    take = last_take(page)
    rows.check(G, 'the take that spanned the hidden period is complete', take['committed'] is True and take['seconds'] > before + 0.9, json.dumps(take))
    rows.check(G, 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


SCENARIO_FUNCS = {'record': scenario_record, 'denied': scenario_denied, 'cable': scenario_cable, 'lost': scenario_lost,
                  'unattached': scenario_unattached, 'viewer': scenario_viewer, 'hidden': scenario_hidden}


# ---------------------------------------------------------------- run

def run(modes, only, shots):
    report = Report()
    with sync_playwright() as playwright:
        browser = launch(playwright)
        servers = []
        try:
            targets = []
            if 'plain' in modes:
                child, origin = start_server('scripts/serve.mjs', {})
                servers.append(child)
                targets.append(Mode('plain', origin, ''))
            if 'prefix' in modes:
                child, origin = start_server('scripts/serve-prefix.mjs', {'PREFIX': PREFIX + '/'})
                servers.append(child)
                targets.append(Mode('prefix', origin, PREFIX))
            for mode in targets:
                rows = Rows(report, mode)
                print(f'== mode {mode.name}: {mode.base}', flush=True)
                for name in only:
                    fn = SCENARIO_FUNCS.get(name)
                    if fn:
                        qa.guarded(report, f'{mode.name}/{name}', name, fn, browser, mode, rows, shots)
        finally:
            browser.close()
            for child in servers:
                child.terminate()
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--modes', default='plain,prefix')
    parser.add_argument('--only', default=','.join(SCENARIOS))
    parser.add_argument('--shots', default='')
    args = parser.parse_args()
    shots = args.shots or None
    if shots:
        Path(shots).mkdir(parents=True, exist_ok=True)
    report = run([m for m in args.modes.split(',') if m], [s for s in args.only.split(',') if s], shots)
    print(f"\n{report.count('PASS')} passed, {report.count('FAIL')} failed, {report.count('INFO')} info, {report.count('SKIP')} skipped")
    for row in report.rows:
        if row['status'] == 'FAIL':
            print(f"  FAIL {row['group']}: {row['name']} - {row['detail']}")
    sys.exit(1 if report.count('FAIL') else 0)


if __name__ == '__main__':
    main()
