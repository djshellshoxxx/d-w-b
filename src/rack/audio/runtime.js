// RackRuntime: turns a rack state (devices + cables) into a live WebAudio graph.
//
//   const runtime = new RackRuntime({ context, engine, services });
//   runtime.apply(state);   // diff-based; only changed devices/cables are touched
//   runtime.dispose();
//
// Every cable is "from-jack -> cable gain -> to-jack"; the cable gain ramps over
// 8 ms on patch/unpatch so nothing clicks, then the edge is torn down. Unpatched
// outputs and bypassed/removed sources are silent; effects pass through when
// bypassed. Meters read real AnalyserNode data only. MIDI cables carry
// {t,status,d1,d2} messages (audio-clock time) from the engine scheduler to the
// instruments they are patched to; a drums jack carries the drum channel and the
// other jacks the rest. An instrument that loses the cable (or the source) its
// notes came by is told to release the ones it still holds. MIT.
import { createDefaultRegistry } from './adapters/index.js';
import { FALLBACK_DEPS, loadCoreDeps } from './core-deps.js';
import { normaliseRackState, topoOrder as fallbackTopoOrder } from './graph-utils.js';
import { RAMP_SECONDS, dict, endsNotes, isForbiddenKey, ramp, readAnalyser, safeDisconnect } from './util.js';

const DEFAULT_DEPS = await loadCoreDeps();

/** Cable ramps finish within RAMP_SECONDS; edges and retired adapters are removed after this. */
export const RETIRE_MS = 30;

const MAX_MIDI_MESSAGES_PER_EVENT = 1;
/** The engine plays its drums on this channel; this jack carries that channel and nothing else. */
const DRUM_CHANNEL = 9;
const DRUM_JACK = 'midi-out-drums';

function identityOf(device) {
  const p = device.plugin;
  return p ? `${device.kind}|${p.adapter}|${p.pluginId}|${p.version}|${p.assetSha256}` : device.kind;
}

function ownEntry(table, key) {
  return table && typeof key === 'string' && !isForbiddenKey(key) && Object.hasOwn(table, key) ? table[key] : null;
}

function validMidi(data) {
  if (!Array.isArray(data) || data.length < 1 || data.length > 3) return null;
  for (const byte of data) if (!Number.isInteger(byte) || byte < 0 || byte > 255) return null;
  if (data[0] < 0x80) return null;
  return { status: data[0], d1: data[1] ?? 0, d2: data[2] ?? 0 };
}

/**
 * Do the MIDI routes into a device bring messages of `channel` from `source`? The engine (source null) plays the project through every sequencer,
 * split over its jacks; a message injected by a device arrives by any cable from that device.
 * @param {Map<string, Set<string>>|undefined} routes source device -> its patched MIDI jacks
 */
function carries(routes, source, channel) {
  if (!routes || source !== null) return Boolean(routes?.has(source));
  for (const jacks of routes.values()) {
    for (const jack of jacks) if ((jack === DRUM_JACK) === (channel === DRUM_CHANNEL)) return true;
  }
  return false;
}

/** One source and channel of what a device is sent. No device id is empty, so '' is the engine. */
function partKey(source, channel) {
  return `${source ?? ''} ${channel}`;
}

function inertAdapter() {
  return { inputs: dict(), outputs: dict(), params: dict(), portOrder: { in: [], out: [] }, dispose() {} };
}

