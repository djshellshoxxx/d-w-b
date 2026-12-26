// Timing of the notes a plugin instrument plays: every one on its sample, and none that sounds late or stays on after Stop, Panic, a seek, a
// tempo change, an edit, a pulled cable or a bypass. The engine, the runtime, the plugin host, the audio-thread processor and the shipped synth
// are the real ones; they run on one virtual clock, block by block, with a delay between the page and the audio thread. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { RackRuntime } from '../src/rack/audio/index.js';
import { AudioEngine } from '../src/core/engine.js';
import { createProject } from '../src/core/project.js';
import { createPluginLoader } from '../src/plugins/index.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { PLUGINS, loadProcessorClass, readJson, rng } from './plugin-fake.js';
import { FakeContext, createManualTimers } from './rack-audio-fake.js';

const RATE = 48000, BLOCK = 128;
const REGISTRY = await readJson('registry.json');
const SYNTH = REGISTRY.plugins.find(entry => entry.id === 'app.daewaeb.synth');
const Processor = await loadProcessorClass();
const loadPlugin = createPluginLoader({
  registry: new PluginRegistry(REGISTRY, 'https://example.org/src/plugins/index.js'),
  fetch: async url => new Response(await readFile(new URL(new URL(String(url)).pathname.replace('/src/plugins/', ''), PLUGINS))),
});

/** An AudioWorkletNode whose processor is stepped by the test. What the page posts arrives `latency` seconds later, in order. */
class WorkletNode extends EventTarget {
  constructor(context, _name, options) {
    super();
    this.numberOfInputs = 0;
    this.inbox = [];
    this.posted = 0;
    const reply = message => queueMicrotask(() => this.port.onmessage?.({ data: message }));
    this.port = { postMessage: message => {
      this.posted += message.type === 'events' ? message.events.length : 0;
      this.inbox.push({ at: context.currentTime + context.latency, message: structuredClone(message) });
    }, close() {}, onmessage: null };
    this.processor = new Processor(options);
    for (const message of this.processor.port.sent) reply(message);
    this.processor.port.postMessage = reply;
    context.worklets.push(this);
  }
  connect() {}
  disconnect() {}
}

const note = (beat, pitch, duration) => ({ id: `n${beat}-${pitch}-${duration}`, beat, pitch, duration, velocity: 1 });
const hit = (beat, voice) => ({ beat, voice, velocity: 1 });

