// Drift delay DSP. A native DelayNode inside a feedback cycle repeats one 128-frame render quantum late per pass, so
// both the offline render and the live rack run this kernel instead. With D = time * rate / 1000, m = floor(D), a = D - m:
//
//   wet[n] = (1-a) * (x[n-m] + f * wet[n-m]) + a * (x[n-m-1] + f * wet[n-m-1])      (zero history before frame 0)
//
// The ring stores x + f * wet, so one interpolated read gives wet[n]. Stereo width applies after the feedback loop, then
// the dry/wet mix. All state lives in one object: any block split of the same audio is bit-exact.
// createDriftDelayState and driftDelayBlock are self-contained on purpose: they are also serialised into the
// AudioWorklet (drift-delay-live.js), so they may not refer to anything outside themselves. No DOM. MIT.
import { TYPES } from './effects-layout.js';

/**
 * Validate the four controls against their definitions.
 * @param {unknown} params
 * @returns {{time:number, feedback:number, width:number, mix:number}} a copy with only those four
 */
export function checkDriftDelayParams(params) {
  const out = {};
  for (const [id, def] of Object.entries(TYPES.delay.parameters)) {
    const value = params?.[id];
    if (typeof value !== 'number' || !(value >= def.min && value <= def.max)) throw new RangeError(`Effect parameter "${id}" is invalid.`);
    out[id] = value;
  }
  return out;
}

/**
 * Silent delay line for one stream. The ring always holds the longest delay, so changing time never reallocates.
 * @param {number} rate sample rate (Hz)
 * @param {1|2} channels
 */
export function createDriftDelayState(rate, channels) {
  if (typeof rate !== 'number' || !(rate >= 3000 && rate <= 768000)) throw new RangeError('Drift delay sample rate is invalid.');
  if (channels !== 1 && channels !== 2) throw new RangeError('Drift delay needs one or two channels.');
  let size = 1;
  while (size < rate * 1.2 + 3) size *= 2;
  return {
    rate, mask: size - 1, pos: 0, primed: false,
    left: new Float32Array(size), right: channels === 2 ? new Float32Array(size) : null,
    // Feedback, width and mix glide over 8 ms: current value, step per frame, target, frames left.
    f: 0, w: 1, g: 0, fStep: 0, wStep: 0, gStep: 0, fTo: 0, wTo: 1, gTo: 0,
    glide: 0, glideFrames: Math.max(1, Math.round(rate * 0.008)),
    // A new time crossfades over 30 ms from the old read position to the new one (frames): no pitch sweep, no click.
    delay: rate * 0.05, next: rate * 0.05, want: rate * 0.05,
    fade: 0, fadeFrames: Math.max(1, Math.round(rate * 0.03)),
  };
}

/**
 * Process frames [start, end). Input and output may be the same arrays. Allocation-free. Parameters are held for the
 * call; a changed value glides from wherever the previous one had got to. Out-of-range values are limited, NaN is
 * ignored, and samples that are not finite (or beyond 600 dB) count as silence, so the loop can neither run away nor
 * stay poisoned.
 * @param {ReturnType<typeof createDriftDelayState>} state
 * @param {Float32Array[]} input none (silence), one (feeds both channels) or two channels
 * @param {Float32Array[]} output as many channels as the state
 * @param {number} start
 * @param {number} end
 * @param {number} time ms
 * @param {number} feedback
 * @param {number} width 0 sums the echoes of both channels, 1 keeps them apart
 * @param {number} mix 0 dry, 1 wet
 */
