// Tests for the shared effect node builder (live adapters and offline render use the same code). MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEffectNodes, defaultEffectParams, effectParamDefs, checkEffectParam, EFFECT_KINDS, EQ_BANDS } from '../src/core/effects-nodes.js';
import { renderEffectsWav } from '../src/core/effects-render.js';
import { FakeContext, FakeNode, wired, xorshift } from './rack-audio-fake.js';

const make = (kind, overrides = {}, options) => {
  const context = new FakeContext();
  const params = { ...defaultEffectParams(kind), ...overrides };
  return { context, fx: createEffectNodes(context, kind, params, options) };
};

test('every kind exposes the layout parameter definitions and defaults', () => {
  assert.deepEqual([...EFFECT_KINDS], ['eq', 'compressor', 'delay']);
  assert.deepEqual(Object.keys(effectParamDefs('eq')), ['low', 'mid', 'high']);
  assert.deepEqual(defaultEffectParams('compressor'), { threshold: -18, ratio: 4, attack: 10, release: 120 });
  assert.throws(() => effectParamDefs('reverb'), /Unsupported/);
  assert.throws(() => effectParamDefs('__proto__'), /Unsupported/);
  assert.throws(() => createEffectNodes(new FakeContext(), 'constructor', {}), /Unsupported/);
});

test('eq keeps the historical three-band topology', () => {
  const { fx } = make('eq', { low: 2, mid: -3, high: 1.5 });
  assert.deepEqual(fx.nodes.map(n => [n.type, n.frequency.value, n.Q.value, n.gain.value]),
    [['lowshelf', 200, 1, 2], ['peaking', 1000, 1, -3], ['highshelf', 3000, 1, 1.5]]);
  assert.deepEqual(EQ_BANDS.map(b => b[0]), ['lowshelf', 'peaking', 'highshelf']);
  assert.ok(wired(fx.input, fx.output));
  assert.equal(fx.input, fx.nodes[0]);
  assert.equal(fx.output, fx.nodes[2]);
});

test('compressor keeps the historical single hard-knee node with ms converted to seconds', () => {
  const { fx } = make('compressor', { threshold: -30, ratio: 8, attack: 20, release: 250 });
  const [node] = fx.nodes;
  assert.equal(fx.input, node);
  assert.equal(fx.output, node);
  assert.deepEqual([node.threshold.value, node.knee.value, node.ratio.value, node.attack.value, node.release.value], [-30, 0, 8, 0.02, 0.25]);
});

test('offline delay: feedback exists only when set, width matrix only when not 1 (stereo)', () => {
  const nodesOf = (overrides, options) => make('delay', overrides, options).fx.nodes;
  const kinds = nodes => nodes.map(n => n.kind).sort().join(',');
  const base = kinds(nodesOf({ feedback: 0, width: 1 }, { channels: 2 }));
  assert.equal(base, 'delay,gain,gain,gain,gain');
  assert.match(kinds(nodesOf({ feedback: 0.3, width: 1 }, { channels: 2 })), /gain,gain,gain,gain,gain/);
  const widthy = kinds(nodesOf({ feedback: 0, width: 0.4 }, { channels: 2 }));
  assert.match(widthy, /merger/);
  assert.match(widthy, /splitter/);
  assert.doesNotMatch(kinds(nodesOf({ feedback: 0, width: 0.4 }, { channels: 1 })), /splitter/, 'mono has no stereo width');
});

test('delay gains: dry = 1-mix, wet = mix, matrix passes (1+w)/2 and (1-w)/2', () => {
  const { fx } = make('delay', { mix: 0.25, width: 0.5, feedback: 0.4, time: 300 }, { channels: 2, live: true });
  const gains = fx.nodes.filter(n => n.kind === 'gain').map(n => Number(n.gain.value.toFixed(4)));
  assert.ok(gains.includes(0.75) && gains.includes(0.25), 'dry/wet');
  assert.ok(gains.includes(0.4), 'feedback');
  assert.equal(gains.filter(g => g === 0.75).length, 3, 'dry plus two straight matrix gains');
  assert.equal(gains.filter(g => g === 0.25).length, 3, 'wet plus two cross matrix gains');
  assert.equal(fx.nodes.find(n => n.kind === 'delay').delayTime.value, 0.3);
  assert.equal(fx.input.channelCountMode, 'explicit', 'live delay upmixes mono to stereo');
});

test('live delay always has adjustable feedback and width', () => {
  const { fx } = make('delay', { feedback: 0, width: 1 }, { channels: 2, live: true });
  assert.ok(fx.nodes.some(n => n.kind === 'splitter'));
  assert.equal(fx.setParam('feedback', 0.5, { ramp: 0 }), true);
  assert.equal(fx.setParam('width', 0, { ramp: 0 }), true);
});