/** Live audio for a rack. See the file header. */
export class RackRuntime {
  /**
   * @param {object} options
   * @param {BaseAudioContext} options.context the page's single AudioContext
   * @param {object} [options.engine] AudioEngine to take project instruments from (opt-in routing is attached)
   * @param {object} [options.state] initial rack state, applied immediately
   * @param {object} [options.registry] adapter registry (default: createDefaultRegistry())
   * @param {object} [options.services] host hooks: mediaDevices, loadPlugin, setTrack, setMaster,
   *   setInstrument, onStatus, phonesSink, midi
   * @param {{setTimeout:Function, clearTimeout:Function}} [options.timers] injected for tests
   * @param {object} [options.deps] rack-core helpers (default: auto-detected, with fallbacks)
   */
  constructor({ context, engine = null, state = null, registry = null, services = {}, timers = null, deps = null } = {}) {
    if (!context || typeof context.createGain !== 'function') throw new TypeError('RackRuntime needs an AudioContext.');
    this.context = context;
    this.engine = engine;
    this._deps = Object.freeze({ ...FALLBACK_DEPS, ...(deps ?? DEFAULT_DEPS) });
    this._registry = registry ?? createDefaultRegistry();
    this._host = services ?? {};
    this._timers = timers ?? { setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: handle => globalThis.clearTimeout(handle) };
    this._entries = new Map();
    this._edges = new Map();
    this._pending = new Set();
    this._model = { devices: [], cables: [] };
    this._midiRoutes = new Map(); // Destination -> source -> the source's jacks that are patched to it.
    this._routing = null;
    this._clickBus = null;
    this._mixerId = null; // The mixer that plays the project's strips and master ...
    this._mixer = null; // ... and its entry, kept while a removed mixer fades out.
    this._attached = false;
    this._soloSignature = '';
    this._report = { unresolved: [], errors: [], ignoredParams: [], order: [] };
    this._disposed = false;
    this._mains = context.createGain();
    this._mains.connect(context.destination);
    this._onMidiEvent = event => this._deliverEngineMidi(event?.detail);
    this._onEngineState = () => this._syncProject();
    try {
      this._ensureEngine();
      if (state) this.apply(state);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  // ---- engine attachment -------------------------------------------------

  _ensureEngine() {
    const engine = this.engine;
    if (!engine || this._attached || !engine.project) return;
    if (engine.context && engine.context !== this.context) throw new Error('The engine and the rack runtime must share one AudioContext.');
    this._attached = true;
    engine.addEventListener('midi', this._onMidiEvent);
    engine.addEventListener('statechange', this._onEngineState);
    // Routing first: the engine then builds its graph already routed once the context exists.
    this._routing = engine.attachRouting(this) ?? null;
    if (!engine.context) engine.adoptContext(this.context);
    this._routing = engine.routing ?? this._routing;
    this._syncProject(true);
  }

  /** Called by the engine whenever its routed graph is (re)built; null on detach. */
  onRouting(routing) {
    if (this._disposed) return;
    this._routing = routing ?? null;
    this._connectClick();
    for (const entry of this._entries.values()) {
      if (entry.adapterName === 'mixer' && entry.id !== this._mixerId) continue;
      this._bind(entry, this._routing);
    }
    this._reconcileCables();
    this._syncProject(true);
    this._updateMains();
  }

  _bind(entry, routing) {
    try { entry.adapter.bind?.(routing); } catch (error) { this._note('errors', `${entry.id}: ${error?.message ?? error}`); }
  }

  /**
   * The metronome belongs to no unit, so its bus goes straight to the mains switch: heard with any rack layout, in no
   * other unit and in no export. A click unit, if the rack has one, is patched like any other source instead.
   */
  _connectClick() {
    const unit = [...this._entries.values()].some(entry => entry.adapterName === 'click');
    const bus = unit ? null : this._routing?.sources?.get('click') ?? null;
    if (bus === this._clickBus) return;
    if (this._clickBus) safeDisconnect(this._clickBus, this._mains);
    this._clickBus = bus;
    bus?.connect(this._mains);
  }

  /**
   * Channels of a mixer that carry the attached mix and nothing else, directly or through other units. Solo leaves
   * those alone (see the mixer adapter).
   */
  _mediaChannels(mixerId) {
    const known = new Map(); // Output jack -> carries only the attached mix. A jack seen again inside a loop does not.
    const onlyMedia = ({ device, port }) => {
      const key = `${device} ${port}`;
      if (known.has(key)) return known.get(key);
      known.set(key, false);
      const entry = this._entries.get(device);
      const { role, ports = [], paths = [] } = entry?.descriptor ?? {};
      if (entry?.adapterName === 'media-playback') known.set(key, true);
      else if (role !== 'source' && role !== 'instrument') {
        const jacks = ports.filter(p => ['audio', 'midi'].includes(p.type) && !p.sidechain && paths.some(([from, to]) => from === p.id && to === port)).map(p => p.id);
        const feeds = this._model.cables.filter(cable => cable.to.device === device && jacks.includes(cable.to.port));
        known.set(key, feeds.length > 0 && feeds.every(cable => onlyMedia(cable.from)));
      }
      return known.get(key);
    };
    return this._model.cables.filter(cable => cable.to.device === mixerId && onlyMedia(cable.from)).map(cable => cable.to.port);
  }

  _syncProject(force = false) {
    const project = this.engine?.project;
    if (!project) return;
    const signature = project.tracks.map(t => (t.solo ? '1' : '0')).join('');
    if (!force && signature === this._soloSignature) return;
    this._soloSignature = signature;
    for (const entry of this._entries.values()) {
      try { entry.adapter.onProject?.(project); } catch (error) { this._note('errors', `${entry.id}: ${error?.message ?? error}`); }
    }
  }

  // ---- public API --------------------------------------------------------

  /**
   * Make the live graph match `state`. Validation happens first; a rejected state
   * changes nothing. Returns the report (see getReport()).
   * @param {object} state rack state v1 (devices + cables are consumed)
   */
  apply(state) {
    if (this._disposed) throw new Error('This rack runtime has been disposed.');
    this._ensureEngine();
    const { model, order } = this._validate(state);
    this._report = { unresolved: [], errors: [], ignoredParams: [], order };
    this._model = model;
    // The first mixer in device order plays the project. One that loses that place gives it up before any parameter
    // is pushed: it would forward its own values to the project otherwise.
    const mixerId = model.devices.find(device => this._registry.resolve(device, this._descriptor(device.kind)).name === 'mixer')?.id ?? null;
    const holder = this._mixer;
    const successor = this._entries.get(mixerId);
    if (holder && mixerId !== null && holder !== successor && this._entries.get(holder.id) === holder && model.devices.some(device => device.id === holder.id)) this._bind(holder, null);
    this._mixerId = mixerId;
    const seen = new Set();
    for (const device of model.devices) {
      seen.add(device.id);
      this._reconcileDevice(device);
    }
    for (const [id, entry] of [...this._entries]) {
      if (seen.has(id)) continue;
      this._entries.delete(id);
      this._retireEntry(entry);
    }
    const mixer = this._entries.get(mixerId);
    if (mixer && mixer !== holder) {
      holder?.adapter.releaseStrips?.();
      if (mixer === successor) this._bind(mixer, this._routing);
      this._mixer = mixer;
    }
    for (const entry of this._entries.values()) entry.adapter.setMediaChannels?.(this._mediaChannels(entry.id));
    this._connectClick();
    this._reconcileCables();
    this._updateMains();
    return this.getReport();
  }

  /** Re-resolve every cable against the current adapters (after an adapter rebuilds its nodes). */
  _reconcileCables() {
    const model = this._model;
    this._report.unresolved = [];
    const desired = new Map();
    const patched = new Map();
    this._midiRoutes = new Map();
    for (const cable of model.cables) {
      const from = this._endpoint(cable.from, 'out');
      const to = this._endpoint(cable.to, 'in');
      if (!from || !to) { this._report.unresolved.push({ id: cable.id, reason: 'unknown device' }); continue; }
      if (from.type === 'midi' && to.type === 'midi') {
        const source = this._entries.get(cable.from.device);
        if (source && !source.bypassed) {
          if (!this._midiRoutes.has(cable.to.device)) this._midiRoutes.set(cable.to.device, new Map());
          const routes = this._midiRoutes.get(cable.to.device);
          if (!routes.has(cable.from.device)) routes.set(cable.from.device, new Set());
          routes.get(cable.from.device).add(cable.from.port);
        }
        continue;
      }
      if (from.type !== 'audio' || to.type !== 'audio') continue;
      if (!from.node || !to.node) { this._report.unresolved.push({ id: cable.id, reason: !from.node ? 'no such output jack' : 'no such input jack' }); continue; }
      desired.set(cable.id, { from: from.node, to: to.node });
      this._patchedPorts(patched, cable.from.device).out.add(cable.from.port);
      this._patchedPorts(patched, cable.to.device).in.add(cable.to.port);
    }
    for (const [id, edge] of [...this._edges]) {
      const want = desired.get(id);
      if (want && want.from === edge.from && want.to === edge.to) continue;
      this._edges.delete(id);
      this._retireEdge(edge);
    }
    for (const [id, want] of desired) {
      if (!this._edges.has(id)) this._edges.set(id, this._createEdge(want.from, want.to));
    }
    this._releaseLostNotes();
    this._notifyMidiSources();
    this._notifyPatched(patched);
  }

  _patchedPorts(table, deviceId) {
    if (!table.has(deviceId)) table.set(deviceId, { in: new Set(), out: new Set() });
    return table.get(deviceId);
  }

  /** Tell adapters which of their audio jacks have a cable (only when that set changed): `adapter.setPatched({in, out})`. */
  _notifyPatched(patched) {
    for (const [id, entry] of this._entries) {
      if (typeof entry.adapter.setPatched !== 'function') continue;
      const ports = patched.get(id);
      const ports_in = ports ? [...ports.in].sort() : [];
      const ports_out = ports ? [...ports.out].sort() : [];
      const key = `${ports_in.join(',')}|${ports_out.join(',')}`;
      if (key === entry.patchKey) continue;
      entry.patchKey = key;
      try { entry.adapter.setPatched({ in: ports_in, out: ports_out }); } catch (error) { this._note('errors', `${id}: ${error?.message ?? error}`); }
    }
  }

  /**
   * Per-device meters from real analyser data: { [deviceId]: {peak, rms, channels?, ...telemetry} }. An adapter may add
   * real numbers and short labels of its own through `readTelemetry()` (the compressor's gain reduction and sidechain state).
   */
  readMeters() {
    const out = dict();
    for (const [id, entry] of this._entries) {
      const adapter = entry.adapter;
      const reading = adapter.meter ? readAnalyser(adapter.meter) : { peak: 0, rms: 0 };
      const extra = this._telemetry(entry);
      if (adapter.meters instanceof Map && adapter.meters.size) {
        const channels = dict();
        for (const [name, analyser] of adapter.meters) channels[name] = readAnalyser(analyser);
        out[id] = { ...reading, channels, ...extra };
      } else out[id] = { ...reading, ...extra };
    }
    return out;
  }

  _telemetry(entry) {
    if (typeof entry.adapter.readTelemetry !== 'function') return null;
    try {
      const out = {};
      for (const [key, value] of Object.entries(entry.adapter.readTelemetry() ?? {})) {
        if (['peak', 'rms', 'channels'].includes(key) || isForbiddenKey(key)) continue;
        if ((typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= 24)) out[key] = value;
      }
      return out;
    } catch { return null; }
  }

  /** The live adapter instance for a device id, or null. */
  getAdapter(deviceId) {
    return this._entries.get(deviceId)?.adapter ?? null;
  }

  /** Ids of the live audio cables (a cable being retired is already gone from this list). */
  getEdges() {
    return [...this._edges.keys()];
  }

  /** Snapshot of the last apply(): unresolved cables, errors, order, pending retirements. */
  getReport() {
    return {
      ...this._report,
      devices: this._entries.size,
      audioCables: this._edges.size,
      midiRoutes: [...this._midiRoutes].map(([to, routes]) => ({ to, from: [...routes.keys()] })),
      pendingRetirements: this._pending.size,
      adapters: Object.fromEntries([...this._entries].map(([id, e]) => [id, e.adapterName])),
    };
  }

  /**
   * Ask the microphone for an input/recorder device. MUST be called from a user
   * gesture handler. Resolves to the final status string.
   * @param {string} deviceId
   */
  async armInput(deviceId) {
    const adapter = this._entries.get(deviceId)?.adapter;
    if (!adapter || typeof adapter.arm !== 'function') return 'unsupported';
    return adapter.arm();
  }

  /** Plugin state blobs (base64) by device id, for persistence. */
  snapshotPluginStates() {
    const out = dict();
    for (const [id, entry] of this._entries) {
      if (typeof entry.adapter.saveState === 'function') out[id] = entry.adapter.saveState();
    }
    return out;
  }

  /**
   * Inject a MIDI message from a source device (e.g. an on-screen keyboard) and
   * deliver it along that device's MIDI cables.
   * @param {string} sourceDeviceId
   * @param {{status:number,d1?:number,d2?:number,t?:number}} message
   */
  sendMidi(sourceDeviceId, message) {
    const parsed = validMidi([message?.status, message?.d1 ?? 0, message?.d2 ?? 0]);
    if (!parsed) return 0;
    return this._deliver({ ...parsed, t: Number.isFinite(message.t) ? message.t : this.context.currentTime }, sourceDeviceId);
  }

  /** Run every pending retirement now (tests, shutdown). */
  flush() {
    for (const job of [...this._pending]) {
      this._timers.clearTimeout(job.handle);
      this._pending.delete(job);
      job.run();
    }
  }

  /** Tear everything down. Safe to call twice. */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    if (this._attached && this.engine) {
      this.engine.removeEventListener('midi', this._onMidiEvent);
      this.engine.removeEventListener('statechange', this._onEngineState);
      try { this.engine.detachRouting(); } catch { /* Engine already closed. */ }
    }
    this.flush();
    for (const edge of this._edges.values()) this._disconnectEdge(edge);
    this._edges.clear();
    for (const entry of this._entries.values()) this._disposeAdapter(entry);
    this._entries.clear();
    safeDisconnect(this._mains);
    this._midiRoutes.clear();
  }

  // ---- internals ---------------------------------------------------------

  _note(kind, message) {
    if (this._report[kind].length < 64) this._report[kind].push(message);
  }

  _later(run, ms = RETIRE_MS) {
    const job = { handle: null, run: () => { this._pending.delete(job); run(); } };
    job.handle = this._timers.setTimeout(job.run, ms);
    this._pending.add(job);
  }

  _validate(input) {
    let raw = input;
    if (this._deps.validateRack) {
      const checked = this._deps.validateRack(input);
      if (checked && typeof checked === 'object') raw = checked;
    }
    const model = normaliseRackState(raw);
    let order;
    if (this._deps.authoritative) order = this._deps.topoOrder(raw);
    else {
      const delay = new Set();
      for (const device of model.devices) {
        const descriptor = this._descriptor(device.kind);
        if (descriptor?.delay === true || this._registry.resolve(device, descriptor).name === 'effect-delay') delay.add(device.id);
      }
      order = fallbackTopoOrder(model, delay);
    }
    return { model, order: Array.isArray(order) ? order.slice(0, 64) : [] };
  }

  _descriptor(kind) {
    try {
      const descriptor = this._deps.getKind(kind) ?? null;
      return descriptor && Array.isArray(descriptor.ports) ? descriptor : null;
    } catch { return null; }
  }

  _reconcileDevice(device) {
    const descriptor = this._descriptor(device.kind);
    const identity = identityOf(device);
    let entry = this._entries.get(device.id);
    if (entry && entry.identity !== identity) {
      this._entries.delete(device.id);
      this._retireEntry(entry);
      entry = null;
    }
    if (!entry) {
      entry = this._createEntry(device, descriptor, identity);
      this._entries.set(device.id, entry);
    }
    this._updateEntry(entry, device);
  }

  _createEntry(device, descriptor, identity) {
    const entry = { id: device.id, kind: device.kind, identity, descriptor, settled: false, bypassed: false, params: new Map(), adapter: null, adapterName: '', midiKey: '', held: new Map(), sent: new Map() };
    // Project-owned values (track faders, master, instrument shape) are only
    // forwarded for changes after creation, never as the initial rack defaults.
    const guard = fn => (typeof fn === 'function' ? (...args) => (entry.settled ? fn(...args) : undefined) : undefined);
    const midiGated = descriptor ? descriptor.ports.some(p => p.dir === 'in' && p.type === 'midi') : true;
    const services = {
      ...this._host,
      engine: this.engine,
      routing: this._routing,
      destination: this._mains,
      descriptor,
      midiGated,
      timers: this._timers,
      getProject: () => this.engine?.project ?? null,
      setTrack: guard(this._host.setTrack),
      setMaster: guard(this._host.setMaster),
      setInstrument: guard(this._host.setInstrument),
    };
    const { name, factory } = this._registry.resolve(device, descriptor);
    entry.adapterName = name;
    if (name === 'mixer' && device.id !== this._mixerId) services.routing = null;
    try {
      entry.adapter = factory(this.context, { id: device.id, kind: device.kind, params: device.params, plugin: device.plugin, bypassed: device.bypassed }, services);
      if (!entry.adapter || typeof entry.adapter !== 'object') throw new Error('adapter returned no object');
    } catch (error) {
      entry.adapter = inertAdapter();
      entry.failed = String(error?.message ?? error).slice(0, 200);
      this._note('errors', `${device.id}: ${entry.failed}`);
    }
    entry.adapter.inputs ??= dict();
    entry.adapter.outputs ??= dict();
    entry.adapter.params ??= dict();
    entry.midiGated = midiGated;
    return entry;
  }

  _updateEntry(entry, device) {
    const adapter = entry.adapter;
    const wasSettled = entry.settled;
    // The plugin state is not part of the identity (storing it must not restart the plugin). One the adapter was not told about came from
    // undo, redo, an import or another page: the running plugin takes it over. One it wrote itself is only noted there.
    if (device.plugin && typeof adapter.restoreState === 'function' && adapter.rackState !== device.plugin.state) {
      try { adapter.restoreState(device.plugin.state); } catch (error) { this._note('errors', `${entry.id}: ${error?.message ?? error}`); }
    }
    for (const [key, value] of Object.entries(device.params)) {
      if (entry.params.has(key) && Object.is(entry.params.get(key), value)) continue;
      entry.params.set(key, value);
      const setter = ownEntry(adapter.params, key);
      try {
        if (typeof setter === 'function') setter(value);
        else if (typeof adapter.setParam === 'function') adapter.setParam(key, value);
        else if (!(entry.kind === 'power' && key === 'on')) this._note('ignoredParams', `${entry.id}.${key}`);
      } catch (error) { this._note('errors', `${entry.id}.${key}: ${error?.message ?? error}`); }
    }
    if (!wasSettled || entry.bypassed !== device.bypassed) {
      entry.bypassed = device.bypassed;
      if (typeof adapter.setBypassed === 'function' && (device.bypassed || wasSettled)) {
        try { adapter.setBypassed(device.bypassed); } catch (error) { this._note('errors', `${entry.id}: ${error?.message ?? error}`); }
      }
    }
    if (!wasSettled) {
      entry.settled = true;
      const project = this.engine?.project;
      if (project) { try { adapter.onProject?.(project); } catch (error) { this._note('errors', `${entry.id}: ${error?.message ?? error}`); } }
    }
  }

  _retireEntry(entry) {
    this._later(() => this._disposeAdapter(entry));
  }

  _disposeAdapter(entry) {
    try { entry.adapter.dispose?.(); } catch (error) { this._note('errors', `${entry.id}: dispose failed`); }
  }

  _portType(entry, portId) {
    const port = entry.descriptor?.ports.find(p => p.id === portId);
    if (port) return port.type;
    return /midi/i.test(portId) ? 'midi' : 'audio';
  }

  _endpoint(endpoint, dir) {
    const entry = this._entries.get(endpoint.device);
    if (!entry) return null;
    const type = this._portType(entry, endpoint.port);
    if (type !== 'audio') return { type, node: null };
    const adapter = entry.adapter;
    const table = dir === 'out' ? adapter.outputs : adapter.inputs;
    let node = ownEntry(table, endpoint.port);
    if (!node && entry.descriptor && adapter.portOrder) {
      const sameKind = entry.descriptor.ports.filter(p => p.dir === dir && p.type === 'audio');
      const index = sameKind.findIndex(p => p.id === endpoint.port);
      const alias = index >= 0 ? adapter.portOrder[dir]?.[index] : undefined;
      node = ownEntry(table, alias);
    }
    return { type, node: node ?? null };
  }

  _createEdge(from, to) {
    const gain = this.context.createGain();
    gain.gain.value = 0;
    from.connect(gain);
    gain.connect(to);
    ramp(gain.gain, 1, this.context.currentTime, RAMP_SECONDS);
    return { from, to, gain };
  }

  _retireEdge(edge) {
    ramp(edge.gain.gain, 0, this.context.currentTime, RAMP_SECONDS);
    this._later(() => this._disconnectEdge(edge));
  }

  _disconnectEdge(edge) {
    safeDisconnect(edge.from, edge.gain);
    safeDisconnect(edge.gain);
  }

  _notifyMidiSources() {
    for (const [id, entry] of this._entries) {
      const sources = [...(this._midiRoutes.get(id)?.keys() ?? [])];
      const key = `${entry.midiGated}:${sources.join(',')}`;
      if (key === entry.midiKey) continue;
      entry.midiKey = key;
      try { entry.adapter.setMidiSources?.(sources, entry.midiGated); } catch (error) { this._note('errors', `${id}: ${error?.message ?? error}`); }
    }
  }

  _updateMains() {
    const power = this._model.devices.filter(d => d.kind === 'power');
    // A retired/closed engine publishes null routing before observers run.
    // Cut every rack output too, including autonomous plug-in generators.
    if (this._attached && !this._routing) {
      this._mains.gain.cancelScheduledValues(this.context.currentTime);
      this._mains.gain.setValueAtTime(0, this.context.currentTime);
      return;
    }
    const on = power.every(d => !d.bypassed && !(d.params.on === 0 || d.params.on === false));
    ramp(this._mains.gain, on ? 1 : 0, this.context.currentTime, RAMP_SECONDS);
  }

  /** Called by the engine with every message shortly before it is due (more than once). Units that can take notes back get it now, the others with the 'midi' event. */
  onMidi(event) {
    this._deliverEngineMidi(event, true);
  }

  _deliverEngineMidi(detail, ahead = false) {
    const parsed = validMidi(detail?.data);
    if (this._disposed || !parsed || this._midiRoutes.size === 0) return;
    const t = Number.isFinite(detail.timestamp) ? detail.timestamp : this.context.currentTime;
    this._deliver({ ...parsed, t, source: detail.source }, null, detail, ahead);
  }

  /**
   * @param {string|null} source the device that injected the message, null for the engine
   * @param {object} [event] the engine's own event, delivered once to each destination
   * @param {boolean} [ahead] the event is not due yet
   */
  _deliver(message, source, event = message, ahead = false) {
    let delivered = 0;
    for (const [destination, routes] of this._midiRoutes) {
      if (!carries(routes, source, message.status & 0x0f)) continue;
      const entry = this._entries.get(destination);
      if (!entry || typeof entry.adapter.midi !== 'function') continue;
      if (entry.bypassed && !endsNotes(message)) continue;
      const key = partKey(source, message.status & 0x0f);
      if (entry.sent.get(key)?.has(event) || (ahead && !entry.adapter.midiAhead)) continue;
      if (!entry.sent.has(key)) entry.sent.set(key, new WeakSet());
      entry.sent.get(key).add(event);
      this._trackHeld(entry, message, source, ahead);
      try { entry.adapter.midi(message); delivered += MAX_MIDI_MESSAGES_PER_EVENT; } catch { /* One faulty unit must not stop the others. */ }
    }
    return delivered;
  }

  /** Count the notes a device was sent and not yet told to release, per source and channel (one pitch can sound more than once), and when the last release that was sent ahead takes effect. */
  _trackHeld(entry, message, source, ahead) {
    const type = message.status & 0xf0, channel = message.status & 0x0f, pitch = message.d1;
    const key = partKey(source, channel);
    if (type === 0xb0 && endsNotes(message)) entry.held.delete(key);
    if (type !== 0x80 && type !== 0x90) return;
    if (!entry.held.has(key)) entry.held.set(key, { source, channel, notes: new Map(), until: 0 });
    const held = entry.held.get(key), ends = endsNotes(message);
    const count = (held.notes.get(pitch) ?? 0) + (ends ? -1 : 1);
    if (count > 0) held.notes.set(pitch, count); else held.notes.delete(pitch);
    if (ends && ahead) held.until = Math.max(held.until, message.t);
  }

  /** Notes whose cable or source is gone will never get their note-off, or were sent ahead and must not play: end them now. Nothing is sent to a device that holds none. */
  _releaseLostNotes() {
    for (const [id, entry] of this._entries) {
      for (const [key, { source, channel, notes, until }] of entry.held) {
        if (carries(this._midiRoutes.get(id), source, channel)) continue;
        entry.held.delete(key);
        entry.sent.delete(key); // What is taken back here plays after all when the cable returns in time.
        if (!notes.size && until <= this.context.currentTime) continue;
        try { entry.adapter.midi({ status: 0xb0 | channel, d1: 123, d2: 0, t: this.context.currentTime }); } catch { /* One faulty unit must not stop the others. */ }
      }
    }
  }
}
