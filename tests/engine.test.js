import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioEngine, eventsInWindow, positionAt, renderBridgeBundleWav } from '../src/core/engine.js';
import { encodeBridgeBundle } from '../src/core/bridge-bundle.js';
import { encodeMediaMix } from '../src/core/media-mix.js';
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
  disconnected = false;
  disconnect() { this.disconnected = true; }
  offsets = [];
  start(time, offset) { this.starts.push(time); this.offsets.push(offset); }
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
  createBuffer(channels, length, sampleRate) {
    const data = Array.from({length: channels}, () => new Float32Array(length));
    return {length, sampleRate, getChannelData: channel => data[channel]};
  }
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

async function longMediaFixture() {
  const pcm = new Float32Array(8000 * 6).fill(0.25);
  const bytes = await encodeWav({numberOfChannels:1,sampleRate:8000,length:pcm.length,getChannelData:()=>pcm}).arrayBuffer();
  return encodeMediaMix({name:'Long audio',masterGain:1,tracks:[
    {id:'a',name:'a.wav',gain:1,pan:-1,mute:false,solo:false,bytes},
    {id:'b',name:'b.wav',gain:0.5,pan:1,mute:false,solo:false,bytes}
  ]});
}

test('one-pass media extends live transport, resumes at original PCM seconds and cancels the old source', async () => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = FakeContext;
  const engine = new AudioEngine();
  try {
    const project = createProject();
    project.notes = []; project.drums = [];
    project.transport.loop = false; project.transport.metronome = false;
    project.transport.bpm = 120;
    engine.setProject(project, await longMediaFixture());
    await engine.start();
    const ctx = engine.context;
    assert.equal(ctx.sources.length, 1);
    assert.equal(ctx.sources[0].offsets[0], 0);
    ctx.currentTime = 4.525; engine._tick();
    assert.equal(engine.getStats().playing, true);
    assert.equal(engine.getStats().beat, 9);
    engine.pause();
    assert.equal(ctx.sources[0].stops.at(-1), 4.525);
    assert.equal(engine._voices.size, 0);
    await engine.start();
    assert.equal(ctx.sources.length, 2);
    assert.equal(ctx.sources[1].offsets[0], 4.5);
    engine.seek(10);
    assert.equal(ctx.sources[1].stops.at(-1), 4.525);
    assert.equal(ctx.sources[2].offsets[0], 5);
    assert.equal(engine._voices.size, 1);
    ctx.currentTime = 5.6; engine._tick();
    assert.equal(engine.getStats().beat, 12);
    assert.equal(engine.getStats().playing, false);
    engine.setProject(project, null);
    assert.throws(() => engine.seek(9), /between 0 and 8/);
  } finally { await engine.close(); globalThis.AudioContext = previous; }
});

test('live media rejects malformed replacements atomically and stops on tempo changes', async () => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = FakeContext;
  const engine = new AudioEngine();
  try {
    const project = createProject();
    project.notes = []; project.drums = [];
    project.transport.loop = false; project.transport.metronome = false;
    const bytes = await longMediaFixture();
    engine.setProject(project, bytes);
    new Uint8Array(bytes).fill(0);
    await engine.start();
    const prior = engine.project;
    assert.throws(() => engine.setProject({...project,transport:{...project.transport,loop:true,loopStart:4,loopEnd:2}}), /Loop end must be after loop start/);
    assert.throws(() => engine.setProject(project, bytes), /media mix/);
    assert.equal(engine.project, prior);
    assert.equal(engine.getStats().playing, true);
    assert.equal(engine.context.sources.length, 1);
    engine.context.currentTime = 0.5;
    engine.setProject({...project,transport:{...project.transport,bpm:60}});
    assert.equal(engine.getStats().playing, false);
    assert.equal(engine.getStats().beat, 0);
    assert.equal(engine.context.sources[0].stops.at(-1), 0.5);
    await engine.start();
    engine.context.state = 'suspended';
    engine.context.dispatchEvent(new Event('statechange'));
    assert.equal(engine._voices.size, 0);
    assert.equal(engine.context.sources[1].stops.at(-1), 0.5);
  } finally { await engine.close(); globalThis.AudioContext = previous; }
});