export function driftDelayBlock(state, input, output, start, end, time, feedback, width, mix) {
  const { mask, left, right, glideFrames, fadeFrames } = state;
  if (time === time) state.want = Math.min(Math.max(time, 50), 1200) * state.rate / 1000;
  const fTo = feedback === feedback ? Math.min(Math.max(feedback, 0), 0.9) : state.fTo;
  const wTo = width === width ? Math.min(Math.max(width, 0), 1) : state.wTo;
  const gTo = mix === mix ? Math.min(Math.max(mix, 0), 1) : state.gTo;
  if (!state.primed) {
    state.primed = true;
    state.delay = state.next = state.want;
    state.f = state.fTo = fTo; state.w = state.wTo = wTo; state.g = state.gTo = gTo;
  } else if (fTo !== state.fTo || wTo !== state.wTo || gTo !== state.gTo) {
    state.fTo = fTo; state.wTo = wTo; state.gTo = gTo;
    state.fStep = (fTo - state.f) / glideFrames;
    state.wStep = (wTo - state.w) / glideFrames;
    state.gStep = (gTo - state.g) / glideFrames;
    state.glide = glideFrames;
  }
  const { want, fStep, wStep, gStep } = state;
  let { pos, f, w, g, glide, delay, next, fade } = state;
  let near = Math.floor(delay);
  let blend = delay - near;
  let nextNear = Math.floor(next);
  let nextBlend = next - nextNear;
  let straight = (1 + w) / 2;
  let cross = (1 - w) / 2;
  const inL = input.length > 0 ? input[0] : null;
  const inR = input.length > 1 ? input[1] : inL;
  const outL = output[0];
  const outR = right ? output[1] : null;
  for (let i = start; i < end; i++) {
    if (glide > 0) {
      glide--;
      f = glide ? f + fStep : fTo;
      w = glide ? w + wStep : wTo;
      g = glide ? g + gStep : gTo;
      straight = (1 + w) / 2;
      cross = (1 - w) / 2;
    }
    if (fade === 0 && want !== delay) {
      next = want;
      nextNear = Math.floor(next);
      nextBlend = next - nextNear;
      fade = fadeFrames;
    }
    const r = pos - near;
    let wetL = (1 - blend) * left[r & mask] + blend * left[(r - 1) & mask];
    let wetR = right ? (1 - blend) * right[r & mask] + blend * right[(r - 1) & mask] : 0;
    if (fade > 0) {
      fade--;
      const amount = 1 - fade / fadeFrames;
      const q = pos - nextNear;
      wetL += ((1 - nextBlend) * left[q & mask] + nextBlend * left[(q - 1) & mask] - wetL) * amount;
      if (right) wetR += ((1 - nextBlend) * right[q & mask] + nextBlend * right[(q - 1) & mask] - wetR) * amount;
      if (fade === 0) { delay = next; near = nextNear; blend = nextBlend; }
    }
    let x = inL ? inL[i] : 0;
    if (!(x > -1e30 && x < 1e30)) x = 0;
    let y = right && inR ? inR[i] : 0;
    if (!(y > -1e30 && y < 1e30)) y = 0;
    // Decayed echoes end in exact silence, not in slow denormal arithmetic.
    let loop = x + f * wetL;
    left[pos] = loop > 1e-20 || loop < -1e-20 ? loop : 0;
    if (right) {
      loop = y + f * wetR;
      right[pos] = loop > 1e-20 || loop < -1e-20 ? loop : 0;
      outL[i] = (1 - g) * x + g * (straight * wetL + cross * wetR);
      outR[i] = (1 - g) * y + g * (straight * wetR + cross * wetL);
    } else outL[i] = (1 - g) * x + g * wetL;
    pos = (pos + 1) & mask;
  }
  state.pos = pos; state.f = f; state.w = w; state.g = g; state.glide = glide;
  state.delay = delay; state.next = next; state.fade = fade;
}

/**
 * Run one delay over whole channels in place.
 * @param {Float32Array[]} channels one or two of equal length
 * @param {number} rate
 * @param {object} params
 */
export function runDriftDelayStage(channels, rate, params) {
  const { time, feedback, width, mix } = checkDriftDelayParams(params);
  driftDelayBlock(createDriftDelayState(rate, channels.length), channels, channels, 0, channels[0].length, time, feedback, width, mix);
}
