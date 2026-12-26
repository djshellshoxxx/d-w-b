// Live Drift delay: the kernel of the offline render (drift-delay.js) in an AudioWorklet, so live and exported echoes
// repeat at the same frames. The worklet module is the serialised kernel in a Blob URL, like the keyed compressor's.
// Until it has loaded, and wherever it cannot load, the native node graph carries the sound; its repeats arrive one
// 128-frame render quantum late per pass in some browsers. The hand-over crossfades the INPUT of the two engines:
// each part of the signal enters exactly one of them, so nothing doubles and echoes already sounding ring out. MIT.
import { TYPES } from './effects-layout.js';
import { checkEffectParam, createEffectNodes, rampParam } from './effects-nodes.js';
import { checkDriftDelayParams, createDriftDelayState, driftDelayBlock } from './drift-delay.js';

/** Processor name registered in the worklet scope. */
export const DRIFT_PROCESSOR = 'dwb-drift-delay';
/** The hand-over: starts this far ahead (both fades reach the audio thread first) and lasts this long (seconds). */
const SWAP_LEAD = 0.02;
const SWAP_FADE = 0.008;
/** Old echoes ring out to -60 dB, but at most this long; what is left fades and is disconnected after CLOSE_MS. */
const RING_OUT_SECONDS = 20;
const CLOSE_MS = 60;

/**
 * Source text of the worklet module: the shared kernel plus a thin processor around it.
 * @returns {string}
 */
export function driftWorkletSource() {
  const descriptors = Object.entries(TYPES.delay.parameters)
    .map(([name, def]) => ({ name, defaultValue: def.initial, minValue: def.min, maxValue: def.max, automationRate: 'k-rate' }));
  return `${createDriftDelayState.toString()}
${driftDelayBlock.toString()}
const none = [];
class DwbDriftDelay extends AudioWorkletProcessor {
  static get parameterDescriptors() { return ${JSON.stringify(descriptors)}; }
  constructor() {
    super();
    this.state = createDriftDelayState(sampleRate, 2);
    this.dead = false;
    this.port.onmessage = event => { if (event.data === 'stop') this.dead = true; };
  }
  process(inputs, outputs, p) {
    if (this.dead) return false;
    const out = outputs[0];
    if (out && out.length === 2) driftDelayBlock(this.state, inputs[0] || none, out, 0, out[0].length, p.time[0], p.feedback[0], p.width[0], p.mix[0]);
    return true;
  }
}
registerProcessor('${DRIFT_PROCESSOR}', DwbDriftDelay);
`;
}

const loaded = new WeakMap();

/** Load the worklet module into a context (once per context). Resolves false when that is not possible. */
function loadWorklet(context) {
  const worklet = context?.audioWorklet;
  if (typeof worklet?.addModule !== 'function' || typeof Blob !== 'function' || typeof URL?.createObjectURL !== 'function') return Promise.resolve(false);
  if (!loaded.has(context)) {
    let url = null;
    loaded.set(context, Promise.resolve()
      .then(() => { url = URL.createObjectURL(new Blob([driftWorkletSource()], { type: 'text/javascript' })); return worklet.addModule(url); })
      .then(() => true, () => false)
      .then(ok => { if (url) URL.revokeObjectURL(url); return ok; }));
  }
  return loaded.get(context);
}

function createWorkletUnit(context, params, onFailure) {
  if (typeof AudioWorkletNode !== 'function') return null;
  let node;
  try {
    node = new AudioWorkletNode(context, DRIFT_PROCESSOR, {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
      channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers', parameterData: { ...params },
    });
  } catch { return null; }
  node.onprocessorerror = onFailure;
  return {
    input: node,
    output: node,
    // The kernel glides to a new value from wherever it is, so the parameter itself may jump.
    setParam(id, value) { node.parameters.get(id).value = value; },
    dispose() {
      node.onprocessorerror = null;
      node.disconnect();
      try { node.port.postMessage('stop'); } catch { /* The context is gone. */ }
    },
  };
}

