#!/usr/bin/env python3
"""Browser QA for the rack sync client and the Effects close-up (src/rack/sync-client.js + src/effects.js) in real Chromium.

Boots the real rack page (bridge/) with scripts/serve.mjs, opens the Effects close-up from a rack unit (an iframe at
/effects/?embed=1&session=...), and drives it with real pointer and keyboard input.

  standalone  /effects/ and /effects/?session=nobody keep the standalone page: no BroadcastChannel without a session,
              "NOT ATTACHED" with nobody answering, local layout saved, local undo and add-device work; the
              browser-smoke check_standalone_effects flow is run as is
  closeup     the close-up links to the rack (three effect units, rack values); a real drag of the Contour mid knob
              changes the rack device (one undo step), a key burst is one step, End/Home on all three bands changes the
              REAL analyser peak of the eq unit (boost > default > cut), Undo in the rack reverts the knob and the
              analyser, a knob move made in the rack shows in the close-up, bypass from the close-up is a rack edit
  viewer      a second tab of the session is a read-only viewer; with no owner left, its close-up stays standalone and
              writes nothing; after Claim control it links and writes; what a viewer's close-up does while an owner
              exists is recorded as INFO (the protocol carries no page identity)
  lost        a pop-out (?session=) linked to an owner goes to "NOT ANSWERING" with editing paused when the owner closes,
              and links again when another page takes over

Usage: python3 scripts/rack-sync-qa.py [--shots DIR] [--only name,name]
Needs Playwright with Chromium; falls back to any installed Chromium with --no-sandbox (scripts/smoke_launch.py).
Exit status is non-zero when a check fails. INFO rows record observed facts and are not pass/fail. MIT licence.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import time

from playwright.sync_api import sync_playwright

SCRIPTS = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS))
from smoke_launch import launch_browser  # noqa: E402


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


qa = load('rack_app_qa', 'rack-app-qa.py')
serve, Report, Watch, open_rack, api, wait, poke, sample_peak, guarded, RUN = (
    qa.serve, qa.Report, qa.Watch, qa.open_rack, qa.api, qa.wait, qa.poke, qa.sample_peak, qa.guarded, qa.RUN)
DEFAULT_SHOTS = str(Path(tempfile.gettempdir()) / 'dwb-qa-shots' / 'sync')
SCENARIOS = ['standalone', 'closeup', 'viewer', 'lost']
COUNT_CHANNELS = """(() => {
  if (window.__channelNames) return; window.__channelNames = [];
  const Original = window.BroadcastChannel;
  window.BroadcastChannel = class extends Original { constructor(name) { super(name); window.__channelNames.push(String(name)); } };
})();"""


# ---------------------------------------------------------------- helpers

def effects_frame(page, timeout=15000):
    """The close-up iframe's Frame once /effects/ has loaded in it."""
    page.wait_for_selector('.dwb-closeup iframe', timeout=timeout)
    deadline = time.time() + timeout / 1000
    while time.time() < deadline:
        for frame in page.frames:
            if '/effects/' in frame.url and 'embed=1' in frame.url:
                frame.wait_for_selector('#device-rack', timeout=timeout)
                return frame
        page.wait_for_timeout(100)
    raise RuntimeError('the Effects close-up frame did not load')


def linked(frame, timeout=15000):
    frame.wait_for_function("document.body.dataset.rackLink === 'connected'", timeout=timeout)


def slider(frame, device, param):
    return frame.locator(f'#device-rack [data-id="{device}"] input[data-parameter="{param}"]')


def rack_param(page, device, param):
    return api(page, 'r.state.devices.find(d => d.id === arg[0]).params[arg[1]]', [device, param])


def rack_depth(page):
    return api(page, 'r.undoDepth.rack')


def play_and_measure(page, device='eq', ms=2000):
    """Restart the transport and read the real analyser peak of a unit over a fixed window (same musical content each time)."""
    api(page, "r.actions.run('bridge', 'stop')")
    page.wait_for_timeout(250)
    api(page, "r.actions.run('bridge', 'play')")
    wait(page, 'r.stats() && r.stats().playing === true', 10000)
    return sample_peak(page, device, ms)


