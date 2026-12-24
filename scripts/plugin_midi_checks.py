"""MIDI from the piano roll to a plugin instrument: which notes arrive, and that none is left sounding.

Uses the shipped source-built WebCLAP Synth. On the real Bridge page a held note must end on bypass, unpatch, Stop and
Panic, and must not come back afterwards. On a bare page with the real engine, runtime and plugin host, one plugin on
"MIDI out" and one on "Drums out" must each play their own part and nothing of the other. Run on its own, it prints what
it measured.
"""
import argparse

from playwright.sync_api import TimeoutError as Timeout
from playwright.sync_api import sync_playwright

from rack_smoke_helpers import SLOW, open_rack

TAIL = 400  # The synth fades a released note out over 250 ms.

# ---- the real page ----------------------------------------------------------
SETUP = """async () => {
  const { getPluginInfo } = await import('/src/plugins/index.js');
  const rack = window.__dawRack, info = await getPluginInfo('app.daewaeb.synth');
  const edits = [await rack.editProject({ type: 'notes.set', notes: [{ id: 'held', beat: 0, pitch: 60, duration: 4, velocity: 1 }] }),
    await rack.editProject({ type: 'transport.set', values: { bpm: 40, loop: false } })];
  return edits.concat([{ type: 'setPlugin', id: 'wclap', plugin: { adapter: 'wclap', pluginId: info.id, version: info.version, assetSha256: info.sha256 } },
    { type: 'connect', from: { device: 'sequencer', port: 'midi-out' }, to: { device: 'wclap', port: 'midi-in' } },
    { type: 'connect', from: { device: 'wclap', port: 'out' }, to: { device: 'monitor', port: 'in' } }].map(command => rack.dispatch(command).ok));
}"""
READY = """() => { const { audio, live } = window.__dawRack;
  return audio.phase === 'ready' && audio.context === 'running' && live?.status?.wclap?.state === 'ready'; }"""
# The loudest and the quietest of the next few readings of the plugin's own output meter.
LEVELS = """async count => {
  const peaks = [];
  for (let last = window.__dawRack.live; peaks.length < count;) {
    await new Promise(done => setTimeout(done, 15));
    if (window.__dawRack.live !== last) { last = window.__dawRack.live; peaks.push(last.meters.wclap.peak); }
  }
  return [Math.min(...peaks), Math.max(...peaks)];
}"""


def check_held_notes(browser, origin):
    context = browser.new_context(viewport={'width': 1500, 'height': 1000})
    problems = []
    try:
        page = context.new_page()
        page.on('pageerror', lambda error: problems.append(str(error)))
        open_rack(page, origin, session='plugin-midi')
        assert page.evaluate(SETUP) == [True] * 5, 'the song or the synth could not be set up'
        page.mouse.click(700, 5)
        page.wait_for_function(READY, timeout=SLOW)

        def transport(action):
            page.evaluate("action => window.__dawRack.actions.run('bridge', action, {})", action)

        def bypass(value):
            assert page.evaluate("value => window.__dawRack.dispatch({ type: 'bypass', id: 'wclap', value }).ok", value)

        def unpatch():
            assert page.evaluate("""() => { const rack = window.__dawRack;
              return rack.dispatch({ type: 'disconnect', id: rack.state.cables.find(c => c.to.device === 'wclap' && c.to.port === 'midi-in').id }).ok; }""")

        def hold():
            transport('stop')  # Panic leaves the position where it was.
            transport('play')
            page.wait_for_function('() => window.__dawRack.live.meters.wclap.peak > 0.1', timeout=SLOW)

        def silent(what, playing=False):
            try:
                page.wait_for_function('() => window.__dawRack.live.meters.wclap.peak < 0.001', timeout=2000)
            except Timeout:
                raise AssertionError(f'{what}: the plugin still sounds, peak {page.evaluate(LEVELS, 3)}') from None
            low, high = page.evaluate(LEVELS, 6)
            assert high < 0.001, f'{what}: the note came back, peak {high}'
            assert page.evaluate('() => window.__dawRack.stats().playing') is playing, what

        for action in ('stop', 'panic'):
            hold()
            transport(action)
            silent(action)
            hold()
            bypass(True)
            silent(f'bypass before {action}', playing=True)
            transport(action)
            page.wait_for_timeout(TAIL)
            bypass(False)
            silent(f'bypass, {action}, bypass off')

        hold()
        bypass(True)
        assert page.evaluate("() => window.__dawRack.editProject({ type: 'notes.set', notes: [] })")
        page.wait_for_timeout(TAIL)
        bypass(False)
        silent('a note deleted while the plugin was bypassed', playing=True)
        transport('stop')
        assert page.evaluate("() => window.__dawRack.editProject({ type: 'notes.set', notes: [{ id: 'held', beat: 0, pitch: 60, duration: 4, velocity: 1 }] })")

        hold()
        unpatch()
        silent('unpatched during the note', playing=True)
        transport('stop')
        transport('panic')
        silent('unpatched, Stop and Panic')
        assert page.evaluate('() => window.__dawRack.undo()'), 'the cable could not be put back'
        silent('patched again')
        hold()
        transport('stop')
        silent('the last Stop')
        report = page.evaluate('() => window.__dawRack.audio.report')
        assert report and not report['errors'], report
        assert not problems, problems
    finally:
        context.close()


