import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioEngine } from '../src/core/engine.js';

// Real scheduler and synth lifecycle, with a manually advanced fake audio clock.
// This does not measure browser, driver or hardware scheduling accuracy.
function fixture() {
  const sources = [];
  const param = () => ({
    value: 0,
    setValueAtTime(value) { this.value = value; },
    linearRampToValueAtTime(value) { this.value = value; },
    exponentialRampToValueAtTime(value) { this.value = value; },
    cancelScheduledValues() {},
  });
  const node = () => ({
    gain: param(), frequency: param(), Q: param(),
    disconnected: false,
    connect() {},
    disconnect() { this.disconnected = true; },
  });
  const context = {
    currentTime: 0, sampleRate: 48000, state: 'running',
    createGain: node, createBiquadFilter: node,
    createOscillator() {
      const source = {
        ...node(), startAt: null, stopAt: Infinity, ended: false,
        addEventListener(type, callback) { if (type === 'ended') this.onended = callback; },
        start(at) { this.startAt = at; },
        stop(at) { this.stopAt = at; },
      };
      sources.push(source);
      return source;
    },
    advance(at) {
      this.currentTime = at;
      for (const source of sources) {
        if (!source.ended && source.stopAt <= at) {
          source.ended = true;
          source.onended?.();
        }
      }
    },
  };
  const engine = new AudioEngine();
  engine.context = context;
  engine.graph = { channels: new Map([['keys', { input: node() }]]) };
  engine.project = {
    notes: Array.from({ length: 4 }, (_, i) => ({
      id: 'n' + i, beat: i / 4, duration: 0.25, pitch: 60 + i, velocity: 0.8,
    })),
    drums: [],
    transport: { bpm: 120, loop: true, loopStart: 0, loopEnd: 1, metronome: false },
    settings: { lookaheadMs: 100, schedulerIntervalMs: 25 },
    instrument: { waveform: 'sine', cutoff: 2000, attack: 0.005, release: 0.06 },
  };
  const midi = [];
  engine.addEventListener('midi', event => midi.push(event.detail));
  engine.playing = true;
  engine._reanchor(0);
  return { engine, context, sources, midi };
}

test('actual scheduler stays ordered under bounded clock jitter and retires ended voices', () => {
  const { engine, context, sources, midi } = fixture();
  let seed = 0x80d012;
  let now = 0;
  for (let tick = 0; tick < 1200; tick++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    now += 0.008 + (seed / 4294967296) * 0.038;
    context.advance(now);
    engine._tick();
    assert.ok(engine._voices.size <= 5, 'voice handles must not accumulate');
    assert.ok(engine._midiQueue.length <= 8, 'MIDI queue must remain bounded');
  }
  const expected = Math.ceil((now + 0.1 - 0.025) / 0.125 - 1e-8);
  assert.equal(sources.length, expected);
  for (let i = 0; i < sources.length; i++) {
    assert.ok(Math.abs(sources[i].startAt - (0.025 + i * 0.125)) < 1e-8,
      'duplicate, omitted or displaced audio event ' + i);
    if (sources[i].ended) assert.equal(sources[i].disconnected, true);
  }
  const ons = midi.filter(event => event.data[0] === 0x90);
  assert.equal(ons.length, sources.filter(source => source.startAt <= now + 0.001).length);
  for (let i = 0; i < ons.length; i++) {
    assert.equal(ons[i].data[1], 60 + i % 4);
    assert.ok(Math.abs(ons[i].timestamp - sources[i].startAt) < 1e-8);
  }
  assert.equal(engine.getStats().lateTicks, 0);
});

test('clock stall skips missed audio and suspended pause cancels all retained voices', () => {
  const { engine, context, sources, midi } = fixture();
  const before = sources.length;
  context.advance(0.92);
  engine._tick();
  context.advance(0.96);
  engine._tick();
  const resumed = sources.slice(before);
  assert.ok(resumed.length > 0);
  assert.ok(resumed.every(source => source.startAt > 0.92));
  assert.ok(Math.abs(resumed[0].startAt - 1.025) < 1e-8);
  assert.equal(engine.getStats().lateTicks, 1);
  const active = [...engine._voices];
  assert.ok(active.length > 0);
  context.state = 'suspended';
  engine.pause();
  assert.equal(engine.playing, false);
  assert.equal(engine._voices.size, 0);
  assert.equal(engine._midiQueue.length, 0);
  assert.ok(active.every(voice => voice.end <= context.currentTime));
  assert.ok(sources.every(source => source.disconnected));
  assert.deepEqual(midi.slice(-2).map(event => event.data), [[0xb0, 123, 0], [0xb9, 123, 0]]);
  const stopped = sources.length;
  context.state = 'running';
  context.advance(2);
  engine._tick();
  assert.equal(sources.length, stopped);
});