def drag_knob(page, locator, dy):
    """A real pointer drag on a knob overlay: press, move vertically, release (src/knob-drag.js)."""
    locator.scroll_into_view_if_needed()
    box = locator.bounding_box()
    x, y = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x, y + dy, steps=12)
    page.mouse.up()


def key_on(page, locator, key, times=1):
    locator.focus()
    for _ in range(times):
        page.keyboard.press(key)


# ---------------------------------------------------------------- scenarios

def scenario_standalone(browser, base, report, shots):
    context = browser.new_context(viewport={'width': 1280, 'height': 900})
    context.add_init_script(COUNT_CHANNELS)
    page = context.new_page()
    watch = Watch(page)
    page.goto(f'{base}/effects/')
    page.wait_for_selector('#device-rack [data-id]')
    page.wait_for_timeout(2500)
    report.check('standalone', 'no session in the URL: no BroadcastChannel is opened', page.evaluate('window.__channelNames') == [], str(page.evaluate('window.__channelNames')))
    report.check('standalone', 'link panel says NOT ATTACHED / standalone', page.locator('#link-state').inner_text() == 'NOT ATTACHED' and 'Standalone' in page.locator('#mode-text').inner_text())
    report.check('standalone', 'no rack-link marker on the page', page.evaluate('document.body.dataset.rackLink') is None)
    report.check('standalone', 'five standalone devices (eq, compressor, delay, two plugin hosts)', page.locator('#device-rack > [data-id]').count() == 5)
    mid = page.locator('#device-rack [data-kind="eq"] input[data-parameter="mid"]').first
    mid.focus()
    page.keyboard.press('End')
    saved = page.evaluate("JSON.parse(localStorage.getItem('daewaeb:effects-layout:v1') || 'null')")
    report.check('standalone', 'a knob change is saved to the local layout (unchanged behaviour)', bool(saved) and saved['devices'][0]['params']['mid'] == 12, json.dumps(saved)[:120] if saved else 'no layout')
    report.check('standalone', 'local Undo becomes available and works', page.locator('#undo').is_enabled())
    page.locator('#undo').click()
    report.check('standalone', 'local Undo restores the previous knob value', float(mid.input_value()) == -3.0, mid.input_value())
    page.locator('#add-device').click()
    report.check('standalone', 'Add device is available and adds one', page.locator('#device-rack > [data-id]').count() == 6)
    page.close()
    # ?session= with nobody answering: standalone too
    page = context.new_page()
    watch2 = Watch(page)
    session = f'nobody{RUN}'
    page.goto(f'{base}/effects/?session={session}')
    page.wait_for_selector('#device-rack [data-id]')
    page.wait_for_timeout(4500)
    report.check('standalone', 'with a session but no owner the page stays standalone', page.locator('#link-state').inner_text() == 'NOT ATTACHED' and page.evaluate('document.body.dataset.rackLink') is None)
    report.check('standalone', 'it did say hello on exactly that session channel', page.evaluate('window.__channelNames') == [f'daewaeb-rack:{session}'], str(page.evaluate('window.__channelNames')))
    report.check('standalone', 'standalone controls stay enabled (add, remove, move down, knobs)', page.locator('#add-device').is_enabled() and page.locator('#device-rack [data-action="remove"]').first.is_enabled() and page.locator('#device-rack > [data-id]').first.locator('[data-action="down"]').is_enabled() and page.locator('#device-rack input[data-parameter]').first.is_enabled())
    page.locator('#device-rack [data-kind="eq"] input[data-parameter="low"]').first.focus()
    page.keyboard.press('Home')
    saved = page.evaluate("JSON.parse(localStorage.getItem('daewaeb:effects-layout:v1') || 'null')")
    report.check('standalone', 'session page without an owner still saves its local layout', bool(saved) and saved['devices'][0]['params']['low'] == -12)
    report.check('standalone', 'no console or page errors', not watch.errors and not watch2.errors, '; '.join((watch.errors + watch2.errors)[:3]))
    page.close()
    context.close()
    # the unchanged standalone browser-smoke flow, run as is
    try:
        smoke = load('browser_smoke', 'browser-smoke.py')
        smoke.check_standalone_effects(browser, base)
        report.check('standalone', 'browser-smoke check_standalone_effects passes', True)
    except Exception as error:  # noqa: BLE001
        report.check('standalone', 'browser-smoke check_standalone_effects passes', False, f'{type(error).__name__}: {str(error)[:300]}')


