// Keyed compressor: the Press unit's SIDECHAIN jack really keys the gain reduction. The browser's
// DynamicsCompressorNode has no key input, so when a cable reaches the jack the adapter routes the unit's input through
// this processor instead: peak detector on the KEY signal -> hard-knee gain computer -> attack/release smoothing of the
// reduction in dB (the decoupled "peak detector, log domain" design of Giannoulis, Massberg and Reiss, JAES 2012) ->
// gain applied to the MAIN signal. No lookahead, no make-up gain.
// One function (`keyedCompressorBlock`) is the whole DSP. It is serialised into an AudioWorklet module loaded from a
// Blob URL (no extra file, no bundler); when worklets are unavailable the SAME function runs inside a ScriptProcessorNode
// (main-thread fallback, also works on an OfflineAudioContext). Tests compare it with an independent reference. MIT.

/** Processor name registered in the worklet scope. */
export const KEYED_PROCESSOR = 'dwb-keyed-compressor';
/** The block size of the ScriptProcessorNode fallback (frames). */
export const FALLBACK_BLOCK = 512;

/**
 * Process one block. Self-contained on purpose (it is stringified into the worklet scope: no outer references).
 * @param {{gr:number}} state reduction in dB currently applied (>= 0); updated in place
 * @param {Float32Array[]} main channels of the signal to compress (empty: nothing is connected)
 * @param {Float32Array[]|null|undefined} key channels of the sidechain signal; empty or missing: the main signal keys itself
 * @param {Float32Array[]} out channels written (as many as the caller wants; a missing main channel repeats the last one)
 * @param {number} frames samples per channel
 * @param {number} rate sample rate (Hz)
 * @param {number} threshold dB, the level above which the key is reduced
 * @param {number} ratio input dB per output dB above the threshold (>= 1)
 * @param {number} attack ms, how fast the reduction grows
 * @param {number} release ms, how fast it recovers
 */
export function keyedCompressorBlock(state, main, key, out, frames, rate, threshold, ratio, attack, release) {
  const aA = Math.exp(-1 / (Math.max(attack, 0.01) * 0.001 * rate));
  const aR = Math.exp(-1 / (Math.max(release, 0.01) * 0.001 * rate));
  const slope = 1 - 1 / Math.max(1, ratio);
  const detect = key && key.length ? key : main;
  const mains = main.length;
  let gr = state.gr;
  for (let i = 0; i < frames; i++) {
    let x = 0;
    for (let c = 0; c < detect.length; c++) {
      const v = Math.abs(detect[c][i]);
      if (v > x && v < 1e6) x = v;
    }
    const level = x > 1e-6 ? 20 * Math.log10(x) : -120;
    const target = level > threshold ? (level - threshold) * slope : 0;
    const coef = target > gr ? aA : aR;
    gr = coef * gr + (1 - coef) * target;
    if (gr < 1e-9) gr = 0;
    const gain = Math.exp(-gr * 0.11512925464970229);
    for (let c = 0; c < out.length; c++) {
      const v = mains ? main[Math.min(c, mains - 1)][i] : 0;
      out[c][i] = Number.isFinite(v) ? v * gain : 0;
    }
  }
  state.gr = gr;
}

/**
 * Source text of the worklet module (the shared block plus a thin processor around it).
 * @returns {string}
 */
export function keyedWorkletSource() {
  return `${keyedCompressorBlock.toString()}
class DwbKeyedCompressor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    const k = (name, defaultValue, minValue, maxValue) => ({ name, defaultValue, minValue, maxValue, automationRate: 'k-rate' });
    return [k('threshold', -18, -96, 0), k('ratio', 4, 1, 20), k('attack', 10, 0.01, 1000), k('release', 120, 0.01, 5000)];
  }
  constructor() {
    super();
    this.state = { gr: 0 };
    this.blocks = 0;
    this.dead = false;
    this.port.onmessage = event => { if (event.data === 'stop') this.dead = true; };
  }
  process(inputs, outputs, p) {
    if (this.dead) return false;
    const out = outputs[0];
    if (!out || !out.length) return true;
    keyedCompressorBlock(this.state, inputs[0] || [], inputs[1] || [], out, out[0].length, sampleRate, p.threshold[0], p.ratio[0], p.attack[0], p.release[0]);
    if ((this.blocks++ & 15) === 0) this.port.postMessage(this.state.gr);
    return true;
  }
}
registerProcessor('${KEYED_PROCESSOR}', DwbKeyedCompressor);
`;
}

const loaded = new WeakMap();

