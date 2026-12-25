// Portable recorder core: the capture state machine and the take keeper, with no DOM and no globals read at import.
// Everything the browser provides (AudioContext, getUserMedia, the worklet, timers, the two IndexedDB stores) is
// injected, so node tests drive it with fakes and two very different pages use the same logic:
//   * the standalone Recorder page (`src/recorder.js`) owns its AudioContext and microphone stream (device source);
//   * the rack's Recorder unit (`src/rack/app/recorder-host.js`) records from a node of the rack's own context (tap
//     source: the adapter's line + mic sum) and never closes that context or stops the microphone the adapter owns.
// `RecorderCapture` is the capture side (setup, 60 s cap, finalize timeout, interruption and device-loss rules);
// `RecorderKeeper` is the commit side (finalized take recovery with compare-and-swap tokens, active-take draft
// checkpoints, partial-take retention). Texts are the callers' business: the core only reports structured events and
// the underlying error messages. Behaviour is moved from the page unchanged. MIT licence.
import { RecorderTake } from './core/recorder-take.js';
import { resumePreviewContext } from './core/media-preview.js';
import { draftCheckpointDue } from './core/recorder-draft.js';

/** Capture timing: how long to wait for the worklet to flush, and how often the input is polled while recording. */
export const CAPTURE_LIMITS = Object.freeze({ finalizeMs: 3000, watchMs: 100 });

/** Error text when the browser lacks what capture needs. */
export const UNSUPPORTED_MESSAGE = 'Recording requires a secure origin and AudioWorklet support.';
const SETUP_INTERRUPTED = 'Audio input or context interrupted during setup.';

/**
 * getUserMedia constraints for music capture: processing off, stereo preferred, an exact device when one is chosen.
 * @param {string} [deviceId]
 * @returns {MediaStreamConstraints}
 */
export function microphoneConstraints(deviceId) {
  return {
    audio: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}), channelCount: { ideal: 2 },
      echoCancellation: { ideal: false }, noiseSuppression: { ideal: false }, autoGainControl: { ideal: false }
    },
    video: false
  };
}

/**
 * The browser implementation of the capture environment. Looked up at call time (a page may install its fixtures
 * after the module loaded). `supported('tap')` needs only AudioWorklet; `supported('device')` also needs getUserMedia.
 * @param {object} [root] global object (tests pass a fake)
 * @returns {object} environment
 */
export function browserCaptureEnv(root = globalThis) {
  const Context = () => root.AudioContext || root.webkitAudioContext;
  return Object.freeze({
    supported: mode => Boolean(Context() && root.AudioWorkletNode && (mode === 'tap' || root.navigator?.mediaDevices?.getUserMedia)),
    createContext: () => new (Context())(),
    resume: resumePreviewContext,
    getUserMedia: constraints => root.navigator.mediaDevices.getUserMedia(constraints),
    addWorklet: context => context.audioWorklet.addModule(new URL('./recorder-worklet.js', import.meta.url)),
    createNode: (context, options) => new root.AudioWorkletNode(context, 'local-recorder', options),
    setTimeout: (fn, ms) => root.setTimeout(fn, ms),
    clearTimeout: handle => root.clearTimeout(handle),
    setInterval: (fn, ms) => root.setInterval(fn, ms),
    clearInterval: handle => root.clearInterval(handle)
  });
}

const liveTracks = stream => stream.getAudioTracks().filter(track => track.readyState === 'live');

/**
 * @typedef {object} CaptureEnd
 * @property {object} session the capture session (the key the keeper files its draft bookkeeping under)
 * @property {string} reason `stopped`, `limit` or the interruption / error text
 * @property {'stopped'|'limit'|'interrupted'} kind
 * @property {'take'|'finalize-failed'|'discarded'} outcome `take` = audio was kept and finalized (`take`),
 *   `finalize-failed` = audio existed but could not be encoded (`error`), `discarded` = nothing to keep
 * @property {{sampleRate:number, channels:Float32Array[], frames:number, wav:Blob}} [take]
 * @property {Error} [error]
 * @property {boolean} kept whether the caller asked to keep captured audio
 */

