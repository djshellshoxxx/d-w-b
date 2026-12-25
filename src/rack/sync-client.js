// Rack sync client: the page-side half of the rack sync protocol (host: src/rack/app/rack-sync.js, docs:
// src/rack/app/README.md). A tool page that was opened as a close-up or pop-out of a session uses it to read the rack
// the owner page shows and to send commands that the owner runs through its own dispatcher (so they land in the rack's
// undo history, with the same validation as the chassis). No DOM, no globals except the injectable defaults:
// BroadcastChannel, a clock and timers are options, so node tests drive it over a fake bus. MIT licence.
//
// What it guarantees, and what it cannot:
//  - it never invents state: `state` is the last `rack-state` the owner sent, `status` says how fresh that is;
//  - a command resolves with the owner's answer (`{ok, error?, revision?}`) or a failure it can name locally
//    (not connected, invalid, rate-limited, timeout); it never throws and never rejects;
//  - the protocol itself carries no page identity: any same-origin page of the same session can say hello and send
//    commands, and only the owner page answers. A client cannot tell whether the page that embeds it is a viewer.
import { ENVELOPE, SYNC_LIMITS, channelName, envelope, isStructural, parseMessage, refuseCommand } from './app/rack-sync.js';
import { DEVICE_KINDS, ID_PATTERN, deepFreeze, getKind, mainPort } from './core/device-kinds.js';
import { MAX_DEVICES } from '../core/effects-layout.js';

/** Client-side timing and budget. The host allows `SYNC_LIMITS.perSecond` messages per sender; stay well below it. */
export const CLIENT_LIMITS = Object.freeze({
  helloMs: 1200, retryMs: 3000, probeMs: 5000, requestMs: 3000, maxPending: 64, perSecond: 80
});

/** Connection states. `connected`: a fresh state exists. `lost`: it did, but the owner stopped answering. */
export const STATUSES = Object.freeze(['idle', 'connecting', 'connected', 'unavailable', 'lost', 'closed']);

const KIND = /^[a-z][a-z0-9-]{0,31}$/;
const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code, error) => ({ ok: false, code, error });
const random = () => Math.random().toString(36).slice(2, 10);

/**
 * The rack sync client. Events: `status` (`detail: {status, previous}`), `state` (`detail: {revision, state, hostId}`).
 */
export class RackSyncClient extends EventTarget {
  #o;
  #channel = null;
  #id;
  #status = 'idle';
  #state = null;
  #revision = 0;
  #hostId = null;
  #timer = null;
  #awaiting = false;
  #seq = 0;
  #pending = new Map();
  #sent = [];
  #stats = { sent: 0, states: 0, ignored: 0, timeouts: 0, refused: 0 };