/**
 * Load the worklet module into a context (once per context). Resolves false when the browser has no AudioWorklet or the
 * module fails to load.
 * @param {BaseAudioContext} context
 * @returns {Promise<boolean>}
 */
export function loadKeyedWorklet(context) {
  const worklet = context?.audioWorklet;
  if (typeof worklet?.addModule !== 'function' || typeof Blob !== 'function' || typeof URL?.createObjectURL !== 'function') return Promise.resolve(false);
  if (!loaded.has(context)) {
    let url = null;
    const result = Promise.resolve()
      .then(() => { url = URL.createObjectURL(new Blob([keyedWorkletSource()], { type: 'text/javascript' })); return worklet.addModule(url); })
      .then(() => true, () => false)
      .then(ok => { if (url) URL.revokeObjectURL(url); return ok; });
    loaded.set(context, result);
  }
  return loaded.get(context);
}

const noop = () => {};

/**
 * Build a keyed compressor processor for a context: an AudioWorkletNode when the module loads, else a ScriptProcessorNode
 * running the same DSP. Resolves null when the context supports neither.
 * @param {BaseAudioContext} context
 * @param {{threshold:number, ratio:number, attack:number, release:number}} params initial values
 * @returns {Promise<null|{kind:'worklet'|'script', connect:(main:AudioNode, key:AudioNode, destination:AudioNode)=>void,
 *   disconnect:()=>void, setParam:(id:string, value:number)=>void, gainReduction:()=>number, dispose:()=>void}>}
 */
export async function createKeyedProcessor(context, params) {
  const values = { threshold: -18, ratio: 4, attack: 10, release: 120, ...params };
  const state = { gr: 0 };
  if (await loadKeyedWorklet(context)) {
    try {
      const node = new AudioWorkletNode(context, KEYED_PROCESSOR, {
        numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit', parameterData: values
      });
      node.port.onmessage = event => { if (typeof event.data === 'number') state.gr = event.data; };
      let linked = [];
      return {
        kind: 'worklet',
        connect(main, key, destination) {
          this.disconnect();
          main.connect(node, 0, 0);
          key.connect(node, 0, 1);
          node.connect(destination);
          linked = [main, key];
        },
        disconnect() { for (const source of linked) { try { source.disconnect(node); } catch { /* not linked */ } } linked = []; try { node.disconnect(); } catch { /* not linked */ } },
        setParam(id, value) { const p = node.parameters.get(id); if (p) p.value = value; },
        gainReduction: () => state.gr,
        dispose() { this.disconnect(); try { node.port.postMessage('stop'); node.port.onmessage = null; } catch { /* closed */ } }
      };
    } catch { /* fall through to the main-thread processor */ }
  }
  if (typeof context?.createScriptProcessor !== 'function') return null;
  const node = context.createScriptProcessor(FALLBACK_BLOCK, 4, 2);
  node.onaudioprocess = event => {
    const input = event.inputBuffer, output = event.outputBuffer;
    const channel = (buffer, i) => (i < buffer.numberOfChannels ? buffer.getChannelData(i) : null);
    keyedCompressorBlock(state, [channel(input, 0), channel(input, 1)].filter(Boolean), [channel(input, 2), channel(input, 3)].filter(Boolean),
      [channel(output, 0), channel(output, 1)].filter(Boolean), input.length, context.sampleRate, values.threshold, values.ratio, values.attack, values.release);
  };
  let nodes = [];
  return {
    kind: 'script',
    connect(main, key, destination) {
      this.disconnect();
      // The processor has one input: main L/R and key L/R become four channels of it.
      const merge = context.createChannelMerger(4);
      const splitMain = context.createChannelSplitter(2), splitKey = context.createChannelSplitter(2);
      main.connect(splitMain); key.connect(splitKey);
      splitMain.connect(merge, 0, 0); splitMain.connect(merge, 1, 1);
      splitKey.connect(merge, 0, 2); splitKey.connect(merge, 1, 3);
      merge.connect(node);
      node.connect(destination);
      nodes = [[main, splitMain], [key, splitKey], [splitMain], [splitKey], [merge], [node]];
    },
    disconnect() { for (const [from, to] of nodes) { try { if (to) from.disconnect(to); else from.disconnect(); } catch { /* not linked */ } } nodes = []; },
    setParam(id, value) { if (Object.hasOwn(values, id) && Number.isFinite(value)) values[id] = value; },
    gainReduction: () => state.gr,
    dispose() { this.disconnect(); node.onaudioprocess = noop; }
  };
}
