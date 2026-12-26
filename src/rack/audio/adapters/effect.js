// Live adapter for the built-in effects (Contour EQ, Press compressor, Drift
// delay). Builds nodes with the SAME createEffectNodes() the offline render
// uses, so parameters mean exactly the same thing live and in export. Bypass is
// a true pass-through (dry path) with an 8 ms crossfade.
//
// Drift delay: runs the offline render's delay kernel in an AudioWorklet, with the native graph as the fallback
// (core/drift-delay-live.js). `readTelemetry().engine` tells which one is fed: 'worklet' or 'native'.
//
// Press compressor extras:
//   * `readTelemetry()` reports the real gain reduction (DynamicsCompressorNode.reduction, dB) and the sidechain state;
//   * the SIDECHAIN jack keys the compressor once a cable reaches it (the runtime tells the adapter through
//     `setPatched`): the input then runs through the keyed processor (keyed-compressor.js) instead of the native node,
//     crossfaded over 8 ms. Unpatched, the unit behaves exactly as before. MIT.
import { createEffectNodes, defaultEffectParams, effectParamDefs } from '../../../core/effects-nodes.js';
import { createLiveDriftDelay } from '../../../core/drift-delay-live.js';
import { createGate, paramTable } from './common.js';
import { createMeter, createPortNode, dict, safeDisconnect } from '../util.js';
import { createKeyedProcessor } from '../keyed-compressor.js';

/**
 * Gain reduction in dB (positive, 0 = none) the browser's compressor node reports, or NaN when it reports nothing.
 * `reduction` is a number in current browsers and was an AudioParam in older ones.
 * @param {{reduction?: number|{value:number}}} node
 * @returns {number}
 */
export function nativeReductionDb(node) {
  const r = node?.reduction;
  const value = typeof r === 'number' ? r : typeof r?.value === 'number' ? r.value : Number.NaN;
  return Number.isFinite(value) ? Math.max(0, -value) : Number.NaN;
}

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
    const fx = kind === 'delay' ? createLiveDriftDelay(context, initial, { timers: services.timers })
      : createEffectNodes(context, kind, initial, { channels: 2, live: true });
    const wet = createGate(context, true);
    const dry = createGate(context, false);
    input.connect(fx.input);
    fx.output.connect(wet.node);
    wet.node.connect(output);
    input.connect(dry.node);
    dry.node.connect(output);
    const metering = createMeter(context, output);
    const sidechain = kind === 'compressor' ? createPortNode(context, 2) : null;
    const sidechainMeter = sidechain ? createMeter(context, sidechain) : null;
    const keyedWet = sidechain ? createGate(context, false) : null;
    if (keyedWet) keyedWet.node.connect(output);
    const values = { ...initial };
    let bypassed = false;
    let patched = false;
    let key = null;
    let linked = false;
    let loading = null;
    let keyState = 'open';
    let disposed = false;
    const route = () => {
      const keyed = Boolean(keyedWet) && linked && !bypassed;
      wet.set(!bypassed && !keyed);
      dry.set(bypassed);
      keyedWet?.set(keyed);
    };
    /** Bring the keyed path in line with "is a cable on the sidechain jack": build it on first need, link or unlink it. */
    const syncKey = () => {
      if (!sidechain || disposed) return;
      if (!patched) {
        if (linked) { key.disconnect(); linked = false; }
        keyState = 'open';
        route();
        return;
      }
      if (key) {
        if (!linked) { key.connect(input, sidechain, keyedWet.node); linked = true; }
        keyState = 'keyed';
        route();
        return;
      }
      if (keyState === 'unavailable' || loading) return;
      keyState = 'pending';
      loading = createKeyedProcessor(context, values).then(processor => {
        loading = null;
        if (disposed) { processor?.dispose(); return; }
        if (!processor) { keyState = 'unavailable'; return; }
        key = processor;
        syncKey();
      }, () => { loading = null; keyState = 'unavailable'; });
    };
    const setters = {};
    for (const id of Object.keys(initial)) {
      setters[id] = v => {
        const n = Number(v);
        if (!fx.setParam(id, n)) return;
        values[id] = n;
        key?.setParam(id, n);
      };
    }
    return {
      inputs: Object.assign(dict(), { in: input }, sidechain ? { sidechain } : {}),
      outputs: Object.assign(dict(), { out: output }),
      params: paramTable(setters),
      meter: metering.analyser,
      meters: sidechainMeter ? new Map([['sidechain', sidechainMeter.analyser]]) : new Map(),
      portOrder: { in: ['in', ...(sidechain ? ['sidechain'] : [])], out: ['out'] },
      setBypassed(value) { bypassed = value === true; route(); },
      /** The runtime reports which jacks have a cable; the compressor is keyed while its sidechain jack is patched. */
      setPatched(ports) {
        if (!sidechain) return;
        patched = Array.isArray(ports?.in) && ports.in.includes('sidechain');
        syncKey();
      },
      /** Resolves once the keyed processor of a patched sidechain is ready (or has failed). */
      whenKeyReady() { return loading ?? Promise.resolve(); },
      /** Resolves once it is decided whether the delay runs in the worklet or stays on the native graph. */
      whenEngineReady() { return fx.whenReady?.() ?? Promise.resolve(); },
      /**
       * Real values only. Compressor: `gainReduction` (dB, >= 0) and `sidechain` ('open'|'pending'|'keyed'|'unavailable').
       * Delay: `engine` ('worklet'|'native').
       */
      readTelemetry() {
        if (kind === 'delay') return { engine: fx.engine };
        if (kind !== 'compressor') return {};
        const out = { sidechain: keyState };
        const gr = bypassed ? 0 : linked && key ? key.gainReduction() : nativeReductionDb(fx.nodes[0]);
        if (Number.isFinite(gr)) out.gainReduction = gr;
        return out;
      },
      dispose() {
        disposed = true;
        key?.dispose();
        fx.dispose();
        for (const node of [input, output, wet.node, dry.node, sidechain, keyedWet?.node]) safeDisconnect(node);
        safeDisconnect(output, metering.analyser);
        if (sidechain && sidechainMeter) safeDisconnect(sidechain, sidechainMeter.analyser);
      },
    };
  };
}
