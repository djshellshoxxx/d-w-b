import { validateProject } from './project.js';
import { createGraph, updateMix, scheduleSynth, scheduleDrum, scheduleClick, encodeWav, voiceBus, clickBus, mediaBus, disposeGraph } from './synthesis.js';

import { readBridgeBundle } from './bridge-bundle.js';
import { mixPcmTracks } from './media.js';
import { decodeMediaMix } from './media-mix.js';

const SEQUENCE_BEATS = 8;
const EPSILON = 1e-8;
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
      if (entry.beat + EPSILON >= from && entry.beat < to - EPSILON) result.push({ ...entry, at: entry.beat });
    }
  } else {
    const length = loopEnd - loopStart;
    const firstCycle = Math.max(0, Math.floor((from - loopStart) / length));
    const lastCycle = Math.floor((to - loopStart) / length);
    for (let cycle = firstCycle; cycle <= lastCycle; cycle++) {
      for (const entry of entries) {
        if (entry.beat < loopStart || entry.beat >= loopEnd) continue;
        const at = entry.beat + cycle * length;
        if (at + EPSILON >= from && at < to - EPSILON) result.push({ ...entry, at });
      }
    }
  }
  return result.sort((a, b) => a.at - b.at);
}

function emit(target, type, detail) {
  target.dispatchEvent(new CustomEvent(type, { detail }));
}

export class AudioEngine extends EventTarget {
  /**
   * @param {{context?: BaseAudioContext}} [options] An owner page may hand in its
   *   single AudioContext; the engine then never closes it. Omitted: the engine
   *   creates and owns its own on first start (historical behaviour).
   */
  constructor(options = undefined) {
    super();
    this._adopted = options?.context ?? null;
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
  // The session controller must guard adoption, recovery and history before using
  // this API. No existing UI/peer command attaches media yet.
  get hasMedia() { return this._media !== null; }

  setProject(project, mediaBytes = undefined) {
    if (this._closed) throw new Error('This audio engine has been closed.');
    const next = validateProject(project);
    const prior = this.project;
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
      buffer = media && this.context ? this._makeMediaBuffer(this.context, media) : null;
    }
    if (media && next.transport.loop) throw new Error('Disable loop playback before attaching audio media.');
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
    if (this.context && (!prior || prior.settings.schedulerIntervalMs !== next.settings.schedulerIntervalMs)) this._startTimer();
    emit(this, 'statechange', this.getStats());
  }

  async _runningContext() {
    if (this._closed) throw new Error('This audio engine has been closed. Reload the page to open a new one.');
    if (!this.project) throw new Error('Load a project before starting audio.');
    if (!this.context) this._openContext();
    if (this.context.state !== 'running') {
      let timeout;
      try {
        await Promise.race([
          this.context.resume(),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Audio needs a user gesture. Press Play on the page that owns this session.')), 2000);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    if (this.context.state !== 'running') throw new Error('Audio is interrupted. Press Play again when the audio device is available.');
    return this.context;
  }

  // Creates (or adopts) the context and its graph. Requires a loaded project.
  _openContext() {
    let context = this._adopted;
    if (!context) {
      const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!Context) throw new Error('Web Audio is unavailable in this browser.');
      context = new Context({ latencyHint: 'interactive' });
    }
    this.context = context;
    this.graph = createGraph(this.context, this.project, true, this._routed ? { routed: true } : undefined);
    this._wireRouting();
    this.context.addEventListener('statechange', () => {
      if (this.context.state !== 'running' && (this.playing || this._voices.size || this._midiQueue.length)) {
        this._position = this._currentPosition();
        this.playing = false;
        this._operation++;
        this._cancelVoices();
      }
      emit(this, 'statechange', this.getStats());
    });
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
   */
  adoptContext(context) {
    if (this._closed) throw new Error('This audio engine has been closed.');
    if (!context || typeof context.createGain !== 'function') throw new TypeError('adoptContext needs an AudioContext.');
    if (this.context) {
      if (this.context === context) return;
      throw new Error('This engine already has an audio context.');
    }
    this._adopted = context;
    if (this.project) this._openContext();
  }

  /** Patchable handle of the current routed graph, or null when not routed. */
  get routing() {
    return this.graph?.routing ?? null;
  }

  /**
   * Opt in to rack routing: voices land on per-source buses and the channel
   * strips / master are no longer wired to the destination; `router` patches
   * them via `routing`. Playback is paused (rebuilding the graph drops voices).
   * `router.onRouting(routing)` is called whenever the routed graph is (re)built.
   * @param {{onRouting?: (routing: object|null) => void}} [router]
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
    if (this.playing) this.pause();
    else this._cancelVoices();
    disposeGraph(this.graph);
    this.graph = createGraph(this.context, this.project, true, this._routed ? { routed: true } : undefined);
    this._wireRouting();
    emit(this, 'statechange', this.getStats());
  }

  _startTimer() {
    clearInterval(this._timer);
    if (!this._closed && this.context) this._timer = setInterval(() => this._tick(), this.project.settings.schedulerIntervalMs);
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

  _makeMediaBuffer(context, mix) {
    const buffer = context.createBuffer(2, mix.length, mix.sampleRate);
    for (let channel = 0; channel < 2; channel++) buffer.getChannelData(channel).set(mix.getChannelData(channel));
    return buffer;
  }

  _scheduleMedia() {
    if (!this._media) return;
    const offset = this._anchorBeat * 60 / this.project.transport.bpm;
    const duration = this._media.length / this._media.sampleRate;
    if (offset >= duration) return;
    const context = this.context;
    this._mediaBuffer ??= this._makeMediaBuffer(context, this._media);
    const source = context.createBufferSource();
    source.buffer = this._mediaBuffer;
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
      end: this._anchorTime + duration - offset,
      cancel(now) {
        // Disconnect immediately, including if the audio clock is suspended.
        // A canceled media source must never overlap its successor.
        try { source.stop(now); } catch { /* Already ended. */ }
        cleanup();
      },
    };
    source.addEventListener('ended', cleanup, { once: true });
    try { source.start(this._anchorTime, offset); }
    catch (error) { cleanup(); throw error; }
    this._voices.add(voice);
  }

