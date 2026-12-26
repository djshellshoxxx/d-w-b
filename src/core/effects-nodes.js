// Shared parameter -> WebAudio node builder for the built-in effects (Contour
// EQ, Press compressor, Drift delay). ONE source of truth: the offline render
// path (effects-render.js) and the live rack adapters (src/rack/audio) both
// call createEffectNodes(), so a given parameter set sounds identical in both.
// A delay with feedback is the exception: browsers run a native feedback cycle
// one 128-frame render quantum late per repeat, so both paths use the Drift
// kernel (drift-delay.js) for it. The native delay below stays exact for a
// single pass and serves as the live fallback (drift-delay-live.js).
// Pure WebAudio; no DOM, no engine dependency. Licence: MIT.
import { TYPES } from './effects-layout.js';

/** Built-in effect kinds this module can build. */
export const EFFECT_KINDS = Object.freeze(['eq', 'compressor', 'delay']);

/** Fixed EQ band layout: [biquad type, centre/corner Hz, parameter id]. */
export const EQ_BANDS = Object.freeze([
  Object.freeze(['lowshelf', 200, 'low']),
  Object.freeze(['peaking', 1000, 'mid']),
  Object.freeze(['highshelf', 3000, 'high']),
]);

const MAX_DELAY_SECONDS = 1.2;
const DEFAULT_RAMP = 0.008;
const DELAY_TIME_RAMP = 0.03;

function assertKind(kind) {
  if (typeof kind !== 'string' || !EFFECT_KINDS.includes(kind)) throw new TypeError('Unsupported built-in effect.');
}

/**
 * Parameter definitions ({label,min,max,step,initial,unit}) for a kind.
 * @param {string} kind
 * @returns {Readonly<Record<string, object>>}
 */
export function effectParamDefs(kind) {
  assertKind(kind);
  return TYPES[kind].parameters;
}

/** Initial parameter values for a kind. @param {string} kind */
export function defaultEffectParams(kind) {
  const out = {};
  for (const [id, def] of Object.entries(effectParamDefs(kind))) out[id] = def.initial;
  return out;
}

/**
 * Validate one parameter value against its definition.
 * @param {string} kind
 * @param {string} id
 * @param {unknown} value
 * @returns {number|null} the value when valid, otherwise null (unknown id / non-finite / out of range)
 */
export function checkEffectParam(kind, id, value) {
  assertKind(kind);
  if (typeof id !== 'string' || !Object.hasOwn(TYPES[kind].parameters, id)) return null;
  const def = TYPES[kind].parameters[id];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < def.min || value > def.max) return null;
  return value;
}

function gainNode(context, value) {
  const node = context.createGain();
  node.gain.value = value;
  return node;
}

/** Glitch-free parameter change: hold the current value, then ramp linearly. */
export function rampParam(param, value, at, seconds) {
  if (!param) return;
  if (!(seconds > 0) || typeof param.linearRampToValueAtTime !== 'function') {
    if (typeof param.setValueAtTime === 'function') param.setValueAtTime(value, at);
    else param.value = value;
    return;
  }
  param.cancelScheduledValues?.(at);
  param.setValueAtTime(param.value, at);
  param.linearRampToValueAtTime(value, at + seconds);
}

function buildEq(context, p) {
  const bands = EQ_BANDS.map(([type, frequency, id]) => {
    const node = context.createBiquadFilter();
    node.type = type;
    node.frequency.value = frequency;
    node.Q.value = 1;
    node.gain.value = p[id];
    return { node, id };
  });
  for (let i = 1; i < bands.length; i++) bands[i - 1].node.connect(bands[i].node);
  const byId = new Map(bands.map(band => [band.id, band.node]));
  return {
    input: bands[0].node,
    output: bands[bands.length - 1].node,
    nodes: bands.map(band => band.node),
    setters: new Map(EQ_BANDS.map(([, , id]) => [id, (value, at, ramp) => rampParam(byId.get(id).gain, value, at, ramp)])),
  };
}

function buildCompressor(context, p) {
  const node = context.createDynamicsCompressor();
  node.threshold.value = p.threshold;
  node.knee.value = 0;
  node.ratio.value = p.ratio;
  node.attack.value = p.attack / 1000;
  node.release.value = p.release / 1000;
  return {
    input: node,
    output: node,
    nodes: [node],
    setters: new Map([
      ['threshold', (v, at, ramp) => rampParam(node.threshold, v, at, ramp)],
      ['ratio', (v, at, ramp) => rampParam(node.ratio, v, at, ramp)],
      ['attack', (v, at, ramp) => rampParam(node.attack, v / 1000, at, ramp)],
      ['release', (v, at, ramp) => rampParam(node.release, v / 1000, at, ramp)],
    ]),
  };
}

