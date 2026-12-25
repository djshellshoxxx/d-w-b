// Tests for the offline rack render (src/rack/audio/offline.js): planning, the export scope, the offline engine and project
// scheduling (incl. parity of the MIDI with the live AudioEngine), the full render on a fake OfflineAudioContext (suspend /
// resume order, pre-roll cut, WAV, progress), the host-contract plug-in recipe (sync before resume, timestamped MIDI), plug-ins
// that cannot render offline (reported, never dropped), cancel and disposal (nothing stays connected, context 'closed'), error
// boundaries and a seeded fuzz. The fake context records the graph; the numbers in a real browser are checked by
// scripts/rack-export-qa.py. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OFFLINE_LIMITS, OfflineEngine, RackExportError, describeRackExport, livePhaseFrames, planRender, projectSeconds, rackTailSeconds,
  renderRackOffline, renderRackWav, scheduleProject,
} from '../src/rack/audio/offline.js';
import { RackRuntime } from '../src/rack/audio/index.js';
import { createDefaultRack, validateRack } from '../src/rack/core/rack-state.js';
import { getKind } from '../src/rack/core/device-kinds.js';
import { AudioEngine } from '../src/core/engine.js';
import { createProject } from '../src/core/project.js';
import { voiceBus } from '../src/core/synthesis.js';
import { PlaceholderInstance } from '../src/plugins/placeholder.js';
import { PluginError } from '../src/plugins/limits.js';
import { FakeContext, audible, xorshift } from './rack-audio-fake.js';
import { FakeOfflineContext, disconnected, offlineFactory } from './rack-audio-offline-fake.js';

const SHA = 'a'.repeat(64);
const GAIN = { adapter: 'wclap', pluginId: 'app.daewaeb.gain', version: '1.0.0', assetSha256: SHA };
const CATALOGUE = {
  'app.daewaeb.gain': { id: 'app.daewaeb.gain', name: 'dæwæb Gain', kind: 'effect', offlineRender: true },
  'com.sequencerParty.synth101': { id: 'com.sequencerParty.synth101', name: 'Burns Synth-101', kind: 'instrument', offlineRender: false },
  'org.rust-audio.clack.polysynth': { id: 'org.rust-audio.clack.polysynth', name: 'Clack Polysynth', kind: 'instrument', offlineRender: true },
};
const pluginInfo = id => CATALOGUE[id] ?? null;

/** The default rack with the WebCLAP host loaded (kind comes from the descriptor of the device). */
function rackWith({ wclap = GAIN, wam = null, patch = [] } = {}) {
  const base = createDefaultRack();
  const devices = base.devices.map(d => (d.id === 'wclap' && wclap ? { ...d, plugin: wclap } : d.id === 'wam' && wam ? { ...d, plugin: wam } : d));
  return validateRack({ ...base, devices, cables: [...base.cables, ...patch] });
}
const cable = (id, from, fromPort, to, toPort) => ({ id, from: { device: from, port: fromPort }, to: { device: to, port: toPort } });
/** Delay -> HX-C -> monitor (the plug-in sits in the master chain), replacing delay -> monitor. */
function chainedRack(plugin = GAIN, extra = {}) {
  const base = createDefaultRack();
  const cables = base.cables.filter(c => !(c.from.device === 'delay' && c.to.device === 'monitor'));
  cables.push(cable('x1', 'delay', 'out', 'wclap', 'in'), cable('x2', 'wclap', 'out', 'monitor', 'in'));
  const devices = base.devices.map(d => (d.id === 'wclap' ? { ...d, plugin, ...extra } : d));
  return validateRack({ ...base, devices, cables });
}

const tick = async (n = 8) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

/** A PluginInstance recording every call with its arguments and the context time it was made at. */
function fakeInstance(context, calls, { sync = async () => {}, ...overrides } = {}) {
  const node = context.createGain();
  node.numberOfInputs = 1;
  const self = {
    node, calls, disposed: false, format: 'wclap', latencySamples: 0, status: { state: 'ready', reason: '', code: '', warnings: [] },
    params: [], setParam: (...a) => { calls.push(['setParam', ...a]); return true; }, getParam: () => 0, saveState: () => new Uint8Array(), refreshState: async () => {},
    loadState: async bytes => { calls.push(['loadState', bytes.length]); return true; }, createGui: async () => null, destroyGui() {},
    send: (bytes, t) => calls.push(['send', [...bytes], t, context.currentTime]),
    sync: async () => { calls.push(['sync', context.currentTime]); await sync(); calls.push(['synced', context.currentTime]); },
    dispose: () => { self.disposed = true; calls.push(['dispose']); }, on: () => () => {},
    ...overrides,
  };
  return self;
}

// ---------------------------------------------------------------------------------------------------- planning

