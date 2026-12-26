// Input adapter: a microphone/line source device. Its `out` jack carries live
// microphone audio only after arm() succeeds (user gesture); before that, after
// denial, or when released it is silent, never a simulated signal. MIT.
import { createGate, levelToGain, paramTable, slew } from './common.js';
import { createMeter, createPortNode, dict, safeDisconnect } from '../util.js';
import { createMicCapture } from './mic.js';

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export function createInputAdapter(context, device, services = {}) {
  const trim = context.createGain();
  const bypass = createGate(context, true);
  const out = createPortNode(context, 2);
  trim.gain.value = levelToGain(typeof device?.params?.['input-gain'] === 'number' ? device.params['input-gain'] : 0.7);
  trim.connect(bypass.node);
  bypass.node.connect(out);
  const metering = createMeter(context, out);
  const mic = createMicCapture(context, {
    mediaDevices: services.mediaDevices,
    destinationNode: trim,
    onStatus: (status, detail) => services.onStatus?.({ device: device?.id, kind: 'input', status, detail }),
  });
  const setLevel = v => slew(context, trim.gain, levelToGain(Number(v)));
  return {
    inputs: dict(),
    outputs: Object.assign(dict(), { out }),
    params: paramTable({ 'input-gain': setLevel, level: setLevel }),
    meter: metering.analyser,
    portOrder: { in: [], out: ['out'] },
    get status() { return mic.status; },
    arm: () => mic.arm(),
    release: () => mic.release(),
    setBypassed(bypassed) { bypass.set(bypassed !== true); },
    dispose() {
      mic.dispose();
      for (const node of [trim, bypass.node, out]) safeDisconnect(node);
      safeDisconnect(out, metering.analyser);
    },
  };
}