async function rig(t, { notes = [], drums = [], bpm = 137, interval = 25, lookahead = 100, latency = 0.003, transport = {}, jack = 'midi-out', start = 1.2345 } = {}) {
  const context = Object.assign(new FakeContext(), { latency, worklets: [], audioWorklet: { addModule: async () => {} } });
  context.currentTime = Math.round(start * RATE / BLOCK) * BLOCK / RATE;
  globalThis.AudioWorkletNode = WorkletNode;
  const engine = new AudioEngine(), base = createProject();
  let song = { ...base, notes, drums, transport: { ...base.transport, loop: false, bpm, ...transport }, settings: { ...base.settings, schedulerIntervalMs: interval, lookaheadMs: lookahead } };
  engine.setProject(song);
  let rack = { cable: true, bypassed: false };
  const state = () => ({
    version: 1, view: 'front', selection: [], cabinets: [{ id: 'c', slots: ['seq', 'plug', 'mon'] }],
    devices: [{ id: 'seq', kind: 'sequencer', params: {} }, { id: 'mon', kind: 'monitor', params: {} },
      { id: 'plug', kind: 'plugin-wclap', params: {}, bypassed: rack.bypassed, plugin: { adapter: 'wclap', pluginId: SYNTH.id, version: SYNTH.version, assetSha256: SYNTH.sha256 } }],
    cables: [...(rack.cable ? [{ id: 'm', from: { device: 'seq', port: jack }, to: { device: 'plug', port: 'midi-in' } }] : []),
      { id: 'a', from: { device: 'plug', port: 'out' }, to: { device: 'mon', port: 'in' } }],
  });

  // What the engine wants this plugin to play, and when it was taken back.
  const wanted = [], played = [], log = [];
  const queueMidi = engine._queueMidi.bind(engine);
  engine._queueMidi = (pitch, velocity, from, to, source, channel) => {
    queueMidi(pitch, velocity, from, to, source, channel);
    if (rack.cable && (channel === 9) === (jack === 'midi-out-drums')) wanted.push({ pitch, from, to, channel, cancelled: Infinity });
  };
  const cancel = () => { for (const w of wanted) w.cancelled = Math.min(w.cancelled, context.currentTime); };
  engine.addEventListener('midi', ({ detail }) => { log.push({ ...detail, at: context.currentTime }); if (detail.data[1] === 123) cancel(); });

  const runtime = new RackRuntime({ context, engine, state: state(), timers: createManualTimers(), services: { loadPlugin } });
  clearInterval(engine._timer);
  let ticked = context.currentTime, frame = Math.round(context.currentTime * RATE), audio = [];
  /** One render quantum: deliver what has arrived, play, and let the page's timer fire when it is due. */
  const block = (stalled = false) => {
    globalThis.currentFrame = frame;
    globalThis.currentTime = context.currentTime = frame / RATE;
    for (const { inbox, processor } of context.worklets) {
      while (inbox.length && inbox[0].at <= context.currentTime) processor.onMessage(inbox.shift().message);
      const out = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
      processor.process([[]], [out]);
      audio.push(out[0]);
    }
    if (!stalled && context.currentTime - ticked >= interval / 1000) { ticked = context.currentTime; engine._tick(); }
    frame += BLOCK;
  };
  // Loading is asynchronous on both sides, so keep the audio thread running meanwhile.
  let settled = false;
  runtime.getAdapter('plug').whenSettled().then(() => { settled = true; });
  while (!settled) { block(true); await new Promise(resolve => setImmediate(resolve)); }
  assert.equal(runtime.getAdapter('plug').status.state, 'ready', runtime.getAdapter('plug').status.reason);
  const [node] = context.worklets, { processor } = node;
  const process = processor.plugin.process.bind(processor.plugin);
  let offset = 0, last = -1;
  processor.plugin.process = args => { // A block is split where an event lands; follow the position inside it.
    if (globalThis.currentFrame !== last) { last = globalThis.currentFrame; offset = 0; }
    for (const e of args.events) if (/^note_o/.test(e.type)) played.push({ type: e.type, pitch: e.key, channel: e.channel, at: (last + offset + e.time) / RATE });
    offset += args.frames;
    return process(args);
  };
  audio = [];
  t.after(async () => { runtime.dispose(); await engine.close(); });

  const apply = () => runtime.apply(state());
  return {
    context, engine, runtime, node, wanted, played, log, latency,
    run(seconds, stalled = false) { for (const end = context.currentTime + seconds; frame / RATE < end;) block(stalled); },
    edit(change) { song = change(song); engine.setProject(song); },
    cable(value) { rack = { ...rack, cable: value }; if (!value) cancel(); apply(); },
    bypass(value) { rack = { ...rack, bypassed: value }; apply(); },
    /** Peak of what the plugin has put out over the last `seconds`. */
    peak(seconds) { return Math.max(0, ...audio.slice(-Math.ceil(seconds * RATE / BLOCK)).map(data => data.reduce((max, x) => Math.max(max, Math.abs(x)), 0))); },
    held() {
      const on = new Set();
      for (const e of played) { const key = `${e.channel}:${e.pitch}`; if (e.type === 'note_on') on.add(key); else on.delete(key); }
      return [...on];
    },
  };
}

/**
 * Every note the engine wanted and did not take back sounds from its first to its last sample, one it took back ends (or is not started) as soon as
 * the page can tell the audio thread, and the plugin plays nothing else.
 */
