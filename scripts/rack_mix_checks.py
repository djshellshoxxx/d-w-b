"""Rack mix regression: what the default rack plays is balanced like the WAV export.

Renders the real engine buses, RackRuntime and default rack in OfflineAudioContext and compares them with the real
exports: pan law, attached mix, solo, a second mixer and the metronome. Then checks the metronome and the second
mixer on the real Bridge page. Run on its own, it prints the measured levels.
"""
import argparse

from playwright.sync_api import expect, sync_playwright

SLOW = 15000
# Observed native floating residue after click-off was 1.77e-16 in Firefox
# with the audio clock running; its exact DSP cause has not been established.
# This -240 dBFS floor is for the live float analyser only. Existing offline/PCM
# assertions stay unchanged; the audible-click positive control remains >0.02.
LIVE_SILENCE_FLOOR = 1e-12
LIVE_SILENCE_PREDICATE = '''floor => {
  const peak = window.__mixTap.peak();
  return Number.isFinite(peak) && peak <= floor;
}'''
# The default Monitor level (0.8, unity at 0.7) is the only level the rack adds on purpose once its effects are off.
MONITOR_DB = 2.499
# The Drums unit's own default level (0.65) sits just under unity.
DRUMS_LEVEL_DB = -0.644

MEASURE = r"""async () => {
  const { AudioEngine, eventsInWindow, renderWav, renderBridgeBundleWav } = await import('/src/core/engine.js');
  const { createProject } = await import('/src/core/project.js');
  const { scheduleSynth, scheduleDrum, scheduleClick, voiceBus, mediaBus, clickBus, encodeWav } = await import('/src/core/synthesis.js');
  const { encodeMediaMix } = await import('/src/core/media-mix.js');
  const { encodeBridgeBundle } = await import('/src/core/bridge-bundle.js');
  const { RackRuntime } = await import('/src/rack/audio/index.js');
  const { createDefaultRack, validateRack, applyCommand } = await import('/src/rack/core/rack-state.js');
  const { overlayProject } = await import('/src/rack/app/mappings.js');

  const RATE = 44100, SECONDS = 2.5, START = 0.1;
  const base = createProject();
  const note = { id: 'n1', beat: 0, pitch: 60, duration: 4, velocity: 1 };
  const hit = { beat: 0, voice: 'snare', velocity: 1 };
  // `play` names the only thing sounding, so each part of the mix is measured by itself.
  const project = (play, { pan = 0, solo = false, metronome = false } = {}) => ({
    ...base,
    notes: play === 'keys' ? [note] : [],
    drums: play === 'drums' ? [hit] : [],
    transport: { ...base.transport, metronome, loop: false },
    tracks: base.tracks.map(track => (track.id === 'keys' ? { ...track, pan, solo } : track)),
  });
  // Steady part of the note or tone; the whole of the drum hit.
  const span = play => (play === 'drums' ? [0, 0.2] : [0.3, 0.9]);
  const level = (channels, play, start) => {
    const [from, to] = span(play).map(t => Math.round((start + t) * RATE));
    return channels.map(data => {
      let sum = 0;
      for (let i = from; i < to; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / (to - from));
      return rms > 1e-6 ? Number((20 * Math.log10(rms)).toFixed(2)) : null;
    });
  };
  const peak = buffer => {
    let value = 0;
    for (let c = 0; c < 2; c++) for (const sample of buffer.getChannelData(c)) value = Math.max(value, Math.abs(sample));
    return Number(value.toFixed(4));
  };

  const tone = new Float32Array(RATE * 2).map((_, i) => 0.25 * Math.sin(2 * Math.PI * 440 * i / RATE));
  const wav = await encodeWav({ numberOfChannels: 2, sampleRate: RATE, length: tone.length, getChannelData: () => tone }).arrayBuffer();
  const mediaBytes = encodeMediaMix({ name: 'Tone', masterGain: 1, tracks: [{ id: 'tone', name: 'tone.wav', gain: 1, pan: 0, mute: false, solo: false, bytes: wav }] });

  const exported = async (play, options) => {
    const value = project(play, options);
    const blob = play === 'media' ? (await renderBridgeBundleWav(new Blob([encodeBridgeBundle(value, mediaBytes)]))).blob : await renderWav(value);
    const pcm = new Int16Array(await blob.arrayBuffer(), 44);
    return level([0, 1].map(c => Float32Array.from({ length: pcm.length / 2 }, (_, i) => pcm[i * 2 + c] / 32768)), play, 0);
  };

  // The rack exactly as the page plays it (project values on top), with the effects bypassed.
  const rackState = (value, { mixers = 1, change = state => state } = {}) => {
    const raw = structuredClone(createDefaultRack());
    for (const device of raw.devices) if (['eq', 'comp', 'delay'].includes(device.id)) device.bypassed = true;
    let state = validateRack(raw);
    if (mixers === 2) state = applyCommand(state, { type: 'duplicate', id: 'mixer', routing: 'none' }).state;
    return overlayProject(change(state), value);
  };
  const played = async (play, options = {}) => {
    const value = project(play, options);
    const context = new OfflineAudioContext(2, RATE * SECONDS, RATE);
    const engine = new AudioEngine();
    engine.setProject(value);
    const runtime = new RackRuntime({ context, engine, state: rackState(value, options) });
    clearInterval(engine._timer);
    const report = runtime.getReport();
    if (report.errors.length || report.unresolved.length) throw new Error(JSON.stringify(report));
    if (play === 'keys') scheduleSynth(context, voiceBus(engine.graph, 'keys'), value.instrument, note, START, 2);
    if (play === 'drums') scheduleDrum(context, voiceBus(engine.graph, 'drums'), hit, START);
    if (play === 'media') {
      const source = context.createBufferSource();
      const buffer = context.createBuffer(2, tone.length, RATE);
      for (let c = 0; c < 2; c++) buffer.getChannelData(c).set(tone);
      source.buffer = buffer; // filled first: Firefox copies the samples here
      source.connect(mediaBus(engine.graph));
      source.start(START);
    }
    for (const event of eventsInWindow(value, 0, 4)) {
      if (event.type === 'click') scheduleClick(context, clickBus(engine.graph), event.value.accent, START + event.at * 60 / value.transport.bpm);
    }
    return context.startRendering();
  };
  const heard = async (play, options) => {
    const buffer = await played(play, options);
    return level([buffer.getChannelData(0), buffer.getChannelData(1)], play, START);
  };

  const rows = [];
  const compare = async (name, play, options = {}) => rows.push({
    name, play, solo: options.solo === true, export: await exported(play, options),
    one: await heard(play, options), two: await heard(play, { ...options, mixers: 2 }),
  });
  for (const pan of [0, 0.5, 1]) await compare(`keys, pan ${pan}`, 'keys', { pan });
  await compare('drums', 'drums');
  await compare('attached mix', 'media');
  await compare('keys, keys soloed', 'keys', { solo: true });
  await compare('drums, keys soloed', 'drums', { solo: true });
  await compare('attached mix, keys soloed', 'media', { solo: true });

  const click = {};
  for (const metronome of [false, true]) {
    click[metronome ? 'on' : 'off'] = {
      one: peak(await played('nothing', { metronome })), two: peak(await played('nothing', { metronome, mixers: 2 })),
      export: new Int16Array(await (await renderWav(project('nothing', { metronome }))).arrayBuffer(), 44).some(sample => sample !== 0),
    };
  }
  // Mains off is the one switch that must also silence the click.
  const mainsOff = state => applyCommand(state, { type: 'setParam', id: 'power', param: 'on', value: 0 }).state;
  click.mainsOff = peak(await played('nothing', { metronome: true, change: mainsOff }));

  // A rack saved before the default changed keeps the level it was saved with.
  const saved = state => applyCommand(state, { type: 'setParam', id: 'mixer', param: 'gain5', value: 0.7 }).state;
  return { rows, click, savedMedia: await heard('media', { change: saved }) };
}"""