test('looped media pads short audio to the musical loop while preserving the original mix', async () => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = FakeContext;
  const engine = new AudioEngine();
  try {
    const project = createProject();
    project.notes = []; project.drums = [];
    project.transport.metronome = false;
    project.transport.loopStart = 0.25; project.transport.loopEnd = 1.75;
    project.transport.bpm = 137;
    engine.setProject(project, await bridgeMediaFixture());
    const original = [0, 1].map(channel => Array.from(engine._media.getChannelData(channel)));
    await engine.start();
    const source = engine.context.sources[0];
    assert.equal(source.loop, true);
    assert.equal(source.loopStart, 0.25 * 60 / 137);
    assert.equal(source.loopEnd, 1.75 * 60 / 137);
    assert.equal(source.offsets[0], source.loopStart);
    assert.equal(source.buffer.length, Math.ceil(source.loopEnd * 8000));
    for (const channel of [0, 1]) {
      assert.deepEqual(Array.from(source.buffer.getChannelData(channel).slice(0, 2)), original[channel]);
      assert.ok(source.buffer.getChannelData(channel).slice(2).every(sample => sample === 0));
      assert.deepEqual(Array.from(engine._media.getChannelData(channel)), original[channel]);
    }
    assert.equal(engine._media.length, 2, 'padding must not extend the owned original mix');
    engine.context.currentTime = 30; engine._tick();
    assert.equal(engine.getStats().playing, true);
    assert.equal(engine._voices.size, 1, 'a looping source must not expire after one pass');
    assert.equal(engine.context.sources.length, 1, 'native looping must not schedule a source per cycle');
    assert.equal(engine.getStats().activeVoices, 1);
  } finally { await engine.close(); globalThis.AudioContext = previous; }
});

test('media loop seek, pause, bounds and toggle replace only the active source and retain one-pass playback', async () => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = FakeContext;
  const engine = new AudioEngine();
  try {
    const project = createProject();
    project.notes = []; project.drums = []; project.transport.metronome = false;
    project.transport.loopStart = 2; project.transport.loopEnd = 4;
    engine.setProject(project, await longMediaFixture());
    await engine.start();
    const ctx = engine.context;
    const first = ctx.sources[0], buffer = first.buffer;
    assert.equal(first.loopStart, 1); assert.equal(first.loopEnd, 2);
    assert.equal(first.offsets[0], 1);
    assert.equal(buffer.length, 48000, 'long audio is not cropped to the loop');
    ctx.currentTime = 0.4;
    engine.seek(3);
    assert.equal(first.stops.at(-1), 0.4);
    assert.equal(first.disconnected, true);
    assert.equal(ctx.sources[1].offsets[0], 1.5);
    assert.equal(ctx.sources[1].buffer, buffer);
    assert.equal(engine._voices.size, 1);
    ctx.currentTime = 0.675;
    engine.pause();
    assert.ok(Math.abs(engine.getStats().beat - 3.5) < 1e-8);
    assert.equal(ctx.sources[1].stops.at(-1), 0.675);
    await engine.start();
    assert.ok(Math.abs(ctx.sources[2].offsets[0] - 1.75) < 1e-8);
    const changed = {...project, transport: {...project.transport, loopStart: 4, loopEnd: 6}};
    engine.setProject(changed);
    assert.equal(ctx.sources[2].stops.at(-1), 0.675);
    assert.equal(ctx.sources[3].offsets[0], 2, 'position outside new loop starts at its beginning');
    assert.equal(ctx.sources[3].loopStart, 2); assert.equal(ctx.sources[3].loopEnd, 3);
    engine.setProject({...changed, transport: {...changed.transport, loop: false}});
    assert.equal(ctx.sources[3].stops.at(-1), 0.675);
    assert.equal(ctx.sources[4].loop, false);
    assert.equal(ctx.sources[4].offsets[0], 2);
    assert.equal(ctx.sources[4].buffer, buffer);
    assert.equal(engine._voices.size, 1);
    ctx.currentTime = 4.8; engine._tick();
    assert.equal(engine.getStats().playing, false);
    assert.equal(engine.getStats().beat, 12);
  } finally { await engine.close(); globalThis.AudioContext = previous; }
});

