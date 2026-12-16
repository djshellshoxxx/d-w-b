// Recorder adapter: the rack recorder's audio side. `in` (line) and `mic` jacks
// sum into `tap` (a node the page connects the recording worklet to) and a real
// meter; `out` is the playback jack, silent until a page feeds `playback`.
// The front mic jack can be armed with the live microphone (user gesture). MIT.
import { createGate, levelToGain, paramTable, slew } from './common.js';
import { createMeter, createPortNode, dict, safeDisconnect } from '../util.js';
import { createMicCapture } from './mic.js';

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export function createRecorderAdapter(context, device, services = {}) {
  const line = createPortNode(context, 2);
  const micJack = createPortNode(context, 1);
  const trim = context.createGain();
  const tap = context.createGain();
  const playback = context.createGain();
  const bypass = createGate(context, true);
  const out = createPortNode(context, 2);
  trim.gain.value = levelToGain(typeof device?.params?.['input-gain'] === 'number' ? device.params['input-gain'] : 0.5);
  line.connect(tap);
  micJack.connect(trim);
  trim.connect(tap);
  playback.connect(bypass.node);
  bypass.node.connect(out);
  const metering = createMeter(context, tap);
  const mic = createMicCapture(context, {
    mediaDevices: services.mediaDevices,
    destinationNode: micJack,
    onStatus: (status, detail) => services.onStatus?.({ device: device?.id, kind: 'recorder', status, detail }),
  });
  return {
    inputs: Object.assign(dict(), { in: line, mic: micJack }),
    outputs: Object.assign(dict(), { out }),
    params: paramTable({ 'input-gain': v => slew(context, trim.gain, levelToGain(Number(v))) }),
    meter: metering.analyser,
    portOrder: { in: ['in', 'mic'], out: ['out'] },
    /** Sum of line + mic: connect the recording worklet here. */
    tap,
    /** Feed recorded-take playback into the rack from here. */
    playback,
    get status() { return mic.status; },
    arm: () => mic.arm(),
    release: () => mic.release(),
    setBypassed(bypassed) { bypass.set(bypassed !== true); },
    dispose() {
      mic.dispose();
      for (const node of [line, micJack, trim, tap, playback, bypass.node, out]) safeDisconnect(node);
      safeDisconnect(tap, metering.analyser);
    },
  };
}