# Observe only: everything that reaches the speakers also reaches this analyser.
TAP = """(() => {
  const connect = AudioNode.prototype.connect, tap = window.__mixTap = { analyser: null };
  AudioNode.prototype.connect = function (target, ...rest) {
    if (target instanceof AudioDestinationNode && !(this.context instanceof OfflineAudioContext)) {
      tap.analyser ??= Object.assign(this.context.createAnalyser(), { fftSize: 32768 });
      connect.call(this, tap.analyser);
    }
    return connect.call(this, target, ...rest);
  };
  tap.peak = () => {
    const data = new Float32Array(32768);
    tap.analyser?.getFloatTimeDomainData(data);
    return data.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
  };
})()"""


def show(result):
    cell = lambda pair: ' / '.join('silent' if value is None else f'{value:.2f}' for value in pair)
    print(f'{"dBFS, left / right":<28}{"WAV export":>18}{"rack, 1 mixer":>20}{"rack, 2 mixers":>20}')
    for row in result['rows']:
        print(f'{row["name"]:<28}{cell(row["export"]):>18}{cell(row["one"]):>20}{cell(row["two"]):>20}')
    print(f'{"attached mix, saved rack":<28}{"":>18}{cell(result["savedMedia"]):>20}')
    print('click peak:', result['click'], flush=True)


