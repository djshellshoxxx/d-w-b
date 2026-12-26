// Drift stereo delay adapter (time, feedback, width, mix). The feedback loop runs
// inside the delay's own processor (core/drift-delay-live.js), at exact spacing. MIT.
import { createEffectAdapter } from './effect.js';

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export const createDelayAdapter = createEffectAdapter('delay');