test('media loop padding cache follows bounds and tempo, and interruption or detach cancels it', async () => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = FakeContext;
  const engine = new AudioEngine();
  try {
    const project = createProject();
    project.notes = []; project.drums = []; project.transport.metronome = false;
    project.transport.loopEnd = 1;
    engine.setProject(project, await bridgeMediaFixture());
    await engine.start();
    const ctx = engine.context;
    assert.equal(ctx.sources[0].buffer.length, 4000);
    engine.setProject({...project, name: 'Same audio buffer'});
    assert.equal(ctx.sources.length, 1, 'a non-timing edit does not reschedule media');
    const longer = {...project, transport: {...project.transport, loopEnd: 2}};
    const allocate = ctx.createBuffer;
    ctx.createBuffer = () => { throw new Error('Injected audio allocation failure'); };
    assert.throws(() => engine.setProject(longer), /allocation failure/);
    assert.equal(engine.project.transport.loopEnd, 1);
    assert.equal(engine.getStats().playing, true);
    assert.equal(ctx.sources.length, 1);
    assert.equal(ctx.sources[0].stops.length, 0, 'failed padding allocation preserves active playback');
    ctx.createBuffer = allocate;
    engine.setProject(longer);
    assert.equal(ctx.sources[1].buffer.length, 8000);
    assert.equal(ctx.sources[0].stops.length, 1);
    const slower = {...longer, transport: {...longer.transport, bpm: 60}};
    engine.setProject(slower);
    assert.equal(engine.getStats().playing, false);
    assert.equal(engine.getStats().beat, 0);
    assert.equal(ctx.sources[1].stops.length, 1);
    await engine.start();
    assert.equal(ctx.sources[2].buffer.length, 16000);
    ctx.currentTime = 0.5;
    ctx.state = 'suspended'; ctx.dispatchEvent(new Event('statechange'));
    assert.equal(ctx.sources[2].stops.at(-1), 0.5);
    assert.equal(engine._voices.size, 0);
    assert.equal(engine.getStats().playing, false);
    ctx.state = 'running'; ctx.dispatchEvent(new Event('statechange'));
    assert.equal(engine.getStats().playing, false);
    await engine.start();
    engine.setProject(slower, null);
    assert.equal(ctx.sources[3].stops.at(-1), 0.5);
    assert.equal(engine._voices.size, 0);
    assert.equal(engine.hasMedia, false);
    assert.equal(engine._mediaBuffer, null);
  } finally { await engine.close(); globalThis.AudioContext = previous; }
});

