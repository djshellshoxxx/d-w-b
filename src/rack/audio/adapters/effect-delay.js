// Drift stereo delay adapter (time, feedback, width, mix). The feedback loop runs
// through a DelayNode, so a delay in a patch loop is legal WebAudio. MIT.
import { createEffectAdapter } from './effect.js';

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export const createDelayAdapter = createEffectAdapter('delay');