/**
 * One capture at a time. Hooks (all optional): `onPhase(phase, session)` with `requesting`, `recording`, `finalizing`;
 * `onChunk({session, take, channels})` after each validated PCM chunk (an exception here ends the capture as an
 * interruption, like any other invalid chunk); `onEnd(CaptureEnd)` exactly once per started capture, after release.
 */
export class RecorderCapture {
  #env;
  #hooks;
  #active = null;

  /**
   * @param {{env?: object, hooks?: object}} [options]
   */
  constructor({ env = browserCaptureEnv(), hooks = {} } = {}) {
    this.#env = env;
    this.#hooks = hooks;
  }

  /** True from `start()` until `onEnd` (including the setup and finalizing phases). */
  get active() { return this.#active !== null; }

  /** The current session or null. */
  get session() { return this.#active; }

  /** `idle`, `requesting`, `recording` or `finalizing`. */
  get phase() { return this.#active?.phase ?? 'idle'; }

  /**
   * Begin a capture. Everything before the first await runs synchronously (a caller inside a user gesture can rely on
   * that). Never rejects: a failed setup ends through `onEnd` with `outcome: 'discarded'` and the error text.
   * @param {{deviceId?: string, tap?: {context: BaseAudioContext, node: AudioNode, health?: ()=>string|null}}} [options]
   *   `tap` records from a node of an existing context (not owned, not closed); `health` returns a problem text while
   *   the input is lost (polled while recording and checked during setup), else null.
   * @returns {Promise<void>} settles when recording started or the capture ended
   */
  async start(options = {}) {
    if (this.#active) return;
    const env = this.#env;
    const hooks = this.#hooks;
    const tap = options.tap ?? null;
    const s = { phase: 'requesting', tap, ownsContext: !tap, stopping: false, reason: undefined };
    this.#active = s;
    hooks.onPhase?.('requesting', s);
    try {
      if (!env.supported(tap ? 'tap' : 'device')) throw new Error(UNSUPPORTED_MESSAGE);
      s.context = tap ? tap.context : env.createContext();
      s.take = new RecorderTake(s.context.sampleRate);
      await env.resume(s.context);
      if (this.#active !== s) return;
      if (tap) {
        const problem = tap.health?.();
        if (problem) throw new Error(problem);
      } else {
        const stream = await env.getUserMedia(microphoneConstraints(options.deviceId));
        if (this.#active !== s) { stream.getTracks().forEach(track => track.stop()); return; }
        s.stream = stream;
        for (const track of stream.getAudioTracks()) {
          track.addEventListener('ended', () => { if (this.#active === s) this.#finish(s, 'Input disconnected', true); }, { once: true });
        }
        if (!liveTracks(stream).length) throw new Error('No live input track.');
      }
      await env.addWorklet(s.context);
      if (this.#active !== s) return;
      if (s.context.state !== 'running' || (s.stream ? !liveTracks(s.stream).length : tap.health?.())) throw new Error(SETUP_INTERRUPTED);
      s.source = tap ? null : s.context.createMediaStreamSource(s.stream);
      s.input = tap ? tap.node : s.source;
      s.node = env.createNode(s.context, {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCountMode: 'max',
        processorOptions: { maxFrames: s.take.limit }
      });
      s.node.port.onmessage = event => {
        if (this.#active !== s) return;
        try {
          if (event.data.type === 'pcm') {
            s.take.append(event.data.channels);
            hooks.onChunk?.({ session: s, take: s.take, channels: event.data.channels });
          } else if (event.data.type === 'end') this.#finish(s, s.reason || event.data.reason, true);
        } catch (error) { this.#finish(s, error.message, true); }
      };
      s.node.onprocessorerror = () => this.#finish(s, 'Audio processor interrupted', true);
      s.check = () => {
        if (this.#active !== s) return;
        const lost = s.stream ? (s.stream.getAudioTracks().every(track => track.readyState === 'live') ? null : 'Input disconnected') : (tap.health?.() || null);
        if (lost) { this.#finish(s, lost, true); return; }
        if (s.context.state !== 'running') this.stop('Audio device interrupted');
      };
      // An owned context may use the property (nobody else listens); a shared one only gets a listener of ours.
      if (s.ownsContext) s.context.onstatechange = s.check;
      else s.context.addEventListener?.('statechange', s.check);
      // A stopped track may not dispatch ended (including explicit stop()). Check only during capture; the release
      // clears the timer on every exit path.
      s.contextWatch = env.setInterval(s.check, CAPTURE_LIMITS.watchMs);
      // The worklet emits only zeros. Connecting it keeps capture running; no microphone monitoring.
      s.input.connect(s.node);
      s.node.connect(s.context.destination);
      s.phase = 'recording';
      hooks.onPhase?.('recording', s);
    } catch (error) {
      if (this.#active === s) this.#finish(s, error.message, false);
    }
  }

  /**
   * Ask the capture to finish: the worklet flushes its last chunk and the take is kept. Before the input exists this
   * cancels (nothing is kept); on a context that is not running the captured chunks are kept at once.
   * @param {string} [reason] `stopped` by default; any other text ends as an interruption
   */
  stop(reason = 'stopped') {
    const s = this.#active;
    if (!s) return;
    if (!s.node) { this.#finish(s, reason, false); return; }
    // A suspended/closed context cannot be relied on to flush its worklet.
    // Release the input immediately and keep all complete PCM chunks already received.
    if (s.context.state !== 'running') { this.#finish(s, reason, true); return; }
    if (s.stopping) return;
    s.stopping = true;
    s.reason = reason;
    s.phase = 'finalizing';
    this.#hooks.onPhase?.('finalizing', s);
    try { s.node.port.postMessage('stop'); } catch { this.#finish(s, 'Capture finalization unavailable', true); return; }
    s.timer = this.#env.setTimeout(() => this.#finish(s, 'Capture finalization timed out', true), CAPTURE_LIMITS.finalizeMs);
  }

  /**
   * End the capture now and keep what was captured (device lost, page suspended, unit removed).
   * @param {string} reason shown to the user as the interruption text
   */
  interrupt(reason) {
    const s = this.#active;
    if (s) this.#finish(s, String(reason), true);
  }

  /** Release everything without a result (the page is going away and cannot finish or save anything). */
  abandon() {
    const s = this.#active;
    if (!s) return;
    this.#active = null;
    this.#release(s);
  }

  #release(s) {
    const env = this.#env;
    env.clearTimeout(s.timer);
    env.clearInterval(s.contextWatch);
    if (s.node) {
      s.node.port.onmessage = null;
      s.node.port.close();
      s.node.onprocessorerror = null;
      s.node.disconnect();
    }
    // A shared input node keeps its other connections: drop only the one into our worklet.
    if (s.tap) { if (s.node) { try { s.input.disconnect(s.node); } catch { /* Already disconnected. */ } } } else s.source?.disconnect();
    for (const track of s.stream?.getTracks() || []) track.stop();
    if (s.context) {
      if (s.ownsContext) {
        s.context.onstatechange = null;
        s.context.close().catch(() => {});
      } else if (s.check) s.context.removeEventListener?.('statechange', s.check);
    }
  }

  #finish(s, reason, keep = true) {
    if (this.#active !== s) return;
    this.#active = null;
    this.#release(s);
    const result = { session: s, reason, kind: reason === 'stopped' ? 'stopped' : reason === 'limit' ? 'limit' : 'interrupted', kept: keep };
    if (keep && s.take?.frames) {
      try { result.take = s.take.finish(); result.outcome = 'take'; } catch (error) { result.outcome = 'finalize-failed'; result.error = error; }
    } else result.outcome = 'discarded';
    this.#hooks.onEnd?.(result);
  }
}

/**
 * The commit side: the finalized-take recovery record and the active-take draft record, with the page's rules.
 * Storage objects are the `RecorderRecoveryStore` / `RecorderDraftStore` interface (`read`, `save(bytes, token)`,
 * and `discard(token)` for drafts). Hooks (all optional): `onChange()` after any gate flag changed, `onRecovery(event)`,
 * `onDraft(event)`. Events (all carry the facts, no text):
 *   recovery: `restored {take, recoveredPrevious}`, `empty`, `read-failed {error}`, `no-baseline`, `saving`,
 *             `save-failed {error}`, `saved`;
 *   draft:    `none`, `recovered {take, discardable}`, `read-failed {error}`, `saved {take}`, `save-failed {error}`,
 *             `cleared`, `clear-failed {error}`, `discarded`, `discard-failed {error}`, `unacknowledged`.
 */
export class RecorderKeeper {
  #recovery;
  #drafts;
  #hooks;
  #sessions = new WeakMap();
  #restoring = true;
  #saving = false;
  #knownBaseline = false;
  #recoveryToken = null;
  #draftAvailable = false;
  #draftToken = null;
  #draftTake = null;

  /**
   * @param {{recovery: object, drafts: object, hooks?: object}} options
   */
  constructor({ recovery, drafts, hooks = {} }) {
    if (!recovery || typeof recovery.read !== 'function' || typeof recovery.save !== 'function') throw new TypeError('A recovery store is required.');
    if (!drafts || typeof drafts.read !== 'function' || typeof drafts.save !== 'function' || typeof drafts.discard !== 'function') throw new TypeError('A draft store is required.');
    this.#recovery = recovery;
    this.#drafts = drafts;
    this.#hooks = hooks;
  }

  /** True until `restore()` has finished (the start gate is closed). */
  get restoring() { return this.#restoring; }
  /** True while a finished take (or a failed one's draft) is being written. */
  get saving() { return this.#saving; }
  /** The recovered or retained partial recording that blocks a new take until it is downloaded or discarded, else null. */
  get draftTake() { return this.#draftTake; }
  /** Whether the draft store works (discarding and checkpoints need it). */
  get draftAvailable() { return this.#draftAvailable; }
  /** Whether finalized takes may be written (the baseline token was read and no write failed since). */
  get knownBaseline() { return this.#knownBaseline; }
  /** A new capture may begin (not restoring, not saving, no partial recording waiting). */
  get canStart() { return !this.#restoring && !this.#saving && !this.#draftTake; }
  /** The discard control may act. */
  get canDiscard() { return !this.#restoring && !this.#saving && Boolean(this.#draftTake) && this.#draftAvailable; }

  #changed() { this.#hooks.onChange?.(); }
  #recoveryEvent(event) { this.#hooks.onRecovery?.(event); }
  #draftEvent(event) { this.#hooks.onDraft?.(event); }

  #session(s) {
    let record = this.#sessions.get(s);
    if (!record) this.#sessions.set(s, record = { pending: null, saved: null, frames: 0 });
    return record;
  }

  /**
   * Read both stores. Never throws; a store that cannot be read is reported and the other one still loads.
   * @returns {Promise<void>}
   */
  async restore() {
    this.#changed();
    try {
      const result = await this.#recovery.read();
      this.#recoveryToken = result.token;
      this.#knownBaseline = true;
      if (result.take) this.#recoveryEvent({ kind: 'restored', take: result.take, recoveredPrevious: Boolean(result.recoveredPrevious) });
      else this.#recoveryEvent({ kind: 'empty' });
    } catch (error) { this.#recoveryEvent({ kind: 'read-failed', error }); }
    try {
      const result = await this.#drafts.read();
      this.#draftToken = result.token;
      this.#draftAvailable = true;
      if (result.take) this.#showDraft(result.take);
      else this.#draftEvent({ kind: 'none' });
    } catch (error) { this.#draftEvent({ kind: 'read-failed', error }); } finally {
      this.#restoring = false;
      this.#changed();
    }
  }

  #showDraft(take) {
    this.#draftTake = take;
    this.#draftEvent({ kind: 'recovered', take, discardable: this.#draftAvailable });
  }

  /**
   * Called for every captured chunk: save the active take's first acknowledged second, then no more often than every
   * five seconds, one write in flight, never failing the capture (a failed write turns drafts off for this page).
   * @param {object} session capture session (`session.take` is the live `RecorderTake`)
   */
  checkpointDraft(session) {
    const record = this.#session(session);
    const take = session.take;
    if (!this.#draftAvailable || record.pending || !draftCheckpointDue(take.frames, take.sampleRate, record.frames || 0)) return;
    record.pending = (async () => {
      try {
        const checkpoint = take.checkpoint();
        const bytes = await checkpoint.wav.arrayBuffer();
        this.#draftToken = await this.#drafts.save(bytes, this.#draftToken);
        record.saved = checkpoint;
        record.frames = checkpoint.frames;
        this.#draftEvent({ kind: 'saved', take: checkpoint });
      } catch (error) {
        this.#draftAvailable = false;
        this.#draftEvent({ kind: 'save-failed', error });
      }
    })().finally(() => { record.pending = null; });
  }

  async #checkpoint(take) {
    if (!this.#knownBaseline) { this.#recoveryEvent({ kind: 'no-baseline' }); return false; }
    this.#recoveryEvent({ kind: 'saving' });
    try {
      this.#recoveryToken = await this.#recovery.save(await take.wav.arrayBuffer(), this.#recoveryToken);
      return true;
    } catch (error) {
      this.#knownBaseline = false;
      this.#recoveryEvent({ kind: 'save-failed', error });
      return false;
    }
  }

  /**
   * Commit a finalized take: write it as the recovery record, wait for any partial checkpoint still in flight, then
   * clear that partial (or keep it visible and blocking when the take could not be written or the clear failed).
   * @param {object} session the capture session the take came from
   * @param {{wav: Blob}} take the finalized take
   * @returns {Promise<boolean>} whether the take was written to the recovery record
   */
  async commit(session, take) {
    this.#saving = true;
    this.#changed();
    let committed = false;
    try {
      committed = await this.#checkpoint(take);
      const record = this.#session(session);
      await record.pending;
      if (record.saved) {
        if (committed && this.#draftAvailable) {
          try {
            this.#draftToken = await this.#drafts.discard(this.#draftToken);
            this.#draftEvent({ kind: 'cleared' });
          } catch (error) {
            this.#draftAvailable = false;
            this.#showDraft(record.saved);
            this.#draftEvent({ kind: 'clear-failed', error });
          }
        } else this.#showDraft(record.saved);
      }
      // Do not advertise a completed checkpoint while its partial-take cleanup is pending: reloading at that point
      // can recover the just-finalized draft and block a new take.
      if (committed) this.#recoveryEvent({ kind: 'saved' });
    } finally {
      this.#saving = false;
      this.#changed();
    }
    return committed;
  }

  /**
   * Finalization failed after a partial checkpoint may have been queued: keep the start gate closed until that write
   * settles, then expose the acknowledged draft instead of letting the next take replace it unseen.
   * @param {object} session
   * @returns {Promise<void>}
   */
  async retainFailed(session) {
    this.#saving = true;
    this.#changed();
    try {
      const record = this.#session(session);
      await record.pending;
      if (record.saved) this.#showDraft(record.saved);
      else this.#draftEvent({ kind: 'unacknowledged' });
    } finally {
      this.#saving = false;
      this.#changed();
    }
  }

  /**
   * Discard the retained partial recording (the caller confirms with the user first).
   * @returns {Promise<void>}
   */
  async discardDraft() {
    if (!this.canDiscard) return;
    this.#saving = true;
    this.#changed();
    try {
      this.#draftToken = await this.#drafts.discard(this.#draftToken);
      this.#draftTake = null;
      this.#draftEvent({ kind: 'discarded' });
    } catch (error) {
      this.#draftAvailable = false;
      this.#draftEvent({ kind: 'discard-failed', error });
    } finally {
      this.#saving = false;
      this.#changed();
    }
  }
}
