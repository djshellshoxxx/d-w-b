// Rack app: live telemetry from real facts (src/rack/app/live.js), checked against the device live contract. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultRack } from '../src/rack/core/rack-state.js';
import { createProject } from '../src/core/project.js';
import { sanitizeLive, TELEMETRY } from '../src/rack/devices/live-contract.js';
import {
  RateCounter, engineLabel, saveLabel, linkState, hasBridgeLink, sessionLamps, recorderState, outletStates, buildLive
} from '../src/rack/app/live.js';

const state = () => createDefaultRack();
const kindOf = (s, kind) => s.devices.find(d => d.kind === kind);
const owner = { ownerOnline: true, entries: [], save: { text: 'Saved 10:00', dirty: false }, canUndo: false, canRedo: false, attachedMix: false, midiPerSec: 0 };
const stats = { state: 'running', playing: true, beat: 2.5, bpm: 120, sampleRate: 48000, baseLatency: 0.01, outputLatency: 0.02, activeVoices: 1, peak: 0.4, trackPeaks: {}, scheduledEvents: 3, lateTicks: 0 };

test('RateCounter counts events in the last second and keeps a total', () => {
  const rate = new RateCounter();
  rate.push(0); rate.push(500); rate.push(1200);
  assert.equal(rate.rate(1300), 2);
  assert.equal(rate.rate(5000), 0);
  assert.equal(rate.total, 3);
  rate.clear();
  assert.equal(rate.total, 0);
});

test('engine and save labels never invent a state', () => {
  assert.equal(engineLabel('idle'), 'suspended');
  assert.equal(engineLabel(undefined), 'suspended');
  assert.equal(engineLabel('running'), 'running');
  assert.equal(saveLabel({ text: 'Saving soon…', dirty: true }), 'saving');
  assert.equal(saveLabel({ text: 'Saved 10:00', dirty: false }), 'saved');
  assert.equal(saveLabel({ text: 'Storage unavailable' }), 'error');
  assert.equal(saveLabel({ text: 'Not yet saved' }), 'unsaved');
  assert.equal(saveLabel({}), undefined);
});

test('link state comes from the handshake and the Bridge link cable, never from guesses', () => {
  const s = state();
  const seq = kindOf(s, 'sequencer');
  const mixer = kindOf(s, 'mixer');
  const synth = kindOf(s, 'synth');
  assert.equal(linkState(seq, s, { ownerOnline: false, entries: [] }), 'disconnected');
  assert.equal(linkState(seq, s, { ownerOnline: true, entries: [] }), 'standalone');
  assert.equal(linkState(seq, s, { ownerOnline: true, entries: [{ kind: 'piano-roll', state: 'connecting' }] }), 'connecting');
  assert.equal(linkState(seq, s, { ownerOnline: true, entries: [{ kind: 'piano-roll', state: 'connected' }] }), 'connected');
  assert.equal(linkState(mixer, s, { ownerOnline: true, entries: [{ kind: 'piano-roll', state: 'connected' }] }), 'standalone');
  assert.equal(linkState(synth, s, { ownerOnline: false, entries: [] }), 'disconnected');
  assert.equal(hasBridgeLink(s, synth.id), true);
  const cut = { ...s, cables: s.cables.filter(c => !(c.to.device === synth.id && c.to.port === 'link')) };
  assert.equal(linkState(synth, cut, { ownerOnline: true, entries: [] }), 'standalone');
  assert.equal(linkState(kindOf(s, 'export'), s, { ownerOnline: true, entries: [] }), 'standalone');
});

test('session lamps glow only for really connected units and trim unpatched tails', () => {
  const s = state();
  const dark = sessionLamps(s, { ownerOnline: false, entries: [] });
  assert.ok(dark.length > 0 && dark.length <= 12);
  assert.ok(dark.every(l => l.connected === false), 'standalone/offline: every lamp dark');
  assert.notEqual(dark.at(-1).name, 'Unpatched', 'trailing unpatched ports are trimmed');
  const lit = sessionLamps(s, { ownerOnline: true, entries: [{ kind: 'piano-roll', state: 'connected' }] });
  const names = lit.filter(l => l.connected).map(l => l.name);
  assert.ok(names.includes(kindOf(s, 'sequencer').name), 'the acknowledged peer lamp is lit');
  assert.ok(names.includes(kindOf(s, 'synth').name), 'the owner-rendered synth lamp is lit while linked');
  assert.ok(!names.includes(kindOf(s, 'mixer').name), 'the mixer peer never connected');
});

test('recorder and outlets map real states', () => {
  assert.equal(recorderState('live'), 'armed');
  assert.equal(recorderState('denied'), 'denied');
  assert.equal(recorderState('unsupported'), 'unavailable');
  assert.equal(recorderState('arming'), 'idle');
  const s = state();
  const others = s.devices.filter(d => d.kind !== 'power');
  assert.equal(outletStates(s).filter(Boolean).length, Math.min(8, others.filter(d => !d.bypassed).length), 'mains on: every populated outlet lit');
  const off = { ...s, devices: s.devices.map(d => (d.kind === 'power' ? { ...d, params: { ...d.params, on: 0 } } : d)) };
  assert.equal(outletStates(off, 0).filter(Boolean).length, 0);
  assert.equal(outletStates(off, 3).filter(Boolean).length, 3);
});