function follows(r, what) {
  const slack = r.latency + 2 * BLOCK / RATE, now = r.context.currentTime, sample = 1.01 / RATE;
  const ms = seconds => `${(seconds * 1000).toFixed(2)} ms`;
  r.played.forEach((on, i) => {
    if (on.type !== 'note_on') return;
    const w = r.wanted.find(note => note.pitch === on.pitch && Math.abs(note.from - on.at) <= sample);
    assert.ok(w, `${what}: pitch ${on.pitch} at ${ms(on.at)} is on time`);
    assert.ok(on.at <= w.cancelled + slack, `${what}: pitch ${on.pitch} starts ${ms(on.at - w.cancelled)} after it was taken back`);
    const off = r.played.slice(i + 1).find(e => e.type === 'note_off' && e.pitch === on.pitch), end = Math.min(w.to, w.cancelled + slack);
    if (off || now > end + slack) assert.ok(off && off.at <= end + sample, `${what}: pitch ${on.pitch} should end at ${ms(end)}, ends at ${off ? ms(off.at) : 'no time'}`);
    if (off && w.to < w.cancelled) assert.ok(off.at >= w.to - sample, `${what}: pitch ${on.pitch} is cut short`);
  });
  for (const w of r.wanted) {
    if (w.from + slack > Math.min(now, w.cancelled)) continue;
    assert.equal(r.played.filter(e => e.type === 'note_on' && e.pitch === w.pitch && Math.abs(e.at - w.from) <= sample).length, 1, `${what}: pitch ${w.pitch} at ${ms(w.from)} plays once`);
  }
  const { stats, queue } = r.node.processor;
  assert.equal(stats.dropped, 0, what);
  assert.equal(stats.consumed + queue.length + r.node.inbox.reduce((sum, { message }) => sum + (message.events?.length ?? 0), 0), r.node.posted, `${what}: every event is accounted for`);
}

const SCALE = Array.from({ length: 16 }, (_, i) => note(i / 2, 60 + i, 0.25));
const near = (a, b, slack = 1 / RATE) => Math.abs(a - b) <= slack;

for (const interval of [10, 25, 50]) {
  test(`every note starts and ends on its sample with a ${interval} ms scheduler interval`, async t => {
    for (const bpm of [120, 137, 97.5]) {
      const r = await rig(t, { notes: SCALE, interval, bpm });
      await r.engine.start();
      r.run(8 * 60 / bpm + 0.2);
      const ons = r.played.filter(e => e.type === 'note_on'), offs = r.played.filter(e => e.type === 'note_off');
      assert.equal(ons.length, 16);
      r.wanted.forEach((w, i) => {
        assert.ok(near(ons[i].at, w.from), `${bpm} BPM, note ${i}: ${((ons[i].at - w.from) * 1000).toFixed(2)} ms late`);
        assert.ok(near(offs[i].at, w.to), `${bpm} BPM, end of note ${i}: ${((offs[i].at - w.to) * 1000).toFixed(2)} ms late`);
      });
      assert.deepEqual(r.held(), []);
    }
  });
}

// A note starts every 75 ms, so these cut at every phase of one: not sent yet, sent and waiting, sounding, its release waiting.
const cuts = Array.from({ length: 24 }, (_, i) => 0.3 + i * 0.0071);
const ways = {
  Stop: r => r.engine.stop(),
  Pause: r => r.engine.pause(),
  Panic: r => r.engine.panic(),
  'a seek': r => r.engine.seek(2.25),
  'a seek to the same place': r => r.engine.seek(r.engine.getStats().beat),
  'a tempo change': r => r.edit(song => ({ ...song, transport: { ...song.transport, bpm: 171 } })),
  'an edited part': r => r.edit(song => ({ ...song, notes: song.notes.slice(5) })),
  'a pulled cable': r => r.cable(false),
};
for (const [what, act] of Object.entries(ways)) {
  test(`${what} leaves no late and no stuck note`, async t => {
    for (const [i, cut] of cuts.entries()) {
      const r = await rig(t, { notes: Array.from({ length: 32 }, (_, k) => note(k / 4, 48 + k, 0.25)), bpm: 200, interval: [10, 25, 50][i % 3] });
      await r.engine.start();
      r.run(cut);
      act(r);
      r.run(0.35);
      follows(r, `${what} after ${cut.toFixed(4)} s`);
      if (r.engine.playing && what !== 'a pulled cable') continue;
      assert.deepEqual(r.held(), []);
      r.run(0.1);
      assert.equal(r.peak(0.05), 0, `${what}: silent once the release has faded`);
    }
  });
}

