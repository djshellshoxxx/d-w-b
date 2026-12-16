// Telemetry contract of the rack device fronts: documented fields survive, hostile input is clamped or dropped,
// nothing throws and nothing is mutated. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TELEMETRY, sanitizeLive, sanitizeMeter, telemetryFields } from '../src/rack/devices/live-contract.js';

const C1 = ['power', 'bridge', 'sequencer', 'synth', 'drums', 'mixer', 'monitor', 'recorder'];

test('every kind has a frozen, documented field list', () => {
  assert.equal(Object.isFrozen(TELEMETRY), true);
  for (const kind of C1) {
    assert.ok(Object.hasOwn(TELEMETRY, kind), kind);
    assert.equal(Object.isFrozen(TELEMETRY[kind]), true, kind);
    assert.ok(telemetryFields(kind).length > 0, kind);
  }
  assert.deepEqual(telemetryFields('nope'), []);
  assert.deepEqual(telemetryFields('__proto__'), []);
});

test('valid readings pass through unchanged', () => {
  const raw = { audioState: 'running', sampleRate: 48000, baseLatency: 0.01, outlets: [true, false, true, true, false, false, true, true], nightMode: false };
  assert.deepEqual(sanitizeLive('power', raw), raw);
  const seq = { notes: [{ id: 'a', beat: 1, pitch: 60, duration: 1, velocity: 0.5 }], drums: [{ beat: 0, voice: 'kick', velocity: 1 }], beats: 8, playheadBeat: 2.5, bpm: 120, beatsPerBar: 4, status: 'playing', link: 'connected' };
  const out = sanitizeLive('sequencer', seq);
  assert.equal(out.bpm, 120);
  assert.equal(out.playheadBeat, 2.5);
  assert.equal(out.notes.length, 1);
  assert.equal(out.drums[0].voice, 'kick');
  assert.equal(out.link, 'connected');
});

test('numbers are clamped to the documented range, non-finite numbers are dropped', () => {
  const out = sanitizeLive('monitor', { peak: 99, peakL: -4, peakR: NaN });
  assert.equal(out.peak, 4);
  assert.equal(out.peakL, 0);
  assert.equal(Object.hasOwn(out, 'peakR'), false);
  assert.equal(Object.hasOwn(sanitizeLive('monitor', { peak: Infinity }), 'peak'), false);
  assert.equal(Object.hasOwn(sanitizeLive('monitor', { peak: '0.5' }), 'peak'), false);
  assert.equal(sanitizeLive('recorder', { inputs: 2.6 }).inputs, 3);
  assert.equal(sanitizeLive('recorder', { channels: 9 }).channels, 2);
});

test('enums and booleans only accept their documented values', () => {
  assert.equal(Object.hasOwn(sanitizeLive('recorder', { state: 'exploding' }), 'state'), false);
  assert.equal(sanitizeLive('recorder', { state: 'recording' }).state, 'recording');
  assert.equal(Object.hasOwn(sanitizeLive('bridge', { playing: 'yes' }), 'playing'), false);
  assert.equal(sanitizeLive('bridge', { playing: true }).playing, true);
  assert.equal(Object.hasOwn(sanitizeLive('power', { audioState: 'RUNNING' }), 'audioState'), false);
});

test('strings lose control characters and are length bounded', () => {
  const out = sanitizeLive('bridge', { projectName: `a\u0000b\u001bc${'x'.repeat(500)}`, peers: [{ name: 'T\nool', connected: true }] });
  assert.ok(!/[\u0000-\u001f]/.test(out.projectName));
  assert.ok(out.projectName.length <= 48);
  assert.ok(!/[\u0000-\u001f]/.test(out.peers[0].name));
});

test('arrays are bounded and bad elements are dropped', () => {
  const peers = Array.from({ length: 500 }, (_, i) => ({ name: `p${i}`, connected: i % 2 === 0 }));
  assert.ok(sanitizeLive('bridge', { peers }).peers.length <= 12);
  assert.ok(sanitizeLive('sequencer', { notes: Array.from({ length: 5000 }, () => ({ beat: 1, pitch: 60, duration: 1, velocity: 1 })) }).notes.length <= 512);
  const mixed = sanitizeLive('sequencer', { notes: [null, 5, 'x', { beat: 1, pitch: 60, duration: 1, velocity: 1 }, { beat: NaN }] });
  assert.equal(mixed.notes.length, 1);
  assert.equal(Object.hasOwn(sanitizeLive('sequencer', { notes: 'nope' }), 'notes'), false);
  const channels = Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, name: `n${i}`, peak: 0.5 }));
  assert.ok(sanitizeLive('mixer', { channels }).channels.length <= 16);
});