test('projectSeconds is the length of the project-only export (eight beats, the longest release, a short tail)', () => {
  const project = createProject();
  assert.ok(Math.abs(projectSeconds(project) - 4.4) < 1e-9, 'the default project at 120 bpm is 4.4 s: max(4.15, 4 + 0.35) + 0.05');
  project.transport.bpm = 60;
  project.notes = [{ id: 'n', beat: 7, pitch: 60, duration: 4, velocity: 0.5 }];
  project.instrument.release = 2;
  assert.ok(Math.abs(projectSeconds(project) - ((7 + 4) + 2 + 0.05)) < 1e-9, 'a long last note extends the render beyond the sequence');
});

test('rackTailSeconds counts delay echoes and loaded plug-ins, skips bypassed units, and caps the total', () => {
  const rack = createDefaultRack();
  const withDelay = (params, bypassed = false) => ({ ...rack, devices: rack.devices.map(d => (d.id === 'delay' ? { ...d, params, bypassed } : d)) });
  const base = rackTailSeconds(withDelay({ time: 420, feedback: 0.35 }), { getKind });
  assert.ok(Math.abs(base.seconds - 0.42 * 8) < 1e-9, 'seven repeats to -60 dB plus the first echo');
  assert.equal(base.capped, false);
  assert.match(base.reasons[0], /delay/);
  assert.equal(rackTailSeconds(withDelay({ time: 420, feedback: 0.35 }, true), { getKind }).seconds, 0, 'a bypassed delay adds nothing');
  assert.equal(rackTailSeconds(withDelay({ time: 100, feedback: 0 }), { getKind }).seconds, 0.2, 'no feedback: one echo');
  const long = rackTailSeconds(withDelay({ time: 1200, feedback: 0.9 }), { getKind });
  assert.equal(long.seconds, OFFLINE_LIMITS.maxTailSeconds);
  assert.equal(long.capped, true);
  const plugged = rackTailSeconds(rackWith(), { getKind });
  assert.ok(Math.abs(plugged.seconds - (3.36 + OFFLINE_LIMITS.pluginTailSeconds)) < 1e-9, 'delay + one loaded plug-in');
});

test('planRender: pre-roll + content frames, sample-rate and length limits are refused with a RackExportError', () => {
  const state = createDefaultRack();
  const project = createProject();
  const plan = planRender({ state, project, getKind });
  assert.equal(plan.sampleRate, 44100);
  assert.equal(plan.preRollFrames, Math.round(0.05 * 44100));
  assert.equal(plan.frames, plan.preRollFrames + plan.contentFrames);
  assert.equal(plan.contentFrames, Math.ceil((4.4 + 3.36) * 44100));
  for (const sampleRate of [100, 7999, 96001, 44100.5, Number.NaN, '44100']) {
    assert.throws(() => planRender({ state, project, sampleRate, getKind }), error => error instanceof RackExportError && error.code === 'invalid-input', String(sampleRate));
  }
  const media = { length: 130 * 44100, sampleRate: 44100 };
  assert.throws(() => planRender({ state, project, media, getKind }), error => error instanceof RackExportError && error.code === 'too-long');
});

test('livePhaseFrames: the fractional frame of the live engine anchor (25 ms) at each sample rate', () => {
  assert.equal(livePhaseFrames(44100), 0.5, '0.025 s = 1102.5 frames at 44.1 kHz');
  assert.equal(livePhaseFrames(48000), 0, '0.025 s = 1200 frames at 48 kHz');
  assert.equal(livePhaseFrames(22050), 0.25);
  assert.equal(livePhaseFrames(96000), 0);
  assert.equal(livePhaseFrames(44100, 0.05), 0.0, 'a 50 ms anchor is 2205 frames');
  for (const rate of [8000, 11025, 16000, 32000, 44100, 48000, 88200, 96000]) {
    const phase = livePhaseFrames(rate);
    assert.ok(phase >= 0 && phase < 1, String(rate));
  }
});

test('voices start at the live fractional frame by default and on a whole frame when asked', async () => {
  const starts = async options => {
    const make = offlineFactory();
    await renderRackOffline({ state: createDefaultRack(), project: createProject(), createContext: make, ...options }).catch(() => {});
    const times = make.made[0].nodes.filter(node => node.kind === 'oscillator' && node.startCalls?.length).map(node => node.startCalls[0]);
    return times;
  };
  const live = await starts({});
  const whole = await starts({ matchLivePhase: false });
  assert.ok(live.length > 5 && live.length === whole.length, `${live.length} voices`);
  assert.ok(live.every((t, i) => Math.abs((t - whole[i]) * 44100 - 0.5) < 1e-6), 'every voice is half a frame later than the whole-frame render');
});

// ---------------------------------------------------------------------------------------------------- scope