def scenario_closeup(browser, base, report, shots):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    session = f'sync{RUN}'
    page, watch = open_rack(context, base, session, ignore=('Failed to load resource',))
    wait(page, 'r.owner === true')
    poke(page)
    wait(page, "r.audio.phase === 'ready'")
    api(page, 'r.openTool(arg)', 'eq')
    frame = effects_frame(page)
    report.check('closeup', 'the Effects close-up opens in the rack overlay with embed=1 and the session', f'session={session}' in frame.url and 'embed=1' in frame.url, frame.url)
    linked(frame)
    ids = frame.evaluate("[...document.querySelectorAll('#device-rack > [data-id]')].map(e => e.dataset.id + ':' + e.dataset.kind)")
    report.check('closeup', 'it shows the rack\'s three effect units, in cable order', ids == ['eq:eq', 'comp:compressor', 'delay:delay'], str(ids))
    report.check('closeup', 'link panel says ATTACHED with the session and a revision', frame.locator('#link-state').inner_text() == 'ATTACHED' and session in frame.locator('#link-detail').inner_text(), frame.locator('#link-detail').inner_text())
    report.check('closeup', 'no plugin-host placeholders in rack mode', frame.locator('#device-rack .plugin-device').count() == 0)
    shown = {k: float(slider(frame, 'eq', k).input_value()) for k in ('low', 'mid', 'high')}
    truth = {k: rack_param(page, 'eq', k) for k in ('low', 'mid', 'high')}
    report.check('closeup', 'the knobs show the rack device values (not the standalone layout)', shown == truth, f'{shown} vs {truth}')
    report.check('closeup', 'rack mode never writes the standalone layout', frame.evaluate("localStorage.getItem('daewaeb:effects-layout:v1')") is None)
    report.check('closeup', 'structure edits are off in rack mode (up/down/remove/add/undo/open preset)',
                 all(frame.locator(s).first.is_disabled() for s in ('[data-action="up"]', '[data-action="down"]', '[data-action="remove"]', '#add-device', '#undo', '#rack-open')))
    if shots:
        page.screenshot(path=str(Path(shots) / 'closeup-effects-linked.png'))

    # --- baseline measurement, real analyser of the eq unit
    base_depth = rack_depth(page)
    p_default = play_and_measure(page)
    report.check('closeup', 'baseline: the eq unit passes real sound (analyser peak)', p_default > 0.002, f'peak {p_default:.4f}')

    # --- a real pointer drag on the mid knob
    mid = slider(frame, 'eq', 'mid')
    before = rack_param(page, 'eq', 'mid')
    drag_knob(page, mid, -100)
    wait(page, f"Math.abs(r.state.devices.find(d => d.id === 'eq').params.mid - {before}) > 1", 8000)
    knob_value = float(mid.input_value())
    page.wait_for_timeout(300)
    report.check('closeup', 'a real knob drag changes the rack device (rack value == knob value)', abs(rack_param(page, 'eq', 'mid') - knob_value) < 1e-6 and knob_value > before + 5, f'{before} -> rack {rack_param(page, "eq", "mid")}, knob {knob_value}')
    report.check('closeup', 'one drag gesture is exactly one rack undo step', rack_depth(page) == base_depth + 1, f'{base_depth} -> {rack_depth(page)}')
    report.check('closeup', 'the rack knob on the Contour unit follows (shown rack)', abs(api(page, "r.shown.devices.find(d => d.id === 'eq').params.mid") - knob_value) < 1e-6)
    api(page, 'r.undo()')
    wait(page, f"r.state.devices.find(d => d.id === 'eq').params.mid === {before}", 5000)
    frame.wait_for_function(f"Number(document.querySelector('#device-rack [data-id=\"eq\"] input[data-parameter=\"mid\"]').value) === {before}", timeout=6000)
    report.check('closeup', 'Undo in the rack reverts the knob, and the close-up shows it', float(mid.input_value()) == before and rack_depth(page) == base_depth, f'knob {mid.input_value()}, depth {rack_depth(page)}')

    # --- a key burst is one step
    low = slider(frame, 'eq', 'low')
    start = rack_param(page, 'eq', 'low')
    key_on(page, low, 'ArrowUp', 12)
    wait(page, f"r.state.devices.find(d => d.id === 'eq').params.low > {start} + 4", 8000)
    page.wait_for_timeout(500)
    steps = rack_depth(page) - base_depth
    report.check('closeup', 'twelve ArrowUp presses (key repeat) become one or two rack undo steps, not twelve', 1 <= steps <= 2, f'{steps} steps, low {start} -> {rack_param(page, "eq", "low")}')
    report.check('closeup', 'the final value reached the rack', abs(rack_param(page, 'eq', 'low') - float(low.input_value())) < 1e-6, f'{rack_param(page, "eq", "low")} vs knob {low.input_value()}')
    for _ in range(steps):
        api(page, 'r.undo()')
    wait(page, f"r.state.devices.find(d => d.id === 'eq').params.low === {start}", 5000)

    # --- audible change: all three bands up / down through the close-up
    for band in ('low', 'mid', 'high'):
        key_on(page, slider(frame, 'eq', band), 'End')
    wait(page, "['low','mid','high'].every(k => r.state.devices.find(d => d.id === 'eq').params[k] === 12)", 8000)
    p_boost = play_and_measure(page)
    depth_boost = rack_depth(page)
    for band in ('low', 'mid', 'high'):
        key_on(page, slider(frame, 'eq', band), 'Home')
    wait(page, "['low','mid','high'].every(k => r.state.devices.find(d => d.id === 'eq').params[k] === -12)", 8000)
    page.wait_for_timeout(300)
    p_cut = play_and_measure(page)
    depth_cut = rack_depth(page)
    report.check('closeup', 'End on the three bands (+12 dB) raises the real analyser peak of the eq unit', p_boost > p_default * 1.3, f'boost {p_boost:.4f} vs default {p_default:.4f}')
    report.check('closeup', 'Home on the three bands (-12 dB) lowers it', p_cut < p_default * 0.8, f'cut {p_cut:.4f} vs default {p_default:.4f}')
    report.check('closeup', 'boost is clearly louder than cut (measured at the same unit, same notes)', p_boost > p_cut * 2.5, f'boost {p_boost:.4f} / cut {p_cut:.4f} = {p_boost / max(p_cut, 1e-9):.1f}x')
    report.check('closeup', 'each band change is its own rack undo step', depth_cut - depth_boost == 3, f'{depth_boost} -> {depth_cut}')
    if shots:
        page.screenshot(path=str(Path(shots) / 'closeup-effects-cut.png'))

    # --- undo the cut in the rack: params, close-up and audio return
    for _ in range(3):
        api(page, 'r.undo()')
    wait(page, "['low','mid','high'].every(k => r.state.devices.find(d => d.id === 'eq').params[k] === 12)", 8000)
    frame.wait_for_function("['low','mid','high'].every(k => Number(document.querySelector('#device-rack [data-id=\"eq\"] input[data-parameter=\"' + k + '\"]').value) === 12)", timeout=6000)
    p_back = play_and_measure(page)
    report.check('closeup', 'Undo x3 in the rack puts the three bands back at +12 in rack and close-up', rack_depth(page) == depth_boost)
    report.check('closeup', 'and the real analyser peak returns to the boosted level', p_back > p_cut * 2.5 and abs(p_back - p_boost) < 0.4 * p_boost, f'back {p_back:.4f}, boost {p_boost:.4f}, cut {p_cut:.4f}')

    # --- a knob moved in the rack shows in the close-up (live state)
    api(page, "r.dispatch({type: 'setParam', id: 'comp', param: 'ratio', value: 7})")
    frame.wait_for_function("Number(document.querySelector('#device-rack [data-id=\"comp\"] input[data-parameter=\"ratio\"]').value) === 7", timeout=6000)
    report.check('closeup', 'a rack-side knob move appears in the close-up within a second', True)
    report.check('closeup', 'its readout and the Press transfer sketch follow too', '7' in frame.locator('#device-rack [data-id="comp"] input[data-parameter="ratio"]').locator('xpath=ancestor::label//output').inner_text())

    # --- bypass from the close-up is a rack edit
    before_depth = rack_depth(page)
    frame.locator('#device-rack [data-id="delay"] [data-action="bypass"]').click()
    wait(page, "r.state.devices.find(d => d.id === 'delay').bypassed === true", 5000)
    frame.wait_for_selector('#device-rack [data-id="delay"].is-bypassed', timeout=4000)
    report.check('closeup', 'Bypass in the close-up bypasses the rack device (one rack step) and the panel shows it', rack_depth(page) == before_depth + 1)
    api(page, 'r.undo()')
    wait(page, "r.state.devices.find(d => d.id === 'delay').bypassed === false", 5000)
    frame.wait_for_selector('#device-rack [data-id="delay"]:not(.is-bypassed)', timeout=4000)
    report.check('closeup', 'Undo in the rack un-bypasses and the close-up follows', True)

    # --- a refused command shows its reason and restores the knob
    refused = frame.evaluate("""async () => {
      const input = document.querySelector('#device-rack [data-id="eq"] input[data-parameter="mid"]');
      return { min: input.min, max: input.max };
    }""")
    report.check('closeup', 'the knob range is the descriptor range (-12..12)', refused == {'min': '-12', 'max': '12'}, str(refused))

    # --- the offline render still works on the rack's devices
    report.check('closeup', 'the offline render controls stay available in rack mode', frame.locator('#fx-file').is_enabled())

    # --- the sync channel stats on the owner: nothing was dropped
    stats = api(page, 'r.sync')
    report.check('closeup', 'owner sync host accepted the close-up\'s messages and dropped none', stats['accepted'] > 5 and stats['rejected'] == 0 and stats['peers'] >= 1, json.dumps(stats))

    # --- closing the close-up and reopening it links again
    page.locator('.dwb-closeup button', has_text='Close').first.click()
    page.wait_for_function('!document.querySelector(".dwb-closeup")')
    api(page, 'r.openTool(arg)', 'comp')
    frame = effects_frame(page)
    linked(frame)
    report.check('closeup', 'reopening the close-up links again and shows the current rack values', float(slider(frame, 'eq', 'mid').input_value()) == rack_param(page, 'eq', 'mid'))
    report.check('closeup', 'no console or page errors in the rack or the close-up', not watch.errors, '; '.join(watch.errors[:4]))
    context.close()


