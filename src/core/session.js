import { validateProject } from './project.js';
import { validateMediaControls } from './media-controls.js';

const APP = 'daewaeb';
// Version 1 clients would silently ignore completeness metadata. Require a
// matching version rather than allow a cached old client to omit media.
// Version 3 requires a transport-generation fence on playback intentions.
// Version 2 peers cannot safely participate after cancellation.
const VERSION = 3;
// Owner-side queue residence limit, not a cross-context cancellation guarantee.
const REQUEST_TIMEOUT_MS = 5000;
const isPlaybackStart = action => action === 'play' || action === 'preview';
const isCancellation = action => ['pause', 'stop', 'panic'].includes(action);
const validGeneration = value => Number.isSafeInteger(value) && value >= 0;
const now = () => performance.now();
const event = (target, type, detail) => target.dispatchEvent(new CustomEvent(type, { detail }));
const safeSession = value => /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : 'main';
export { safeSession };

function validEnvelope(message, session) {
  return message && message.app === APP && message.version === VERSION && message.session === session
    && typeof message.sender === 'string' && typeof message.type === 'string';
}

// Immutable, bounded JSON-shaped identity for successful
// payload-bearing requests. Do not bind replay of Play/Stop to a new deadline.
const MAX_REPLAY_BODY_UNITS = 512 * 1024;
const MAX_REPLAY_CACHE_UNITS = 1024 * 1024;
function replayBody(message) {
  if (message.action !== 'command' && message.action !== 'preview') return undefined;
  let remaining = MAX_REPLAY_BODY_UNITS, nodes = 16384;
  const path = new Set();
  const chunks = [];
  const add = text => {
    remaining -= text.length;
    if (remaining < 0) throw new TypeError('Request body exceeds replay identity limit.');
    chunks.push(text);
  };
  const encode = (value, depth = 0) => {
    if (--nodes < 0 || depth > 16) throw new TypeError('Request body exceeds replay identity limit.');
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      add(JSON.stringify(value));
      return;
    }
    if (typeof value === 'string') {
      if (value.length > remaining) throw new TypeError('Request body exceeds replay identity limit.');
      add(JSON.stringify(value));
      return;
    }
    if (!value || typeof value !== 'object' || path.has(value)) throw new TypeError('Invalid replay request body.');
    path.add(value);
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || value.length > nodes || Reflect.ownKeys(value).length !== value.length + 1)
        throw new TypeError('Invalid replay request array.');
      add('[');
      for (let i = 0; i < value.length; i++) {
        if (i) add(',');
        const d = Object.getOwnPropertyDescriptor(value, String(i));
        if (!d?.enumerable || !Object.hasOwn(d, 'value')) throw new TypeError('Invalid replay request array.');
        encode(d.value, depth + 1);
      }
      add(']');
    } else {
      if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new TypeError('Invalid replay request object.');
      const keys = Reflect.ownKeys(value);
      if (keys.length > nodes || keys.some(key => typeof key !== 'string' || key.length > remaining))
        throw new TypeError('Invalid replay request object.');
      keys.sort();
      add('{');
      for (const [i, key] of keys.entries()) {
        if (i) add(',');
        const d = Object.getOwnPropertyDescriptor(value, key);
        if (!d?.enumerable || !Object.hasOwn(d, 'value')) throw new TypeError('Invalid replay request object.');
        add(JSON.stringify(key)); add(':'); encode(d.value, depth + 1);
      }
      add('}');
    }
    path.delete(value);
  };
  // The command CAS revision is part of its identity; preview has no CAS.
  if (message.action === 'command') {
    if (!Number.isSafeInteger(message.revision) || message.revision < 0) throw new TypeError('Invalid command revision.');
    add(String(message.revision)); add(':');
  }
  // Preview's audio-domain ranges remain enforced by BridgeController.handleAction.
  // Here bind the exact JSON-shaped request, not a second copy of that policy.
  encode(message.payload);
  return chunks.join('');
}

/** One lock owner per same-origin session. Messages carry edits, never the audio clock. */
export class SessionHost extends EventTarget {
  constructor({ session = 'main', getSnapshot, onCommand, onAction }) {
    super();
    this.session = safeSession(session);
    this.id = crypto.randomUUID();
    this.epoch = crypto.randomUUID();
    this.getSnapshot = getSnapshot;
    this.onCommand = onCommand;
    this.onAction = onAction;
    this.peers = new Map();
    this.responses = new Map();
    this.inFlight = new Set();
    this.transportGeneration = 0;
    this.queue = Promise.resolve();
    this.active = false;
    this.closed = false;
  }