test('setParam ramps (or sets) the right AudioParam and validates input', () => {
  const { fx, context } = make('eq');
  const low = fx.nodes[0];
  context.currentTime = 2;
  assert.equal(fx.setParam('low', 9), true);
  assert.deepEqual(low.gain.events.filter(e => e[0] === 'ramp').at(-1), ['ramp', 9, 2.008]);
  assert.equal(fx.setParam('low', 5, { ramp: 0, at: 3 }), true);
  assert.deepEqual(low.gain.events.at(-1), ['set', 5, 3]);
  for (const [id, value] of [['low', 13], ['low', -13], ['low', NaN], ['low', Infinity], ['low', '3'], ['nope', 1], ['__proto__', 1], ['constructor', 1]]) {
    assert.equal(fx.setParam(id, value), false, `${id}=${value}`);
  }
  assert.equal(low.gain.value, 5, 'rejected values change nothing');
  const comp = make('compressor').fx;
  comp.setParam('attack', 50, { ramp: 0 });
  assert.equal(comp.nodes[0].attack.value, 0.05);
  const delay = make('delay', {}, { channels: 2, live: true }).fx;
  delay.setParam('mix', 1, { ramp: 0 });
  const [, , dry, wet] = delay.nodes;
  assert.deepEqual([dry.gain.value, wet.gain.value], [0, 1]);
});

test('createEffectNodes rejects invalid parameter sets', () => {
  const ctx = new FakeContext();
  for (const bad of [{}, null, { low: 0, mid: 0 }, { low: 0, mid: 0, high: 99 }, { low: 0, mid: 0, high: NaN }, { low: '0', mid: 0, high: 0 }]) {
    assert.throws(() => createEffectNodes(ctx, 'eq', bad), RangeError);
  }
  assert.equal(checkEffectParam('eq', 'low', 3), 3);
  assert.equal(checkEffectParam('eq', 'low', 30), null);
});

test('dispose disconnects every node and disables setParam', () => {
  const { fx } = make('delay', {}, { channels: 2, live: true });
  fx.dispose();
  fx.dispose();
  for (const node of fx.nodes) assert.equal(node.out.size, 0);
  assert.equal(fx.setParam('time', 100), false);
});

test('param values never reach the context in a polluted form', () => {
  const polluted = JSON.parse('{"low":1,"mid":1,"high":1,"__proto__":{"low":99}}');
  const { fx } = make('eq', polluted);
  assert.equal(fx.nodes[0].gain.value, 1);
});

// The offline render path must build its chain with the same builder.
class OfflineFake extends FakeContext {
  constructor(channels, frames, rate) {
    super();
    this.channels = channels;
    this.frames = frames;
    this.sampleRate = rate;
    OfflineFake.last = this;
  }
  createBuffer(channels, frames) {
    const data = Array.from({ length: channels }, () => new Float32Array(frames));
    return { numberOfChannels: channels, length: frames, getChannelData: i => data[i], copyToChannel: (src, i) => data[i].set(src) };
  }
  async startRendering() {
    const buffer = this.createBuffer(this.channels, this.frames);
    buffer.sampleRate = this.sampleRate;
    return buffer;
  }
}

function wav(frames = 8) {
  const bytes = new ArrayBuffer(44 + frames * 2);
  const v = new DataView(bytes);
  const tag = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  tag(0, 'RIFF'); v.setUint32(4, 36 + frames * 2, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  tag(36, 'data'); v.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) v.setInt16(44 + i * 2, 1000 * (i + 1), true);
  return new Blob([bytes]);
}

test('offline render builds eq -> delay through createEffectNodes in routing order', async () => {
  const previous = globalThis.OfflineAudioContext;
  globalThis.OfflineAudioContext = OfflineFake;
  try {
    const layout = {
      version: 1,
      devices: [
        { id: 'e', kind: 'eq', params: { low: 4, mid: 0, high: 0 } },
        { id: 'd', kind: 'delay', params: { time: 100, feedback: 0, width: 1, mix: 0.5 } },
      ],
      chain: ['e', 'd'],
    };
    const result = await renderEffectsWav(wav(), layout);
    assert.equal(result.count, 2);
    const ctx = OfflineFake.last;
    const source = ctx.nodes.find(n => n.kind === 'source');
    const bands = ctx.nodes.filter(n => n.kind === 'biquad');
    assert.equal(bands.length, 3);
    assert.equal(bands[0].gain.value, 4);
    assert.ok(wired(source, bands[0]), 'source feeds the first band');
    assert.ok(wired(bands[2], ctx.nodes.find(n => n.kind === 'delay')), 'eq feeds the delay');
    assert.ok(wired(source, ctx.destination), 'chain ends at the destination');
    assert.ok(result.processed instanceof Blob);
  } finally {
    globalThis.OfflineAudioContext = previous;
  }
});

test('seeded fuzz: random valid parameter sets always build, ramp and dispose cleanly', () => {
  const rng = xorshift(0xc0ffee);
  for (let i = 0; i < 300; i++) {
    const kind = rng.pick([...EFFECT_KINDS]);
    const defs = effectParamDefs(kind);
    const params = {};
    for (const [id, d] of Object.entries(defs)) params[id] = d.min + rng.next() * (d.max - d.min);
    const context = new FakeContext();
    const fx = createEffectNodes(context, kind, params, { channels: rng.bool() ? 1 : 2, live: rng.bool() });
    for (let k = 0; k < 8; k++) {
      const id = rng.pick(Object.keys(defs));
      const d = defs[id];
      const value = rng.bool(0.2) ? d.max * 3 + 1 : d.min + rng.next() * (d.max - d.min);
      const ok = fx.setParam(id, value, { ramp: rng.bool() ? 0 : 0.01 });
      assert.equal(ok, value >= d.min && value <= d.max);
    }
    for (const node of context.nodes) assert.ok(node instanceof FakeNode);
    fx.dispose();
    for (const node of fx.nodes) assert.equal(node.out.size, 0);
  }
});