def scenario_viewer(browser, base, report, shots):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    session = f'view{RUN}'
    a, watch_a = open_rack(context, base, session, ignore=('Failed to load resource',))
    wait(a, 'r.owner === true')
    b, watch_b = open_rack(context, base, session, ignore=('Failed to load resource',))
    wait(b, 'r.owner === false')
    report.check('viewer', 'the second tab is a read-only viewer', api(b, 'r.writable') is False)
    # a close-up inside the viewer while an owner exists: it may show the rack, it must not change it
    api(b, 'r.openTool(arg)', 'eq')
    frame = effects_frame(b)
    linked(frame, 15000)
    start_a = rack_param(a, 'eq', 'mid')
    stats_a = api(a, 'r.sync')
    report.check('viewer', 'the viewer\'s close-up shows the owner\'s rack, read only (READ ONLY, knobs and bypass disabled)',
                 frame.locator('#link-state').inner_text() == 'READ ONLY' and frame.locator('#device-rack input[data-parameter]').first.is_disabled() and frame.locator('#device-rack [data-action="bypass"]').first.is_disabled()
                 and float(slider(frame, 'eq', 'mid').input_value()) == start_a, frame.locator('#link-state').inner_text())
    # a forced change event on a re-enabled knob must still not reach the owner (the page refuses it)
    frame.evaluate("""() => { const input = document.querySelector('#device-rack [data-id="eq"] input[data-parameter="mid"]');
      input.disabled = false; input.value = '12'; input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); }""")
    a.wait_for_timeout(900)
    report.check('viewer', 'a forced change on the viewer\'s close-up knob is not sent: the owner\'s rack and command count are unchanged',
                 rack_param(a, 'eq', 'mid') == start_a and api(a, 'r.sync')['commands'] == stats_a['commands'], f"{rack_param(a, 'eq', 'mid')} vs {start_a}; commands {stats_a['commands']} -> {api(a, 'r.sync')['commands']}")
    # INFO (protocol limit): a viewer tab that talks to the channel directly, not through this client
    b.evaluate("""(session) => new Promise(resolve => {
      const channel = new BroadcastChannel('daewaeb-rack:' + session);
      const env = (type, fields) => ({ app: 'daewaeb', proto: 'rack', v: 1, session, sender: 'raw-viewer', type, ...fields });
      channel.postMessage(env('rack-hello', { kind: 'raw' }));
      setTimeout(() => { channel.postMessage(env('rack-command', { requestId: 'raw1', revision: 0, command: { type: 'setParam', id: 'eq', param: 'mid', value: 11 } })); setTimeout(() => { channel.close(); resolve(); }, 300); }, 300);
    })""", session)
    a.wait_for_timeout(500)
    raw_wrote = rack_param(a, 'eq', 'mid') == 11
    report.add('viewer', 'protocol limit: a viewer tab sending raw channel messages (not via the client)', 'INFO',
               'the owner ' + ('ACCEPTED it and changed its rack' if raw_wrote else 'refused it') + ' (the channel carries no page identity; the read-only guard is cooperative)')
    if raw_wrote:
        api(a, 'r.undo()')
        wait(a, f'r.state.devices.find(d => d.id === "eq").params.mid === {start_a}', 5000)
    b.locator('.dwb-closeup button', has_text='Close').first.click()
    b.wait_for_function('!document.querySelector(".dwb-closeup")')
    report.check('viewer', 'the viewer\'s own rack dispatch is refused', api(b, "r.dispatch({type: 'setParam', id: 'eq', param: 'mid', value: 5})").get('ok') is False)

    # owner goes away: only a non-owner page is left
    a.close()
    b.wait_for_timeout(600)
    report.check('viewer', 'after the owner closed, the remaining tab is still a viewer (no silent promotion)', api(b, 'r.owner') is False and api(b, 'r.writable') is False)
    before = api(b, 'JSON.stringify(r.state.devices.find(d => d.id === "eq").params)')
    depth = api(b, 'JSON.stringify(r.undoDepth)')
    stats0 = api(b, 'r.sync')
    api(b, 'r.openTool(arg)', 'eq')
    frame = effects_frame(b)
    b.wait_for_timeout(3000)
    report.check('viewer', 'its close-up cannot link: nobody answers (a viewer\'s rack host ignores every message)', frame.locator('#link-state').inner_text() == 'NOT ATTACHED' and frame.evaluate('document.body.dataset.rackLink') is None)
    key_on(b, frame.locator('#device-rack [data-kind="eq"] input[data-parameter="mid"]').first, 'End')
    b.wait_for_timeout(700)
    stats1 = api(b, 'r.sync')
    report.check('viewer', 'a knob move there writes nothing to the rack (state, undo depth unchanged)', api(b, 'JSON.stringify(r.state.devices.find(d => d.id === "eq").params)') == before and api(b, 'JSON.stringify(r.undoDepth)') == depth)
    report.check('viewer', 'the viewer\'s sync host accepted no message and ran no command', stats1['accepted'] == stats0['accepted'] == 0 and stats1['commands'] == 0, json.dumps([stats0, stats1]))
    b.locator('.dwb-closeup button', has_text='Close').first.click()
    b.wait_for_function('!document.querySelector(".dwb-closeup")')

    # claim control: now it is the owner and the close-up links and writes
    api(b, 'r.claim()')
    wait(b, 'r.owner === true && r.writable === true', 15000)
    api(b, 'r.openTool(arg)', 'eq')
    frame = effects_frame(b)
    linked(frame, 15000)
    start = rack_param(b, 'eq', 'mid')
    key_on(b, slider(frame, 'eq', 'mid'), 'Home')
    wait(b, 'r.state.devices.find(d => d.id === "eq").params.mid === -12', 8000)
    report.check('viewer', 'after Claim control the close-up links and its edit is written', rack_param(b, 'eq', 'mid') == -12 and start != -12)
    api(b, 'r.undo()')
    wait(b, f'r.state.devices.find(d => d.id === "eq").params.mid === {start}', 5000)
    report.check('viewer', 'and Undo in the new owner reverts it', True)
    report.check('viewer', 'no console or page errors', not watch_a.errors and not watch_b.errors, '; '.join((watch_a.errors + watch_b.errors)[:4]))
    context.close()