  _reanchor(position) {
    this._cancelVoices();
    const transport = this.project.transport;
    let start = position;
    if (transport.loop && (start < transport.loopStart || start >= transport.loopEnd)) start = transport.loopStart;
    if (!transport.loop && start >= this._endBeat()) start = 0;
    this._position = start;
    this._anchorBeat = start;
    this._cursor = start;
    this._anchorTime = this.context.currentTime + 0.025;
    try {
      this._scheduleMedia();
      this._tick();
    } catch (error) {
      this.playing = false;
      this._cancelVoices();
      throw error;
    }
  }

  async start() {
    if (this.playing) return;
    const operation = ++this._operation;
    await this._runningContext();
    if (operation !== this._operation || this._closed) return;
    this.playing = true;
    this._reanchor(this._position);
    emit(this, 'statechange', this.getStats());
  }

  pause() {
    this._operation++;
    this._position = this._currentPosition();
    this.playing = false;
    this._cancelVoices();
    emit(this, 'statechange', this.getStats());
  }

  stop() {
    this.pause();
    this._position = 0;
    emit(this, 'statechange', this.getStats());
  }

  seek(beat) {
    const endBeat = this.project ? this._endBeat() : SEQUENCE_BEATS;
    if (!Number.isFinite(beat) || beat < 0 || beat > endBeat) throw new Error(`Position must be between 0 and ${endBeat} beats.`);
    this._position = beat;
    if (this.playing) this._reanchor(beat);
    emit(this, 'statechange', this.getStats());
  }

  async preview(pitch, velocity = 0.8, duration = 0.3) {
    if (!Number.isInteger(pitch) || pitch < 0 || pitch > 127) throw new Error('Preview pitch must be a MIDI note number.');
    if (!Number.isFinite(velocity) || velocity <= 0 || velocity > 1) throw new Error('Preview velocity must be between 0 and 1.');
    if (!Number.isFinite(duration) || duration < 0.01 || duration > 10) throw new Error('Preview length must be between 0.01 and 10 seconds.');
    const operation = this._operation;
    await this._runningContext();
    if (operation !== this._operation || this._closed) return;
    const start = this.context.currentTime + 0.005;
    this._voices.add(scheduleSynth(this.context, voiceBus(this.graph, 'keys'), this.project.instrument, { pitch, velocity }, start, duration));
    this._queueMidi(pitch, velocity, start, start + duration, 'audition', 0);
    this._scheduledEvents++;
  }

  _queueMidi(pitch, velocity, start, end, source, channel) {
    this._midiQueue.push(
      { data: [0x90 | channel, pitch, Math.round(velocity * 127)], source, timestamp: start },
      { data: [0x80 | channel, pitch, 0], source, timestamp: end },
    );
    this._midiQueue.sort((a, b) => a.timestamp - b.timestamp);
  }

  _tick() {
    const context = this.context;
    if (!context || context.state !== 'running' || this._closed) return;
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
    for (const voice of this._voices) voice.cancel(now);
    this._voices.clear();
    this._midiQueue.length = 0;
    if (hadVoices) {
      for (const channel of [0, 9]) emit(this, 'midi', { data: [0xb0 | channel, 123, 0], source: 'sequence', timestamp: now });
    }
  }

  panic() {
    this.pause();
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
    this.stop();
    this._closed = true;
    clearInterval(this._timer);
    if (this.context && this.context.state !== 'closed' && !this._adopted) await this.context.close();
    this._media = null;
    this._mediaBuffer = null;
    emit(this, 'statechange', this.getStats());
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