function unlink(from, to) {
  try { from.disconnect(to); } catch { /* Already disconnected. */ }
}

const pageTimers = { setTimeout: (run, ms) => globalThis.setTimeout(run, ms), clearTimeout: handle => globalThis.clearTimeout(handle) };

/**
 * A stereo Drift delay for a live context; a drop-in for createEffectNodes(context, 'delay', params, {live: true}).
 * @param {BaseAudioContext} context
 * @param {{time:number, feedback:number, width:number, mix:number}} params
 * @param {{timers?: {setTimeout:Function, clearTimeout:Function}}} [options]
 * @returns {{input:AudioNode, output:AudioNode, readonly engine:'worklet'|'native', whenReady:()=>Promise<void>,
 *   setParam:(id:string, value:number)=>boolean, dispose:()=>void}} whenReady settles once `engine` is decided
 */
export function createLiveDriftDelay(context, params, { timers = pageTimers } = {}) {
  const values = checkDriftDelayParams(params);
  const input = context.createGain();
  const output = context.createGain();
  let disposed = false;
  let native = null;
  let worklet = null;
  let ringing = null; // the replaced native path while its echoes decay: { path, timer, fading }

  const openPath = (unit, level) => {
    const feed = context.createGain();
    feed.gain.value = level;
    input.connect(feed);
    feed.connect(unit.input);
    unit.output.connect(output);
    return { unit, feed };
  };
  const closePath = path => {
    unlink(input, path.feed);
    path.feed.disconnect();
    path.unit.dispose();
  };
  const openNative = () => { native = openPath(createEffectNodes(context, 'delay', values, { channels: 2, live: true }), 1); };
  const stopRinging = () => {
    if (!ringing) return;
    timers.clearTimeout(ringing.timer);
    closePath(ringing.path);
    ringing = null;
  };
  const ringOut = path => {
    const passes = values.feedback > 0 ? 1 + Math.log(0.001) / Math.log(values.feedback) : 1;
    const seconds = Math.min(RING_OUT_SECONDS, passes * values.time / 1000) + SWAP_LEAD + SWAP_FADE;
    const entry = ringing = { path, fading: false, timer: timers.setTimeout(() => {
      entry.fading = true;
      path.unit.setParam('mix', 0); // its input is silent, so only the echoes are left to fade
      entry.timer = timers.setTimeout(stopRinging, CLOSE_MS);
    }, seconds * 1000) };
  };
  const useNative = () => {
    if (disposed || !worklet) return;
    closePath(worklet);
    worklet = null;
    openNative();
  };
  const useWorklet = () => {
    if (disposed || context.state === 'closed') return;
    const unit = createWorkletUnit(context, values, useNative);
    if (!unit) return;
    worklet = openPath(unit, 0);
    const before = native;
    native = null;
    const now = context.currentTime;
    if (now > 0) {
      rampParam(worklet.feed.gain, 1, now + SWAP_LEAD, SWAP_FADE);
      rampParam(before.feed.gain, 0, now + SWAP_LEAD, SWAP_FADE);
      ringOut(before);
    } else {
      // Nothing has been rendered yet: start on the worklet.
      rampParam(worklet.feed.gain, 1, now, 0);
      closePath(before);
    }
  };

  openNative();
  const ready = loadWorklet(context).then(ok => { if (ok) useWorklet(); });
  return {
    input,
    output,
    get engine() { return worklet ? 'worklet' : 'native'; },
    whenReady: () => ready,
    setParam(id, value) {
      if (disposed || checkEffectParam('delay', id, value) === null) return false;
      values[id] = value;
      native?.unit.setParam(id, value);
      worklet?.unit.setParam(id, value);
      if (ringing && !ringing.fading) ringing.path.unit.setParam(id, value);
      return true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopRinging();
      for (const path of [native, worklet]) if (path) closePath(path);
      native = worklet = null;
      input.disconnect();
      output.disconnect();
    },
  };
}