test('describeRackExport: what the file holds and leaves out, from the real adapters and descriptors', () => {
  const scope = describeRackExport(createDefaultRack(), { getKind, pluginInfo });
  const ids = list => list.map(row => row.id);
  assert.deepEqual(ids(scope.included).sort(), ['arranger', 'comp', 'delay', 'drums', 'eq', 'mixer', 'monitor', 'synth', 'wam', 'wclap'].sort());
  assert.deepEqual(ids(scope.excluded).sort(), ['editor', 'recorder'], 'the Recorder and the Audio Editor are live-only; Bridge, Piano Roll, Power and Export carry no audio');
  assert.deepEqual(scope.warnings, [], 'the default rack has a fed Monitor and no plug-in problems');
  assert.equal(scope.source, 'Monitor feed');
  assert.match(scope.notes.join(' '), /metronome click/);
  assert.deepEqual(scope.plugins.map(p => p.offlineRender), ['empty', 'empty']);
  for (const row of scope.included) assert.ok(row.note.length > 10 && row.role);
});

test('describeRackExport warns about a silent rack and lists plug-ins that cannot render offline', () => {
  const rack = createDefaultRack();
  const unpatched = { ...rack, cables: rack.cables.filter(c => c.to.device !== 'monitor') };
  assert.deepEqual(describeRackExport(unpatched, { getKind }).warnings.map(w => w.code), ['no-monitor']);
  const off = { ...rack, devices: rack.devices.map(d => (d.id === 'power' ? { ...d, params: { on: 0 } } : d)) };
  assert.deepEqual(describeRackExport(off, { getKind }).warnings.map(w => w.code), ['power-off']);
  const synth101 = { adapter: 'wam', pluginId: 'com.sequencerParty.synth101', version: '1.0.0', assetSha256: SHA };
  const scope = describeRackExport(rackWith({ wclap: null, wam: synth101 }), { getKind, pluginInfo });
  const warning = scope.warnings.find(w => w.code === 'plugin-offline-unsupported');
  assert.ok(warning && warning.device === 'wam' && /Burns Synth-101/.test(warning.message) && /silent/.test(warning.message), JSON.stringify(scope.warnings));
  assert.deepEqual(scope.plugins.find(p => p.id === 'wam'), { id: 'wam', kind: 'plugin-wam', pluginId: 'com.sequencerParty.synth101', name: 'Burns Synth-101', offlineRender: 'no' });
  const unknown = describeRackExport(rackWith({ wclap: { ...GAIN, pluginId: 'x.unknown' } }), { getKind, pluginInfo });
  assert.equal(unknown.warnings.find(w => w.code === 'plugin-unknown')?.device, 'wclap');
  const bypassed = { ...rack, devices: rack.devices.map(d => (d.id === 'eq' ? { ...d, bypassed: true } : d)) };
  const row = describeRackExport(bypassed, { getKind }).included.find(r => r.id === 'eq');
  assert.equal(row.bypassed, true);
  assert.match(row.note, /passes audio through/);
});

test('describeRackExport tolerates garbage without throwing', () => {
  for (const input of [null, undefined, {}, { devices: 'x', cables: 4 }, { devices: [null, 3, { id: 'a', kind: 'zzz' }], cables: [null] }]) {
    assert.doesNotThrow(() => describeRackExport(input, { getKind }));
  }
});

// ---------------------------------------------------------------------------------------------------- engine seam and scheduling

test('OfflineEngine gives the runtime a routed project graph and the midi stream; mixer strips bind to it', () => {
  const context = new FakeOfflineContext(2, 44100, 44100);
  const project = createProject();
  const engine = new OfflineEngine(context, project);
  const runtime = new RackRuntime({ context, engine, state: createDefaultRack() });
  assert.equal(runtime.getReport().errors.length, 0, JSON.stringify(runtime.getReport().errors));
  assert.ok(engine.routing.strips.has('keys') && engine.routing.strips.has('drums'));
  // the project's key bus reaches the destination through strip, mixer, EQ, compressor, delay and monitor
  assert.ok(audible(voiceBus(engine.graph, 'keys'), context.destination), 'keys bus -> destination');
  assert.ok(audible(voiceBus(engine.graph, 'drums'), context.destination), 'drums bus -> destination');
  assert.equal(context.connectCalls.some(([, to]) => to === context.destination), true);
  runtime.dispose();
  assert.equal(engine.graph, null, 'dispose detaches the routing');
  engine.dispose();
});

test('cutting the rack cable silences the project exactly as it does live', () => {
  const context = new FakeOfflineContext(2, 44100, 44100);
  const rack = createDefaultRack();
  const cut = { ...rack, cables: rack.cables.filter(c => !(c.from.device === 'delay' && c.to.device === 'monitor')) };
  const engine = new OfflineEngine(context, createProject());
  const runtime = new RackRuntime({ context, engine, state: cut });
  assert.ok(!audible(voiceBus(engine.graph, 'keys'), context.destination), 'no cable into the Monitor: silent');
  runtime.dispose();
});

