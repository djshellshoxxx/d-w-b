// Rack recorder host: the Recorder unit's real recording path inside the rack page. Rec arms the microphone (first press,
// a user gesture, exactly the existing rule); the next press records from the unit's own input (the adapter's `tap`: the
// armed microphone and/or whatever is cabled into the Line / Mic jacks) through the shared capture core
// (`src/recorder-core.js`, the same state machine as the standalone Recorder page). Stop finalizes the take and commits it:
//   1. to the recorder recovery record the standalone Recorder page uses (compare-and-swap token, active-take drafts), so the
//      take is safe on disk and shows up in the Recorder close-up for audition and WAV download;
//   2. to the Bridge project as one more track of its media mix, one whole-state project edit (Undo/Redo move it), when the
//      session allows (owner, combined recovery, Loop off, caps), else the unit says why and the take stays in (1).
// Failure rules are the page's: permission denied, no input, device lost (the take so far is kept), context suspended,
// page suspended, 60 s cap, stop with no data, storage quota or conflict (the take stays downloadable from memory).
// This is plain capture. Nothing measures or compensates input/output latency, so a take is not an aligned overdub
// (ROADMAP DW-050 stays Planned). Telemetry is real: sample-counted elapsed time, per-channel chunk peaks, state from
// the capture, the microphone adapter and the stores. Browser pieces are injected, so node tests use fakes. MIT licence.
import { RecorderCapture, RecorderKeeper } from '../../recorder-core.js';
import { RecorderRecoveryStore } from '../../core/recorder-recovery.js';
import { RecorderDraftStore } from '../../core/recorder-draft.js';
import { decodeMediaMix } from '../../core/media-mix.js';
import { buildMixWithTake, takeName, whyCannotAttach } from './recorder-attach.js';

/** Tray action id of the "Download WAV" button on a take that is not safely stored. */
export const DOWNLOAD_ACTION = 'download-take';
const DOWNLOAD_NAME = 'daewaeb-rack-take.wav';
const INPUT_PORTS = new Set(['in', 'mic']);

const seconds = value => (Number.isFinite(value) ? Math.round(value * 10) / 10 : 0);
const channelPeak = channel => {
  let peak = 0;
  for (let i = 0; i < channel.length; i++) { const v = Math.abs(channel[i]); if (v > peak) peak = v; }
  return Math.min(1, peak);
};
const peakOf = channels => channels.reduce((peak, channel) => Math.max(peak, channelPeak(channel)), 0);

/**
 * Audio cables patched into a recorder's Line or Mic jack.
 * @param {{cables?:Array<{to:{device:string,port:string}}>}|null} state
 * @param {string} deviceId
 * @returns {number}
 */
export function patchedInputs(state, deviceId) {
  return (state?.cables ?? []).filter(c => c?.to?.device === deviceId && INPUT_PORTS.has(c.to.port)).length;
}

/** Default WAV download (anchor click), used only when the page injects nothing else. */
function browserDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/**
 * The rack's recorder. One capture at a time across all Recorder units.
 */
export class RecorderHost {
  #deps;
  #capture;
  #keeper;
  #restoring = null;
  #starting = false;
  #deviceId = null;
  #stopped = false;
  #peaks = null;
  #pendingPeaks = null;
  #last = null;
  #recoveryError = '';
  #disposed = false;

