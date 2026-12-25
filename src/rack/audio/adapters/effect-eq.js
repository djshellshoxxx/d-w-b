// Contour EQ adapter (three-band: 200 Hz low shelf, 1 kHz peak, 3 kHz high shelf). MIT.
import { createEffectAdapter } from './effect.js';

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export const createEqAdapter = createEffectAdapter('eq');