test('scheduleProject: one voice per note and hit, MIDI on the engine channels, sorted, shifted by the offset', () => {
  const context = new FakeOfflineContext(2, 44100, 44100);
  const project = createProject();
  project.notes = project.notes.slice(0, 3);
  project.drums = [{ beat: 0, voice: 'kick', velocity: 0.5 }, { beat: 1, voice: 'hat', velocity: 1 }];
  const engine = new OfflineEngine(context, project);
  const { midi, voices, dispose } = scheduleProject(context, engine.graph, project, { offsetSeconds: 0.25 });
  assert.equal(voices, 5);
  assert.equal(midi.length, 10);
  assert.deepEqual(midi.map(m => m.timestamp), [...midi.map(m => m.timestamp)].sort((a, b) => a - b));
  const kick = midi.filter(m => m.data[1] === 36);
  assert.deepEqual(kick.map(m => m.data), [[0x99, 36, 64], [0x89, 36, 0]], 'kick on channel 10, velocity 0.5 -> 64');
  assert.ok(Math.abs(kick[0].timestamp - 0.25) < 1e-12 && Math.abs(kick[1].timestamp - (0.25 + 0.32)) < 1e-12, 'drum release at the voice end');
  const hat = midi.find(m => m.data[1] === 42 && m.data[0] === 0x99);
  assert.ok(Math.abs(hat.timestamp - (0.25 + 0.5)) < 1e-12 && hat.data[2] === 127);
  const note = midi.find(m => m.data[0] === 0x90);
  assert.deepEqual(note.data, [0x90, 60, 89], 'channel 1 note-on, 0.7 -> 89');
  dispose();
  assert.equal(context.nodes.filter(n => n.kind === 'oscillator' && n.out.size > 0).length, 0, 'dispose disconnects the voices');
  dispose();
});

test('the offline MIDI is the MIDI the live AudioEngine emits for the same project (same bytes, same relative times)', async () => {
  const project = createProject();
  project.notes = project.notes.slice(0, 6);
  project.drums = [{ beat: 0, voice: 'kick', velocity: 0.85 }, { beat: 1, voice: 'snare', velocity: 0.65 }, { beat: 1.5, voice: 'hat', velocity: 0.35 }];
  project.transport.loop = false;
  const live = new FakeContext();
  live.currentTime = 0;
  const engine = new AudioEngine({ context: live });
  engine.setProject(project);
  const emitted = [];
  engine.addEventListener('midi', event => emitted.push(event.detail));
  await engine.start();
  for (let time = 0; time <= 6; time += 0.02) { live.currentTime = time; engine._tick(); }
  await engine.close();
  const events = emitted.filter(e => e.data[0] !== 0xb0 && e.data[0] !== 0xb9 && e.source === 'sequence');
  const anchor = 0.025;
  const offlineContext = new FakeOfflineContext(2, 44100 * 8, 44100);
  const offline = scheduleProject(offlineContext, new OfflineEngine(offlineContext, project).graph, project, { offsetSeconds: anchor }).midi;
  assert.equal(events.length, offline.length, 'same number of events');
  const norm = list => list.map(e => `${e.data.join(',')}@${e.timestamp.toFixed(6)}`).sort();
  assert.deepEqual(norm(events), norm(offline));
});

// ---------------------------------------------------------------------------------------------------- the render

test('renderRackWav: stereo PCM16 WAV of the right length, pre-roll cut, stops and progress in order, context closed, nothing connected', async () => {
  const make = offlineFactory({ fill: (channel, frame) => (frame < 2205 ? 0.9 : 0.25 * Math.sin(frame / 40)) });
  const progress = [];
  const result = await renderRackWav({ state: createDefaultRack(), project: createProject(), createContext: make, onProgress: p => progress.push(p) });
  const [context] = make.made;
  assert.equal(make.made.length, 1);
  assert.equal(result.sampleRate, 44100);
  assert.equal(result.frames, context.length - Math.round(0.05 * 44100), 'the 50 ms pre-roll is cut');
  assert.ok(result.peak <= 0.25 + 1e-6, 'the pre-roll (0.9) is not in the result');
  assert.ok(result.seconds > 7.7 && result.seconds < 7.8, String(result.seconds));
  const bytes = new DataView(await result.blob.arrayBuffer());
  assert.equal(String.fromCharCode(bytes.getUint8(0), bytes.getUint8(1), bytes.getUint8(2), bytes.getUint8(3)), 'RIFF');
  assert.equal(bytes.getUint16(22, true), 2, 'two channels');
  assert.equal(bytes.getUint32(24, true), 44100);
  assert.equal(bytes.getUint16(34, true), 16, 'PCM16');
  assert.equal(bytes.getUint32(40, true), result.frames * 4, 'data chunk = frames x 2 channels x 2 bytes');
  assert.equal(context.state, 'closed');
  assert.deepEqual(disconnected(context), [], 'every node is disconnected after the render');
  const stops = context.log.filter(entry => entry[0] === 'suspend').map(entry => entry[1]);
  assert.ok(stops.length > 10 && stops[0] === 0 && stops.every((t, i) => i === 0 || t > stops[i - 1]));
  assert.equal(context.log.filter(entry => entry[0] === 'resume').length, stops.length, 'every stop is resumed');
  assert.ok(progress.length === stops.length && progress[0] === 0 && progress.every((p, i) => i === 0 || p >= progress[i - 1]) && progress.at(-1) < 1);
  assert.equal(result.report.warnings.length, 0, JSON.stringify(result.report.warnings));
  assert.equal(result.report.scope.source, 'Monitor feed');
  assert.ok(result.report.midiEvents > 0);
});

