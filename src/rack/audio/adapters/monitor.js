// Monitor adapter: the rack's monitor controller. `in` (multi) -> level -> the
// system output (services.destination, the runtime's mains gate) and also
// published as the `speakers` out jack; a separate `headphone` out jack carries
// the phones level (front jack). The browser has one output device, so the
// phones tap is audible on its own only when the page supplies services.phonesSink
// (e.g. a MediaStreamDestination feeding an element routed with setSinkId);
// otherwise it is a metered, patchable tap. Mute/dim and bypass ramp over 8 ms. MIT.
import { asSwitch, createGate, levelToGain, paramTable, slew } from './common.js';
import { createMeter, createPortNode, dict, safeDisconnect } from '../util.js';

const DIM_GAIN = 0.1; // -20 dB

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export function createMonitorAdapter(context, device, services = {}) {
  const input = createPortNode(context, 2);
  const level = context.createGain();
  const mute = createGate(context, true);
  const dim = context.createGain();
  const bypass = createGate(context, true);
  const speakers = createPortNode(context, 2);
  const hp = context.createGain();
  const hpBypass = createGate(context, true);
  const phones = createPortNode(context, 2);
  level.gain.value = levelToGain(typeof device?.params?.level === 'number' ? device.params.level : 0.8);
  hp.gain.value = levelToGain(typeof device?.params?.['hp-level'] === 'number' ? device.params['hp-level'] : 0.6);
  input.connect(level);
  level.connect(dim);
  dim.connect(mute.node);
  mute.node.connect(bypass.node);
  bypass.node.connect(speakers);
  const destination = services.destination ?? context.destination;
  speakers.connect(destination);
  input.connect(hp);
  hp.connect(hpBypass.node);
  hpBypass.node.connect(phones);
  let sink = null;
  const attachSink = node => {
    if (sink) safeDisconnect(phones, sink);
    sink = node ?? null;
    if (sink) phones.connect(sink);
  };
  attachSink(services.phonesSink);
  const main = createMeter(context, speakers);
  const phonesMeter = createMeter(context, phones);
  const state = { muted: false, dimmed: false };
  return {
    inputs: Object.assign(dict(), { in: input }),
    outputs: Object.assign(dict(), { speakers, headphone: phones }),
    params: paramTable({
      level: v => slew(context, level.gain, levelToGain(Number(v))),
      'hp-level': v => slew(context, hp.gain, levelToGain(Number(v))),
      mute: v => { state.muted = asSwitch(v); mute.set(!state.muted); },
      dim: v => { state.dimmed = asSwitch(v); slew(context, dim.gain, state.dimmed ? DIM_GAIN : 1); },
    }),
    meter: main.analyser,
    meters: new Map([['headphone', phonesMeter.analyser]]),
    portOrder: { in: ['in'], out: ['speakers', 'headphone'] },
    /** Route the phones tap to a dedicated sink node (null detaches). */
    attachPhonesSink: attachSink,
    setBypassed(bypassed) { const open = bypassed !== true; bypass.set(open); hpBypass.set(open); },
    dispose() {
      attachSink(null);
      safeDisconnect(speakers, destination);
      for (const node of [input, level, dim, mute.node, bypass.node, speakers, hp, hpBypass.node, phones]) safeDisconnect(node);
      safeDisconnect(speakers, main.analyser);
      safeDisconnect(phones, phonesMeter.analyser);
    },
  };
}