  /**
   * @param {object} deps
   * @param {object} deps.audio AudioHost (`ensure`, `armInput`, `releaseInput`, `micStatus`, `runtime`, `context`)
   * @param {object} deps.session SessionHost (`writable`, `controller`, `can`, `perform`)
   * @param {()=>object|null} deps.getState rack state (devices and cables)
   * @param {(message:string, severity?:string, options?:{sticky?:boolean, action?:{id:string,label:string}})=>void} deps.notify
   * @param {()=>void} [deps.onProjectEdit] called after a take became a project edit (the Undo domain follows it)
   * @param {()=>{recovery:object, drafts:object}} [deps.createStores] storage objects (default: the IndexedDB stores the standalone page uses)
   * @param {object} [deps.captureEnv] capture environment (tests)
   * @param {(blob:Blob, filename:string)=>void} [deps.download]
   */
  constructor(deps) {
    this.#deps = { onProjectEdit: () => {}, download: browserDownload, ...deps };
    const make = deps.createStores ?? (() => ({ recovery: new RecorderRecoveryStore(), drafts: new RecorderDraftStore() }));
    const { recovery, drafts } = make();
    this.#keeper = new RecorderKeeper({
      recovery, drafts,
      hooks: {
        onRecovery: event => this.#onRecovery(event),
        onDraft: event => this.#onDraft(event)
      }
    });
    this.#capture = new RecorderCapture({
      ...(deps.captureEnv ? { env: deps.captureEnv } : {}),
      hooks: {
        onPhase: phase => {
          if (phase !== 'recording') return;
          this.#peaks = null; this.#pendingPeaks = null;
          this.#notify('Recording. Press Stop to finish (a take is limited to 60 seconds).', 'info');
        },
        onChunk: chunk => this.#onChunk(chunk),
        onEnd: end => this.#onEnd(end)
      }
    });
  }

  #notify(message, severity = 'info', options) {
    if (!this.#disposed) this.#deps.notify(message, severity, options);
  }

  // ---------------------------------------------------------------- keeper events (facts to words)

  #onRecovery(event) {
    if (event.kind === 'read-failed') {
      this.#notify(`Local take recovery is unavailable: ${event.error?.message ?? event.error}. A take will not be written to local recovery; download it after recording.`, 'warning', { sticky: true });
    } else if (event.kind === 'save-failed') this.#recoveryError = String(event.error?.message ?? event.error);
    else if (event.kind === 'no-baseline') this.#recoveryError = 'local recovery is unavailable on this page';
  }

  #onDraft(event) {
    if (event.kind === 'recovered') {
      this.#notify(`A partial recording (${event.take.frames} frames) from an earlier session is waiting. Open the Recorder close-up to download or discard it, then record again.`, 'warning', { sticky: true });
    } else if (event.kind === 'read-failed') {
      this.#notify(`Active-take recovery is unavailable: ${event.error?.message ?? event.error}. Recording still works.`, 'warning');
    } else if (event.kind === 'save-failed') {
      this.#notify(`Active-take recovery was not updated: ${event.error?.message ?? event.error}. Recording continues; the finished take is still saved normally.`, 'warning');
    } else if (event.kind === 'clear-failed') {
      this.#notify(`The partial recording could not be cleared: ${event.error?.message ?? event.error}. It will be offered in the Recorder close-up; download it if needed.`, 'warning', { sticky: true });
    }
  }

  // ---------------------------------------------------------------- capture events

  #onChunk({ session, channels }) {
    // Hold the loudest chunk until the next telemetry read: a chunk is ~45 ms, the faceplate reads every 100 ms.
    const peaks = channels.map(channelPeak);
    this.#pendingPeaks = this.#pendingPeaks && this.#pendingPeaks.length === peaks.length ? peaks.map((p, i) => Math.max(p, this.#pendingPeaks[i])) : peaks;
    this.#keeper.checkpointDraft(session);
  }

  #onEnd(end) {
    const stoppedHere = this.#deviceId;
    if (end.outcome === 'take') {
      const take = end.take;
      this.#stopped = true;
      this.#last = {
        take, frames: take.frames, sampleRate: take.sampleRate, channels: take.channels.length, seconds: take.frames / take.sampleRate,
        peak: peakOf(take.channels), reason: end.reason, deviceId: stoppedHere, committed: null, attached: null, note: ''
      };
      const lead = end.reason === 'limit' ? 'Recording reached the 60 second limit.'
        : end.reason === 'stopped' ? '' : `Recording interrupted (${end.reason}); the captured part is kept.`;
      if (lead) this.#notify(lead, 'warning');
      void this.#commit(end);
      return;
    }
    if (end.outcome === 'finalize-failed') {
      this.#notify(`The take could not be finalized: ${end.error?.message ?? 'unknown error'}.`, 'error', { sticky: true });
      void this.#keeper.retainFailed(end.session);
      return;
    }
    // Nothing kept: a cancel (Stop before any audio existed or before it arrived) or a failed start.
    this.#stopped = false;
    if (end.reason === 'stopped') this.#notify('Recording canceled: no audio was captured. The previous take is unchanged.', 'info');
    else this.#notify(`Recording could not run: ${end.reason}. The previous take is unchanged.`, 'error', { sticky: true });
  }

  async #commit(end) {
    const last = this.#last;
    const take = end.take;
    this.#recoveryError = '';
    let committed = false;
    try { committed = await this.#keeper.commit(end.session, take); } catch (error) { this.#recoveryError = String(error?.message ?? error); }
    last.committed = committed;
    const attach = await this.#attach(last);
    last.attached = attach.ok;
    last.note = attach.ok ? `Attached as "${attach.trackName}".` : attach.reason;
    const length = `${seconds(last.seconds)} s`;
    const download = { id: DOWNLOAD_ACTION, label: 'Download WAV' };
    // The notice slot holds one message: an interruption or the cap must not be lost when the result replaces it.
    const why = last.reason === 'limit' ? '60 second limit reached. ' : last.reason === 'stopped' ? '' : `Interrupted (${last.reason}). `;
    if (committed && attach.ok) {
      this.#notify(`${why}Take saved (${length}) and attached to the project as "${attach.trackName}". Undo removes it from the project. Plain capture: no latency alignment.`, why ? 'warning' : 'info');
    } else if (committed) {
      this.#notify(`${why}Take saved to local recovery (${length}): open the Recorder close-up to audition or download it. Not attached to the project: ${attach.reason}`, 'warning', { sticky: true, action: download });
    } else if (attach.ok) {
      this.#notify(`${why}Take attached to the project as "${attach.trackName}" (${length}), but not written to local recovery: ${this.#recoveryError || 'storage failed'}. Download a copy.`, 'warning', { sticky: true, action: download });
    } else {
      this.#notify(`${why}This take (${length}) is NOT saved: local recovery failed (${this.#recoveryError || 'storage failed'}) and it was not attached (${attach.reason}). Download it now.`, 'error', { sticky: true, action: download });
    }
  }

  /** Put the take into the project's media mix as one project edit. Never throws. */
  async #attach(last) {
    const { session } = this.#deps;
    const blocked = whyCannotAttach(session);
    if (blocked) return { ok: false, reason: blocked };
    const controller = session.controller;
    try {
      let current = null;
      try { current = controller.captureCheckpoint(controller.combinedStore).mediaBytes ?? null; } catch (error) { return { ok: false, reason: String(error?.message ?? error) }; }
      const count = current ? decodeMediaMix(current).tracks.length : 0;
      const wav = await last.take.wav.arrayBuffer();
      const built = await buildMixWithTake(current, wav, takeName(count));
      const done = await session.perform(() => controller.attachMix(new Blob([built.bytes])), { name: 'attachMix', exclusive: true });
      if (!done) return { ok: false, reason: 'The project did not accept the audio (see the message above). The take is not attached.' };
      this.#deps.onProjectEdit();
      return { ok: true, trackName: built.trackName };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  }

  // ---------------------------------------------------------------- keys

  async #ensureRestored() {
    this.#restoring ??= this.#keeper.restore();
    await this.#restoring;
  }

  /**
   * The Rec key. Not recording: arm the microphone (first press) or, with the microphone armed or a cable patched into the
   * unit, start recording (next press).
   * @param {{id:string}} device
   * @returns {Promise<boolean>} whether the key did something
   */
  async rec(device) {
    const { audio, session } = this.#deps;
    if (!session.writable) { this.#notify('This page is a viewer; it cannot use the microphone.', 'warning'); return false; }
    if (this.#capture.active || this.#starting) return true;
    const mic = audio.micStatus()[device.id];
    if (mic === 'live' || patchedInputs(this.#deps.getState(), device.id) > 0) return this.#begin(device);
    this.#stopped = false;
    void this.#ensureRestored();
    const status = await audio.armInput(device.id);
    if (status === 'denied') this.#notify('Microphone access was denied. Allow it in the browser to record.', 'warning');
    else if (status === 'unsupported') this.#notify('This browser cannot capture the microphone here.', 'warning');
    else if (status === 'live') this.#notify('Microphone armed. Press Rec again to record, Stop to finish.', 'info');
    else this.#notify('The microphone could not be opened. Check the input device and press Rec again.', 'warning');
    return true;
  }

  async #begin(device) {
    const { audio } = this.#deps;
    this.#starting = true;
    try {
      if (!(await audio.ensure()) && audio.context?.state !== 'running') {
        this.#notify('The audio engine is not running yet. Press Rec again once audio has started.', 'warning');
        return false;
      }
      await this.#ensureRestored();
      if (this.#capture.active || this.#disposed) return true;
      const keeper = this.#keeper;
      if (keeper.draftTake) { this.#notify('A partial recording from an earlier session is waiting. Open the Recorder close-up to download or discard it first.', 'warning'); return false; }
      if (!keeper.canStart) { this.#notify('The previous take is still being saved. Press Rec again in a moment.', 'info'); return false; }
      const tap = audio.runtime?.getAdapter?.(device.id)?.tap;
      if (!tap || !audio.context) { this.#notify('The recorder unit has no live audio input yet.', 'warning'); return false; }
      const micAtStart = audio.micStatus()[device.id] === 'live';
      const health = () => (micAtStart && audio.micStatus()[device.id] !== 'live' ? 'Input disconnected' : null);
      this.#deviceId = device.id;
      this.#stopped = false;
      this.#peaks = null; this.#pendingPeaks = null;
      void this.#capture.start({ tap: { context: audio.context, node: tap, health } });
      return true;
    } finally { this.#starting = false; }
  }

  /**
   * The Stop key: end a recording (the take is kept and committed); with nothing recording, let the microphone go.
   * @param {{id:string}} device
   * @returns {boolean}
   */
  stop(device) {
    if (this.#capture.active && this.#deviceId === device.id) { this.#capture.stop(); return true; }
    this.#stopped = false;
    this.#deps.audio.releaseInput(device.id);
    return true;
  }

  /**
   * Tray action handler.
   * @param {string} id
   * @returns {boolean} whether the id was this host's
   */
  action(id) {
    if (id !== DOWNLOAD_ACTION) return false;
    if (!this.#last) { this.#notify('There is no take to download.', 'info'); return true; }
    this.#deps.download(this.#last.take.wav, DOWNLOAD_NAME);
    this.#notify('WAV download requested. Verify the file before closing.', 'info');
    return true;
  }

  /**
   * The rack changed: a capture whose unit is gone ends and keeps what it has.
   * @param {{devices?:Array<{id:string}>}} state
   */
  sync(state) {
    if (this.#capture.active && !(state?.devices ?? []).some(d => d.id === this.#deviceId)) this.#capture.interrupt('The Recorder unit was removed');
  }

  /**
   * Recorder telemetry for every Recorder unit (the `live.recorders` input of `buildLive`): only values really read.
   * @returns {Record<string, object>}
   */
  snapshots() {
    const state = this.#deps.getState();
    const out = Object.create(null);
    for (const device of state?.devices ?? []) if (device.kind === 'recorder') out[device.id] = this.#telemetry(device, state);
    return out;
  }

  #telemetry(device, state) {
    const mic = this.#deps.audio.micStatus()[device.id];
    const t = { inputs: Math.min(64, patchedInputs(state, device.id) + (mic === 'live' ? 1 : 0)) };
    const mine = this.#deviceId === device.id;
    const session = this.#capture.session;
    if (this.#capture.active && mine && session?.take) {
      const take = session.take;
      t.state = 'recording';
      t.elapsedSec = take.frames / take.sampleRate;
      if (take.channels.length) t.channels = take.channels.length;
      if (this.#pendingPeaks) { this.#peaks = this.#pendingPeaks; this.#pendingPeaks = null; }
      if (this.#peaks) {
        if (this.#peaks.length === 2) { t.peakL = Math.min(4, this.#peaks[0]); t.peakR = Math.min(4, this.#peaks[1]); t.peak = Math.max(t.peakL, t.peakR); } else t.peak = Math.min(4, this.#peaks[0] ?? 0);
      }
    } else if (mine && this.#stopped && this.#last) {
      if (!['denied', 'error', 'unsupported'].includes(mic)) t.state = 'stopped';
      t.elapsedSec = this.#last.seconds;
      t.channels = this.#last.channels;
    }
    return t;
  }

  /**
   * Plain facts for the page's test API.
   * @returns {object}
   */
  report() {
    const last = this.#last;
    return {
      phase: this.#capture.phase, deviceId: this.#deviceId, busy: this.#keeper.saving, partialWaiting: Boolean(this.#keeper.draftTake),
      lastTake: last ? {
        frames: last.frames, sampleRate: last.sampleRate, channels: last.channels, seconds: last.seconds, peak: last.peak,
        reason: last.reason, committed: last.committed, attached: last.attached, note: last.note
      } : null
    };
  }

  /**
   * The page is going away. A suspended (back/forward cache) page keeps the captured part; a closing page releases at once
   * (the active-take draft is what survives).
   * @param {{persisted?:boolean}} [options]
   */
  dispose({ persisted = false } = {}) {
    if (this.#disposed) return;
    if (persisted) this.#capture.interrupt('Page suspended'); else this.#capture.abandon();
    this.#disposed = true;
  }
}