test('the render counts clipping, silences non-finite samples and says when the file is silent', async () => {
  const loud = await renderRackOffline({ state: createDefaultRack(), project: createProject(), createContext: offlineFactory({ fill: () => 1.5 }) });
  assert.ok(loud.report.clippedSamples > 0 && loud.report.warnings.some(w => w.code === 'clipped'));
  const broken = await renderRackOffline({ state: createDefaultRack(), project: createProject(), createContext: offlineFactory({ fill: (c, f) => (f % 1000 === 0 ? Number.NaN : 0.1) }) });
  assert.ok(broken.report.nonFinite > 0 && broken.report.warnings.some(w => w.code === 'non-finite'));
  for (let i = 0; i < broken.frames; i++) assert.ok(Number.isFinite(broken.buffer.getChannelData(0)[i]));
  const silent = await renderRackOffline({ state: createDefaultRack(), project: createProject(), createContext: offlineFactory() });
  assert.equal(silent.peak, 0);
  assert.ok(silent.report.warnings.some(w => w.code === 'silent'));
  const rack = createDefaultRack();
  const unpatched = { ...rack, cables: rack.cables.filter(c => c.to.device !== 'monitor') };
  const none = await renderRackOffline({ state: unpatched, project: createProject(), createContext: offlineFactory() });
  assert.deepEqual(none.report.warnings.map(w => w.code), ['no-monitor'], 'the cause is named once, not repeated as a second "silent" warning');
});

test('input boundaries: bad state, bad project, bad media, power off, too long, no OfflineAudioContext, an aborted signal', async () => {
  const good = { state: createDefaultRack(), project: createProject(), createContext: offlineFactory() };
  const refuses = (options, code) => assert.rejects(renderRackOffline({ ...good, ...options }), error => error instanceof RackExportError && error.code === code, code);
  await refuses({ state: null }, 'invalid-input');
  await refuses({ state: { devices: [] } }, 'invalid-input');
  await refuses({ project: { format: 'x' } }, 'invalid-input');
  await refuses({ project: null }, 'invalid-input');
  await refuses({ media: { length: 0 } }, 'bad-media');
  await refuses({ media: { length: 10, sampleRate: 44100, getChannelData: 'no' } }, 'bad-media');
  await refuses({ sampleRate: 10 }, 'invalid-input');
  await refuses({ media: { length: 200 * 44100, sampleRate: 44100, getChannelData: () => new Float32Array(0) } }, 'too-long');
  const rack = createDefaultRack();
  await refuses({ state: { ...rack, devices: rack.devices.map(d => (d.id === 'power' ? { ...d, params: { on: 0 } } : d)) } }, 'power-off');
  await refuses({ createContext: undefined }, 'unavailable');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(renderRackOffline({ ...good, signal: controller.signal }), error => error.name === 'AbortError');
  assert.equal(good.createContext.made.length, 0, 'an aborted signal creates no context');
});

test('a project with attached audio plays it through the media bus after the pre-roll', async () => {
  const media = { length: 22050, sampleRate: 44100, getChannelData: () => new Float32Array(22050).fill(0.1) };
  const make = offlineFactory({ fill: () => 0.2 });
  const result = await renderRackOffline({ state: createDefaultRack(), project: createProject(), media, createContext: make });
  const sources = make.made[0].nodes.filter(n => n.kind === 'source' && n.started);
  assert.ok(sources.some(source => source.buffer?.getChannelData), 'a buffer source was started for the media');
  assert.match(result.report.scope.notes.join(' '), /Arranger/);
  assert.deepEqual(disconnected(make.made[0]), []);
});

// ---------------------------------------------------------------------------------------------------- plug-ins