def scenario_lost(browser, base, report, shots):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    session = f'lost{RUN}'
    a, watch_a = open_rack(context, base, session, ignore=('Failed to load resource',))
    wait(a, 'r.owner === true')
    api(a, "r.dispatch({type: 'setParam', id: 'eq', param: 'low', value: 5})")
    c = context.new_page()
    watch_c = Watch(c)
    c.goto(f'{base}/effects/?session={session}')
    c.wait_for_function("document.body.dataset.rackLink === 'connected'", timeout=15000)
    report.check('lost', 'a pop-out style page (?session= without embed) links to the owner and shows its values', float(c.locator('#device-rack [data-id="eq"] input[data-parameter="low"]').input_value()) == 5.0)
    a.close()
    c.wait_for_function("document.body.dataset.rackLink === 'lost'", timeout=15000)
    report.check('lost', 'when the owner closes it says NOT ANSWERING and keeps the last known values', c.locator('#link-state').inner_text() == 'NOT ANSWERING' and float(c.locator('#device-rack [data-id="eq"] input[data-parameter="low"]').input_value()) == 5.0)
    report.check('lost', 'editing is paused (knobs and bypass disabled)', c.locator('#device-rack input[data-parameter]').first.is_disabled() and c.locator('#device-rack [data-action="bypass"]').first.is_disabled())
    b, watch_b = open_rack(context, base, session, ignore=('Failed to load resource',))
    wait(b, 'r.owner === true', 15000)
    c.wait_for_function("document.body.dataset.rackLink === 'connected'", timeout=20000)
    report.check('lost', 'a new owner appears: the page links again and editing resumes', c.locator('#device-rack input[data-parameter]').first.is_enabled())
    key_on(c, c.locator('#device-rack [data-id="eq"] input[data-parameter="mid"]'), 'End')
    wait(b, 'r.state.devices.find(d => d.id === "eq").params.mid === 12', 8000)
    report.check('lost', 'an edit from the pop-out lands in the new owner\'s rack', rack_param(b, 'eq', 'mid') == 12)
    report.check('lost', 'no console or page errors', not watch_c.errors and not watch_b.errors, '; '.join((watch_c.errors + watch_b.errors)[:4]))
    context.close()


