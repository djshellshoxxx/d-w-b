export const MAX_DEVICES = 12;
export const TYPES = {
  eq: { name: 'Contour', subtitle: 'Three-band equalizer', screen: 'EQ / CURVE SKETCH', parameters: {
    low: { label: 'Low', min: -12, max: 12, step: 0.5, initial: 2, unit: ' dB' },
    mid: { label: 'Mid', min: -12, max: 12, step: 0.5, initial: -3, unit: ' dB' },
    high: { label: 'High', min: -12, max: 12, step: 0.5, initial: 1.5, unit: ' dB' }
  } },
  compressor: { name: 'Press', subtitle: 'Dynamics controller', screen: 'DYNAMICS / TRANSFER SKETCH', parameters: {
    threshold: { label: 'Threshold', min: -48, max: 0, step: 1, initial: -18, unit: ' dB' },
    ratio: { label: 'Ratio', min: 1, max: 12, step: 0.5, initial: 4, unit: ':1' },
    attack: { label: 'Attack', min: 1, max: 100, step: 1, initial: 10, unit: ' ms' },
    release: { label: 'Release', min: 20, max: 1000, step: 10, initial: 120, unit: ' ms' }
  } },
  delay: { name: 'Drift', subtitle: 'Stereo echo processor', screen: 'ECHO / TAP SKETCH', parameters: {
    time: { label: 'Time', min: 50, max: 1200, step: 10, initial: 420, unit: ' ms' },
    feedback: { label: 'Feedback', min: 0, max: 0.9, step: 0.01, initial: 0.35, unit: '', percent: true },
    width: { label: 'Width', min: 0, max: 1, step: 0.01, initial: 1, unit: '', percent: true },
    mix: { label: 'Mix', min: 0, max: 1, step: 0.01, initial: 0.5, unit: '', percent: true }
  } },
  webclap: { name: 'WebCLAP', subtitle: 'Rack-mounted plugin display', format: 'WebCLAP', host: true },
  wam: { name: 'WAM 2', subtitle: 'Rack-mounted plugin display', format: 'WAM 2', host: true }
};

export function validateLayout(input) {
  if (!input || input.version !== 1 || !Array.isArray(input.devices) || input.devices.length > MAX_DEVICES || !Array.isArray(input.chain)) throw new Error('Unsupported saved layout.');
  const ids = new Set();
  const devices = input.devices.map(device => {
    if (!device || typeof device.kind !== 'string' || !Object.hasOwn(TYPES, device.kind) || typeof device.id !== 'string' || device.id === 'source' || !/^[a-zA-Z0-9_-]{1,64}$/.test(device.id) || ids.has(device.id)) throw new Error('A saved device could not be restored.');
    ids.add(device.id);
    const params = {};
    for (const [key, definition] of Object.entries(TYPES[device.kind].parameters || {})) {
      const value = device.params?.[key];
      if (!Number.isFinite(value) || value < definition.min || value > definition.max) throw new Error('A saved device parameter is invalid.');
      params[key] = value;
    }
    return { id: device.id, kind: device.kind, bypassed: device.bypassed === true, collapsed: device.collapsed === true, expanded: device.expanded === true, params };
  });
  if (input.chain.length !== devices.length || new Set(input.chain).size !== ids.size || input.chain.some(id => !ids.has(id))) throw new Error('Saved routing does not match the rack.');
  return { version: 1, view: input.view === 'connections' ? 'connections' : 'front', devices, chain: [...input.chain] };
}


// A preset contains controls and routing only. The largest 12-device rack fits in 16 KiB.
export const MAX_EFFECTS_PRESET_BYTES = 16 * 1024;

export function encodeEffectsPreset(layout) {
  return JSON.stringify({ format: 'daewaeb.effects', version: 1, layout: validateLayout(layout) });
}

export async function readEffectsPreset(file) {
  if (!file || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX_EFFECTS_PRESET_BYTES ||
      typeof file.arrayBuffer !== 'function') throw new Error('Select an effects rack preset of at most 16 KiB.');
  const bytes = await file.arrayBuffer();
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== file.size) throw new Error('Incomplete effects preset read.');
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (value?.format !== 'daewaeb.effects' || value.version !== 1 || Object.keys(value).length !== 3)
    throw new Error('Unsupported effects rack preset.');
  return validateLayout(value.layout);
}
