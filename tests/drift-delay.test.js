// Drift delay kernel: exact echo timing, independent oracle, block splits, bounds and smoothing. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkDriftDelayParams, createDriftDelayState, driftDelayBlock } from '../src/core/drift-delay.js';
import { TYPES } from '../src/core/effects-layout.js';
import { xorshift } from './rack-audio-fake.js';

const PARAMS = { time: 50, feedback: 0.5, width: 1, mix: 1 };
const RATE = 48000;

/** Run the kernel over whole channels; `blocks` lists the block lengths (repeated), default one block. */
function run(channels, rate, params = {}, { blocks = null, kernel = driftDelayBlock, automate = null } = {}) {
  const state = createDriftDelayState(rate, channels.length);
  const out = channels.map(c => new Float32Array(c.length));
  const p = { ...PARAMS, ...params };
  const frames = channels[0].length;
  for (let at = 0, k = 0; at < frames; k++) {
    const end = Math.min(frames, at + (blocks ? blocks[k % blocks.length] : frames));
    if (automate) Object.assign(p, automate(at));
    kernel(state, channels, out, at, end, p.time, p.feedback, p.width, p.mix);
    at = end;
  }
  return out;
}

/** Brute force: the published recurrence over full double-precision history, written without a ring or shared code. */
function oracle(channels, rate, { time, feedback, width, mix }) {
  const D = time * rate / 1000, m = Math.floor(D), a = D - m;
  const wet = channels.map(x => {
    const w = [];
    for (let n = 0; n < x.length; n++) {
      const near = n - m >= 0 ? x[n - m] + feedback * w[n - m] : 0;
      const far = n - m - 1 >= 0 ? x[n - m - 1] + feedback * w[n - m - 1] : 0;
      w.push((1 - a) * near + a * far);
    }
    return w;
  });
  return channels.map((x, c) => Array.from(x, (v, n) => {
    if (channels.length === 1) return (1 - mix) * v + mix * wet[0][n];
    const mid = (wet[0][n] + wet[1][n]) / 2;
    return (1 - mix) * v + mix * (mid + width * (wet[c][n] - mid));
  }));
}

const worst = (actual, expected) => Math.max(...actual.map((c, i) => c.reduce((e, v, n) => Math.max(e, Math.abs(v - expected[i][n])), 0)));
const impulse = (frames, value = 1, at = 0) => { const x = new Float32Array(frames); x[at] = value; return x; };
const peaks = x => { const at = []; x.forEach((v, n) => { if (v !== 0) at.push(n); }); return at; };
const noise = (frames, seed, level = 0.5) => { const rng = xorshift(seed); return Float32Array.from({ length: frames }, () => (rng.next() * 2 - 1) * level); };

test('a 50 ms setting repeats every 2,400 frames at 48 kHz, with exact feedback levels', () => {
  const [wet] = run([impulse(12100)], RATE);
  assert.deepEqual(peaks(wet), [2400, 4800, 7200, 9600, 12000]);
  assert.deepEqual(peaks(wet).map(n => wet[n]), [1, 0.5, 0.25, 0.125, 0.0625]);
  assert.deepEqual(peaks(run([impulse(12100)], RATE, { feedback: 0 })[0]), [2400]);
  assert.deepEqual(peaks(run([impulse(9000)], 44100)[0]), [2205, 4410, 6615, 8820]);
  assert.deepEqual(peaks(run([impulse(1700)], 8000)[0]), [400, 800, 1200, 1600]);
});

test('a fractional delay splits every pass between neighbouring frames', () => {
  const time = 50.01, D = time * 44100 / 1000, m = Math.floor(D), a = D - m;
  assert.ok(a > 0.4 && a < 0.5, 'the case really is fractional');
  const [wet] = run([impulse(5000)], 44100, { time });
  assert.deepEqual(peaks(wet), [m, m + 1, 2 * m, 2 * m + 1, 2 * m + 2]);
  const want = [1 - a, a, 0.5 * (1 - a) ** 2, 0.5 * 2 * a * (1 - a), 0.5 * a * a];
  peaks(wet).forEach((n, i) => assert.ok(Math.abs(wet[n] - want[i]) < 1e-6, `tap ${i}`));
});

test('dense audio matches the brute-force oracle over the whole parameter range', () => {
  const rng = xorshift(0xd31a);
  const defs = TYPES.delay.parameters;
  for (let i = 0; i < 24; i++) {
    const rate = rng.pick([8000, 11025, 22050, 44100, 48000]);
    const params = Object.fromEntries(Object.entries(defs).map(([id, d]) => [id, rng.pick([d.min, d.max, d.min + rng.next() * (d.max - d.min)])]));
    params.time = rng.pick([50, 50.01, 61.7, 200, 333.33]);
    const input = Array.from({ length: 1 + (i % 2) }, (_, c) => noise(20000, 100 + i * 2 + c));
    const error = worst(run(input, rate, params), oracle(input, rate, params));
    assert.ok(error < 2e-6, `${rate} Hz ${JSON.stringify(params)}: ${error}`);
  }
});

