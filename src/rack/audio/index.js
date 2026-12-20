// Public entry of the rack audio layer (patch graph -> WebAudio). MIT.
//
// Conventions (src/rack/core/device-kinds.js ids; adapters also accept friendly aliases):
//   synth / drums     out jack `out`; gated by a MIDI cable into `midi-in`; level taper 0.7 = unity
//   mixer             ch1..ch8 in (ch1/ch2 = project tracks), aux{1,2}-return in, master-out / aux{1,2}-send / headphone out
//   contour-eq, press-compressor, drift-delay   `in` -> `out`, params as in effects-layout.js
//   monitor           `in` -> speakers (system output via the runtime's mains gate) + `headphone` tap
//   recorder          `in` / `mic` -> adapter.tap, `out` = playback; arm() the microphone on a user gesture
//   plugin-wclap/wam  `in`/`sidechain` -> any PluginInstance (services.loadPlugin) -> `out`
//   anything else     passive: metered sinks, silent outs (adapter.tap / adapter.source for pages)
export { RackRuntime, RETIRE_MS } from './runtime.js';
export { createRegistry } from './registry.js';
export { createDefaultRegistry, DEFAULT_ADAPTERS, DEFAULT_KIND_ALIASES } from './adapters/index.js';
export { checkPluginInstance } from './adapters/plugin.js';
export { FALLBACK_DEPS, loadCoreDeps } from './core-deps.js';
export { normaliseRackState, cablesInto, cablesFrom, topoOrder } from './graph-utils.js';
export { levelToGain, dbToGain, UNITY_LEVEL } from './adapters/common.js';
export { createEffectNodes, EFFECT_KINDS } from '../../core/effects-nodes.js';
export { RAMP_SECONDS, MAX_DEVICES, MAX_CABLES } from './util.js';
