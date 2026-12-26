import { validateProject } from './project.js';
import { createGraph, updateMix, scheduleSynth, scheduleDrum, scheduleClick, encodeWav, voiceBus, clickBus, mediaBus, disposeGraph } from './synthesis.js';

import { readBridgeBundle } from './bridge-bundle.js';
import { mixPcmTracks } from './media.js';
import { decodeMediaMix } from './media-mix.js';

const SEQUENCE_BEATS = 8;
const EPSILON = 1e-8;
const TIMER_SLACK_SECONDS = 0.015; // How late a scheduler tick may be before MIDI sent ahead for it is late too.
const DRUM_PITCH = { kick: 36, snare: 38, hat: 42 };

export function positionAt(absoluteBeat, transport, endBeat = SEQUENCE_BEATS) {
  if (!transport.loop) return Math.max(0, Math.min(endBeat, absoluteBeat));
  const length = transport.loopEnd - transport.loopStart;
  return transport.loopStart + ((absoluteBeat - transport.loopStart) % length + length) % length;
}

/** Half-open scheduling windows prevent duplicate notes on adjacent ticks. */
export function eventsInWindow(project, from, to, includeClick = true, endBeat = SEQUENCE_BEATS) {
  if (!(to > from)) return [];
  const entries = [
    ...project.notes.map(note => ({ type: 'note', beat: note.beat, value: note })),
    ...project.drums.map(hit => ({ type: 'drum', beat: hit.beat, value: hit })),
  ];
  if (includeClick && project.transport.metronome) {
    for (let beat = 0; beat < (project.transport.loop ? SEQUENCE_BEATS : endBeat); beat++) {
      entries.push({ type: 'click', beat, value: { accent: beat % project.transport.beatsPerBar === 0 } });
    }
  }
  const result = [];
  const { loop, loopStart, loopEnd } = project.transport;
  if (!loop) {
    for (const entry of entries) {
      if (entry.beat >= from - EPSILON && entry.beat < to - EPSILON) result.push({ ...entry, at: entry.beat });
    }
  } else {
    const length = loopEnd - loopStart;
    // The lower-bound tolerance can admit a deferred event from the prior cycle.
    const firstCycle = Math.max(0, Math.floor((from - EPSILON - loopStart) / length));
    const lastCycle = Math.floor((to - loopStart) / length);
    for (let cycle = firstCycle; cycle <= lastCycle; cycle++) {
      for (const entry of entries) {
        if (entry.beat < loopStart || entry.beat >= loopEnd) continue;
        const at = entry.beat + cycle * length;
        if (at >= from - EPSILON && at < to - EPSILON) result.push({ ...entry, at });
      }
    }
  }
  return result.sort((a, b) => a.at - b.at);
}

function emit(target, type, detail) {
  target.dispatchEvent(new CustomEvent(type, { detail }));
}

function mediaBufferLength(mix, transport) {
  // Native looping clamps loopEnd to the buffer duration. Silence-pad short
  // media so its loop remains aligned with the composition's musical region.
  const loopFrames = transport.loop ? Math.ceil(transport.loopEnd * 60 / transport.bpm * mix.sampleRate) : 0;
  return Math.max(mix.length, loopFrames);
}

export class AudioEngine extends EventTarget {
  /** @param {{context?: BaseAudioContext}} [options] Context ownership stays with the caller when supplied. */
  constructor(options = undefined) {
    super();
    this._adopted = options?.context ?? null;
    this._adoptedClose = null;
    this._offContext = null;
    this._routed = false;
    this._router = null;
    this.context = null;
    this.project = null;
    this.graph = null;
    this.playing = false;
    this._closed = false;
    this._position = 0;
    this._anchorBeat = 0;
    this._anchorTime = 0;
    this._cursor = 0;
    this._voices = new Set();
    this._midiQueue = [];
    this._endingNotes = false;
    this._operation = 0;
    this._scheduledEvents = 0;
    this._lateTicks = 0;
    this._timer = null;
    this._meterData = new Float32Array(1024);
    this._media = null;
    this._mediaBuffer = null;
  }

