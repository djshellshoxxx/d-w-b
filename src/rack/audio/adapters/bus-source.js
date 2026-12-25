// Adapter factory for sources that the AudioEngine renders itself (synth keys,
// drums, metronome click, media-mix playback). The engine, in routed mode, drops
// those voices on a per-source bus; this adapter turns the bus into a rack
// output: bus -> MIDI gate -> bypass gate -> level -> jack. No cable, no MIDI
// cable (for note sources) or bypass = silence. MIT.
import { createGate, levelToGain, paramTable, slew } from './common.js';
import { createMeter, createPortNode, dict, safeDisconnect } from '../util.js';

/**
 * @param {string} busName engine bus ('keys'|'drums'|'click'|'media')
 * @param {{gated?: boolean, outPort?: string, extraParams?: (services:object)=>Record<string,Function>}} [options]
 *   gated: output needs an incoming MIDI cable (when the descriptor declares a MIDI in port)
 */
export function createBusSourceAdapter(busName, { gated = false, outPort = 'out', extraParams = null } = {}) {
  return function create(context, device, services = {}) {
    // The bus keeps its own channel count (built-in voices are mono): the mixer's panner then uses the same pan law
    // as the unrouted engine and the WAV export. A stereo jack here would play centred tracks 3 dB louder, panned 6 dB.
    const out = createPortNode(context, 1);
    const level = context.createGain();
    const bypass = createGate(context, true);
    let wantsGate = gated && services.midiGated !== false;
    const midiGate = createGate(context, !wantsGate);
    level.gain.value = 1;
    midiGate.node.connect(bypass.node);
    bypass.node.connect(level);
    level.connect(out);
    const metering = createMeter(context, out);
    let bus = null;
    let routing = null;
    let bypassed = false;
    let sources = 0;

    const bind = next => {
      if (bus) safeDisconnect(bus, midiGate.node);
      routing = next ?? null;
      bus = routing?.sources?.get(busName) ?? null;
      if (bus) bus.connect(midiGate.node);
    };
    bind(services.routing);

    const params = paramTable({
      level: v => slew(context, level.gain, levelToGain(Number(v))),
      ...(extraParams ? extraParams(services) : {}),
    });
    const refreshGate = () => midiGate.set(!wantsGate || sources > 0);

    return {
      inputs: dict(),
      outputs: Object.assign(dict(), { [outPort]: out }),
      params,
      meter: metering.analyser,
      portOrder: { in: [], out: [outPort] },
      bind,
      setBypassed(value) { bypassed = value === true; bypass.set(!bypassed); },
      /** Number of live MIDI cables (from non-bypassed sources) into this device. */
      setMidiSources(ids, isGated = wantsGate) {
        wantsGate = gated && isGated !== false;
        sources = Array.isArray(ids) ? ids.length : 0;
        refreshGate();
      },
      get bypassed() { return bypassed; },
      get connectedToEngine() { return Boolean(bus); },
      dispose() {
        if (bus) safeDisconnect(bus, midiGate.node);
        for (const node of [midiGate.node, bypass.node, level, out]) safeDisconnect(node);
        safeDisconnect(out, metering.analyser);
        bus = null;
        routing = null;
      },
    };
  };
}
