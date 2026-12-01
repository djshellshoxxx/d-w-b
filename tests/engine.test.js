import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioEngine, eventsInWindow, positionAt, renderBridgeBundleWav } from '../src/core/engine.js';
import { encodeBridgeBundle } from '../src/core/bridge-bundle.js';
import { bridgeMediaFixture } from './bridge-media-fixture.js';
import { encodeWav } from '../src/core/synthesis.js';
import { createProject } from '../src/core/project.js';

test('adjacent scheduling windows schedule each boundary note once', () => {
  const project = createProject();
  project.drums = [];
  project.notes = [0, 1, 2, 7.75].map((beat, index) => ({ id: `n${index}`, beat, pitch: 60, duration: 0.25, velocity: 0.8 }));
  const events = [...eventsInWindow(project, 0, 1), ...eventsInWindow(project, 1, 2), ...eventsInWindow(project, 2, 8), ...eventsInWindow(project, 8, 8.5)];
  assert.deepEqual(events.map(event => event.at), [0, 1, 2, 7.75, 8]);
});

test('loop bounds exclude outside notes and wrap at the selected region', () => {
  const project = createProject();
  project.drums = [];
  project.notes = [0, 2, 3, 4].map((beat, index) => ({ id: `n${index}`, beat, pitch: 60, duration: 0.25, velocity: 0.8 }));
  project.transport.loopStart = 2;
  project.transport.loopEnd = 4;
  assert.deepEqual(eventsInWindow(project, 3.5, 6.1).map(event => event.at), [4, 5, 6]);
  assert.equal(positionAt(6.25, project.transport), 2.25);
  project.transport.loop = false;
  assert.equal(positionAt(50, project.transport), 8);
  assert.deepEqual(eventsInWindow(project, 8, 50), []);
});

class Parameter {
  value = 0;
  setValueAtTime(value) { this.value = value; }
  setTargetAtTime(value) { this.value = value; }
  linearRampToValueAtTime(value) { this.value = value; }
  exponentialRampToValueAtTime(value) { this.value = value; }
  cancelScheduledValues() {}
  cancelAndHoldAtTime() {}
}

class Node extends EventTarget {
  gain = new Parameter();
  pan = new Parameter();
  frequency = new Parameter();
  Q = new Parameter();
  starts = [];
  stops = [];
  connect() {}
  disconnect() {}
  start(time) { this.starts.push(time); }
  stop(time) { this.stops.push(time); }
  getFloatTimeDomainData(data) { data.fill(0.125); }
}

class FakeContext extends EventTarget {
  currentTime = 0;
  state = 'running';
  sampleRate = 48000;
  baseLatency = 0.01;
  outputLatency = 0.02;
  destination = new Node();
  sources = [];
  createGain() { return new Node(); }
  createStereoPanner() { return new Node(); }
  createAnalyser() { return new Node(); }
  createBiquadFilter() { return new Node(); }
  createOscillator() { const source = new Node(); this.sources.push(source); return source; }
  createBufferSource() { return this.createOscillator(); }
  createBuffer(_channels, length) { return { getChannelData: () => new Float32Array(length) }; }
  async resume() { this.state = 'running'; }
  async close() { this.state = 'closed'; }
}

function oneNoteProject() {
  const project = createProject();
  project.drums = [];
  project.notes = [{ id: 'n1', beat: 0, pitch: 60, duration: 0.5, velocity: 0.8 }];
  return project;
}

test('audio clock advances transport; timer stalls skip missed events', async () => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = FakeContext;
  const engine = new AudioEngine();
  try {
    engine.setProject(oneNoteProject());
    await engine.start();
    assert.equal(engine.context.sources.length, 1);
    assert.equal(engine.context.sources[0].starts[0], 0.025);
    engine._tick();
    assert.equal(engine.context.sources.length, 1);
    engine.context.currentTime = 5;
    engine._tick();
    assert.equal(engine.getStats().lateTicks, 1);
    assert.equal(engine.context.sources.length, 1, 'missed loop onset is not replayed late');
    assert.ok(Math.abs(engine.getStats().beat - 1.95) < 1e-7);
    assert.equal(engine.getStats().peak, 0.125);
    assert.equal(engine.getStats().trackPeaks.keys, 0.125);
  } finally {
    await engine.close();
    globalThis.AudioContext = previous;
  }
});

test('mix edits preserve the clock; tempo edits preserve musical position', async () => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = FakeContext;
  const engine = new AudioEngine();
  try {
    const project = oneNoteProject();
    engine.setProject(project);
    await engine.start();
    engine.context.currentTime = 0.525;
    const anchor = engine._anchorTime;
    project.tracks[0].gain = 0.25;
    engine.setProject(project);
    assert.equal(engine._anchorTime, anchor);
    assert.equal(engine.graph.channels.get('keys').gain.gain.value, 0.25);
    project.transport.bpm = 60;
    engine.setProject(project);
    assert.ok(Math.abs(engine.getStats().beat - 1) < 1e-7);
    engine.context.currentTime = 1.55;
    assert.ok(Math.abs(engine.getStats().beat - 2) < 1e-7);
    engine.pause();
    assert.equal(engine.getStats().playing, false);
    assert.equal(engine._voices.size, 0);
    engine.stop();
    assert.equal(engine.getStats().beat, 0);
  } finally {
    await engine.close();
    globalThis.AudioContext = previous;
  }
});