test('deliberate mutations of the kernel are caught by the same checks', () => {
  const source = driftDelayBlock.toString();
  const mutate = (from, to) => {
    assert.equal(source.split(from).length, 2, `mutation anchor "${from}" occurs once`);
    return new Function(`return ${source.replace(from, to)}`)();
  };
  const input = [noise(9000, 1), noise(9000, 2)];
  const params = { ...PARAMS, time: 61.7, width: 0.3, mix: 0.6 };
  const reference = oracle(input, 44100, params);
  assert.ok(worst(run(input, 44100, params), reference) < 2e-6, 'control');
  for (const [name, from, to] of [
    ['one extra render quantum per pass', 'pos - near', 'pos - near - 128'],
    ['no feedback', 'x + f * wetL', 'x'],
    ['no interpolation', 'let blend = delay - near', 'let blend = 0'],
    ['width inside the loop', 'y + f * wetR', 'y + f * (straight * wetR + cross * wetL)'],
    ['no dry signal', '(1 - g) * x + g * (', '0 * x + g * ('],
  ]) {
    assert.ok(worst(run(input, 44100, params, { kernel: mutate(from, to) }), reference) > 1e-2, name);
  }
});

test('width acts after feedback: zero sums the echoes, one keeps the channels apart', () => {
  const left = impulse(5000), right = new Float32Array(5000);
  const apart = run([left, right], RATE, { width: 1 });
  assert.deepEqual([peaks(apart[0]), peaks(apart[1])], [[2400, 4800], []]);
  const summed = run([left, right], RATE, { width: 0 });
  for (const channel of summed) assert.deepEqual([channel[2400], channel[4800]], [0.5, 0.25]);
  const partial = run([left, right], RATE, { width: 0.5 });
  assert.deepEqual([partial[0][2400], partial[1][2400], partial[0][4800], partial[1][4800]], [0.75, 0.25, 0.375, 0.125]);
});

test('mix crosses between the untouched input and the echoes', () => {
  const input = [noise(4000, 9)];
  assert.deepEqual(run(input, RATE, { mix: 0 }), input);
  const [half] = run([impulse(3000)], RATE, { mix: 0.25 });
  assert.deepEqual([half[0], half[2400]], [0.75, 0.25]);
});

test('any block split is bit-exact, also while every parameter moves, and in place', () => {
  const rng = xorshift(0x5b117);
  const input = [noise(30000, 3), noise(30000, 4)];
  const moves = { 0: {}, 6000: { time: 300, mix: 0.4 }, 6600: { time: 61.7, feedback: 0.9 }, 12000: { width: 0, time: 1200 } };
  // Parameters change at the same frames in every run; only the block lengths between those frames differ.
  const chunked = sizes => {
    const state = createDriftDelayState(44100, 2), out = input.map(c => c.slice()), p = { ...PARAMS, time: 111.1, width: 0.7 };
    for (let at = 0; at < 30000;) {
      Object.assign(p, moves[at]);
      const stop = Object.keys(moves).map(Number).find(n => n > at) ?? 30000;
      const end = Math.min(stop, at + sizes());
      driftDelayBlock(state, out, out, at, end, p.time, p.feedback, p.width, p.mix);
      at = end;
    }
    return out;
  };
  const whole = chunked(() => 30000);
  for (const sizes of [() => 128, () => 1, () => 1 + rng.int(700), () => 4096]) assert.deepEqual(chunked(sizes), whole);
  assert.ok(whole[0].some(v => v !== 0));
});

test('moving a control never steps the output, and a moved time lands on the exact new spacing', () => {
  const rate = 48000, tone = Float32Array.from({ length: rate }, (_, n) => 0.5 * Math.sin(2 * Math.PI * 200 * n / rate));
  const slope = 0.5 * 2 * Math.PI * 200 / rate;
  for (const [name, change] of [['time', { time: 1200 }], ['time down', { time: 50 }], ['feedback', { feedback: 0.9 }], ['mix', { mix: 0 }], ['width', { width: 0 }]]) {
    const pair = [tone, tone.map(v => -v)];
    const out = run(pair, rate, { time: 200, mix: 0.5 }, { blocks: [128], automate: at => (at === 30080 ? change : {}) });
    const still = run(pair, rate, { time: 200, mix: 0.5 });
    let step = 0;
    for (let n = 29000; n < rate; n++) step = Math.max(step, Math.abs(out[0][n] - out[0][n - 1]));
    assert.ok(step < slope * 2 + 0.01, `${name}: ${step}`);
    assert.deepEqual(out[0].subarray(0, 30080), still[0].subarray(0, 30080), `${name} changed nothing earlier`);
    assert.ok(out[0].some((v, n) => Math.abs(v - still[0][n]) > 0.05), `${name} took effect`);
  }
  // Two time moves inside one fade: the later one wins, once both fades are done the spacing is exact.
  const [wet] = run([impulse(20000, 1, 8000)], rate, { time: 200 }, { blocks: [100], automate: at => (at === 1000 ? { time: 700 } : at === 1500 ? { time: 50 } : {}) });
  assert.deepEqual(peaks(wet), [10400, 12800, 15200, 17600]);
});