test('one repeated note survives every loop wrap, with no gap that is not written', async t => {
  for (const [bpm, interval] of [[137, 25], [97, 50], [240, 10]]) {
    const r = await rig(t, { notes: Array.from({ length: 8 }, (_, k) => note(k, 60, 1)), bpm, interval, transport: { loop: true, loopStart: 0, loopEnd: 3 } });
    await r.engine.start();
    r.run(3.5 * 3 * 60 / bpm);
    follows(r, `${bpm} BPM`);
    const ons = r.played.filter(e => e.type === 'note_on');
    assert.ok(ons.length >= 10, `${ons.length} notes`);
    r.engine.stop();
    r.run(0.4);
    assert.equal(r.peak(0.05), 0);
  }
});

test('a long note cut while its release is on its way is still released, and Play after Stop starts cleanly', async t => {
  for (let ahead = 0.002; ahead < 0.045; ahead += 0.003) {
    const r = await rig(t, { notes: [note(0, 60, 1)], bpm: 120 });
    await r.engine.start();
    const { to } = r.wanted[0];
    r.run(to - ahead - r.context.currentTime);
    r.engine.stop();
    await r.engine.start();
    r.run(0.2);
    follows(r, `stopped ${(ahead * 1000).toFixed(0)} ms before the end`);
    assert.deepEqual(r.held(), ['0:60'], 'the second pass is sounding');
    r.engine.stop();
    r.run(0.4);
    assert.deepEqual(r.held(), []);
    assert.equal(r.peak(0.05), 0);
  }
});

test('bypass: what was sent ahead still ends, and nothing new starts', async t => {
  for (const cut of cuts) {
    const r = await rig(t, { notes: Array.from({ length: 32 }, (_, k) => note(k / 4, 48 + k, 0.25)), bpm: 200 });
    await r.engine.start();
    r.run(cut);
    r.bypass(true);
    const from = r.context.currentTime;
    r.run(0.3);
    assert.deepEqual(r.held(), []);
    assert.ok(r.played.filter(e => e.type === 'note_on').every(e => e.at <= from + 0.045), 'no note starts in a bypassed plugin');
    r.engine.stop();
    r.run(0.3);
    r.bypass(false);
    r.run(0.1);
    assert.equal(r.peak(0.1), 0, 'silent after Stop and bypass off');
  }
});

test('a previewed note starts on time between two ticks and ends with Panic', async t => {
  const r = await rig(t, { interval: 50 });
  r.run(0.06);
  for (let i = 0; i < 6; i++) {
    r.context.latency = 0.002;
    await r.engine.preview(60 + i, 1, 0.3);
    r.run(0.0137 + 0.05 * i);
    r.engine.panic();
    r.run(0.05);
  }
  follows(r, 'preview');
  assert.equal(r.played.filter(e => e.type === 'note_on').length, 6);
  assert.deepEqual(r.held(), []);
});

test('a short note sent whole, start and end, is taken back when its cable goes', async t => {
  const r = await rig(t, { interval: 50 });
  r.run(0.06);
  await r.engine.preview(60, 1, 0.02);
  r.cable(false);
  r.run(0.3);
  assert.deepEqual(r.played.filter(e => e.type === 'note_on'), []);
  r.cable(true);
  await r.engine.preview(62, 1, 0.02);
  r.run(0.02);
  r.cable(false);
  r.run(0.001);
  assert.deepEqual(r.held(), ['0:62']);
  r.run(0.4);
  assert.deepEqual(r.held(), []);
  assert.equal(r.peak(0.03), 0);
});

