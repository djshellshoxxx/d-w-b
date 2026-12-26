// Click adapter: the transport metronome as a patchable output (never mixed into
// exports; patch it to the monitor or a mixer channel to hear it). MIT.
import { createBusSourceAdapter } from './bus-source.js';

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export const createClickAdapter = createBusSourceAdapter('click');