test('maximum feedback stays bounded and finite; bad samples and huge levels cannot poison the loop', () => {
  const loud = [new Float32Array(400000).fill(1), new Float32Array(400000).fill(-1)];
  const out = run(loud, 8000, { feedback: 0.9 });
  const top = Math.max(...out.map(c => c.reduce((m, v) => Math.max(m, Math.abs(v)), 0)));
  assert.ok(top > 9.9 && top <= 10.0001, `steady state is 1 / (1 - 0.9): ${top}`);
  const bad = noise(6000, 5);
  [NaN, Infinity, -Infinity, 3.4e38, -3.4e38].forEach((v, i) => { bad[i * 7] = v; });
  const [healed] = run([bad], 8000, { feedback: 0.9 });
  assert.ok(healed.every(Number.isFinite));
  assert.ok(healed.reduce((m, v) => Math.max(m, Math.abs(v)), 0) < 10);
  const huge = run([new Float32Array(20000).fill(1e30)], 8000, { feedback: 0.9, mix: 0.5 });
  assert.ok(huge[0].every(Number.isFinite));
  // Out-of-range or missing block parameters are limited to the control range instead of running away.
  assert.ok(run([noise(80000, 6)], 8000, { feedback: 40, time: 1e9, mix: 7, width: -3 })[0].every(v => Math.abs(v) < 10));
  assert.ok(run([noise(8000, 6)], 8000, { feedback: NaN, time: NaN, mix: NaN, width: NaN })[0].every(Number.isFinite));
});

test('a decayed echo becomes true silence instead of denormal numbers', () => {
  const state = createDriftDelayState(8000, 1), block = [impulse(8000)], silent = [new Float32Array(8000)], out = [new Float32Array(8000)];
  driftDelayBlock(state, block, out, 0, 8000, 50, 0.9, 1, 1);
  for (let i = 0; i < 40; i++) driftDelayBlock(state, silent, out, 0, 8000, 50, 0.9, 1, 1);
  assert.ok(out[0].every(v => v === 0));
});

test('kernel limits equal the control definitions and invalid input is refused at the boundary', () => {
  const { time, feedback } = TYPES.delay.parameters;
  assert.match(driftDelayBlock.toString(), new RegExp(`time, ${time.min}\\), ${time.max}\\)`));
  assert.match(driftDelayBlock.toString(), new RegExp(`feedback, ${feedback.min}\\), ${feedback.max}\\)`));
  const [longest] = run([impulse(60000)], RATE, { time: time.max, feedback: 0 });
  assert.deepEqual(peaks(longest), [57600]);
  assert.deepEqual(checkDriftDelayParams({ ...PARAMS, extra: 1 }), PARAMS);
  for (const bad of [null, {}, { ...PARAMS, time: 49 }, { ...PARAMS, time: '50' }, { ...PARAMS, feedback: 0.91 }, { ...PARAMS, mix: NaN }, { ...PARAMS, width: Infinity }]) {
    assert.throws(() => checkDriftDelayParams(bad), RangeError);
  }
  for (const rate of [0, -1, NaN, Infinity, 1e9, '48000']) assert.throws(() => createDriftDelayState(rate, 2), RangeError);
  for (const channels of [0, 3, 1.5]) assert.throws(() => createDriftDelayState(RATE, channels), RangeError);
});

test('the block function allocates nothing and stands alone, so it can run in the audio thread', () => {
  const source = driftDelayBlock.toString();
  assert.doesNotMatch(source, /\bnew\b|=>|\.\.\.|\[\]|\bfunction\b.*\bfunction\b|\.(map|slice|from|push)\(/);
  const alone = new Function(`${createDriftDelayState.toString()}\n${source}\nreturn [createDriftDelayState, driftDelayBlock];`)();
  const input = [noise(5000, 21), noise(5000, 22)], out = input.map(c => new Float32Array(c.length));
  alone[1](alone[0](RATE, 2), input, out, 0, 5000, 50, 0.5, 0.5, 0.5);
  assert.deepEqual(out, run(input, RATE, { width: 0.5, mix: 0.5 }));
});
