// Live adapter for the built-in effects (Contour EQ, Press compressor, Drift
// delay). Builds nodes with the SAME createEffectNodes() the offline render
// uses, so parameters mean exactly the same thing live and in export. Bypass is
// a true pass-through (dry path) with an 8 ms crossfade. MIT.
import { createEffectNodes, defaultEffectParams, effectParamDefs } from '../../../core/effects-nodes.js';
import { createGate, paramTable } from './common.js';
import { createMeter, createPortNode, dict, safeDisconnect } from '../util.js';

/**
 * @param {'eq'|'compressor'|'delay'} kind
 * @returns {(context: BaseAudioContext, device: object, services?: object) => object}
 */
export function createEffectAdapter(kind) {
  return function create(context, device, services = {}) {
    const initial = defaultEffectParams(kind);
    for (const id of Object.keys(initial)) {
      const v = device?.params?.[id];
      const def = effectParamDefs(kind)[id];
      if (typeof v === 'number' && Number.isFinite(v) && v >= def.min && v <= def.max) initial[id] = v;
    }
    const input = createPortNode(context, 2);
    const output = createPortNode(context, 2);
    const fx = createEffectNodes(context, kind, initial, { channels: 2, live: true });
    const wet = createGate(context, true);
    const dry = createGate(context, false);
    input.connect(fx.input);
    fx.output.connect(wet.node);
    wet.node.connect(output);
    input.connect(dry.node);
    dry.node.connect(output);
    const metering = createMeter(context, output);
    // The browser compressor has no key input; the jack exists so cables resolve
    // and its signal is metered, but it does not shape the gain computer.
    const sidechain = kind === 'compressor' ? createPortNode(context, 2) : null;
    const sidechainMeter = sidechain ? createMeter(context, sidechain) : null;
    const setters = {};
    for (const id of Object.keys(initial)) setters[id] = v => fx.setParam(id, Number(v));
    return {
      inputs: Object.assign(dict(), { in: input }, sidechain ? { sidechain } : {}),
      outputs: Object.assign(dict(), { out: output }),
      params: paramTable(setters),
      meter: metering.analyser,
      meters: sidechainMeter ? new Map([['sidechain', sidechainMeter.analyser]]) : new Map(),
      portOrder: { in: ['in', ...(sidechain ? ['sidechain'] : [])], out: ['out'] },
      setBypassed(bypassed) { wet.set(!bypassed); dry.set(bypassed === true); },
      dispose() {
        fx.dispose();
        for (const node of [input, output, wet.node, dry.node, sidechain]) safeDisconnect(node);
        safeDisconnect(output, metering.analyser);
        if (sidechain && sidechainMeter) safeDisconnect(sidechain, sidechainMeter.analyser);
      },
    };
  };
}