function buildDelay(context, p, channels, live) {
  const input = gainNode(context, 1);
  const output = gainNode(context, 1);
  const dry = gainNode(context, 1 - p.mix);
  const wet = gainNode(context, p.mix);
  const delay = context.createDelay(MAX_DELAY_SECONDS);
  delay.delayTime.value = p.time / 1000;
  const nodes = [input, output, dry, wet, delay];
  if (live && channels === 2) {
    // A mono feed must reach both delay channels; force an explicit stereo upmix.
    input.channelCount = 2;
    input.channelCountMode = 'explicit';
    input.channelInterpretation = 'speakers';
  }
  input.connect(dry);
  dry.connect(output);
  input.connect(delay);
  let feedback = null;
  if (live || p.feedback > 0) {
    feedback = gainNode(context, p.feedback);
    delay.connect(feedback);
    feedback.connect(delay);
    nodes.push(feedback);
  }
  // Width zero sums the wet stereo channels equally; width one keeps their
  // separation. A live rack always builds the matrix so width stays adjustable.
  const matrix = new Map();
  if (channels === 2 && (live || p.width !== 1)) {
    const split = context.createChannelSplitter(2);
    const merge = context.createChannelMerger(2);
    delay.connect(split);
    for (let source = 0; source < 2; source++) {
      for (let target = 0; target < 2; target++) {
        const amount = gainNode(context, source === target ? (1 + p.width) / 2 : (1 - p.width) / 2);
        split.connect(amount, source);
        amount.connect(merge, 0, target);
        matrix.set(`${source}${target}`, amount);
        nodes.push(amount);
      }
    }
    merge.connect(wet);
    nodes.push(split, merge);
  } else delay.connect(wet);
  wet.connect(output);
  return {
    input,
    output,
    nodes,
    setters: new Map([
      ['time', (v, at, ramp) => rampParam(delay.delayTime, v / 1000, at, Math.max(ramp, ramp > 0 ? DELAY_TIME_RAMP : 0))],
      ['feedback', (v, at, ramp) => { if (feedback) rampParam(feedback.gain, v, at, ramp); }],
      ['mix', (v, at, ramp) => { rampParam(dry.gain, 1 - v, at, ramp); rampParam(wet.gain, v, at, ramp); }],
      ['width', (v, at, ramp) => {
        for (const [key, node] of matrix) rampParam(node.gain, key[0] === key[1] ? (1 + v) / 2 : (1 - v) / 2, at, ramp);
      }],
    ]),
  };
}

/**
 * Build the nodes for one built-in effect from its parameters.
 *
 * `channels` is the channel count of the feed (1 or 2). Offline renders pass
 * the file's channel count and keep the exact legacy topology; a live rack
 * passes `live: true` which keeps feedback and stereo width adjustable.
 *
 * @param {BaseAudioContext} context
 * @param {'eq'|'compressor'|'delay'} kind
 * @param {Record<string, number>} params every parameter of the kind, in range
 * @param {{channels?: 1|2, live?: boolean}} [options]
 * @returns {{kind:string, input:AudioNode, output:AudioNode, nodes:AudioNode[],
 *   setParam:(id:string, value:number, options?:{at?:number, ramp?:number})=>boolean,
 *   dispose:()=>void}}
 */
export function createEffectNodes(context, kind, params, options = {}) {
  assertKind(kind);
  const channels = options.channels === 1 ? 1 : 2;
  const live = options.live === true;
  const values = {};
  for (const [id, def] of Object.entries(TYPES[kind].parameters)) {
    const value = params?.[id];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < def.min || value > def.max) {
      throw new RangeError(`Effect parameter "${id}" is invalid.`);
    }
    values[id] = value;
  }
  const built = kind === 'eq' ? buildEq(context, values)
    : kind === 'compressor' ? buildCompressor(context, values)
      : buildDelay(context, values, channels, live);
  let disposed = false;
  return {
    kind,
    input: built.input,
    output: built.output,
    nodes: built.nodes,
    /** Ramp one parameter. Returns false for unknown ids or invalid values (nothing changes). */
    setParam(id, value, { at = context.currentTime, ramp = DEFAULT_RAMP } = {}) {
      if (disposed || checkEffectParam(kind, id, value) === null) return false;
      const setter = built.setters.get(id);
      if (!setter) return false;
      setter(value, at, ramp);
      return true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const node of built.nodes) {
        try { node.disconnect(); } catch { /* Already disconnected. */ }
      }
    },
  };
}