  /**
   * @param {object} options
   * @param {string} options.session safe session id (the same one the rack page uses)
   * @param {string} [options.kind] what this page is, `^[a-z][a-z0-9-]{0,31}$` (default `tool`)
   * @param {(name:string)=>{postMessage:Function, close:Function, onmessage:any}} [options.createChannel] BroadcastChannel factory
   * @param {()=>number} [options.now] monotonic clock (ms)
   * @param {{set:(fn:Function, ms:number)=>any, clear:(id:any)=>void}} [options.timers]
   * @param {string} [options.id] sender id
   * @param {Partial<typeof CLIENT_LIMITS>} [options.limits] timing overrides (tests)
   */
  constructor(options = {}) {
    super();
    if (typeof options.session !== 'string' || !ID_PATTERN.test(options.session)) throw new TypeError('A safe session id is required.');
    const kind = options.kind ?? 'tool';
    if (typeof kind !== 'string' || !KIND.test(kind)) throw new TypeError('The client kind must match ^[a-z][a-z0-9-]{0,31}$.');
    this.#o = {
      createChannel: name => new BroadcastChannel(name),
      now: () => performance.now(),
      timers: { set: (fn, ms) => setTimeout(fn, ms), clear: id => clearTimeout(id) },
      ...options,
      kind,
      limits: { ...CLIENT_LIMITS, ...(options.limits ?? {}) }
    };
    this.#id = options.id ?? `client-${random()}`;
    if (!ID_PATTERN.test(this.#id)) throw new TypeError('The sender id must match [A-Za-z0-9_-]{1,64}.');
  }

  get id() { return this.#id; }
  get session() { return this.#o.session; }
  get status() { return this.#status; }
  /** Last state the owner sent (deeply frozen) or null. Stays available while `status` is `lost`. */
  get state() { return this.#state; }
  /** Revision of {@link RackSyncClient#state}. */
  get revision() { return this.#revision; }
  /** Sender id of the page that sent the last state. */
  get hostId() { return this.#hostId; }
  get stats() { return { ...this.#stats, pending: this.#pending.size }; }

  /**
   * Open the channel and say hello. Returns false when BroadcastChannel is unavailable (status `unavailable`).
   * @returns {boolean}
   */
  start() {
    if (this.#channel) return true;
    if (this.#status === 'closed') return false;
    try { this.#channel = this.#o.createChannel(channelName(this.#o.session)); } catch { this.#channel = null; }
    if (!this.#channel) { this.#setStatus('unavailable'); return false; }
    this.#channel.onmessage = event => this.#receive(event?.data);
    this.#setStatus('connecting');
    this.#hello();
    return true;
  }

  /** Close the channel; pending commands resolve as `closed`. The client cannot be restarted. */
  stop() {
    this.#clearTimer();
    try { this.#channel?.close(); } catch { /* Already closed. */ }
    this.#channel = null;
    this.#awaiting = false;
    for (const [id, entry] of this.#pending) { this.#o.timers.clear(entry.timer); entry.resolve(fail('closed', 'The rack link was closed.')); this.#pending.delete(id); }
    this.#setStatus('closed');
  }

  /**
   * Send a rack command to the owner. Never rejects.
   * @param {object} command a rack command (see RACK_ARCHITECTURE.md section 3)
   * @param {{revision?:number}} [options] base revision for structural commands (default: the last one seen)
   * @returns {Promise<{ok:boolean, error?:string, code?:string, revision?:number}>}
   */
  send(command, options = {}) {
    const refused = refuseCommand(command);
    if (refused) { this.#stats.refused++; return Promise.resolve(fail('invalid', refused)); }
    if (this.#status !== 'connected' || !this.#channel) {
      this.#stats.refused++;
      return Promise.resolve(fail('not-connected', this.#status === 'lost' ? 'The rack stopped answering. Showing its last known state.' : 'No rack is answering for this session.'));
    }
    if (this.#pending.size >= this.#o.limits.maxPending) { this.#stats.refused++; return Promise.resolve(fail('busy', 'Too many commands are waiting for the rack.')); }
    if (this.#budget() < 1) { this.#stats.refused++; return Promise.resolve(fail('rate-limited', 'Too many changes at once. Try again in a moment.')); }
    const requestId = `q${++this.#seq}-${random()}`;
    const base = Number.isInteger(options.revision) && options.revision >= 0 && options.revision <= SYNC_LIMITS.maxRevision ? options.revision : this.#revision;
    return new Promise(resolve => {
      const timer = this.#o.timers.set(() => {
        if (!this.#pending.delete(requestId)) return;
        this.#stats.timeouts++;
        resolve(fail('timeout', 'The rack did not answer.'));
      }, this.#o.limits.requestMs);
      this.#pending.set(requestId, { resolve, timer });
      if (!this.#post('rack-command', { requestId, revision: base, command })) {
        this.#pending.delete(requestId);
        this.#o.timers.clear(timer);
        resolve(fail('not-connected', 'The rack link is closed.'));
      }
    });
  }

  /**
   * Set one device parameter (last write wins on the owner; one undo step in the rack history).
   * @param {string} id device id
   * @param {string} param parameter id
   * @param {number} value
   * @returns {Promise<{ok:boolean, error?:string, code?:string, revision?:number}>}
   */
  setParam(id, param, value) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id) || typeof param !== 'string' || !param || typeof value !== 'number' || !Number.isFinite(value)) {
      return Promise.resolve(fail('invalid', 'A device id, a parameter and a finite number are required.'));
    }
    return this.send({ type: 'setParam', id, param, value });
  }

  /**
   * Bypass or enable a device (explicit value, never a toggle, so a repeated click is harmless).
   * @param {string} id
   * @param {boolean} value true = bypassed
   * @returns {Promise<{ok:boolean, error?:string, code?:string, revision?:number}>}
   */
  bypass(id, value) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id) || typeof value !== 'boolean') return Promise.resolve(fail('invalid', 'A device id and a boolean are required.'));
    return this.send({ type: 'bypass', id, value });
  }

  // ------------------------------------------------------------------ internals

  #setStatus(next) {
    if (next === this.#status) return;
    const previous = this.#status;
    this.#status = next;
    this.dispatchEvent(new CustomEvent('status', { detail: { status: next, previous } }));
  }

  #clearTimer() {
    if (this.#timer !== null) this.#o.timers.clear(this.#timer);
    this.#timer = null;
  }

  #schedule(fn, ms) {
    this.#clearTimer();
    this.#timer = this.#o.timers.set(() => { this.#timer = null; fn(); }, ms);
  }

  /** Messages left in this second's budget (hellos count, like the host counts them). */
  #budget() {
    const now = this.#o.now();
    while (this.#sent.length && now - this.#sent[0] >= 1000) this.#sent.shift();
    return this.#o.limits.perSecond - this.#sent.length;
  }

  #post(type, fields) {
    if (!this.#channel) return false;
    try {
      this.#channel.postMessage(envelope(this.#o.session, this.#id, type, fields));
      this.#sent.push(this.#o.now());
      this.#stats.sent++;
      return true;
    } catch { return false; }
  }

  #hello() {
    if (!this.#channel) return;
    this.#awaiting = true;
    // Arm the deadline before posting: a channel may deliver the answer synchronously, which re-arms the probe.
    this.#schedule(() => this.#silent(), this.#o.limits.helloMs);
    this.#post('rack-hello', { kind: this.#o.kind });
  }

  /** No state arrived after a hello: nobody (owner) is answering. */
  #silent() {
    if (!this.#awaiting) return;
    this.#awaiting = false;
    this.#setStatus(this.#state ? 'lost' : 'unavailable');
    this.#schedule(() => this.#hello(), this.#o.limits.retryMs);
  }

  #answered() {
    this.#awaiting = false;
    this.#setStatus('connected');
    this.#schedule(() => this.#hello(), this.#o.limits.probeMs);
  }

  #receive(data) {
    const message = parseMessage(data, this.#o.session);
    if (!message || message.sender === this.#id) { this.#stats.ignored++; return; }
    if (message.type === 'rack-state') {
      if (message.to !== undefined && message.to !== this.#id) return;
      const { revision, state } = message;
      if (!Number.isInteger(revision) || revision < 0 || revision > SYNC_LIMITS.maxRevision || !isPlain(state)
        || !Array.isArray(state.devices) || !Array.isArray(state.cables) || state.devices.length > 64 || state.cables.length > 256) { this.#stats.ignored++; return; }
      // The state crossed a channel: a hostile one can be nested deeper than the stack. Ignore it instead of throwing out of the handler.
      let frozen;
      try { frozen = deepFreeze(state); } catch { this.#stats.ignored++; return; }
      this.#state = frozen;
      this.#revision = revision;
      this.#hostId = message.sender;
      this.#stats.states++;
      this.#answered();
      this.dispatchEvent(new CustomEvent('state', { detail: { revision, state: this.#state, hostId: this.#hostId } }));
      return;
    }
    if (message.type === 'rack-result') {
      if (message.to !== this.#id || typeof message.requestId !== 'string') return;
      const entry = this.#pending.get(message.requestId);
      if (!entry || typeof message.ok !== 'boolean') return;
      this.#pending.delete(message.requestId);
      this.#o.timers.clear(entry.timer);
      const revision = Number.isInteger(message.revision) ? message.revision : undefined;
      if (message.ok) entry.resolve({ ok: true, ...(revision === undefined ? {} : { revision }) });
      else entry.resolve({ ...fail('refused', typeof message.error === 'string' ? message.error.slice(0, 200) : 'The rack refused that command.'), ...(revision === undefined ? {} : { revision }) });
    }
  }
}

// ---------------------------------------------------------------------- effect devices of a rack state
// The rack stores Contour (`contour-eq`), Press (`press-compressor`) and Drift (`drift-delay`) as devices whose params
// are the same ids and ranges as the Effects page layout (`src/core/effects-layout.js` TYPES), because the descriptor
// table in device-kinds.js copies them. These helpers read a rack state defensively (the state crossed a channel).

/** rack kind -> Effects page type, for every effect descriptor (`contour-eq` -> `eq`, ...). */
export const EFFECT_KINDS = Object.freeze(Object.fromEntries(Object.values(DEVICE_KINDS).filter(d => typeof d.effect === 'string').map(d => [d.kind, d.effect])));

/**
 * The effect devices of a rack state, in the order the rack lists its devices. Unknown kinds, malformed ids and
 * duplicate ids are skipped; parameters are finite numbers clamped to the descriptor range (missing = initial).
 * @param {unknown} state a rack state (as received)
 * @returns {Array<{id:string, kind:string, effect:'eq'|'compressor'|'delay', bypassed:boolean, params:Record<string, number>}>}
 */
export function readEffectDevices(state) {
  if (!isPlain(state) || !Array.isArray(state.devices)) return [];
  const seen = new Set();
  const out = [];
  for (const device of state.devices.slice(0, 64)) {
    if (!isPlain(device) || typeof device.id !== 'string' || !ID_PATTERN.test(device.id) || seen.has(device.id)) continue;
    const effect = typeof device.kind === 'string' && Object.hasOwn(EFFECT_KINDS, device.kind) ? EFFECT_KINDS[device.kind] : null;
    if (!effect) continue;
    seen.add(device.id);
    const params = {};
    for (const [key, def] of Object.entries(getKind(device.kind).params)) {
      const value = isPlain(device.params) ? device.params[key] : undefined;
      params[key] = typeof value === 'number' && Number.isFinite(value) ? Math.min(def.max, Math.max(def.min, value)) : def.initial;
    }
    out.push({ id: device.id, kind: device.kind, effect, bypassed: device.bypassed === true, params });
  }
  return out;
}

/**
 * Signal order of effect devices, from the rack's cables: an audio cable from one effect's main output to another's
 * main input orders them (sidechain jacks are ignored); ties and unconnected devices keep the rack's device order.
 * A cycle (a delay loop) falls back to device order for what is left.
 * @param {unknown} state a rack state
 * @param {Array<{id:string, kind:string}>} [devices] result of {@link readEffectDevices}
 * @returns {string[]} device ids
 */
export function effectChain(state, devices = readEffectDevices(state)) {
  const order = new Map(devices.map((device, index) => [device.id, index]));
  const kinds = new Map(devices.map(device => [device.id, device.kind]));
  const next = new Map(devices.map(device => [device.id, new Set()]));
  const incoming = new Map(devices.map(device => [device.id, 0]));
  for (const cable of Array.isArray(state?.cables) ? state.cables : []) {
    const from = cable?.from, to = cable?.to;
    if (!isPlain(from) || !isPlain(to) || !order.has(from.device) || !order.has(to.device) || from.device === to.device) continue;
    if (from.port !== mainPort(kinds.get(from.device), 'out')?.id || to.port !== mainPort(kinds.get(to.device), 'in')?.id) continue;
    if (next.get(from.device).has(to.device)) continue;
    next.get(from.device).add(to.device);
    incoming.set(to.device, incoming.get(to.device) + 1);
  }
  const ready = devices.filter(device => incoming.get(device.id) === 0).map(device => device.id);
  const chain = [];
  const done = new Set();
  while (ready.length) {
    ready.sort((a, b) => order.get(a) - order.get(b));
    const id = ready.shift();
    chain.push(id);
    done.add(id);
    for (const target of next.get(id)) {
      incoming.set(target, incoming.get(target) - 1);
      if (incoming.get(target) === 0) ready.push(target);
    }
  }
  for (const device of devices) if (!done.has(device.id)) chain.push(device.id);
  return chain;
}

/**
 * A rack state as an Effects page layout (`validateLayout` shape): the effect devices (at most MAX_DEVICES, never an
 * id of `source`, which the layout reserves) in signal order. Plugin hosts and every other unit are left out.
 * @param {unknown} state a rack state
 * @returns {{version:1, view:'front', devices:Array<object>, chain:string[]}}
 */
export function layoutFromRack(state) {
  const devices = readEffectDevices(state).filter(device => device.id !== 'source').slice(0, MAX_DEVICES);
  const known = new Set(devices.map(device => device.id));
  const chain = effectChain(state, devices).filter(id => known.has(id));
  return {
    version: 1, view: 'front', chain,
    devices: devices.map(device => ({ id: device.id, kind: device.effect, bypassed: device.bypassed, collapsed: false, expanded: false, params: { ...device.params } }))
  };
}

export { ENVELOPE, channelName, isStructural };