  // Explicit bytes attach a validated, privately owned PCM mix; null detaches.
  // Omitted media preserves the current mix during ordinary composition edits.
  // The session controller guards adoption, recovery and history before using
  // this API; connected peers never own a separate media playback source.
  get hasMedia() { return this._media !== null; }

  setProject(project, mediaBytes = undefined) {
    if (this._closed) throw new Error('This audio engine has been closed.');
    const next = validateProject(project);
    const prior = this.project;
    const priorMedia = this._media;
    const priorBuffer = this._mediaBuffer;
    const priorContext = this.context;
    const position = this._currentPosition();
    const replaceMedia = mediaBytes !== undefined && (mediaBytes !== null || this._media !== null);
    let media = this._media;
    let buffer = this._mediaBuffer;
    if (replaceMedia) {
      if (mediaBytes === null) media = null;
      else {
        const decoded = decodeMediaMix(mediaBytes);
        media = mixPcmTracks(decoded.tracks, decoded.masterGain);
      }
      buffer = null;
    }
    if (media && this.context && (!buffer || buffer.length !== mediaBufferLength(media, next.transport))) {
      buffer = this._makeMediaBuffer(this.context, media, next.transport);
    }
    try {
      // Media replacement or tempo change invalidates pending audio starts as
      // well as live sources. Stop at zero rather than silently stretching PCM.
      if (replaceMedia || (media && prior && prior.transport.bpm !== next.transport.bpm)) {
        this._operation++;
        this.playing = false;
        this._position = 0;
        this._cancelVoices();
      }
      this._media = media;
      this._mediaBuffer = buffer;
      const timingChanged = prior && JSON.stringify(prior.transport) !== JSON.stringify(next.transport);
      const notesChanged = prior && (JSON.stringify(prior.notes) !== JSON.stringify(next.notes) || JSON.stringify(prior.drums) !== JSON.stringify(next.drums));
      this.project = next;
      if (this._adopted && !this.context) this._openContext();
      if (this.context && this.graph) updateMix(this.context, this.graph, next);
      if (this.playing && (timingChanged || notesChanged)) this._reanchor(position);
    } catch (error) {
      // A mix write or source allocation/start can fail after partial mutation.
      // Restore the authority the controller still owns, without restarting
      // audio or exposing the uncommitted project through a status event.
      this._operation++;
      this.playing = false;
      this.project = prior;
      this._media = priorMedia;
      this._mediaBuffer = this.context === priorContext ? priorBuffer : null;
      this._position = position;
      this._anchorBeat = position;
      this._cursor = position;
      this._anchorTime = this.context?.currentTime ?? 0;
      try {
        this._cancelVoices();
        if (prior && this.context && this.graph) updateMix(this.context, this.graph, prior, false);
      } catch (rollbackError) {
        // _cancelVoices may already own a pending retirement. Do not replace
        // that cleanup record with a null-context retirement.
        if (this.context) this._retireGraph(rollbackError);
      }
      emit(this, 'statechange', this.getStats());
      throw error;
    }
    if (this.context && (!prior || prior.settings.schedulerIntervalMs !== next.settings.schedulerIntervalMs)) this._startTimer();
    emit(this, 'statechange', this.getStats());
  }

  // Retire a graph whose parameters can no longer be restored. Do not reuse
  // its context or allow a new one until the old context has closed.
  _retireGraph(reason, context = this.context, graph = this.graph) {
    const voices = [...this._voices];
    const hadMidi = voices.length || this._midiQueue.length;
    const now = context?.currentTime ?? 0;
    const retirement = { state: 'closing', reason, promise: null };
    this._retirement = retirement;
    this._operation++;
    this.playing = false;
    this.context = null;
    this.graph = null;
    this._mediaBuffer = null;
    clearInterval(this._timer);
    this._timer = null;
    this._voices.clear();
    this._midiQueue.length = 0;
    this._offContext?.();
    this._offContext = null;
    // Disconnect every routed bus as well as the default outputs before notifying
    // the rack. An adopted context remains owned by its host, never closed here.
    disposeGraph(graph);
    try { this._router?.onRouting?.(null); } catch { /* Cleanup still owns the graph. */ }
    for (const voice of voices) {
      try { voice.cancel(now); } catch { /* Never prevent remaining cleanup. */ }
    }
    retirement.promise = Promise.resolve().then(async () => {
      try {
        if (context && context !== this._adopted && context.state !== 'closed') await context.close();
        retirement.state = 'closed';
      } catch (error) {
        retirement.state = 'failed';
        retirement.closeError = error;
      }
      if (this._retirement === retirement && !this._closed) emit(this, 'statechange', this.getStats());
    });
    if (hadMidi) this._allNotesOff(now);
    return retirement;
  }