# ---- the bare engine, runtime and plugin host -------------------------------
RIG = r"""async () => {
  const { AudioEngine } = await import('/src/core/engine.js');
  const { createProject } = await import('/src/core/project.js');
  const { RackRuntime } = await import('/src/rack/audio/index.js');
  const { validateRack } = await import('/src/rack/core/rack-state.js');
  const { loadPlugin, getPluginInfo } = await import('/src/plugins/index.js');
  const info = await getPluginInfo('app.daewaeb.synth'), base = createProject();
  const context = new AudioContext();
  await context.resume();
  const code = `registerProcessor('tape', class extends AudioWorkletProcessor {
    process([input]) { if (input[0]) this.port.postMessage([currentFrame, input[0].slice()]); return true; } })`;
  await context.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
  const sleep = ms => new Promise(done => setTimeout(done, ms));

  /** Everything `node` plays from now on, readable by audio-clock time. */
  const tape = node => {
    const blocks = [], recorder = new AudioWorkletNode(context, 'tape', { channelCount: 1, channelCountMode: 'explicit' });
    recorder.port.onmessage = event => blocks.push(event.data);
    node.connect(recorder).connect(context.destination);
    return {
      at(from, seconds) {
        const rate = context.sampleRate, start = Math.round(from * rate), out = new Float32Array(Math.round(seconds * rate));
        for (const [frame, samples] of blocks) {
          for (let i = Math.max(0, start - frame); i < samples.length && frame + i - start < out.length; i++) out[frame + i - start] = samples[i];
        }
        return out;
      },
      rms(from, seconds) { return Math.sqrt(this.at(from, seconds).reduce((sum, x) => sum + x * x, 0) / Math.round(seconds * context.sampleRate)); },
    };
  };

  const device = (id, kind, extra = {}) => ({ id, kind, params: {}, ...extra });
  const cable = (id, from, port, to, jack) => ({ id, from: { device: from, port }, to: { device: to, port: jack } });
  const plugin = { adapter: 'wclap', pluginId: info.id, version: info.version, assetSha256: info.sha256 };
  /** The built-in synth, one plugin per entry of `jacks` ({ id: sequencer jack }) and a monitor, playing one small song. */
  window.__play = async ({ jacks, notes, drums = [], bpm, settings = {}, transport = {}, seconds, before = async () => {} }) => {
    const ids = Object.keys(jacks), engine = new AudioEngine();
    engine.setProject({
      ...base, drums, notes: notes.map(([beat, pitch, duration], i) => ({ id: `n${i}`, beat, pitch, duration, velocity: 1 })),
      instrument: { ...base.instrument, waveform: 'square', attack: 0.005, release: 0.05 },
      transport: { ...base.transport, loop: false, bpm, ...transport }, settings: { ...base.settings, ...settings },
    });
    const devices = [device('seq', 'sequencer'), device('synth', 'synth'), ...ids.map(id => device(id, 'plugin-wclap', { plugin })), device('mon', 'monitor')];
    const state = validateRack({
      version: 1, view: 'front', selection: [], cabinets: [{ id: 'c', slots: devices.map(d => d.id) }], devices,
      cables: [cable('s', 'seq', 'midi-out', 'synth', 'midi-in'), ...ids.map(id => cable(`m-${id}`, 'seq', jacks[id], id, 'midi-in')), cable('a', ids[0], 'out', 'mon', 'in')],
    });
    const runtime = new RackRuntime({ context, engine, state, services: { loadPlugin } });
    try {
      await Promise.all(ids.map(id => runtime.getAdapter(id).whenSettled()));
      const states = ids.map(id => runtime.getAdapter(id).status.state);
      if (states.some(value => value !== 'ready')) throw new Error(`plugins: ${states}`);
      const tapes = Object.fromEntries(['synth', ...ids].map(id => [id, tape(runtime.getAdapter(id).outputs.out)]));
      await engine.start();
      const start = engine._anchorTime, at = beat => start + beat * 60 / bpm;
      await before({ engine, runtime, context, start, at, sleep });
      while (context.currentTime < start + seconds) await sleep(20);
      engine.stop();
      await sleep(150);
      return { tapes, at };
    } finally {
      runtime.dispose();
      await engine.close();
    }
  };
}"""

JACKS = r"""async () => {
  const hits = [[1, 'kick'], [2, 'snare'], [3, 'hat']].map(([beat, voice]) => ({ beat, voice, velocity: 1 }));
  const { tapes, at } = await window.__play({ jacks: { melody: 'midi-out', drums: 'midi-out-drums' }, notes: [[0, 72, 0.25]], drums: hits, bpm: 120, seconds: 1.9 });
  const levels = tape => [0, 1, 2, 3].map(beat => Number(tape.rms(at(beat) + 0.03, 0.03).toFixed(4)));
  return { melody: levels(tapes.melody), drums: levels(tapes.drums) };
}"""


def check_bare(browser, origin):
    context = browser.new_context()
    try:
        page = context.new_page()
        page.goto(origin + '/README.md', wait_until='domcontentloaded')
        page.mouse.click(5, 5)  # Lets the page start its audio.
        page.evaluate(RIG)
        jacks = page.evaluate(JACKS)
        print('plugin level on beats 0 (melody note), 1, 2 and 3 (kick, snare, hat):', jacks, flush=True)
        assert jacks['melody'][0] > 0.05 and max(jacks['melody'][1:]) < 0.02, jacks
        assert jacks['drums'][0] < 0.001 and min(jacks['drums'][1:]) > 0.05, jacks
    finally:
        context.close()


def check_plugin_midi(browser, origin):
    check_held_notes(browser, origin)
    check_bare(browser, origin)
    print('Plugin MIDI: held notes end on bypass, unpatch, Stop and Panic; each MIDI jack plays its own part: passed', flush=True)


if __name__ == '__main__':
    from smoke_launch import launch_browser
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'], nargs='?', default='chromium')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = launch_browser(playwright, args.browser)
        try:
            check_plugin_midi(browser, args.origin)
        finally:
            browser.close()