test('host-contract recipe: plug-ins are given the MIDI inside a stop, sync() answers BEFORE resume(), events carry future timestamps', async () => {
  const calls = [];
  const instruments = [];
  const loadPlugin = async (descriptor, options) => {
    const instance = fakeInstance(options.context, calls, { latencySamples: 882 });
    instruments.push(instance);
    return instance;
  };
  const polysynth = { adapter: 'wclap', pluginId: 'org.rust-audio.clack.polysynth', version: '1.0.0', assetSha256: SHA };
  const base = createDefaultRack();
  const rack = validateRack({
    ...base,
    devices: base.devices.map(d => (d.id === 'wclap' ? { ...d, plugin: polysynth } : d)),
    cables: [...base.cables, cable('m1', 'sequencer', 'midi-out', 'wclap', 'midi-in'), cable('a1', 'wclap', 'out', 'mixer', 'ch6')],
  });
  const project = createProject();
  project.notes = project.notes.slice(0, 4);
  project.drums = [];
  const make = offlineFactory();
  const result = await renderRackOffline({ state: rack, project, createContext: make, loadPlugin, pluginInfo });
  assert.equal(instruments.length, 1);
  const context = make.made[0];
  const sends = calls.filter(c => c[0] === 'send');
  assert.equal(sends.length, 8, 'four notes: four note-on and four note-off');
  assert.deepEqual(sends.map(s => s[1][0]), [0x90, 0x80, 0x90, 0x80, 0x90, 0x80, 0x90, 0x80], 'the engine\'s status bytes, in time order');
  assert.ok(sends.every(s => s[2] >= 0.05 - 1e-9), 'timestamps are in the future, after the pre-roll');
  assert.ok(sends.every(s => s[3] < s[2] + 1e-9), 'each event was posted before its own time');
  // At the first stop (time 0) the notes of the first two chunks are posted, then sync() answers, then the render resumes.
  const firstSync = calls.findIndex(c => c[0] === 'sync');
  const firstSend = calls.findIndex(c => c[0] === 'send');
  assert.ok(firstSend !== -1 && firstSync > firstSend, 'events are posted before the sync that confirms them');
  assert.equal(calls[firstSend][3], 0, 'the first events are posted at the stop at time 0 (suspend(0) recipe)');
  assert.ok(calls.findIndex(c => c[0] === 'synced') < calls.findIndex(c => c[0] === 'dispose'), 'sync completes before disposal');
  const resumes = context.log.filter(e => e[0] === 'resume');
  assert.ok(resumes.length >= 1);
  assert.deepEqual(result.report.plugins, [{ device: 'wclap', pluginId: 'org.rust-audio.clack.polysynth', name: 'Clack Polysynth', state: 'ready', code: '', reason: '', latencySamples: 882 }]);
  assert.equal(instruments[0].disposed, true, 'the plug-in instance is disposed after the render');
  assert.equal(calls.filter(c => c[0] === 'dispose').length, 1);
});

test('the plug-in sees the stop (suspended context) when sync() is called, not a running one', async () => {
  const states = [];
  const loadPlugin = async (descriptor, options) => fakeInstance(options.context, [], { sync: async () => { states.push(options.context.state); } });
  const make = offlineFactory();
  await renderRackOffline({ state: chainedRack(), project: createProject(), createContext: make, loadPlugin, pluginInfo });
  assert.ok(states.length >= 1 && states.every(state => state === 'suspended'), JSON.stringify(states));
});

test('a plug-in flagged offlineRender:false is NOT loaded, the effect passes audio through, and it is reported', async () => {
  let loads = 0;
  const loadPlugin = async () => { loads++; throw new Error('must not be called'); };
  const synth101 = { adapter: 'wam', pluginId: 'com.sequencerParty.synth101', version: '1.0.0', assetSha256: SHA };
  const base = createDefaultRack();
  const rack = validateRack({ ...base, devices: base.devices.map(d => (d.id === 'wam' ? { ...d, plugin: synth101 } : d)) });
  const result = await renderRackOffline({ state: rack, project: createProject(), createContext: offlineFactory({ fill: () => 0.1 }), loadPlugin, pluginInfo });
  assert.equal(loads, 0, 'the catalogue flag stops the load before any plug-in code runs');
  const warning = result.report.warnings.find(w => w.code === 'plugin-offline-unsupported');
  assert.ok(warning && warning.device === 'wam', JSON.stringify(result.report.warnings));
  assert.match(warning.message, /Burns Synth-101 cannot render offline, so it is silent in the file although it is in the live sound/);
  assert.deepEqual(result.report.plugins.map(p => [p.device, p.state, p.code]), [['wam', 'failed', 'offline-unsupported']]);
  assert.equal(result.report.warnings.filter(w => w.code === 'plugin-offline-unsupported').length, 1, 'reported once');
});

