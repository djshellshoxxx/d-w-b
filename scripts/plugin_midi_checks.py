"""MIDI from the piano roll to a plugin instrument: which notes arrive, when, and that none is left sounding.

Uses the shipped source-built WebCLAP Synth. On the real Bridge page a held note must end on bypass, unpatch, Stop and
Panic, and must not come back afterwards. On a bare page with the real engine, runtime and plugin host, one plugin on
"MIDI out" and one on "Drums out" must each play their own part and nothing of the other, and the notes must start
together with those of the built-in synth at a scheduler interval of 10, 25 and 50 ms, with none late or left on after a
seek, a tempo change, a loop, Stop, Panic and a pulled cable. Run on its own, it prints what it measured.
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
            low, high = page.evaluate(LEVELS, 4)
            assert high < 0.001, f'{what}: the note came back, peak {high}'
            assert page.evaluate('() => window.__dawRack.stats().playing') is playing, what

        for action in ('stop', 'panic'):
            hold()
            transport(action)
            silent(action)
            hold()
            bypass(True)
            transport(action)
            page.wait_for_timeout(TAIL)
            bypass(False)
            silent(f'bypass, {action}, bypass off')

        hold()
        unpatch()
        silent('unpatched during the note', playing=True)
        transport('stop')
        assert page.evaluate('() => window.__dawRack.undo()'), 'the cable could not be put back'
        silent('unpatched, stopped and patched again')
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
      await before({ engine, runtime, context, state });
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

# A row of short notes on both synths, a change in the middle of it, and `end`; both just before a note, when it has been sent to the plugin
# already. The synth has its shortest release, so whatever it plays between the notes that are due is a note that came late or did not end.
TIMING = r"""async ({ interval, change, end, cut = 0.6, bpm = 171 }) => {
  const LATENCY = 0.06; // What the page asks for must have reached the ear by then, on a loaded machine too.
  const notes = Array.from({ length: 16 }, (_, i) => [i / 2, 60 + i, 0.25]), parts = [], quiet = [];
  let ended;
  const { tapes } = await window.__play({
    jacks: { plugin: 'midi-out' }, notes, bpm, settings: { schedulerIntervalMs: interval }, seconds: cut * 2 + 0.6,
    transport: change === 'loop' ? { loop: true, loopStart: 0, loopEnd: 1.5 } : {},
    before: async ({ engine, runtime, context, state }) => {
      const until = async time => { while (context.currentTime < time) await new Promise(done => setTimeout(done, 1)); };
      const beforeNote = after => {
        const beat = engine._anchorBeat, rate = engine.project.transport.bpm / 60;
        return until(engine._anchorTime + (Math.ceil((beat + after * rate) * 2) / 2 - beat) / rate - 0.018);
      };
      const unit = change => runtime.apply({ ...state, ...change });
      const part = () => {
        const { bpm } = engine.project.transport;
        const last = parts.at(-1); if (last) last.to = context.currentTime;
        parts.push({ start: engine._anchorTime, beat: engine._anchorBeat, bpm, to: Infinity });
      };
      runtime.getAdapter('plugin').setParam('3', 1);
      part();
      await beforeNote(cut);
      if (change === 'seek') engine.seek(1.25);
      if (change === 'tempo') engine.setProject({ ...engine.project, transport: { ...engine.project.transport, bpm: 133 } });
      if (change !== 'loop') part();
      await beforeNote((change === 'loop' ? 2 : 1) * cut);
      parts.at(-1).to = ended = context.currentTime;
      if (end === 'stop' || end === 'panic') engine[end]();
      if (end === 'unpatch') unit({ cables: state.cables.filter(c => c.id !== 'm-plugin') });
      if (end === 'bypass') {
        unit({ devices: state.devices.map(d => (d.id === 'plugin' ? { ...d, bypassed: true } : d)) });
        engine.stop();
        await until(ended + LATENCY);
        unit({});
      }
    },
  });
  // Every note the engine had due, by start and end time.
  const due = [];
  for (const { start, beat, bpm, to } of parts) {
    const length = change === 'loop' ? 1.5 : 8;
    for (let pass = 0; pass < 12; pass++) for (const [at, , duration] of notes) {
      const from = start + (at + pass * length - beat) * 60 / bpm;
      if (at < length && from >= start - 1e-6 && from < to) due.push({ from, to: Math.min(to, from + duration * 60 / bpm), cut: to });
    }
  }
  const first = (tape, from, seconds, level) => { const x = tape.at(from, seconds), i = x.findIndex(v => Math.abs(v) > level); return i < 0 ? null : 1000 * i * seconds / x.length; };
  const onsets = tape => due.filter(note => note.cut - note.from > 0.05).map(({ from }) => { const ms = first(tape, from - 0.01, 0.05, 0.02); return ms === null ? null : Number((ms - 10).toFixed(2)); });
  // The gaps between the notes, and the time after the end.
  due.sort((a, b) => a.from - b.from).forEach((note, i) => {
    const to = due[i + 1]?.from ?? ended + 0.35, from = Math.max(note.to + 0.02, note.cut < to ? note.cut + LATENCY : 0);
    if (to - from > 0.005) quiet.push({ at: Math.round(1000 * (from - ended)), sound: first(tapes.plugin, from, to - from - 0.001, 0.001) });
  });
  return { plugin: onsets(tapes.plugin), synth: onsets(tapes.synth), gaps: quiet.length, late: quiet.filter(gap => gap.sound !== null) };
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
        for interval, change, end in ((10, 'seek', 'stop'), (25, 'tempo', 'panic'), (50, 'loop', 'unpatch')):
            heard = page.evaluate(TIMING, {'interval': interval, 'change': change, 'end': end})
            where = f'scheduler interval {interval} ms, {change}, {end}'
            assert None not in heard['plugin'] + heard['synth'] and len(heard['plugin']) > 5, (where, heard)
            print(f'{where}: {len(heard["plugin"])} onsets, plugin {min(heard["plugin"])} to {max(heard["plugin"])} ms, '
                  f'built-in synth {min(heard["synth"])} to {max(heard["synth"])} ms, {len(heard["late"])} of {heard["gaps"]} gaps not silent', flush=True)
            apart = sorted(abs(a - b) for a, b in zip(heard['plugin'], heard['synth']))
            assert apart[-2] < 2, (where, heard)  # A page that stalls for a moment may send one note late.
            assert not heard['late'], (where, heard)
    finally:
        context.close()


def check_plugin_midi(browser, origin):
    check_held_notes(browser, origin)
    check_bare(browser, origin)
    print('Plugin MIDI: held notes end on bypass, unpatch, Stop and Panic; each MIDI jack plays its own part; onsets match the built-in synth: passed', flush=True)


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
