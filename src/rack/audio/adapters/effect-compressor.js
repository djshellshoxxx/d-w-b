// Press compressor adapter (DynamicsCompressorNode, hard knee). MIT.
import { createEffectAdapter } from './effect.js';

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export const createCompressorAdapter = createEffectAdapter('compressor');