test('device interruption stops transport without automatic restart', async () => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = FakeContext;
  const engine = new AudioEngine();
  try {
    engine.setProject(oneNoteProject());
    await engine.start();
    engine.context.currentTime = 0.525;
    engine.context.state = 'suspended';
    engine.context.dispatchEvent(new Event('statechange'));
    assert.equal(engine.getStats().playing, false);
    assert.equal(engine.getStats().state, 'suspended');
    assert.equal(engine.getStats().beat, 1);
    engine.context.state = 'running';
    engine.context.dispatchEvent(new Event('statechange'));
    assert.equal(engine.getStats().playing, false);
  } finally {
    await engine.close();
    globalThis.AudioContext = previous;
  }
});

test('a pending audio resume cannot start playback after Stop', async () => {
  const previous = globalThis.AudioContext;
  class SuspendedContext extends FakeContext {
    state = 'suspended';
    resume() { return new Promise(resolve => { this.finishResume = resolve; }); }
  }
  globalThis.AudioContext = SuspendedContext;
  const engine = new AudioEngine();
  try {
    engine.setProject(oneNoteProject());
    const starting = engine.start();
    engine.stop();
    engine.context.state = 'running';
    engine.context.finishResume();
    await starting;
    assert.equal(engine.getStats().playing, false);
    assert.equal(engine.context.sources.length, 0);
  } finally {
    await engine.close();
    globalThis.AudioContext = previous;
  }
});

test('WAV encoder writes interleaved little-endian PCM and clamps clipping', async () => {
  const samples = [new Float32Array([-1, 0.5, 2]), new Float32Array([1, -0.5, -2])];
  const blob = encodeWav({ numberOfChannels: 2, sampleRate: 44100, length: 3, getChannelData: channel => samples[channel] });
  const bytes = await blob.arrayBuffer();
  const view = new DataView(bytes);
  assert.equal(new TextDecoder().decode(bytes.slice(0, 4)), 'RIFF');
  assert.equal(view.getUint16(22, true), 2);
  assert.equal(view.getUint32(24, true), 44100);
  assert.equal(view.getUint32(40, true), 12);
  assert.deepEqual(Array.from({ length: 6 }, (_, index) => view.getInt16(44 + index * 2, true)), [-32768, 32767, 16383, -16384, 32767, -32768]);
});


test('device interruption cancels a standalone audition even while transport is stopped', async () => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = FakeContext;
  const engine = new AudioEngine();
  try {
    engine.setProject(oneNoteProject());
    const midi = [];
    engine.addEventListener('midi', event => midi.push(event.detail.data));
    await engine.preview(60, 0.8, 1);
    assert.equal(engine.getStats().playing, false);
    assert.equal(engine._voices.size, 1);
    engine.context.currentTime = 0.1;
    engine._tick();
    assert.deepEqual(midi, [[0x90, 60, 102]]);
    engine.context.state = 'suspended';
    engine.context.dispatchEvent(new Event('statechange'));
    assert.equal(engine._voices.size, 0);
    assert.equal(engine._midiQueue.length, 0);
    assert.equal(engine.context.sources[0].stops.at(-1), 0.1, 'interrupted audio must stop at the frozen clock, not after resumption');
    assert.deepEqual(midi.slice(1), [[0xb0, 123, 0], [0xb9, 123, 0]]);
    engine.context.state = 'running';
    engine.context.dispatchEvent(new Event('statechange'));
    assert.equal(engine.getStats().playing, false);
    engine.context.currentTime = 2;
    engine._tick();
    assert.equal(midi.length, 3, 'no stale audition MIDI event after resuming');
  } finally {
    await engine.close();
    globalThis.AudioContext = previous;
  }
});


test('bundle rendering validates before allocating audio and uses one unquantized stereo media source', async () => {
  const previous = globalThis.OfflineAudioContext;
  let offline;
  class Offline extends FakeContext {
    constructor(channels, length, rate) {
      super();
      this.length = length; this.sampleRate = rate; this.channels = channels;
      offline = this;
    }
    createBuffer(channels, length, sampleRate) {
      const data = Array.from({length:channels}, () => new Float32Array(length));
      return { length, sampleRate, getChannelData: index => data[index] };
    }
    async startRendering() {
      const buffer = this.createBuffer(this.channels, this.length, this.sampleRate);
      return { ...buffer, numberOfChannels: this.channels };
    }
  }
  globalThis.OfflineAudioContext = Offline;
  try {
    await assert.rejects(renderBridgeBundleWav(new Blob(['invalid'])), /Bridge bundle/);
    assert.equal(offline, undefined);
    const project = createProject();
    project.notes = []; project.drums = []; project.master.gain = 0.5;
    const bytes = encodeBridgeBundle(project, await bridgeMediaFixture());
    const result = await renderBridgeBundleWav(new Blob([bytes]));
    assert.equal(result.name, project.name);
    assert.equal(offline.sampleRate, 44100);
    assert.equal(offline.sources.length, 1);
    const source = offline.sources[0];
    assert.deepEqual(source.starts, [0]);
    assert.equal(source.buffer.sampleRate, 8000);
    assert.equal(source.buffer.length, 2);
    assert.ok(Math.abs(source.buffer.getChannelData(0)[0] - 0.1875) < 0.0001);
    assert.ok(Math.abs(source.buffer.getChannelData(1)[0] - 0.09375) < 0.0001);
    assert.equal(result.blob.type, 'audio/wav');
    await renderBridgeBundleWav(new Blob([encodeBridgeBundle(project,null)]));
    assert.equal(offline.sources.length, 0);
  } finally {
    if (previous === undefined) delete globalThis.OfflineAudioContext;
    else globalThis.OfflineAudioContext = previous;
  }
});
