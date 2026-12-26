// Shared building blocks for rack audio adapters: level taper, a validated
// parameter table, and the audio-clock helpers every adapter uses. MIT.
//
// Adapter contract (RACK_ARCHITECTURE.md section 4):
//   create(context, device, services) -> {
//     inputs:  { portId: AudioNode },   outputs: { portId: AudioNode },
//     params:  { paramId: (value) => void },
//     meter?:  AnalyserNode,            dispose(),
//     // optional, used by the runtime when present:
//     setBypassed(bool), setMidiSources(ids, gated), midi(msg), bind(routing),
//     midiAhead: true when midi(msg) may come before msg.t, because the unit can
//       take waiting notes back on CC 120/123 (otherwise it is called at msg.t),
//     onProject(project), meters: Map<string, AnalyserNode>
//   }
// `services` is built by RackRuntime: { engine, routing, destination, descriptor,
// timers, mediaDevices, loadPlugin, setTrack, setMaster, setInstrument, onStatus,
// getProject, phonesSink }. Adapters use only what they need and tolerate absence.
import { RAMP_SECONDS, clamp, dict, finiteOr, ramp } from '../util.js';

/** Fader value that maps to unity gain (console style: headroom above it). */
export const UNITY_LEVEL = 0.7;
const TOP_GAIN = 2; // +6 dB at level 1

/**
 * Fader taper: 0 -> silence, 0.7 -> unity (0 dB), 1.0 -> +6 dB. Out-of-range or
 * non-finite input is clamped.
 * @param {number} level
 */
export function levelToGain(level) {
  const v = clamp(finiteOr(level, 0), 0, 1);
  return v <= UNITY_LEVEL ? v / UNITY_LEVEL : 1 + ((v - UNITY_LEVEL) / (1 - UNITY_LEVEL)) * (TOP_GAIN - 1);
}

/** Decibels to linear gain. */
export function dbToGain(db) {
  return 10 ** (clamp(finiteOr(db, 0), -96, 24) / 20);
}

/** Coerce a rack param value (number|boolean) to a boolean switch. */
export function asSwitch(value) {
  return value === true || (typeof value === 'number' && value >= 0.5);
}

/**
 * Parameter table with a null prototype. Setters are called only with finite
 * numbers or booleans; anything else is ignored at this boundary.
 * @param {Record<string, (value:number|boolean)=>void>} setters
 */
export function paramTable(setters) {
  const table = dict();
  for (const [id, setter] of Object.entries(setters)) {
    table[id] = value => {
      if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) setter(value);
    };
  }
  return table;
}

/** Ramp an AudioParam on the context clock with the standard 8 ms slew. */
export function slew(context, param, value, seconds = RAMP_SECONDS) {
  ramp(param, value, context.currentTime, seconds);
}

/**
 * A mute/pass gate: a gain node that ramps to 0 (closed) or 1 (open).
 * @param {BaseAudioContext} context
 * @param {boolean} [open]
 */
export function createGate(context, open = true) {
  const node = context.createGain();
  node.gain.value = open ? 1 : 0;
  return {
    node,
    set(isOpen) { slew(context, node.gain, isOpen ? 1 : 0); },
  };
}

/** Port list of a descriptor filtered by direction/type (empty without a descriptor). */
export function descriptorPorts(descriptor, dir, type = 'audio') {
  if (!descriptor || !Array.isArray(descriptor.ports)) return [];
  return descriptor.ports.filter(p => p.dir === dir && p.type === type);
}

/** Channels (1|2) a descriptor port carries; stereo when unknown. */
export function portChannels(port) {
  return port?.channels === 1 ? 1 : 2;
}
