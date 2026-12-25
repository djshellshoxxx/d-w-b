// Rack sync host: lets other same-origin pages (tool close-ups, pop-outs, a future viewer) see the rack and ask the
// owner page to change it. The owner page is the only writer. Transport is a BroadcastChannel named
// `daewaeb-rack:<session>`; every inbound message is checked for envelope, shape, size, sender and rate before it is
// looked at, and every command still passes the rack's own `applyCommand` validation in the owner. Clients are
// out of scope here; the protocol is documented in README.md. MIT licence.
import { isPlainObject } from '../core/patch-graph.js';

/** Envelope constants shared by every message. */
export const ENVELOPE = Object.freeze({ app: 'daewaeb', proto: 'rack', v: 1 });

/** Message types. `rack-hello`, `rack-command` travel client to host; `rack-state`, `rack-result` host to client. */
export const MESSAGE_TYPES = Object.freeze(['rack-hello', 'rack-state', 'rack-command', 'rack-result']);

/** Bounds applied to every inbound message. */
export const SYNC_LIMITS = Object.freeze({
  commandBytes: 64 * 1024, kindLength: 32, senders: 32, perSecond: 100, publishMs: 100, maxRevision: 2 ** 31 - 1, depth: 3,
  // Main-thread time a sender may spend in the owner's command handler per second, and all senders together. A message
  // count alone does not protect the owner: the limiter sees messages when it HANDLES them, so a burst that costs several
  // milliseconds each is spread over many seconds and never trips a per-second count.
  senderBudgetMs: 250, totalBudgetMs: 500, idleMs: 10000
});

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const KIND = /^[a-z][a-z0-9-]{0,31}$/;
const ENVELOPE_KEYS = ['app', 'proto', 'v', 'session', 'sender', 'type'];
const EXTRA_KEYS = Object.freeze({
  'rack-hello': ['kind'],
  'rack-command': ['requestId', 'revision', 'command'],
  'rack-state': ['to', 'revision', 'state'],
  'rack-result': ['to', 'requestId', 'ok', 'error', 'revision']
});
/** Commands that change the rack's structure: a remote client must send the revision it based them on. */
const STRUCTURAL = new Set(['addDevice', 'removeDevice', 'moveDevice', 'insertIntoChain', 'connect', 'disconnect', 'duplicate', 'group', 'ungroup', 'autoConnect', 'addCabinet', 'removeCabinet', 'setPlugin']);
/** Commands a remote client may never send. */
const FORBIDDEN = new Set(['restore']);

/**
 * BroadcastChannel name for a session.
 * @param {string} session safe session id
 * @returns {string}
 */
export const channelName = session => `daewaeb-rack:${session}`;

/**
 * Build an envelope.
 * @param {string} session
 * @param {string} sender
 * @param {string} type one of {@link MESSAGE_TYPES}
 * @param {object} [fields] type-specific fields
 * @returns {object}
 */
export const envelope = (session, sender, type, fields = {}) => ({ ...ENVELOPE, session, sender, type, ...fields });

/**
 * Walk a value and refuse anything that is not plain JSON data within the depth bound.
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {boolean}
 */
function plainJson(value, depth = 0) {
  if (depth > 12) return false;
  if (value === null || ['string', 'boolean'].includes(typeof value)) return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 2048 && value.every(item => plainJson(item, depth + 1));
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length <= 256 && keys.every(key => key !== '__proto__' && plainJson(value[key], depth + 1));
}

/**
 * The nesting of batch commands (a client may not send `batch` inside `batch` inside `batch` ...).
 * @param {object} command
 * @returns {number}
 */
function batchDepth(command) {
  if (command?.type !== 'batch' || !Array.isArray(command.commands)) return 0;
  return 1 + Math.max(0, ...command.commands.map(batchDepth));
}

/**
 * Why a remote command is refused, or null when it may be tried. The rack core validates the rest.
 * @param {unknown} command
 * @returns {string|null}
 */
export function refuseCommand(command) {
  if (!isPlainObject(command) || typeof command.type !== 'string' || command.type.length > 32) return 'Malformed command.';
  if (!plainJson(command)) return 'Malformed command.';
  if (JSON.stringify(command).length > SYNC_LIMITS.commandBytes) return 'Command too large.';
  if (batchDepth(command) > SYNC_LIMITS.depth) return 'Batch nested too deeply.';
  const types = [];
  const collect = c => { types.push(c?.type); if (c?.type === 'batch' && Array.isArray(c.commands)) c.commands.forEach(collect); };
  collect(command);
  if (types.some(type => FORBIDDEN.has(type))) return 'That command is not allowed from another page.';
  return null;
}

