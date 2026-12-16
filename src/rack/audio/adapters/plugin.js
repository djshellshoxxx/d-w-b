// Plugin adapter shim: hosts any object satisfying the PluginInstance contract
// (RACK_ARCHITECTURE.md section 5) supplied by services.loadPlugin(descriptor,
// {context, midi, deviceId}) (sync or Promise). WebCLAP/WAM hosts (WS-E) plug in
// here; nothing in this file knows about either format.
//
// Behaviour: the jack pair exists immediately. While the plugin is loading,
// missing or failed, the unit is a placeholder: effects pass audio straight
// through (dry path), instruments are silent, and the saved state blob is kept
// and returned by saveState() unchanged. Bypass = dry path; closing the editor,
// bypassing, unplugging and removing are four separate things. MIT.
import { createGate, dbToGain, paramTable, slew } from './common.js';
import { base64ToBytes, bytesToBase64, createMeter, createPortNode, dict, safeDisconnect } from '../util.js';

/**
 * Check an object against the PluginInstance contract. Only what the runtime
 * calls is required; optional members are guarded at the call sites.
 * @param {unknown} instance
 * @returns {string|null} a problem description, or null when acceptable
 */
export function checkPluginInstance(instance) {
  if (instance === null || typeof instance !== 'object') return 'Plugin did not return an instance object.';
  if (typeof instance.dispose !== 'function') return 'Plugin instance has no dispose().';
  const node = instance.node;
  if (node !== null && node !== undefined && typeof node.connect !== 'function') return 'Plugin node is not an AudioNode.';
  for (const name of ['setParam', 'getParam', 'saveState', 'loadState', 'createGui', 'destroyGui', 'send', 'noteOn', 'noteOff']) {
    if (instance[name] !== undefined && typeof instance[name] !== 'function') return `Plugin instance ${name} is not a function.`;
  }
  return null;
}

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export function createPluginAdapter(context, device, services = {}) {
  const input = createPortNode(context, 2);
  const sidechain = createPortNode(context, 2);
  const out = createPortNode(context, 2);
  const dry = createGate(context, true);
  const wet = createGate(context, false);
  const trim = context.createGain();
  input.connect(dry.node);
  dry.node.connect(out);
  wet.node.connect(trim);
  trim.connect(out);
  const metering = createMeter(context, out);
  let instance = null;
  let status = { state: 'empty', error: '' };
  let bypassed = false;
  let disposed = false;
  let savedState = typeof device?.plugin?.state === 'string' ? device.plugin.state : '';
  const pendingParams = new Map();
  const setStatus = (state, error = '') => {
    status = { state, error };
    try { services.onStatus?.({ device: device?.id, kind: 'plugin', status: state, detail: error }); } catch { /* A host callback must not break audio. */ }
  };
  const route = () => {
    const live = Boolean(instance?.node) && !bypassed;
    wet.set(live);
    dry.set(!live);
  };
  const wire = ready => {
    const node = ready.node;
    if (!node) return;
    if ((node.numberOfInputs ?? 1) > 0) input.connect(node);
    if ((node.numberOfInputs ?? 1) > 1) sidechain.connect(node, 0, 1);
    node.connect(wet.node);
  };
  const attach = async () => {
    if (typeof services.loadPlugin !== 'function' || !device?.plugin) {
      setStatus('empty', device?.plugin ? 'No plugin loader is available.' : '');
      return;
    }
    setStatus('loading');
    let loaded;
    try {
      loaded = await services.loadPlugin(device.plugin, { context, midi: services.midi ?? null, deviceId: device.id });
    } catch (error) {
      if (!disposed) setStatus('failed', String(error?.message ?? error).slice(0, 200));
      return;
    }
    const problem = checkPluginInstance(loaded);
    if (disposed || problem) {
      if (loaded && typeof loaded.dispose === 'function') { try { loaded.dispose(); } catch { /* Best effort. */ } }
      if (!disposed) setStatus('failed', problem);
      return;
    }
    const bytes = base64ToBytes(savedState);
    let stateError = '';
    if (bytes && bytes.length && typeof loaded.loadState === 'function') {
      try { await loaded.loadState(bytes); } catch (error) { stateError = String(error?.message ?? error).slice(0, 200); }
    }
    if (disposed) { try { loaded.dispose(); } catch { /* Best effort. */ } return; }
    try { wire(loaded); } catch (error) {
      try { loaded.dispose(); } catch { /* Best effort. */ }
      setStatus('failed', String(error?.message ?? error).slice(0, 200));
      return;
    }
    instance = loaded;
    for (const [id, value] of pendingParams) {
      try { loaded.setParam?.(id, value); } catch { /* One bad parameter must not unload the plugin. */ }
    }
    route();
    setStatus('ready', stateError);
  };
  const loading = attach().catch(error => { if (!disposed) status = { state: 'failed', error: String(error?.message ?? error).slice(0, 200) }; });
  return {
    inputs: Object.assign(dict(), { in: input, sidechain }),
    outputs: Object.assign(dict(), { out }),
    params: paramTable({ gain: v => slew(context, trim.gain, dbToGain(Number(v))) }),
    meter: metering.analyser,
    portOrder: { in: ['in', 'sidechain'], out: ['out'] },
    /** Resolves when the load attempt has finished (ready or failed). */
    whenSettled: () => loading,
    get status() { return status; },
    get instance() { return instance; },
    get latencySamples() { return Number.isFinite(instance?.latencySamples) ? instance.latencySamples : 0; },
    setBypassed(value) { bypassed = value === true; route(); },
    /** Plugin-native parameter (ids from instance.params); held until the plugin is ready. */
    setParam(id, value) {
      if (typeof id !== 'string' || id.length > 64 || id === '__proto__' || typeof value !== 'number' || !Number.isFinite(value)) return;
      if (pendingParams.size < 512 || pendingParams.has(id)) pendingParams.set(id, value);
      try { instance?.setParam?.(id, value); } catch { /* Ignore a faulty plugin parameter. */ }
    },
    /** Deliver a timestamped MIDI message ({t,status,d1,d2}) to the plugin. */
    midi(message) {
      if (!instance || bypassed || !message) return;
      const bytes = [message.status, message.d1, message.d2];
      try {
        if (typeof instance.send === 'function') instance.send(bytes, message.t);
        else if ((message.status & 0xf0) === 0x90 && message.d2 > 0 && typeof instance.noteOn === 'function') instance.noteOn(bytes, message.t);
        else if (((message.status & 0xf0) === 0x80 || (message.status & 0xf0) === 0x90) && typeof instance.noteOff === 'function') instance.noteOff(bytes, message.t);
      } catch { /* A faulty plugin must not break the scheduler. */ }
    },
    /** Open the plugin editor (null when absent). Closing it never changes audio routing. */
    async createGui(container, size) {
      if (!instance || typeof instance.createGui !== 'function') return null;
      return instance.createGui(container, size);
    },
    destroyGui() { try { instance?.destroyGui?.(); } catch { /* Best effort. */ } },
    /** Current state as base64; the original blob while the plugin is not running. */
    saveState() {
      if (instance && typeof instance.saveState === 'function') {
        try {
          const bytes = instance.saveState();
          if (bytes instanceof Uint8Array) savedState = bytesToBase64(bytes);
        } catch { /* Keep the last good state. */ }
      }
      return savedState;
    },
    dispose() {
      disposed = true;
      if (instance) {
        try { instance.destroyGui?.(); } catch { /* Best effort. */ }
        try { instance.dispose(); } catch { /* Best effort. */ }
        instance = null;
      }
      for (const node of [input, sidechain, out, dry.node, wet.node, trim]) safeDisconnect(node);
      safeDisconnect(out, metering.analyser);
    },
  };
}
