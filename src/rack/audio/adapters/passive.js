// Passive adapter: units whose audio is owned elsewhere (export, audio editor,
// bridge, power...). Every audio in-jack sums into `tap` with a real meter;
// every audio out-jack is silent until a page feeds `source` (level + bypass
// apply). Ports come from the device descriptor; without one: `in` and `out`.
// Patchbay-style units (see patchbay.js) use the same descriptor-driven idea. MIT.
import { createGate, descriptorPorts, levelToGain, paramTable, slew } from './common.js';
import { createMeter, createPortNode, dict, safeDisconnect } from '../util.js';

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export function createPassiveAdapter(context, device, services = {}) {
  const descriptor = services.descriptor ?? null;
  const inPorts = descriptor ? descriptorPorts(descriptor, 'in') : [{ id: 'in', channels: 2 }];
  const outPorts = descriptor ? descriptorPorts(descriptor, 'out') : [{ id: 'out', channels: 2 }];
  const tap = context.createGain();
  const source = context.createGain();
  const level = context.createGain();
  const bypass = createGate(context, true);
  level.gain.value = levelToGain(typeof device?.params?.level === 'number' ? device.params.level : 0.7);
  source.connect(level);
  level.connect(bypass.node);
  const inputs = dict();
  const outputs = dict();
  const jacks = [];
  for (const port of inPorts) {
    const jack = createPortNode(context, port.channels === 1 ? 1 : 2);
    jack.connect(tap);
    inputs[port.id] = jack;
    jacks.push(jack);
  }
  for (const port of outPorts) {
    const jack = createPortNode(context, port.channels === 1 ? 1 : 2);
    bypass.node.connect(jack);
    outputs[port.id] = jack;
    jacks.push(jack);
  }
  const metering = inPorts.length ? createMeter(context, tap) : null;
  return {
    inputs,
    outputs,
    params: paramTable({ level: v => slew(context, level.gain, levelToGain(Number(v))) }),
    meter: metering?.analyser ?? undefined,
    portOrder: { in: inPorts.map(p => p.id), out: outPorts.map(p => p.id) },
    /** Sum of every input jack: connect recorders/exporters here. */
    tap,
    /** Feed audio into the out jacks from here. */
    source,
    setBypassed(bypassed) { bypass.set(bypassed !== true); },
    dispose() {
      for (const node of [tap, source, level, bypass.node, ...jacks]) safeDisconnect(node);
      if (metering) safeDisconnect(tap, metering.analyser);
    },
  };
}