test('a plug-in effect flagged offlineRender:false says "bypassed", not "silent"', async () => {
  const info = id => (id === 'app.daewaeb.gain' ? { name: 'Flagged FX', kind: 'effect', offlineRender: false } : null);
  const result = await renderRackOffline({ state: chainedRack(), project: createProject(), createContext: offlineFactory({ fill: () => 0.1 }), loadPlugin: async () => assert.fail('no load'), pluginInfo: info });
  assert.match(result.report.warnings.find(w => w.code === 'plugin-offline-unsupported').message, /Flagged FX cannot render offline, so it is bypassed in the file/);
});

test('a placeholder, a failing loader and a missing loader are each reported with their reason; audio passes through', async () => {
  const placeholder = async (descriptor, options) => new PlaceholderInstance({ descriptor, context: options.context, error: new PluginError('hash-mismatch', 'the asset does not match its hash'), retry: null });
  const a = await renderRackOffline({ state: chainedRack(), project: createProject(), createContext: offlineFactory({ fill: () => 0.1 }), loadPlugin: placeholder, pluginInfo });
  const w = a.report.warnings.find(x => x.code === 'plugin-placeholder');
  assert.ok(w && /not running \(the asset does not match its hash\)/.test(w.message) && /passes audio through/.test(w.message), JSON.stringify(a.report.warnings));
  assert.equal(a.report.plugins[0].state, 'placeholder');
  const b = await renderRackOffline({ state: chainedRack(), project: createProject(), createContext: offlineFactory({ fill: () => 0.1 }), loadPlugin: async () => { throw new PluginError('fetch-failed', 'the network said no'); }, pluginInfo });
  assert.ok(b.report.warnings.some(x => x.code === 'plugin-failed' && /network said no/.test(x.message)), JSON.stringify(b.report.warnings));
  const c = await renderRackOffline({ state: chainedRack(), project: createProject(), createContext: offlineFactory({ fill: () => 0.1 }), pluginInfo });
  assert.ok(c.report.warnings.some(x => x.code === 'plugin-failed'), 'no loader at all is a reported failure, not a silent skip');
});

test('a plug-in that never answers sync() or loading is timed out and reported; the render still finishes', async () => {
  const never = new Promise(() => {});
  const slowSync = async (descriptor, options) => fakeInstance(options.context, [], { sync: () => never });
  const a = await renderRackOffline({ state: chainedRack(), project: createProject(), createContext: offlineFactory({ fill: () => 0.1 }), loadPlugin: slowSync, pluginInfo, syncMs: 20 });
  assert.ok(a.report.warnings.some(w => w.code === 'plugin-sync-timeout'));
  const slowLoad = () => never;
  const b = await renderRackOffline({ state: chainedRack(), project: createProject(), createContext: offlineFactory({ fill: () => 0.1 }), loadPlugin: slowLoad, pluginInfo, pluginLoadMs: 20 });
  assert.ok(b.report.warnings.some(w => w.code === 'plugin-timeout'));
});

test('a plug-in whose sync() throws is reported (not fatal); a stop the browser refuses fails the render cleanly and still closes the context', async () => {
  const calls = [];
  const loadPlugin = async (descriptor, options) => fakeInstance(options.context, calls, { sync: async () => { throw new Error('processor died'); } });
  const a = await renderRackOffline({ state: chainedRack(), project: createProject(), createContext: offlineFactory({ fill: () => 0.1 }), loadPlugin, pluginInfo });
  assert.ok(a.report.warnings.some(w => w.code === 'plugin-sync-error' && /processor died/.test(w.message)), JSON.stringify(a.report.warnings));
  class RefusingContext extends FakeOfflineContext {
    #calls = 0;
    suspend(time) { return ++this.#calls === 3 ? Promise.reject(new DOMException('no more stops', 'InvalidStateError')) : super.suspend(time); }
  }
  const contexts = [];
  const createContext = (c, l, r) => { const context = new RefusingContext(c, l, r); contexts.push(context); return context; };
  const instances = [];
  const tracked = async (descriptor, options) => { const instance = fakeInstance(options.context, []); instances.push(instance); return instance; };
  await assert.rejects(renderRackOffline({ state: chainedRack(), project: createProject(), createContext, loadPlugin: tracked, pluginInfo }), error => error.name === 'InvalidStateError');
  assert.equal(contexts[0].state, 'closed');
  assert.deepEqual(disconnected(contexts[0]), []);
  assert.deepEqual(instances.map(i => i.disposed), [true]);
});

// ---------------------------------------------------------------------------------------------------- cancel and cleanup

test('cancel: aborting during the render rejects with AbortError at the next stop; plug-ins are disposed, nothing stays connected, the context ends closed', async () => {
  const calls = [];
  const controller = new AbortController();
  const loadPlugin = async (descriptor, options) => fakeInstance(options.context, calls);
  const make = offlineFactory({ onStop: ({ frame }) => { if (frame > 0 && !controller.signal.aborted) controller.abort(); } });
  await assert.rejects(renderRackOffline({ state: chainedRack(), project: createProject(), createContext: make, loadPlugin, pluginInfo, signal: controller.signal }), error => error.name === 'AbortError');
  const [context] = make.made;
  assert.equal(context.state, 'closed', 'the (now silent) remainder ran out');
  assert.deepEqual(disconnected(context), []);
  assert.equal(calls.filter(c => c[0] === 'dispose').length, 1, 'the plug-in is released once');
  assert.equal(context.log.filter(e => e[0] === 'resume').length, context.log.filter(e => e[0] === 'suspend').length, 'no stop is left suspended');
});

test('cancel while a plug-in is still loading: AbortError, the load is aborted, the context never started is run out and closed', async () => {
  const controller = new AbortController();
  const calls = [];
  const loadPlugin = (descriptor, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => { calls.push('aborted'); reject(new DOMException('aborted', 'AbortError')); });
    setTimeout(() => controller.abort(), 5);
  });
  const make = offlineFactory();
  await assert.rejects(renderRackOffline({ state: chainedRack(), project: createProject(), createContext: make, loadPlugin, pluginInfo, signal: controller.signal }), error => error.name === 'AbortError');
  assert.deepEqual(calls, ['aborted'], 'the plug-in loader received the abort');
  assert.equal(make.made[0].state, 'closed');
  assert.deepEqual(disconnected(make.made[0]), []);
});