def assert_levels(result):
    for row in result['rows']:
        offset = MONITOR_DB + (DRUMS_LEVEL_DB if row['play'] == 'drums' else 0)
        for mixers in ('one', 'two'):
            for file, live in zip(row['export'], row[mixers]):
                where = f'{row["name"]}, {mixers} mixer(s): export {row["export"]}, rack {row[mixers]}'
                if file is None:
                    assert live is None, where
                else:
                    assert live is not None and abs(live - file - offset) < 0.05, where
    silent = [row['name'] for row in result['rows'] if row['export'] == [None, None]]
    assert silent == ['drums, keys soloed'], silent
    click = result['click']
    assert click['off'] == {'one': 0, 'two': 0, 'export': False}, click
    assert 0.08 < click['on']['one'] < 0.12 and click['on']['two'] == click['on']['one'], click
    assert click['on']['export'] is False and click['mainsOff'] == 0, click
    new = next(row for row in result['rows'] if row['name'] == 'attached mix')['one'][0]
    assert abs(result['savedMedia'][0] - new + 3.10) < 0.05, result['savedMedia']


def check_live_page(browser, origin):
    context = browser.new_context(viewport={'width': 1600, 'height': 1000})
    context.add_init_script(TAP)
    problems = []
    try:
        page = context.new_page()
        page.on('pageerror', lambda error: problems.append(str(error)))
        page.goto(origin + '/bridge/?session=rack-mix', wait_until='domcontentloaded')
        expect(page.locator('#owner-badge')).to_have_text('Session owner', timeout=SLOW)
        page.evaluate('window.__dawRack.ready')
        rack = lambda script: page.evaluate('() => { const r = window.__dawRack; ' + script + ' }')

        # The metronome is the only sound: both instruments are muted.
        accepted = page.evaluate("""async () => {
          const r = window.__dawRack, results = [];
          for (const id of ['keys', 'drums'])
            results.push(await r.editProject({type: 'track.set', id, values: {mute: true}}));
          return results;
        }""")
        assert accepted == [True, True], accepted
        assert rack('return r.project.tracks.every(track => track.mute);') is True
        bridge = page.locator('.dwb-unit[data-device="bridge"]')
        bridge.get_by_role('button', name='Click', exact=True).click()
        page.wait_for_function('window.__dawRack.project.transport.metronome === true', timeout=SLOW)
        bridge.get_by_role('button', name='Play', exact=True).click()
        page.wait_for_function('() => window.__dawRack.stats().playing', timeout=SLOW)
        page.wait_for_function('() => window.__mixTap.peak() > 0.02', timeout=5000)
        bridge.get_by_role('button', name='Click', exact=True).click()
        page.wait_for_function('window.__dawRack.project.transport.metronome === false', timeout=SLOW)
        assert rack('return r.project.transport.metronome;') is False, 'the click control must actually turn off'
        try:
            page.wait_for_function(LIVE_SILENCE_PREDICATE,
                                   arg=LIVE_SILENCE_FLOOR, timeout=5000)
        except Exception:
            # Preserve the strict silence requirement; distinguish an unapplied
            # control from a live audio tail or a suspended/stale analyser.
            print('Metronome-off failure diagnostics:', page.evaluate('''() => ({
              transport: window.__dawRack.project.transport,
              playing: window.__dawRack.stats().playing,
              peak: window.__mixTap.peak(),
              audioTime: window.__mixTap.analyser?.context.currentTime,
              audioState: window.__mixTap.analyser?.context.state,
              button: document.querySelector('.dwb-unit[data-device="bridge"] [data-action="click"]')?.outerHTML,
            })'''), flush=True)
            raise
        assert rack('return r.stats().playing;'), 'the transport keeps running without the click'
        clock = page.evaluate('window.__mixTap.analyser.context.currentTime')
        page.wait_for_function('''before => {
          const context = window.__mixTap.analyser.context;
          return context.state === 'running' && context.currentTime > before + 0.05;
        }''', arg=clock, timeout=5000)
        bridge.get_by_role('button', name='Stop', exact=True).click()
        accepted = page.evaluate("""async () => {
          const r = window.__dawRack, results = [];
          for (const id of ['keys', 'drums'])
            results.push(await r.editProject({type: 'track.set', id, values: {mute: false}}));
          return results;
        }""")
        assert accepted == [True, True], accepted
        assert rack('return r.project.tracks.every(track => !track.mute);') is True

        # Only the first mixer edits the project. The second is a mixer of its own until it is the only one left.
        look = """const gain = id => r.shown.devices.find(d => d.id === id)?.params.gain1 ?? null;
            return {project: r.project.tracks[0].gain, master: r.project.master.gain, first: gain('mixer'), second: gain('mixer-2')};"""
        rack("r.dispatch({type: 'setParam', id: 'mixer', param: 'gain1', value: 0.42});")
        rack("r.dispatch({type: 'duplicate', id: 'mixer', routing: 'none'});")
        rack("""r.dispatch({type: 'setParam', id: 'mixer-2', param: 'gain1', value: 0.1});
            r.dispatch({type: 'setParam', id: 'mixer-2', param: 'master', value: 0.2});""")
        page.wait_for_function("() => window.__dawRack.shown.devices.find(d => d.id === 'mixer-2')?.params.gain1 === 0.1", timeout=SLOW)
        before = rack(look)
        assert before['project'] == before['first'] == 0.42 and before['second'] == 0.1 and before['master'] != 0.2, before
        rack("r.dispatch({type: 'removeDevice', id: 'mixer'});")
        page.wait_for_function("() => window.__dawRack.shown.devices.find(d => d.id === 'mixer-2')?.params.gain1 === 0.42", timeout=SLOW)
        alone = rack(look)
        assert alone == {**before, 'first': None, 'second': 0.42}, (before, alone)
        assert page.evaluate('window.__dawRack.undo()')
        page.wait_for_function("() => window.__dawRack.shown.devices.some(d => d.id === 'mixer')", timeout=SLOW)
        page.wait_for_timeout(200)
        after = rack(look)
        assert after == before, (before, after)
        report = rack('return r.audio.report;')
        assert report and not report['errors'] and not report['unresolved'], report
        assert not problems, problems
    finally:
        context.close()


def check_rack_mix(browser, origin):
    page = browser.new_page()
    try:
        page.goto(origin + '/README.md', wait_until='domcontentloaded')
        result = page.evaluate(MEASURE)
    finally:
        page.close()
    show(result)
    assert_levels(result)
    check_live_page(browser, origin)
    print('Rack mix: pan law, attached mix, solo and a second mixer match the WAV export; metronome and mixer handover on the Bridge page: passed', flush=True)


if __name__ == '__main__':
    from smoke_launch import launch_browser
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'], nargs='?', default='chromium')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = launch_browser(playwright, args.browser)
        try:
            check_rack_mix(browser, args.origin)
        finally:
            browser.close()