test('a cable pulled and put back at once does not lose the note that was on its way', async t => {
  for (const ahead of [0.035, 0.025, 0.015]) {
    const r = await rig(t, { notes: [note(1, 60, 1)], bpm: 120, interval: 25 });
    await r.engine.start();
    r.run(0.45);
    const [{ from, to }] = r.wanted;
    r.run(from - ahead - r.context.currentTime);
    r.cable(false);
    r.run(0.005);
    r.cable(true);
    r.run(0.6);
    const what = `pulled ${ahead * 1000} ms before the note`;
    const ons = r.played.filter(e => e.type === 'note_on'), end = r.played.at(-1);
    assert.equal(ons.length, 1, `${what}: plays once`);
    // The next tick sends it again, so it can start late by what is left of that tick.
    const late = ons[0].at - from;
    assert.ok(late > -1 / RATE && late < 0.03, `${what}: starts ${(late * 1000).toFixed(1)} ms late`);
    assert.ok(end.type === 'note_off' && near(end.at, to), `${what}: ends on time`);
  }
});

test('the log still hears every message once, when it is due', async t => {
  const r = await rig(t, { notes: SCALE, drums: [hit(0, 'kick'), hit(1, 'snare')], bpm: 120 });
  await r.engine.start();
  r.run(4.2);
  const due = r.log.filter(e => e.data[1] !== 123);
  assert.equal(due.length, 36);
  assert.ok(due.every(e => e.at >= e.timestamp - 0.00101 && e.at - e.timestamp < 0.03), 'neither early nor held back');
});

test('drums play on their sample through the drums jack', async t => {
  const r = await rig(t, { notes: SCALE, drums: Array.from({ length: 8 }, (_, beat) => hit(beat, ['kick', 'snare', 'hat'][beat % 3])), jack: 'midi-out-drums', bpm: 133 });
  await r.engine.start();
  r.run(8 * 60 / 133);
  const ons = r.played.filter(e => e.type === 'note_on');
  assert.deepEqual(ons.map(e => e.pitch), [36, 38, 42, 36, 38, 42, 36, 38]);
  r.wanted.forEach((w, i) => assert.ok(near(ons[i].at, w.from), `hit ${i}`));
});

test('random edits, seeks, cables and bypasses never leave a note behind', async t => {
  const random = rng(7), pick = list => list[Math.floor(random() * list.length)];
  for (let round = 0; round < 6; round++) {
    const r = await rig(t, { notes: Array.from({ length: 32 }, (_, k) => note(k / 4, 48 + k, pick([0.25, 0.5, 1]))), bpm: 150, interval: pick([10, 25, 50]), lookahead: pick([60, 100, 250]), latency: pick([0.001, 0.004, 0.012]), transport: { loop: true, loopStart: 0, loopEnd: 8 } });
    const acts = [
      () => r.engine.start(), () => r.engine.start(), () => r.engine.stop(), () => r.engine.pause(), () => r.engine.panic(), () => r.engine.seek(random() * 7.9),
      () => r.edit(song => ({ ...song, transport: { ...song.transport, bpm: 90 + Math.round(random() * 100) } })), () => r.engine.preview(100, 1, 0.05),
      () => r.cable(random() < 0.7), () => r.bypass(random() < 0.3),
    ];
    for (let step = 0; step < 60; step++) { await pick(acts)(); r.run(random() * 0.09); }
    const stop = pick([() => r.engine.stop(), () => r.engine.panic(), () => r.cable(false)]);
    if (!r.engine.playing) await r.engine.start();
    r.run(0.1);
    stop();
    r.run(0.7);
    assert.deepEqual(r.held(), [], `round ${round}`);
    r.bypass(false);
    r.run(0.1);
    assert.equal(r.peak(0.1), 0, `round ${round}`);
  }
});
