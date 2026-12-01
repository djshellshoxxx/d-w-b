// Standalone portable sound settings, never a project or session command.
import { validateInstrument } from './project.js';

export const MAX_PRESET_BYTES = 4096;

export function encodeInstrumentPreset(instrument) {
  return JSON.stringify({ format: 'daewaeb.instrument', version: 1, instrument: validateInstrument(instrument) });
}

export async function readInstrumentPreset(file) {
  if (!file || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX_PRESET_BYTES ||
      typeof file.arrayBuffer !== 'function') throw new Error('Preset file is outside supported size limits.');
  const bytes = await file.arrayBuffer();
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== file.size) throw new Error('Incomplete preset read.');
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 3 || value.format !== 'daewaeb.instrument' ||
      value.version !== 1 || !Object.hasOwn(value, 'instrument')) throw new Error('Unsupported instrument preset.');
  return validateInstrument(value.instrument);
}