  async start(prepare = async () => {}) {
    if (this.closed) return false;
    if (this.active) return true;
    if (!navigator.locks || !globalThis.BroadcastChannel) {
      throw new Error('Connected sessions need Web Locks and BroadcastChannel on HTTPS or localhost. Standalone tools remain available.');
    }
    const acquired = await new Promise((resolve, reject) => {
      navigator.locks.request(`daewaeb:bridge:${this.session}`, { ifAvailable: true }, async lock => {
        if (!lock || this.closed) { resolve(false); return; }
        await new Promise(release => { this.release = release; resolve(true); });
      }).catch(reject);
    });
    if (!acquired || this.closed) return false;
    // Hold the lock while restoring the authoritative project. A peer must
    // never receive a welcome or pulse from an incompletely recovered owner.
    try {
      await prepare();
      if (this.closed) return false;
      this.channel = new BroadcastChannel(`daewaeb:session:${this.session}`);
      this.channel.onmessage = ({ data }) => this.receive(data);
      this.active = true;
      this.timer = setInterval(() => this.tick(), 500);
      this.tick();
      return true;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  send(type, values = {}, to) {
    this.channel?.postMessage({ app: APP, version: VERSION, session: this.session, sender: this.id, epoch: this.epoch, type, to, ...values, transportGeneration: this.transportGeneration });
  }

  receive(message) {
    if (!validEnvelope(message, this.session) || !this.active || (message.to && message.to !== this.id)) return;
    if (message.type === 'hello' && ['piano-roll', 'mixer'].includes(message.kind)) {
      this.peers.set(message.sender, { id: message.sender, kind: message.kind, state: 'connecting', lastSeen: now(), commands: 0, midiEvents: 0 });
      this.send('welcome', { snapshot: this.getSnapshot() }, message.sender);
      event(this, 'peers');
      return;
    }
    if (message.epoch !== this.epoch) return;
    const peer = this.peers.get(message.sender);
    if (!peer) return;
    if (message.type === 'bye') {
      peer.state = 'disconnected';
      event(this, 'peers');
      return;
    }
    // A disconnected peer must explicitly repeat the handshake before editing.
    if (peer.state === 'disconnected') return;
    peer.lastSeen = now();
    if (message.type === 'ready' || message.type === 'ping') {
      peer.state = 'connected';
      this.send('pulse', { stats: this.getSnapshot().stats, revision: this.getSnapshot().revision }, peer.id);
      event(this, 'peers');
    } else if (message.type === 'sync' && peer.state === 'connected') {
      this.send('snapshot', { snapshot: this.getSnapshot() }, peer.id);
    } else if (message.type === 'request' && peer.state === 'connected' && typeof message.requestId === 'string') {
      const receivedAt = now();
      const key = JSON.stringify([peer.id, message.requestId]);
      // Reserve before either queue can run. An urgent packet must not claim
      // the ID of an earlier queued edit/start, even before that work begins.
      if (this.inFlight.has(key)) return;
      this.inFlight.add(key);
      const run = () => this.handleRequest(message, peer, receivedAt, key);
      const report = error => event(this, 'error', error.message);
      // Cancellation must not wait for storage, edits or audio initialization.
      if (isCancellation(message.action)) void run().catch(report);
      else this.queue = this.queue.then(run).catch(report);
    }
  }

  async handleRequest(message, peer, receivedAt, key) {
    try {
      await this.completeRequest(message, peer, receivedAt, key, this.responses.get(key));
    } finally {
      this.inFlight.delete(key);
    }
  }

  async completeRequest(message, peer, receivedAt, key, cached) {
    let response, body;
    try {
      // A repeated hello replaces the peer record. Queued work from the
      // superseded handshake must not act, even if its old record was connected.
      if (!this.active || this.peers.get(peer.id) !== peer || peer.state !== 'connected' ||
          (cached && cached.peer !== peer)) throw new Error('Connection ended. Reconnect before editing.');
      // Replay only the outcome, never historical project or transport state.
      if (cached) {
        if (cached.action !== message.action) throw new Error('Request identifier already used for another action. Retry explicitly.');
        if (cached.ok && cached.body === null) throw new Error('Request outcome no longer verifiable. Reconnect to check current state.');
        if (cached.ok && cached.body !== replayBody(message))
          throw new Error('Request identifier already used for another payload. Retry explicitly.');
        const { peer: cachedPeer, action: cachedAction, body: cachedBody, ...outcome } = cached;
        this.send('response', { ...outcome, snapshot: this.getSnapshot() }, peer.id);
        return;
      }
      if (isPlaybackStart(message.action)) {
        // The deadline crosses pages, so it is wall-clock time. performance.timeOrigin is fixed per page
        // load: after a clock step, two pages never agree on it again. A small upper tolerance allows
        // timer precision differences; expiration remains strict.
        const remaining = message.deadline - Date.now();
        if (!Number.isFinite(message.deadline) || remaining <= 0 || remaining > REQUEST_TIMEOUT_MS + 10 ||
            now() - receivedAt >= REQUEST_TIMEOUT_MS) throw new Error('Queued playback expired before execution. Retry explicitly.');
        if (message.transportGeneration !== this.transportGeneration) throw new Error('Playback intent superseded. Retry explicitly.');
      }
      if (message.action === 'command') {
        if (now() - receivedAt >= REQUEST_TIMEOUT_MS) throw new Error('Queued edit expired before execution. Reconnect to check its current state.');
        if (message.revision !== this.getSnapshot().revision) throw new Error('Project changed in another page. Latest state loaded; please retry the edit.');
        body = replayBody(message);
        await this.onCommand(message.payload);
        peer.commands++;
      } else {
        if (isCancellation(message.action)) this.invalidateTransport();
        body = replayBody(message);
        await this.onAction(message.action, message.payload, peer);
        if (isPlaybackStart(message.action) && message.transportGeneration !== this.transportGeneration)
          throw new Error('Playback intent superseded during execution. Retry explicitly.');
        if (message.action === 'preview') peer.midiEvents++;
      }
      response = { requestId: message.requestId, ok: true, snapshot: this.getSnapshot() };
    } catch (error) {
      response = { requestId: message.requestId, ok: false, error: error.message, snapshot: this.getSnapshot() };
    }
    if (!cached) {
      const { snapshot, ...outcome } = response;
      this.responses.set(key, { peer, action: message.action, ...(outcome.ok ? {body} : {}), ...outcome });
      if (this.responses.size > 256) this.responses.delete(this.responses.keys().next().value);
      // Keep the existing 256-outcome window, even when older payload identities
      // must be discarded. A tombstone rejects a replay rather than re-executing
      // it or falsely acknowledging a changed payload. Bound retained string
      // code units; this is not a bound on all JS heap or incoming clone memory.
      let retained = 0;
      for (const entry of [...this.responses.values()].reverse()) {
        if (typeof entry.body !== 'string') continue;
        if (retained + entry.body.length > MAX_REPLAY_CACHE_UNITS) entry.body = null;
        else retained += entry.body.length;
      }
    }
    this.send('response', response, peer.id);
    event(this, 'peers');
  }

  // Also called by the local Bridge before cancellation or whole-state replacement.
  invalidateTransport() {
    this.transportGeneration++;
    // The generation is authoritative locally; failed notification must not
    // prevent the actual pause, stop, panic or owner-side replacement. Peers
    // learn the fence from subsequent messages; stale starts are rejected here.
    if (this.active) { try { this.send('transport-fence'); } catch { /* best effort */ } }
  }

  publish() { if (this.active) this.send('snapshot', { snapshot: this.getSnapshot() }); }

  tick() {
    const snapshot = this.getSnapshot();
    const timeout = snapshot.project.settings.heartbeatTimeoutMs;
    for (const peer of this.peers.values()) {
      if (peer.state !== 'disconnected' && now() - peer.lastSeen > timeout) peer.state = 'stale';
    }
    this.send('pulse', { stats: snapshot.stats, revision: snapshot.revision });
    event(this, 'peers');
  }

  disconnect(id) {
    const peer = this.peers.get(id);
    if (!peer) return;
    // Revocation is local authority, not contingent on notification delivery.
    peer.state = 'disconnected';
    try { this.send('disconnect', { reason: 'Detached from Bridge. Keep this snapshot or reconnect.' }, id); }
    catch { /* the revoked peer cannot act; it will time out */ }
    event(this, 'peers');
  }

  close(releaseAfter = null) {
    this.closed = true;
    // A courtesy broadcast must not prevent local teardown or lock release.
    if (this.active) { try { this.send('closed'); } catch { /* peers time out */ } }
    this.active = false;
    clearInterval(this.timer);
    this.channel?.close();
    this.channel = null;
    // Stop all peer access immediately, but keep the lock until an already
    // started owner transaction settles. Repeated close cannot release it early.
    const release = this.release;
    this.release = null;
    if (release) {
      if (releaseAfter) Promise.resolve(releaseAfter).then(release, release);
      else release();
    }
    for (const peer of this.peers.values()) peer.state = 'disconnected';
  }
}

export class SessionClient extends EventTarget {
  #mediaControls = null;

  constructor(kind, session = 'main') {
    super();
    this.kind = kind;
    this.session = safeSession(session);
    this.id = crypto.randomUUID();
    this.pending = new Map();
    this.mode = 'connecting';
    this.queue = Promise.resolve();
    this.lastSeen = now();
    this.revision = 0;
    this.transportGeneration = 0;
    this.localTransportGeneration = 0;
    this.timeout = 8000;
  }

  async connect() {
    if (!globalThis.BroadcastChannel) throw new Error('This browser does not support connected pages. Use the tool standalone.');
    this.channel = new BroadcastChannel(`daewaeb:session:${this.session}`);
    this.channel.onmessage = ({ data }) => this.receive(data);
    return new Promise((resolve, reject) => {
      this.resolveConnect = resolve;
      this.rejectConnect = reject;
      this.connectTimer = setTimeout(() => {
        this.lose('Bridge did not respond. Open the Bridge page, reload both pages if updated, then reconnect.');
      }, 4500);
      try { this.send('hello', { kind: this.kind }); }
      catch (error) { this.lose(error.message); }
    });
  }

  send(type, values = {}) {
    this.channel?.postMessage({ app: APP, version: VERSION, session: this.session, sender: this.id, epoch: this.epoch, type, to: this.host, ...values });
  }

  receive(message) {
    if (!validEnvelope(message, this.session) || (message.to && message.to !== this.id)) return;
    // A hello sent during locked owner recovery is not buffered by BroadcastChannel.
    // A newly active owner's pulse is a bounded opportunity to repeat the
    // handshake, without extending the original connection deadline.
    if (message.type === 'pulse' && this.mode === 'connecting' && !message.to) {
      this.send('hello', { kind: this.kind });
      return;
    }
    if (message.type === 'welcome' && this.mode === 'connecting') {
      this.host = message.sender;
      this.epoch = message.epoch;
      if (!validGeneration(message.transportGeneration)) { this.lose('Invalid transport generation. Reload both pages.'); return; }
      this.transportGeneration = message.transportGeneration;
      const channel = this.channel;
      try { this.accept(message.snapshot); } catch (error) { this.lose(error.message); return; }
      // Snapshot observers run synchronously and may close this client.
      if (this.mode !== 'connecting' || this.channel !== channel) return;
      try { this.send('ready'); } catch (error) { this.lose(error.message); return; }
      if (this.mode !== 'connecting' || this.channel !== channel) return;
      clearTimeout(this.connectTimer);
      this.mode = 'connected';
      let lastTick = now();
      this.timer = setInterval(() => {
        // Browsers throttle hidden pages. After a late tick the silence may be this page's own, so ping
        // and give the Bridge a full timeout from now; only punctual ticks can tell that it is gone.
        const late = now() - lastTick > 3000;
        lastTick = now();
        if (late) this.lastSeen = lastTick;
        if (now() - this.lastSeen > this.timeout) this.lose('Bridge heartbeat lost. Playback stays with its owner; edits are paused.');
        else this.send('ping');
      }, 1000);
      this.resolveConnect?.();
      this.resolveConnect = this.rejectConnect = null;
      event(this, 'status', 'Connected to Bridge');
      return;
    }
    if (message.sender !== this.host || message.epoch !== this.epoch || this.mode !== 'connected') return;
    if (!validGeneration(message.transportGeneration) || message.transportGeneration < this.transportGeneration) return;
    this.transportGeneration = message.transportGeneration;
    this.lastSeen = now();
    if (message.type === 'closed' || message.type === 'disconnect') {
      this.lose(message.reason || 'Bridge closed. Your last received project is preserved.');
    } else if (message.type === 'snapshot') {
      try { this.accept(message.snapshot); } catch (error) { this.lose(error.message); }
    } else if (message.type === 'pulse') {
      this.stats = message.stats;
      if (message.revision > this.revision) this.send('sync');
      event(this, 'stats', this.stats);
    } else if (message.type === 'response') {
      const pending = this.pending.get(message.requestId);
      if (!pending) return;
      this.pending.delete(message.requestId);
      clearTimeout(pending.timer);
      try { this.accept(message.snapshot); } catch (error) { pending.reject(error); this.lose(error.message); return; }
      if (message.ok) pending.resolve(); else pending.reject(new Error(message.error));
    }
  }

  accept(snapshot) {
    if (!snapshot || !Number.isSafeInteger(snapshot.revision)) throw new Error('Invalid Bridge snapshot.');
    if (snapshot.revision < this.revision) return;
    if (typeof snapshot.mediaAttached !== 'boolean') throw new Error('Bridge snapshot has no valid media completeness flag. Reload both pages.');
    const project = validateProject(snapshot.project);
    // Additive v2 metadata: cached hosts omit this field, keeping their
    // existing composition controls available. A present malformed field is
    // never treated as absence or permission to export an incomplete copy.
    const descriptor = Object.getOwnPropertyDescriptor(snapshot, 'mediaControls');
    if ((descriptor && (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value'))) ||
        (!descriptor && 'mediaControls' in snapshot)) throw new TypeError('Invalid Bridge media controls property.');
    let controls = descriptor && descriptor.value !== null ? validateMediaControls(descriptor.value) : null;
    if (controls !== null && !snapshot.mediaAttached) throw new TypeError('Media controls require attached media.');
    // A repeated revision can arrive in a cached response. Once a revision
    // is known to be incomplete, only a newer revision (or a new client
    // handshake) can establish that it is safe to export a complete copy.
    const mediaAttached = snapshot.mediaAttached ||
      (snapshot.revision === this.revision && this.mediaAttached === true);
    // Cached responses cannot rebase an active control view without a new
    // revision. Retain the already accepted metadata on equal-revision replay.
    if (snapshot.revision === this.revision && this.#mediaControls !== null) controls = this.#mediaControls;
    this.revision = snapshot.revision;
    this.mediaAttached = mediaAttached;
    this.#mediaControls = mediaAttached ? controls : null;
    this.timeout = project.settings.heartbeatTimeoutMs;
    this.stats = snapshot.stats;
    this.lastSeen = now();
    // Publish only after all client state agrees with the accepted snapshot.
    event(this, 'snapshot', { ...snapshot, project, mediaAttached, mediaControls:this.mediaControls });
  }

  get mediaControls() { return structuredClone(this.#mediaControls); }

  request(action, payload) {
    const requestedAt = now();
    // Wall-clock time for the host only. This page measures its own wait with the monotonic clock.
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    const urgent = isCancellation(action);
    // Capture the caller's intent before waiting behind earlier requests.
    // The envelope revision is still read when the command is sent.
    let ownedPayload;
    try { ownedPayload = structuredClone(payload); }
    catch (error) { return Promise.reject(error); }
    if (urgent) this.localTransportGeneration++;
    const localGeneration = this.localTransportGeneration;
    const transportGeneration = this.transportGeneration;
    const run = () => new Promise((resolve, reject) => {
      if (this.mode !== 'connected') { reject(new Error('Reconnect or detach before editing this project.')); return; }
      if (action === 'command' && now() - requestedAt >= REQUEST_TIMEOUT_MS) {
        reject(new Error('Queued edit expired before sending. Retry explicitly.')); return;
      }
      if (isPlaybackStart(action)) {
        if (now() - requestedAt >= REQUEST_TIMEOUT_MS) {
          reject(new Error('Queued playback expired before sending. Retry explicitly.')); return;
        }
        if (localGeneration !== this.localTransportGeneration || transportGeneration !== this.transportGeneration) {
          reject(new Error('Playback intent superseded before sending. Retry explicitly.')); return;
        }
      }
      const requestId = crypto.randomUUID();
      const expire = () => {
        const pending = this.pending.get(requestId);
        if (!pending) return;
        // Timer callbacks may run just before the advertised playback deadline.
        // Never report a timeout while the host can still start that playback.
        if (isPlaybackStart(action)) {
          const remaining = requestedAt + REQUEST_TIMEOUT_MS - now();
          if (remaining > 0) {
            pending.timer = setTimeout(expire, Math.max(1, Math.ceil(remaining)));
            return;
          }
        }
        this.pending.delete(requestId);
        reject(new Error('Bridge did not acknowledge the action. Reconnect to check its current state.'));
      };
      const timer = setTimeout(expire, REQUEST_TIMEOUT_MS);
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        this.send('request', { requestId, action, payload: ownedPayload, revision: this.revision,
          ...(isPlaybackStart(action) ? { transportGeneration, deadline } : {}) });
      } catch (error) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        reject(error);
      }
    });
    const operation = urgent ? run() : this.queue.then(run);
    if (!urgent) this.queue = operation.catch(() => {});
    return operation;
  }

  lose(reason) {
    clearTimeout(this.connectTimer);
    clearInterval(this.timer);
    this.mode = 'disconnected';
    this.rejectConnect?.(new Error(reason));
    this.resolveConnect = this.rejectConnect = null;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error(reason)); }
    this.pending.clear();
    event(this, 'status', reason);
    this.channel?.close();
    this.channel = null;
  }

  close() {
    // A closed channel can reject postMessage. Disconnect locally regardless.
    try { this.send('bye'); } catch { /* host times out this peer */ }
    this.lose('Detached. Local copy is stopped.');
  }
}