/**
 * True when a command (or any command inside a batch) changes the rack's structure.
 * @param {object} command
 * @returns {boolean}
 */
export function isStructural(command) {
  if (command?.type === 'batch' && Array.isArray(command.commands)) return command.commands.some(isStructural);
  return STRUCTURAL.has(command?.type);
}

/**
 * Check the shape of an inbound message. Pure; never throws. Returns the message when it is well formed for this
 * session, otherwise null. The BroadcastChannel is same-origin by construction, so the origin check is the
 * envelope: wrong `app`, `proto`, `v` or `session`, unknown keys and malformed fields are all rejected.
 * @param {unknown} data
 * @param {string} session
 * @returns {object|null}
 */
export function parseMessage(data, session) {
  if (!isPlainObject(data)) return null;
  const type = data.type;
  if (!MESSAGE_TYPES.includes(type)) return null;
  const allowed = new Set([...ENVELOPE_KEYS, ...EXTRA_KEYS[type]]);
  if (Object.keys(data).some(key => !allowed.has(key))) return null;
  if (data.app !== ENVELOPE.app || data.proto !== ENVELOPE.proto || data.v !== ENVELOPE.v || data.session !== session) return null;
  if (typeof data.sender !== 'string' || !ID.test(data.sender)) return null;
  if (type === 'rack-hello') return typeof data.kind === 'string' && KIND.test(data.kind) ? data : null;
  if (type === 'rack-command') {
    const ok = typeof data.requestId === 'string' && ID.test(data.requestId)
      && Number.isInteger(data.revision) && data.revision >= 0 && data.revision <= SYNC_LIMITS.maxRevision
      && refuseCommand(data.command) === null;
    return ok ? data : null;
  }
  return data;
}

/**
 * The rack sync host. Does nothing unless this page owns the session. Events: `peer` (`detail: {sender, kind}`).
 */
export class RackSyncHost extends EventTarget {
  #opts;
  #channel = null;
  #id;
  #revision = 0;
  #lastState = null;
  #timer = null;
  #peers = new Map();
  #windows = new Map();
  #stats = { accepted: 0, rejected: 0, commands: 0, refused: 0, throttled: 0 };
  #total = { start: 0, cost: 0 };

