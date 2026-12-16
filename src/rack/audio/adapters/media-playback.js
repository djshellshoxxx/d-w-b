// Media playback adapter: the Bridge media mix (recorded/edited audio attached to
// the engine) as a patchable output, so arranged audio can be routed through
// effects like any other source. MIT.
import { createBusSourceAdapter } from './bus-source.js';

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export const createMediaPlaybackAdapter = createBusSourceAdapter('media');