for (const boundary of ['source creation', 'source start']) {
  test(`loop replacement failure at ${boundary} restores the prior state stopped and allows retry`, async () => {
    const previous = globalThis.AudioContext;
    globalThis.AudioContext = FakeContext;
    const engine = new AudioEngine();
    try {
      const project = createProject();
      project.notes = []; project.drums = []; project.master.gain = 0.6;
      project.transport.metronome = false; project.transport.loopEnd = 1;
      engine.setProject(project, await bridgeMediaFixture());
      await engine.start();
      const ctx = engine.context;
      ctx.currentTime = 0.15;
      const prior = {project:engine.project, media:engine._media, buffer:engine._mediaBuffer,
        position:engine.getStats().beat, source:ctx.sources[0]};
      const states = [];
      engine.addEventListener('statechange', event => states.push({
        project:engine.project, media:engine._media, buffer:engine._mediaBuffer,
        playing:event.detail.playing, beat:event.detail.beat, voices:engine._voices.size,
      }));
      const create = ctx.createBufferSource;
      const failure = new Error('Injected ' + boundary + ' failure');
      ctx.createBufferSource = function () {
        if (boundary === 'source creation') throw failure;
        const source = create.call(this);
        source.start = () => { throw failure; };
        return source;
      };
      const next = {...project, master:{gain:0.3},
        transport:{...project.transport,loopStart:1.25,loopEnd:2}};
      assert.throws(() => engine.setProject(next), error => error === failure);
      assert.equal(engine.project, prior.project);
      assert.equal(engine._media, prior.media);
      assert.equal(engine._mediaBuffer, prior.buffer);
      assert.equal(engine.getStats().playing, false);
      assert.equal(engine.getStats().beat, prior.position);
      assert.equal(engine._voices.size, 0);
      assert.equal(engine._midiQueue.length, 0);
      assert.equal(prior.source.stops.at(-1), 0.15);
      assert.ok(ctx.sources.every(source => source.disconnected), 'failed and replaced sources must be disconnected');
      assert.equal(engine.graph.master.gain.value, project.master.gain);
      assert.deepEqual(states, [{project:prior.project,media:prior.media,buffer:prior.buffer,
        playing:false,beat:prior.position,voices:0}], 'observers receive the restored stopped state');

      ctx.createBufferSource = create;
      await engine.start();
      assert.equal(engine.project, prior.project, 'the prior loop remains playable after failure');
      const restarted = ctx.sources.at(-1);
      assert.equal(restarted.buffer, prior.buffer);
      engine.setProject(next);
      assert.equal(engine.project.transport.loopStart, 1.25);
      assert.equal(engine.project.transport.loopEnd, 2);
      assert.equal(engine.getStats().playing, true);
      assert.equal(engine.getStats().beat, 1.25);
      assert.equal(engine._voices.size, 1);
      assert.equal(ctx.sources.at(-1).buffer.length, 8000);
      assert.equal(restarted.disconnected, true);
      assert.equal(engine.graph.master.gain.value, 0.3);
      assert.equal(states.at(-1).project, engine.project);
      assert.equal(states.at(-1).playing, true);
    } finally { await engine.close(); globalThis.AudioContext = previous; }
  });
}

for (const failure of ['createGain', 'createAnalyser', 'createStereoPanner', 'secondPanner']) {
  test(`failed audio graph initialization at ${failure} closes the context and permits retry`, async () => {
    const previous = globalThis.AudioContext;
    const contexts = [];
    class FailingContext extends FakeContext {
      constructor() { super(); this.first = contexts.length === 0; contexts.push(this); }
      panners = 0;
      createGain() {
        if (this.first && failure === 'createGain') throw new Error('Injected graph failure');
        return super.createGain();
      }
      createAnalyser() {
        if (this.first && failure === 'createAnalyser') throw new Error('Injected graph failure');
        return super.createAnalyser();
      }
      createStereoPanner() {
        this.panners++;
        if (this.first && (failure === 'createStereoPanner' ||
          (failure === 'secondPanner' && this.panners === 2))) throw new Error('Injected graph failure');
        return super.createStereoPanner();
      }
    }
    globalThis.AudioContext = FailingContext;
    const engine = new AudioEngine();
    try {
      engine.setProject(oneNoteProject());
      await assert.rejects(engine.start(), /Injected graph failure/);
      assert.equal(contexts.length, 1);
      assert.equal(contexts[0].state, 'closed');
      assert.equal(engine.context, null);
      assert.equal(engine.graph, null);
      assert.equal(engine._timer, null);
      assert.equal(engine.getStats().playing, false);
      await engine.start();
      assert.equal(contexts.length, 2);
      assert.equal(engine.context, contexts[1]);
      assert.equal(engine.graph.channels.size, 2);
      assert.equal(engine.getStats().playing, true);
      assert.equal(engine.context.sources.length, 1);
      assert.equal(engine.context.sources[0].starts.length, 1);
    } finally {
      await engine.close();
      globalThis.AudioContext = previous;
    }
  });
}