test('buildLive: no meters, no stats, no project means em dashes, not zeros', () => {
  const s = state();
  const live = buildLive({ state: s, project: null, stats: null, meters: null, context: null, session: { ...owner, ownerOnline: false } });
  assert.deepEqual(live.meters, {});
  const bridge = sanitizeLive('bridge', live.telemetry[kindOf(s, 'bridge').id]);
  assert.equal(bridge.position, undefined);
  assert.equal(bridge.bpm, undefined);
  assert.equal(bridge.playing, undefined);
  const mixer = sanitizeLive('mixer', live.telemetry[kindOf(s, 'mixer').id] ?? {});
  assert.equal(mixer.channels, undefined);
});

test('buildLive: meters are reported only while the audio context is running', () => {
  const s = state();
  const mixer = kindOf(s, 'mixer');
  const meters = { [mixer.id]: { peak: 0.5, rms: 0.2, channels: { ch1: { peak: 0.3 } } } };
  const base = { state: s, project: createProject(), stats, meters, session: owner };
  const suspended = buildLive({ ...base, context: { state: 'suspended', sampleRate: 48000, baseLatency: 0 } });
  assert.deepEqual(suspended.meters, {}, 'a suspended context cannot have meter motion');
  const running = buildLive({ ...base, context: { state: 'running', sampleRate: 48000, baseLatency: 0.01 } });
  assert.equal(running.meters[mixer.id].peak, 0.5);
  const t = sanitizeLive('mixer', running.telemetry[mixer.id]);
  assert.equal(t.channels[0].id, 'ch1');
  assert.equal(t.channels[0].peak, 0.3);
});

test('buildLive output survives the contract gate for every kind it fills', () => {
  const s = state();
  const project = createProject();
  const live = buildLive({
    state: s, project, stats, meters: Object.fromEntries(s.devices.map(d => [d.id, { peak: 0.2, rms: 0.1 }])), context: { state: 'running', sampleRate: 48000, baseLatency: 0.01 },
    session: { ...owner, entries: [{ kind: 'mixer', state: 'connected' }], canUndo: true, canRedo: true, attachedMix: true },
    ui: { nightMode: true, powerSequence: 0, sequencer: { tool: 'draw', snap: 2, velocity: 90 } }, mic: { recorder: 'live' }, exportState: 'rendering'
  });
  for (const device of s.devices) {
    const raw = live.telemetry[device.id];
    if (!raw) continue;
    const clean = sanitizeLive(device.kind, raw);
    const documented = Object.keys(TELEMETRY[device.kind] ?? {});
    for (const key of Object.keys(raw)) {
      if (!documented.includes(key)) assert.fail(`${device.kind}.${key} is not in the live contract`);
      assert.notEqual(clean[key], undefined, `${device.kind}.${key} must survive sanitizeLive (value ${JSON.stringify(raw[key])})`);
    }
  }
  const bridge = sanitizeLive('bridge', live.telemetry[kindOf(s, 'bridge').id]);
  assert.equal(bridge.bpm, project.transport.bpm);
  assert.equal(bridge.canUndo, true);
  assert.equal(bridge.owner, true);
  assert.equal(bridge.attachedMix, 'Attached', 'a boolean attachedMix must reach the Bridge faceplate (it locks Loop and lights the Attach lamp)');
  assert.equal(sanitizeLive('sequencer', live.telemetry[kindOf(s, 'sequencer').id]).tool, 'draw');
  assert.equal(sanitizeLive('recorder', live.telemetry[kindOf(s, 'recorder').id]).state, 'armed');
  assert.equal(sanitizeLive('power', live.telemetry[kindOf(s, 'power').id]).nightMode, true);
  assert.equal(sanitizeLive('export', live.telemetry[kindOf(s, 'export').id]).state, 'rendering');
});

test('a viewer page reports owner false and no link', () => {
  const s = state();
  const live = buildLive({ state: s, project: null, stats: null, meters: null, context: null, session: { ...owner, ownerOnline: false } });
  const bridge = sanitizeLive('bridge', live.telemetry[kindOf(s, 'bridge').id]);
  assert.equal(bridge.owner, false);
  assert.ok(bridge.link === undefined || bridge.link === 'standalone' || bridge.link === 'disconnected');
});

test('buildLive: the compressor front gets the REAL gain reduction and sidechain state, and only while audio runs', () => {
  const s = state();
  const comp = kindOf(s, 'press-compressor');
  const meters = { [comp.id]: { peak: 0.3, rms: 0.1, gainReduction: 7.25, sidechain: 'keyed' } };
  const base = { state: s, project: createProject(), stats, meters, session: owner };
  const running = buildLive({ ...base, context: { state: 'running', sampleRate: 48000, baseLatency: 0.01 } });
  const t = sanitizeLive('press-compressor', running.telemetry[comp.id]);
  assert.equal(t.gainReduction, 7.25, 'fed from DynamicsCompressorNode.reduction through the adapter');
  assert.equal(t.sidechain, 'keyed');
  assert.equal(t.peakOut, 0.3);
  const suspended = buildLive({ ...base, context: { state: 'suspended', sampleRate: 48000, baseLatency: 0 } });
  const idle = sanitizeLive('press-compressor', suspended.telemetry[comp.id] ?? {});
  assert.equal(idle.gainReduction, undefined, 'no reading without a running context: the ladder stays dark');
  assert.equal(idle.sidechain, undefined);
  const hostile = buildLive({ ...base, meters: { [comp.id]: { peak: 0.1, gainReduction: 1e9, sidechain: 'gibberish' } }, context: { state: 'running', sampleRate: 48000, baseLatency: 0 } });
  const clean = sanitizeLive('press-compressor', hostile.telemetry[comp.id]);
  assert.ok(clean.gainReduction === undefined || clean.gainReduction <= 60);
  assert.equal(clean.sidechain, undefined, 'an unknown sidechain label is dropped');
});