test('unknown kinds, unknown fields and non-objects yield an empty reading', () => {
  assert.deepEqual(sanitizeLive('nope', { peak: 1 }), {});
  assert.deepEqual(sanitizeLive('__proto__', { peak: 1 }), {});
  assert.deepEqual(sanitizeLive('monitor', { evil: 1, constructor: 2 }), {});
  for (const bad of [null, undefined, 5, 'x', [], true]) assert.deepEqual(sanitizeLive('monitor', bad), {});
  assert.deepEqual(sanitizeLive(undefined, { peak: 1 }), {});
});

test('sanitizeLive never throws and never mutates its input', () => {
  const nasty = { get peak() { throw new Error('boom'); }, peakL: 0.5 };
  assert.doesNotThrow(() => sanitizeLive('monitor', nasty));
  const frozen = Object.freeze({ peak: 0.5, peers: Object.freeze([]) });
  const before = JSON.stringify(frozen);
  sanitizeLive('monitor', frozen);
  assert.equal(JSON.stringify(frozen), before);
  const cyclic = { peers: [] }; cyclic.peers.push(cyclic);
  assert.doesNotThrow(() => sanitizeLive('bridge', cyclic));
  const deep = { notes: [{ beat: 1, pitch: 60, duration: 1, velocity: 1, extra: { a: { b: { c: {} } } } }] };
  assert.doesNotThrow(() => sanitizeLive('sequencer', deep));
  const polluted = JSON.parse('{"__proto__":{"peak":1},"peak":0.25}');
  assert.equal(sanitizeLive('monitor', polluted).peak, 0.25);
  assert.equal({}.peak, undefined);
});

test('sanitizeMeter keeps only peak and rms inside 0..4', () => {
  assert.deepEqual(sanitizeMeter({ peak: 0.5, rms: 0.2, extra: 1 }), { peak: 0.5, rms: 0.2 });
  assert.deepEqual(sanitizeMeter({ peak: 9, rms: -1 }), { peak: 4, rms: 0 });
  assert.deepEqual(sanitizeMeter({ peak: NaN }), {});
  for (const bad of [null, undefined, 3, 'x']) assert.deepEqual(sanitizeMeter(bad), {});
});

test('documented sample telemetry for every C1 kind survives a round trip', () => {
  const samples = {
    power: { audioState: 'suspended', sampleRate: 44100, baseLatency: 0.005, outlets: [true, true, true, true, true, true, true, true], nightMode: true },
    bridge: { position: 12.5, playing: true, paused: false, bpm: 128, beatsPerBar: 3, loop: true, click: false, master: 0.7, owner: true, peers: [{ name: 'Mixer', connected: true }], saveStatus: 'saved', projectName: 'Demo', canUndo: true, canRedo: false, attachedMix: 'mix.wav', link: 'connected', engine: 'running' },
    synth: { peak: 0.3, voices: 2, link: 'connected', engine: 'running' },
    drums: { drums: [{ beat: 0, voice: 'kick', velocity: 1 }], beats: 8, playheadBeat: 1, peak: 0.2, link: 'connected', engine: 'running' },
    mixer: { channels: [{ id: 't1', name: 'Keys', peak: 0.4 }], master: 0.5, link: 'connected', engine: 'running' },
    monitor: { peak: 0.5, peakL: 0.4, peakR: 0.6, engine: 'running' },
    recorder: { state: 'recording', elapsedSec: 12.3, peak: 0.5, peakL: 0.4, peakR: 0.6, inputs: 2, channels: 2, phantomSupported: false, link: 'connected', engine: 'running' }
  };
  for (const [kind, raw] of Object.entries(samples)) {
    const out = sanitizeLive(kind, raw);
    for (const key of Object.keys(raw)) assert.ok(Object.hasOwn(out, key), `${kind}.${key} dropped`);
    assert.deepEqual(out, raw, kind);
  }
});