  async _runningContext() {
    if (this._closed) throw new Error('This audio engine has been closed. Reload the page to open a new one.');
    if (!this.project) throw new Error('Load a project before starting audio.');
    if (this._retirement?.state === 'closing') throw new Error('Audio recovery is in progress. Press Play again after cleanup.');
    if (this._retirement?.state === 'failed') throw new Error('Audio recovery failed. Reload the page to open a new audio engine.');
    if (!this.context) {
      try { this._openContext(); }
      catch (error) { await this._retirement?.promise; throw error; }
    }
    const context = this.context;
    if (context.state !== 'running') {
      let timeout;
      try {
        await Promise.race([
          context.resume(),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Audio needs a user gesture. Press Play on the page that owns this session.')), 2000);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    if (this.context !== context || this._closed) throw new Error('Audio context changed while starting. Press Play again.');
    if (context.state !== 'running') throw new Error('Audio is interrupted. Press Play again when the audio device is available.');
    return context;
  }

  _openContext() {
    if (this._retirement?.state === 'closing') throw new Error('Audio recovery is in progress. Press Play again after cleanup.');
    if (this._retirement?.state === 'failed') throw new Error('Audio recovery failed. Reload the page to open a new audio engine.');
    let context = this._adopted;
    if (!context) {
      const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!Context) throw new Error('Web Audio is unavailable in this browser.');
      context = new Context({ latencyHint: 'interactive' });
    }
    let graph;
    try {
      graph = createGraph(context, this.project, true, this._routed ? { routed: true } : undefined);
      this.context = context;
      this.graph = graph;
      this._retirement = null;
      this._wireRouting();
    } catch (error) {
      this._retireGraph(error, context, graph ?? null);
      emit(this, 'statechange', this.getStats());
      throw error;
    }
    const onState = () => {
      if (this.context !== context || this._closed) return;
      if (context.state !== 'running' && (this.playing || this._voices.size || this._midiQueue.length)) {
        this._position = this._currentPosition();
        this.playing = false;
        this._operation++;
        try { this._cancelVoices(); } catch { /* Failed cancellation already retired the graph. */ }
      }
      emit(this, 'statechange', this.getStats());
    };
    context.addEventListener('statechange', onState);
    this._offContext = () => context.removeEventListener('statechange', onState);
    this._startTimer();
  }

  _wireRouting() {
    const routing = this.graph?.routing;
    if (!routing) return;
    routing.refreshMix = () => { if (this.project) updateMix(this.context, this.graph, this.project); };
    this._router?.onRouting?.(routing);
  }

  /**
   * Hand the engine the owner page's single AudioContext before any audio has
   * started. The engine will never close an adopted context.
   * @param {BaseAudioContext} context
   * @param {{close?:()=>Promise<void>}} [lifecycle] Host-owned terminal close delegate. The engine awaits it before releasing ownership.
   */
  adoptContext(context, lifecycle = {}) {
    if (this._closed) throw new Error('This audio engine has been closed.');
    if (!context || typeof context.createGain !== 'function') throw new TypeError('adoptContext needs an AudioContext.');
    if (lifecycle.close !== undefined && typeof lifecycle.close !== 'function') throw new TypeError('The context close delegate must be a function.');
    if (this._adopted && this._adopted !== context) throw new Error('This engine already has an audio context.');
    if (this.context && this.context !== context) throw new Error('This engine already has an audio context.');
    if (lifecycle.close) this._adoptedClose = lifecycle.close;
    if (this.context) {
      if (this.context === context) return;
      throw new Error('This engine already has an audio context.');
    }
    this._adopted = context;
    if (this.project) this._openContext();
  }

  /**
   * The host has closed the context it lent, but this engine stays usable (ownership ended, page still open). Drop
   * it, so the host can adopt a new one. After close() the adoption stays: the ownership drain needs its delegate.
   * @param {BaseAudioContext} context the closed context; any other one is ignored
   */
  releaseContext(context) {
    if (this._closed || !context || this._adopted !== context) return;
    if (this.context === context) this._retireGraph(new Error('The audio host closed its context.'));
    this._adopted = null;
    this._adoptedClose = null;
  }

  /** Patchable handle of the current routed graph, or null when not routed. */
  get routing() {
    return this.graph?.routing ?? null;
  }

  /**
   * Opt in to rack routing: voices land on per-source buses and the channel
   * strips / master are no longer wired to the destination; `router` patches
   * them via `routing`. Playback is paused (rebuilding the graph drops voices).
   * `router.onRouting(routing)` is called whenever the routed graph is (re)built,
   * `router.onMidi(event)` with every message shortly before it is due.
   * @param {{onRouting?: (routing: object|null) => void, onMidi?: (event: {data: number[], source: string, timestamp: number}) => void}} [router]
   * @returns {object|null} the routing handle, or null until a context exists
   */
  attachRouting(router = null) {
    if (this._closed) throw new Error('This audio engine has been closed.');
    if (!this.project) throw new Error('Load a project before attaching routing.');
    this._router = router;
    if (!this._routed) {
      this._routed = true;
      this._rebuildGraph();
    } else this._router?.onRouting?.(this.routing);
    return this.routing;
  }

  /** Restore the default master -> destination wiring. */
  detachRouting() {
    if (!this._routed) return;
    const router = this._router;
    this._routed = false;
    this._router = null;
    this._rebuildGraph();
    router?.onRouting?.(null);
  }

  _rebuildGraph() {
    if (!this.context || !this.graph) return;
    const context = this.context;
    try {
      if (this.playing) this.pause();
      else this._cancelVoices();
      // MIDI observers may have synchronously closed or retired this engine.
      if (this.context !== context || this._closed) return;
      disposeGraph(this.graph);
      this.graph = createGraph(context, this.project, true, this._routed ? { routed: true } : undefined);
      this._wireRouting();
    } catch (error) {
      this._retireSchedulingFailure(error, context);
      throw error;
    }
    emit(this, 'statechange', this.getStats());
  }

  _startTimer() {
    clearInterval(this._timer);
    if (!this._closed && this.context) this._timer = setInterval(() => {
      try { this._tick(); }
      catch { /* _tick retires the failed graph and publishes recovery status. */ }
    }, this.project.settings.schedulerIntervalMs);
  }

  _absoluteBeat() {
    if (!this.playing || !this.context) return this._position;
    return this._anchorBeat + Math.max(0, this.context.currentTime - this._anchorTime) * this.project.transport.bpm / 60;
  }

  _endBeat() {
    return this._media
      ? Math.max(SEQUENCE_BEATS, this._media.length / this._media.sampleRate * this.project.transport.bpm / 60)
      : SEQUENCE_BEATS;
  }

  _currentPosition() {
    if (!this.project || !this.playing) return this._position;
    return positionAt(this._absoluteBeat(), this.project.transport, this._endBeat());
  }

  _makeMediaBuffer(context, mix, transport = this.project.transport) {
    const buffer = context.createBuffer(2, mediaBufferLength(mix, transport), mix.sampleRate);
    for (let channel = 0; channel < 2; channel++) buffer.getChannelData(channel).set(mix.getChannelData(channel));
    return buffer;
  }

  _scheduleMedia(onContainedFailure) {
    if (!this._media) return;
    const transport = this.project.transport;
    const offset = this._anchorBeat * 60 / transport.bpm;
    const duration = this._media.length / this._media.sampleRate;
    if (!transport.loop && offset >= duration) return;
    const context = this.context;
    this._mediaBuffer ??= this._makeMediaBuffer(context, this._media);
    let source;
    try { source = context.createBufferSource(); }
    catch (error) {
      // Nothing has been connected to the output yet.
      onContainedFailure();
      throw error;
    }
    source.buffer = this._mediaBuffer;
    source.loop = transport.loop;
    if (transport.loop) {
      source.loopStart = transport.loopStart * 60 / transport.bpm;
      source.loopEnd = transport.loopEnd * 60 / transport.bpm;
    }
    source.connect(mediaBus(this.graph));
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      source.disconnect();
      this._voices.delete(voice);
    };
    const voice = {
      start: this._anchorTime,
      end: transport.loop ? Infinity : this._anchorTime + duration - offset,
      cancel(now) {
        // Disconnect immediately, including if the audio clock is suspended.
        // A canceled media source must never overlap its successor.
        try { source.stop(now); } catch { /* Already ended. */ }
        this.end = Math.min(this.end, now);
        cleanup();
      },
    };
    source.addEventListener('ended', cleanup, { once: true });
    try { source.start(this._anchorTime, offset); }
    catch (error) {
      // Only classify this failure as contained after disconnection succeeds.
      // If cleanup itself throws, the caller must retire the entire graph.
      cleanup();
      onContainedFailure();
      throw error;
    }
    this._voices.add(voice);
  }

  _reanchor(position, settleMix = false) {
    const context = this.context;
    const operation = this._operation;
    this._cancelVoices();
    // All-notes-off observers can synchronously Stop, Panic or close.
    // Never continue scheduling against a superseded operation or graph.
    if (this._closed || !this.playing || this.context !== context || operation !== this._operation) return;
    const transport = this.project.transport;
    let start = position;
    if (transport.loop && (start < transport.loopStart || start >= transport.loopEnd)) start = transport.loopStart;
    if (!transport.loop && start >= this._endBeat()) start = 0;
    this._position = start;
    this._anchorBeat = start;
    this._cursor = start;
    this._anchorTime = this.context.currentTime + 0.025;
    let mediaFailureContained = false;
    try {
      // Play begins with the accepted mix, even if a pre-play mute was still
      // fading on an already-running context. Seek/tempo reanchors keep smoothing.
      if (settleMix) updateMix(context, this.graph, this.project, false);
      this._scheduleMedia(() => { mediaFailureContained = true; });
      this._tick(false);
    } catch (error) {
      if (mediaFailureContained) {
        // The media source never connected, or was successfully disconnected.
        // Preserve the usable context and decoded buffer for an explicit retry.
        this.playing = false;
        this._cancelVoices();
      } else {
        // Allocation can throw after a source starts but before it is tracked.
        // Cancelling only registered voices cannot guarantee silence.
        this._retireSchedulingFailure(error, context, false);
      }
      throw error;
    }
  }

  async start() {
    if (this.playing) return;
    const operation = ++this._operation;
    await this._runningContext();
    if (operation !== this._operation || this._closed) return;
    this.playing = true;
    try { this._reanchor(this._position, true); }
    finally { emit(this, 'statechange', this.getStats()); }
  }

  pause() {
    this._operation++;
    this._position = this._currentPosition();
    this.playing = false;
    try { this._cancelVoices(); }
    finally { emit(this, 'statechange', this.getStats()); }
  }

  stop() {
    try { this.pause(); }
    finally {
      this._position = 0;
      emit(this, 'statechange', this.getStats());
    }
  }

  seek(beat) {
    const endBeat = this.project ? this._endBeat() : SEQUENCE_BEATS;
    if (!Number.isFinite(beat) || beat < 0 || beat > endBeat) throw new Error(`Position must be between 0 and ${endBeat} beats.`);
    this._position = beat;
    try { if (this.playing) this._reanchor(beat); }
    finally { emit(this, 'statechange', this.getStats()); }
  }

  async preview(pitch, velocity = 0.8, duration = 0.3) {
    if (!Number.isInteger(pitch) || pitch < 0 || pitch > 127) throw new Error('Preview pitch must be a MIDI note number.');
    if (!Number.isFinite(velocity) || velocity <= 0 || velocity > 1) throw new Error('Preview velocity must be between 0 and 1.');
    if (!Number.isFinite(duration) || duration < 0.01 || duration > 10) throw new Error('Preview length must be between 0.01 and 10 seconds.');
    const operation = this._operation;
    await this._runningContext();
    if (operation !== this._operation || this._closed) return;
    const context = this.context;
    const start = context.currentTime + 0.005;
    try {
      this._voices.add(scheduleSynth(context, voiceBus(this.graph, 'keys'), this.project.instrument, { pitch, velocity }, start, duration));
      this._queueMidi(pitch, velocity, start, start + duration, 'audition', 0);
      this._sendMidiAhead();
      this._scheduledEvents++;
    } catch (error) {
      this._retireSchedulingFailure(error, context);
      throw error;
    }
  }

  _queueMidi(pitch, velocity, start, end, source, channel) {
    // One note's end and the next one's start can be the same moment with different rounding. Give them one time and
    // send the note-off first, or a plugin starts the new note and releases it at once.
    for (const event of this._midiQueue) {
      if (event.data[1] !== pitch || (event.data[0] & 0x0f) !== channel) continue;
      const noteOn = event.data[0] >= 0x90;
      if (!noteOn && Math.abs(event.timestamp - start) < 1e-6) start = event.timestamp; // Not the other way round: the release may be on its way already.
      else if (noteOn && Math.abs(event.timestamp - end) < 1e-6) end = event.timestamp;
    }
    this._midiQueue.push(
      { data: [0x90 | channel, pitch, Math.round(velocity * 127)], source, timestamp: start },
      { data: [0x80 | channel, pitch, 0], source, timestamp: end },
    );
    this._midiQueue.sort((a, b) => a.timestamp - b.timestamp || (a.data[0] >= 0x90) - (b.data[0] >= 0x90));
  }

  /**
   * Show the router every message that will be due before the next tick, so that a plugin can play it on its sample. It sees a message once per tick
   * until the 'midi' event for it. An all-notes-off takes back what was shown and has not been played.
   */
  _sendMidiAhead() {
    if (!this.context || !this._router?.onMidi) return;
    const horizon = this.context.currentTime + this.project.settings.schedulerIntervalMs / 1000 + TIMER_SLACK_SECONDS;
    for (const event of this._midiQueue) {
      if (event.timestamp > horizon) break;
      this._router.onMidi(event);
    }
  }

  _retireSchedulingFailure(error, context, notify = true) {
    // Nested reanchor/tick handlers must not replace an existing retirement.
    if (!context || this.context !== context) return;
    this._position = this._currentPosition();
    this._retireGraph(error, context, this.graph);
    if (notify) emit(this, 'statechange', this.getStats());
  }

  _tick(notifyFailure = true) {
    const context = this.context;
    if (!context || context.state !== 'running' || this._closed) return;
    try {
      this._scheduleTick(context);
      this._sendMidiAhead();
    }
    catch (error) {
      this._retireSchedulingFailure(error, context, notifyFailure);
      throw error;
    }
  }

  _scheduleTick(context) {
    const now = context.currentTime;
    for (const voice of this._voices) {
      if (voice.end < now) this._voices.delete(voice);
    }
    while (this._midiQueue.length && this._midiQueue[0].timestamp <= now + 0.001) {
      emit(this, 'midi', this._midiQueue.shift());
    }
    if (!this.playing) return;
    const bpm = this.project.transport.bpm;
    const absoluteNow = this._absoluteBeat();
    const endBeat = this._endBeat();
    if (!this.project.transport.loop && absoluteNow >= endBeat) {
      this._position = endBeat;
      this.playing = false;
      emit(this, 'statechange', this.getStats());
      return;
    }
    let from = this._cursor;
    if (from < absoluteNow - 0.002) {
      // A backgrounded UI must not replay missed notes in a burst.
      this._lateTicks++;
      from = absoluteNow + 0.002;
    }
    const horizon = this._anchorBeat + Math.max(0, now + this.project.settings.lookaheadMs / 1000 - this._anchorTime) * bpm / 60;
    const to = this.project.transport.loop ? horizon : Math.min(horizon, endBeat);
    for (const event of eventsInWindow(this.project, from, to, true, endBeat)) {
      const when = Math.max(now + 0.002, this._anchorTime + (event.at - this._anchorBeat) * 60 / bpm);
      let voice;
      if (event.type === 'note') {
        const duration = event.value.duration * 60 / bpm;
        voice = scheduleSynth(context, voiceBus(this.graph, 'keys'), this.project.instrument, event.value, when, duration);
        this._queueMidi(event.value.pitch, event.value.velocity, when, when + duration, 'sequence', 0);
      } else if (event.type === 'drum') {
        voice = scheduleDrum(context, voiceBus(this.graph, 'drums'), event.value, when);
        this._queueMidi(DRUM_PITCH[event.value.voice], event.value.velocity, when, voice.end, 'sequence', 9);
      } else voice = scheduleClick(context, clickBus(this.graph), event.value.accent, when);
      this._voices.add(voice);
      this._scheduledEvents++;
    }
    this._cursor = Math.max(this._cursor, to);
  }

  _cancelVoices() {
    const now = this.context?.currentTime ?? 0;
    const hadVoices = this._voices.size || this._midiQueue.length;
    try {
      for (const voice of this._voices) voice.cancel(now);
    } catch (error) {
      // A failed envelope/voice cancellation must not leave the graph audible
      // or the MIDI queue live. Retirement attempts every remaining cleanup.
      this._retireGraph(error);
      throw error;
    }
    this._voices.clear();
    this._midiQueue.length = 0;
    if (hadVoices) this._allNotesOff(now);
  }

  _allNotesOff(now) {
    const nested = this._endingNotes;
    this._endingNotes = true;
    try {
      for (const channel of [0, 9]) emit(this, 'midi', { data: [0xb0 | channel, 123, 0], source: 'sequence', timestamp: now });
    } finally {
      this._endingNotes = nested;
    }
  }

  panic() {
    const idle = !this._voices.size && !this._midiQueue.length;
    this.pause();
    // Pausing says all notes off only when this engine has something to cancel. Panic says it anyway, for a plugin that holds a note of its own,
    // but not to a listener that calls Panic because it was just told so.
    if (idle && this.context && !this._endingNotes) this._allNotesOff(this.context.currentTime);
  }

  getStats() {
    const context = this.context;
    const measure = analyser => {
      if (!analyser || context?.state !== 'running') return 0;
      let peak = 0;
      analyser.getFloatTimeDomainData(this._meterData);
      for (const sample of this._meterData) peak = Math.max(peak, Math.abs(sample));
      return peak;
    };
    const trackPeaks = {};
    for (const [id, channel] of this.graph?.channels ?? []) trackPeaks[id] = measure(channel.analyser);
    const now = context?.currentTime ?? 0;
    return {
      state: this._closed ? 'closed' : !context ? 'idle' : context.state === 'running' ? 'running' : 'suspended',
      recoveryState: this._retirement?.state === 'closed' ? (this._closed ? 'none' : 'ready') : this._retirement?.state ?? 'none',
      playing: this.playing,
      beat: this._currentPosition(),
      bpm: this.project?.transport.bpm ?? 120,
      sampleRate: context?.sampleRate ?? null,
      baseLatency: Number.isFinite(context?.baseLatency) ? context.baseLatency : null,
      outputLatency: Number.isFinite(context?.outputLatency) ? context.outputLatency : null,
      activeVoices: [...this._voices].filter(voice => voice.start <= now && voice.end > now).length,
      peak: measure(this.graph?.analyser),
      trackPeaks,
      scheduledEvents: this._scheduledEvents,
      lateTicks: this._lateTicks,
    };
  }

  async close() {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    this._operation++;
    this.playing = false;
    this._position = 0;
    clearInterval(this._timer);
    this._timer = null;
    // Install the terminal-close promise before any retirement observer can
    // call close() again. A previously retired context remains authoritative
    // for resource cleanup until its closure actually completes.
    this._closePromise = Promise.resolve().then(async () => {
      const retirement = this._retirement;
      if (retirement) {
        await retirement.promise;
        if (retirement.state === 'failed') {
          emit(this, 'statechange', this.getStats());
          throw retirement.closeError;
        }
      }
      // The host owns an adopted context, but its confirmed terminal closure is
      // part of the controller's ownership drain. A failure must retain the lock.
      if (this._adoptedClose) await this._adoptedClose();
      this._media = null;
      this._mediaBuffer = null;
      emit(this, 'statechange', this.getStats());
    });
    if (this.context) this._retireGraph(new Error('Audio engine closed.'));
    emit(this, 'statechange', this.getStats());
    return this._closePromise;
  }
}

async function renderBuffer(project, media = null) {
  const OfflineContext = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!OfflineContext) throw new Error('Offline audio rendering is unavailable in this browser.');
  const secondsPerBeat = 60 / project.transport.bpm;
  const noteEnd = project.notes.reduce((max, note) => Math.max(max, (note.beat + note.duration) * secondsPerBeat + project.instrument.release), SEQUENCE_BEATS * secondsPerBeat);
  const duration = Math.max(noteEnd, SEQUENCE_BEATS * secondsPerBeat + 0.35) + 0.05;
  // Mix the validated media package without PCM16 quantization, then feed it
  // through the same master as the built-in instruments. Media begins at t=0,
  // plays once at its original speed, and may extend the eight-beat render.
  const mix = media ? mixPcmTracks(media.tracks, media.masterGain) : null;
  const sampleRate = 44100;
  const mediaFrames = mix ? Math.ceil(mix.length * sampleRate / mix.sampleRate) : 0;
  const context = new OfflineContext(2, Math.max(Math.ceil(duration * sampleRate), mediaFrames), sampleRate);
  const graph = createGraph(context, project);
  if (mix) {
    const buffer = context.createBuffer(2, mix.length, mix.sampleRate);
    for (let channel = 0; channel < 2; channel++) buffer.getChannelData(channel).set(mix.getChannelData(channel));
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(graph.master);
    source.start(0);
  }
  for (const note of project.notes) scheduleSynth(context, graph.channels.get('keys').input, project.instrument, note, note.beat * secondsPerBeat, note.duration * secondsPerBeat);
  for (const hit of project.drums) scheduleDrum(context, graph.channels.get('drums').input, hit, hit.beat * secondsPerBeat);
  // The monitoring click is deliberately excluded from musical exports/previews.
  return context.startRendering();
}

/** Export the eight-beat composition once, including note and drum tails. */
export async function renderWav(value) {
  return encodeWav(await renderBuffer(validateProject(value)));
}

/** Read-only offline render of a validated portable bundle. Never adopt it into live state. */
export async function renderBridgeBundleWav(file) {
  const { project, mix } = await readBridgeBundle(file);
  return { name: project.name, blob: encodeWav(await renderBuffer(project, mix)) };
}

/** Individual waveforms are pre-fader; master is the actual current mix. */
export async function renderTrackPreview(value, trackId) {
  const project = validateProject(value);
  if (!['keys', 'drums', 'master'].includes(trackId)) throw new Error('Unknown waveform channel.');
  if (trackId !== 'master') {
    project.master.gain = 1;
    for (const track of project.tracks) {
      track.gain = 1;
      track.pan = 0;
      track.mute = track.id !== trackId;
      track.solo = false;
    }
  }
  const buffer = await renderBuffer(project);
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index));
  const peaks = Array(512).fill(0);
  for (let bin = 0; bin < peaks.length; bin++) {
    const from = Math.floor(bin * buffer.length / peaks.length);
    const to = Math.floor((bin + 1) * buffer.length / peaks.length);
    for (let index = from; index < to; index++) {
      for (const channel of channels) peaks[bin] = Math.max(peaks[bin], Math.abs(channel[index]));
    }
  }
  return { peaks, duration: buffer.duration };
}