test('two renders in a row share nothing: separate contexts, both closed and disconnected', async () => {
  const make = offlineFactory({ fill: () => 0.1 });
  const options = { state: createDefaultRack(), project: createProject(), createContext: make };
  const [one, two] = [await renderRackOffline(options), await renderRackOffline(options)];
  assert.equal(make.made.length, 2);
  assert.ok(make.made.every(context => context.state === 'closed' && disconnected(context).length === 0));
  assert.equal(one.frames, two.frames);
});

// ---------------------------------------------------------------------------------------------------- fuzz

test('seeded fuzz: random bypass, params, cut cables and plug-ins never leak, never produce non-finite output, always close the context', async () => {
  const random = xorshift(0xe5b0 + 7).next;
  const kinds = ['eq', 'comp', 'delay', 'mixer', 'monitor', 'synth', 'drums', 'wclap'];
  for (let round = 0; round < 40; round++) {
    const base = rackWith({ wclap: random() < 0.5 ? GAIN : null });
    let devices = base.devices.map(d => (kinds.includes(d.id) && random() < 0.25 ? { ...d, bypassed: true } : d));
    devices = devices.map(d => (d.id === 'delay' && random() < 0.5 ? { ...d, params: { time: 50 + Math.floor(random() * 1150), feedback: Math.round(random() * 90) / 100 } } : d));
    const cables = base.cables.filter(() => random() > 0.08);
    const project = createProject();
    project.notes = project.notes.slice(0, Math.floor(random() * 16));
    project.drums = project.drums.slice(0, Math.floor(random() * 30));
    project.transport.bpm = 40 + Math.floor(random() * 200);
    const state = validateRack({ ...base, devices, cables });
    const make = offlineFactory({ fill: (c, f) => 0.2 * Math.sin(f / 30 + c) });
    const calls = [];
    const created = [];
    const loadPlugin = async (d, o) => { const instance = fakeInstance(o.context, calls); created.push(instance); return instance; };
    const outcome = await renderRackOffline({ state, project, createContext: make, loadPlugin, pluginInfo, chunkSeconds: 0.25 + random() }).then(r => r, e => e);
    const context = make.made[0];
    if (outcome instanceof Error) {
      assert.ok(outcome instanceof RackExportError, `round ${round}: ${outcome.message}`);
      assert.equal(outcome.code, 'too-long');
    } else {
      assert.ok(outcome.frames > 0 && Number.isFinite(outcome.peak) && Number.isFinite(outcome.rms), `round ${round}`);
      assert.equal(outcome.report.nonFinite, 0);
    }
    assert.equal(context.state, 'closed', `round ${round}: context closed`);
    assert.deepEqual(disconnected(context), [], `round ${round}: nothing left connected`);
    assert.equal(created.filter(i => i.disposed).length, created.length, `round ${round}: every plug-in instance released`);
    assert.equal(created.length, state.devices.some(d => d.plugin) ? 1 : 0);
  }
});

test('OFFLINE_LIMITS is frozen and sane', () => {
  assert.ok(Object.isFrozen(OFFLINE_LIMITS));
  assert.ok(OFFLINE_LIMITS.preRollSeconds >= 0.02 && OFFLINE_LIMITS.chunkSeconds >= 0.1 && OFFLINE_LIMITS.maxSeconds <= 600);
});
