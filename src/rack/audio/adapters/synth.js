// Synth adapter: the project's keys instrument rendered by the AudioEngine,
// presented as a rack unit (out jack, MIDI-in gated). Instrument shape params
// (waveform/attack/release/cutoff) are project data, forwarded through
// services.setInstrument so the project stays the single source of truth. MIT.
import { createBusSourceAdapter } from './bus-source.js';

const WAVEFORMS = Object.freeze(['sine', 'triangle', 'sawtooth', 'square']);

function instrumentParams(services) {
  const push = patch => services.setInstrument?.(patch);
  return {
    waveform: v => { const name = typeof v === 'number' ? WAVEFORMS[Math.round(v)] : undefined; if (name) push({ waveform: name }); },
    attack: v => push({ attack: v }),
    release: v => push({ release: v }),
    cutoff: v => push({ cutoff: v }),
  };
}

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export const createSynthAdapter = createBusSourceAdapter('keys', { gated: true, extraParams: instrumentParams });
