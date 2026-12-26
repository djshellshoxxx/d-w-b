// Default adapter set and kind aliases for the rack audio runtime. MIT.
import { createRegistry } from '../registry.js';
import { createSynthAdapter } from './synth.js';
import { createDrumsAdapter } from './drums.js';
import { createClickAdapter } from './click.js';
import { createMixerAdapter } from './mixer.js';
import { createEqAdapter } from './effect-eq.js';
import { createCompressorAdapter } from './effect-compressor.js';
import { createDelayAdapter } from './effect-delay.js';
import { createMediaPlaybackAdapter } from './media-playback.js';
import { createInputAdapter } from './input.js';
import { createMonitorAdapter } from './monitor.js';
import { createPluginAdapter } from './plugin.js';
import { createRecorderAdapter } from './recorder.js';
import { createPassiveAdapter } from './passive.js';
import { createPatchbayAdapter } from './patchbay.js';

export {
  createSynthAdapter, createDrumsAdapter, createClickAdapter, createMixerAdapter, createEqAdapter,
  createCompressorAdapter, createDelayAdapter, createMediaPlaybackAdapter, createInputAdapter,
  createMonitorAdapter, createPluginAdapter, createRecorderAdapter, createPassiveAdapter, createPatchbayAdapter,
};

/** Adapter name -> factory. */
export const DEFAULT_ADAPTERS = Object.freeze({
  synth: createSynthAdapter,
  drums: createDrumsAdapter,
  click: createClickAdapter,
  mixer: createMixerAdapter,
  'effect-eq': createEqAdapter,
  'effect-compressor': createCompressorAdapter,
  'effect-delay': createDelayAdapter,
  'media-playback': createMediaPlaybackAdapter,
  input: createInputAdapter,
  monitor: createMonitorAdapter,
  plugin: createPluginAdapter,
  recorder: createRecorderAdapter,
  passive: createPassiveAdapter,
  patchbay: createPatchbayAdapter,
});

/**
 * Device kind (src/rack/core/device-kinds.js names plus friendly aliases) ->
 * adapter name. `effect:<id>` keys match a descriptor's `effect` field.
 */
export const DEFAULT_KIND_ALIASES = Object.freeze({
  'contour-eq': 'effect-eq', eq: 'effect-eq', 'effect:eq': 'effect-eq',
  'press-compressor': 'effect-compressor', compressor: 'effect-compressor', 'effect:compressor': 'effect-compressor',
  'drift-delay': 'effect-delay', delay: 'effect-delay', 'effect:delay': 'effect-delay',
  'plugin-wclap': 'plugin', 'plugin-wam': 'plugin', webclap: 'plugin', wam: 'plugin', 'effect:webclap': 'plugin', 'effect:wam': 'plugin',
  arranger: 'media-playback', media: 'media-playback',
  metronome: 'click',
  mic: 'input', 'audio-input': 'input',
  instrument: 'synth', instruments: 'synth',
});

/** A fresh registry holding the default adapters and aliases. */
export function createDefaultRegistry() {
  const registry = createRegistry();
  for (const [name, factory] of Object.entries(DEFAULT_ADAPTERS)) registry.register(name, factory);
  for (const [kind, name] of Object.entries(DEFAULT_KIND_ALIASES)) registry.alias(kind, name);
  return registry;
}
