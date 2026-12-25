// Drums adapter: the project's drum voices rendered by the AudioEngine, as a rack
// unit with a MIDI-in gate and a stereo out jack. MIT.
import { createBusSourceAdapter } from './bus-source.js';

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export const createDrumsAdapter = createBusSourceAdapter('drums', { gated: true });