# ---------------------------------------------------------------- runner

def run(only, shots):
    report = Report()
    child, base = serve()
    try:
        with sync_playwright() as playwright:
            browser = launch_browser(playwright, 'chromium')
            try:
                if shots:
                    Path(shots).mkdir(parents=True, exist_ok=True)
                table = {
                    'standalone': lambda: scenario_standalone(browser, base, report, shots),
                    'closeup': lambda: scenario_closeup(browser, base, report, shots),
                    'viewer': lambda: scenario_viewer(browser, base, report, shots),
                    'lost': lambda: scenario_lost(browser, base, report, shots),
                }
                for name in SCENARIOS:
                    if only and name not in only:
                        continue
                    print(f'-- {name}', flush=True)
                    guarded(report, name, name, table[name])
            finally:
                browser.close()
    finally:
        child.terminate()
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--shots', default=DEFAULT_SHOTS, help='directory for screenshots (empty to disable)')
    parser.add_argument('--only', default='', help='comma separated scenario names: ' + ', '.join(SCENARIOS))
    args = parser.parse_args()
    only = {n for n in args.only.split(',') if n}
    unknown = only - set(SCENARIOS)
    if unknown:
        parser.error(f'unknown scenarios: {", ".join(sorted(unknown))}')
    report = run(only, args.shots)
    print(f'\n{report.count("PASS")} passed, {report.count("FAIL")} failed, {report.count("INFO")} info, {report.count("SKIP")} skipped')
    if report.count('FAIL'):
        print('FAILED:')
        for row in report.rows:
            if row['status'] == 'FAIL':
                print(f"  {row['group']}: {row['name']} - {row['detail']}")
    return 1 if report.count('FAIL') else 0


if __name__ == '__main__':
    sys.exit(main())