  /**
   * @param {object} options
   * @param {string} options.session safe session id
   * @param {()=>object|null} options.getState the rack as shown (project values overlaid)
   * @param {(command:object)=>{changed:boolean}} options.apply run a rack command through the page's own dispatcher (throws when refused)
   * @param {()=>boolean} options.isOwner true while this page owns the session and may change the rack
   * @param {(name:string)=>{postMessage:Function, close:Function, onmessage:any}} [options.createChannel] BroadcastChannel factory
   * @param {()=>number} [options.now] monotonic clock (ms)
   * @param {{set:Function, clear:Function}} [options.timers]
   * @param {string} [options.id] sender id of this host
   */
  constructor(options) {
    super();
    this.#opts = {
      createChannel: name => new BroadcastChannel(name),
      now: () => performance.now(),
      timers: { set: (fn, ms) => setTimeout(fn, ms), clear: id => clearTimeout(id) },
      ...options
    };
    this.#id = options.id ?? `host-${Math.random().toString(36).slice(2, 10)}`;
  }

  /** Revision of the shown rack (grows with every change). */
  get revision() { return this.#revision; }
  get id() { return this.#id; }
  get running() { return this.#channel !== null; }

  /** Message counters (accepted, rejected, commands, refused, throttled) for QA and the Studio panel. */
  get stats() { return { ...this.#stats, peers: this.#peers.size }; }

  /**
   * Open the channel (idempotent). Returns false when BroadcastChannel is unavailable.
   * @returns {boolean}
   */
  start() {
    if (this.#channel) return true;
    try { this.#channel = this.#opts.createChannel(channelName(this.#opts.session)); } catch { this.#channel = null; return false; }
    this.#channel.onmessage = event => this.#receive(event?.data);
    return true;
  }

  /** Close the channel and forget peers. */
  stop() {
    if (this.#timer !== null) this.#opts.timers.clear(this.#timer);
    this.#timer = null;
    try { this.#channel?.close(); } catch { /* Already closed. */ }
    this.#channel = null;
    this.#peers.clear();
    this.#windows.clear();
  }

  #send(type, fields) {
    if (!this.#channel) return;
    try { this.#channel.postMessage(envelope(this.#opts.session, this.#id, type, fields)); } catch { /* Channel closed. */ }
  }

  /**
   * Tell the host the shown rack may have changed. A new state object bumps the revision and is broadcast within
   * {@link SYNC_LIMITS.publishMs}; the same object does nothing.
   * @param {object|null} state
   */
  publish(state) {
    if (!state || state === this.#lastState) return;
    this.#lastState = state;
    this.#revision = Math.min(SYNC_LIMITS.maxRevision, this.#revision + 1);
    if (!this.#channel || this.#timer !== null || this.#peers.size === 0) return;
    this.#timer = this.#opts.timers.set(() => { this.#timer = null; this.#broadcast(); }, SYNC_LIMITS.publishMs);
  }

  #broadcast(to) {
    const state = this.#opts.getState();
    if (!state || !this.#opts.isOwner()) return;
    this.#send('rack-state', { ...(to ? { to } : {}), revision: this.#revision, state });
  }

  /**
   * Per-sender rate limit: at most SYNC_LIMITS.perSecond messages in any one second. Returns the sender's window (also the
   * place its handling time is booked, see {@link RackSyncHost}) or null when the message is over the limit. When the table
   * of senders is full, windows idle for SYNC_LIMITS.idleMs go first, then the oldest sender that never said hello (junk
   * senders must not keep a real client out), and only then is the newcomer refused.
   */
  #allow(sender) {
    const now = this.#opts.now();
    let window = this.#windows.get(sender);
    if (!window) {
      if (this.#windows.size >= SYNC_LIMITS.senders) {
        for (const [id, w] of this.#windows) if (now - w.start > SYNC_LIMITS.idleMs) { this.#windows.delete(id); this.#peers.delete(id); }
        if (this.#windows.size >= SYNC_LIMITS.senders) {
          const stranger = [...this.#windows].find(([id]) => !this.#peers.has(id));
          if (!stranger) return null;
          this.#windows.delete(stranger[0]);
        }
      }
      window = { start: now, count: 0, cost: 0 };
      this.#windows.set(sender, window);
    }
    if (now - window.start >= 1000) { window.start = now; window.count = 0; window.cost = 0; }
    window.count++;
    return window.count <= SYNC_LIMITS.perSecond ? window : null;
  }

  /** True while the shared handling-time budget of the current second has room. */
  #roomForCommand(window) {
    const now = this.#opts.now();
    if (now - this.#total.start >= 1000) { this.#total.start = now; this.#total.cost = 0; }
    return window.cost < SYNC_LIMITS.senderBudgetMs && this.#total.cost < SYNC_LIMITS.totalBudgetMs;
  }

  #receive(data) {
    // The sender is charged before the message is parsed, so garbage (and 64 KB commands that fail validation) cost the
    // sender its budget as well, not only the owner its time.
    const sender = isPlainObject(data) && typeof data.sender === 'string' && ID.test(data.sender) && data.sender !== this.#id ? data.sender : null;
    const window = sender ? this.#allow(sender) : null;
    if (!window) { this.#stats.rejected++; return; }
    const message = parseMessage(data, this.#opts.session);
    if (!message || !['rack-hello', 'rack-command'].includes(message.type)) { this.#stats.rejected++; return; }
    if (!this.#opts.isOwner()) { this.#stats.rejected++; return; }
    this.#stats.accepted++;
    if (message.type === 'rack-hello') {
      if (!this.#peers.has(message.sender) && this.#peers.size >= SYNC_LIMITS.senders) { this.#stats.rejected++; return; }
      this.#peers.set(message.sender, { kind: message.kind });
      this.#broadcast(message.sender);
      this.dispatchEvent(new CustomEvent('peer', { detail: { sender: message.sender, kind: message.kind } }));
      return;
    }
    this.#command(message, window);
  }

  #command(message, window) {
    const reply = (ok, error) => this.#send('rack-result', { to: message.sender, requestId: message.requestId, ok, ...(error ? { error } : {}), revision: this.#revision });
    this.#stats.commands++;
    if (!this.#peers.has(message.sender)) { this.#stats.refused++; reply(false, 'Say hello first.'); return; }
    if (!this.#roomForCommand(window)) { this.#stats.throttled++; reply(false, 'The rack is busy with other changes; try again in a moment.'); return; }
    if (isStructural(message.command) && message.revision !== this.#revision) { this.#stats.refused++; reply(false, 'The rack changed; reload it and try again.'); return; }
    const started = this.#opts.now();
    try {
      this.#opts.apply(message.command);
      reply(true);
    } catch (error) {
      this.#stats.refused++;
      reply(false, typeof error?.message === 'string' ? error.message.slice(0, 200) : 'The rack refused that command.');
    } finally {
      const spent = Math.max(0, this.#opts.now() - started);
      window.cost += spent;
      this.#total.cost += spent;
    }
  }
}
