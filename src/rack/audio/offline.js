// Offline render of the RACK graph (DW-051 "preview/export agreement"). Builds the same RackRuntime graph the live rack
// plays, but inside an OfflineAudioContext, schedules the project's notes and drums the way the live engine does, and
// renders what the Monitor unit sends to the speakers into a stereo PCM16 WAV with the existing writer (`encodeWav`).
//
//   const { blob, report } = await renderRackWav({ state, project, loadPlugin, pluginInfo, signal, onProgress });
//
// What is in the file: project keys and drums (through their MIDI cables), the mixer strips, the Contour EQ, Press compressor
// and Drift delay units, the patchbay routing, bundled WCLAP / WAM plug-ins (the host-contract offline recipe), an attached
// audio mix (through the Arranger unit), and the Monitor's level / mute / dim. What is not: microphone and line inputs, the
// Recorder and Audio Editor units (their audio is not part of the rack's live sound either) and the metronome click.
// A plug-in that cannot render offline (registry `offlineRender:false`), one that failed, or a placeholder is REPORTED in
// `report.warnings` and `report.plugins`; it is never dropped silently. `describeRackExport` is the same statement as pure
// data (no audio context), for the Export unit and `window.__dawRack`.
//
// Portable core: no DOM, no globals except the injectable context factory (default: the browser's OfflineAudioContext).
// Timing recipe (docs: src/plugins/host-contract.md "Offline rendering"): the render is cut into short chunks with
// `context.suspend(t)`; at every stop the MIDI for the next chunks is posted, `await instance.sync()` makes sure every plug-in
// has received it, then `context.resume()`. The same stops are where a render can be cancelled and where progress is read.
// Everything starts `preRoll` seconds late so cable fades and plug-in gates have settled; the pre-roll is cut from the result.
// An OfflineAudioContext cannot be aborted: a cancelled render disposes the runtime and every plug-in at the next stop and
// lets the (now silent) remainder finish, so the context ends 'closed' and nothing stays connected. MIT.
import { createGraph, disposeGraph, encodeWav, mediaBus, scheduleDrum, scheduleSynth, updateMix, voiceBus } from '../../core/synthesis.js';
import { PROJECT_LIMITS, validateProject } from '../../core/project.js';
import { RackRuntime } from './runtime.js';
import { createDefaultRegistry } from './adapters/index.js';
import { FALLBACK_DEPS, loadCoreDeps } from './core-deps.js';

/** Bounds of one render. */
export const OFFLINE_LIMITS = Object.freeze({
  minSampleRate: 8000,
  maxSampleRate: 96000,
  defaultSampleRate: 44100,
  /** Longest file (content + tail), seconds. */
  maxSeconds: 120,
  /** Silence in front of everything; cut from the result. */
  preRollSeconds: 0.05,
  /** Distance between the stops where MIDI is posted, cancel is checked and progress is read. */
  chunkSeconds: 0.5,
  /** Rendered after the project for a plug-in's own release / reverb tail. */
  pluginTailSeconds: 2,
  /** Longest tail added for echoes and plug-ins together. */
  maxTailSeconds: 10,
  /** How long a plug-in may take to load, and to answer a `sync()`. */
  pluginLoadMs: 40000,
  syncMs: 5000,
});

/**
 * The live engine starts its first event `anchorSeconds` (0.025) after the audio clock, which always stands on a whole frame. At
 * 44.1 kHz that is 1102.5 frames: every live voice starts half a frame off the sample grid, and Chromium then reads a noise source
 * (hi-hat, snare) between its samples, which measures 4.6 dB less energy between 8 and 20 kHz than the same voice started on a
 * whole frame (scripts/rack-export-qa.py shows both). The render starts its voices at the same fractional frame so the file and the
 * speakers agree; at rates where the anchor is a whole number of frames (48 kHz) the fraction is 0.
 * @param {number} sampleRate
 * @param {number} [anchorSeconds] default: the live engine's anchor (0.025 s)
 * @returns {number} fraction of a frame in [0, 1)
 */
export function livePhaseFrames(sampleRate, anchorSeconds = LIVE_ANCHOR_SECONDS) {
  const frames = anchorSeconds * sampleRate;
  const fraction = frames - Math.floor(frames);
  return fraction < 1e-6 || fraction > 1 - 1e-6 ? 0 : fraction;
}
const LIVE_ANCHOR_SECONDS = 0.025;

/** Same constants the live engine uses for the MIDI it emits (src/core/engine.js). */
const DRUM_PITCH = Object.freeze({ kick: 36, snare: 38, hat: 42 });
const NOTE_CHANNEL = 0;
const DRUM_CHANNEL = 9;
const QUANTUM = 128;
const ECHO_FLOOR = 1e-3;
const SILENT_PEAK = 1e-6;

/** The error every refusal at the boundary throws. `code`: invalid-input, unavailable, too-long, power-off, bad-media. */
export class RackExportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RackExportError';
    this.code = code;
  }
}

const abortError = () => new DOMException('The rack export was cancelled.', 'AbortError');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);

// ---------------------------------------------------------------------------------------------------- planning (pure)

/**
 * Seconds of the project itself: the eight-beat sequence plus the longest note release, exactly the length the project-only
 * export (`renderWav`) renders, so a rack with nothing in it is as long as that file.
 * @param {object} project validated project
 * @returns {number}
 */
export function projectSeconds(project) {
  const beat = 60 / project.transport.bpm;
  const sequence = PROJECT_LIMITS.sequenceBeats * beat;
  const noteEnd = project.notes.reduce((max, note) => Math.max(max, (note.beat + note.duration) * beat + project.instrument.release), sequence);
  return Math.max(noteEnd, sequence + 0.35) + 0.05;
}

function adapterNameOf(registry, device, getKind) {
  const descriptor = (() => { try { return getKind(device.kind) ?? null; } catch { return null; } })();
  try { return registry.resolve(device, descriptor).name; } catch { return 'passive'; }
}

/**
 * Extra seconds rendered after the project so echoes and plug-in tails are not cut: every non-bypassed Drift delay adds the
 * time its feedback needs to fall below -60 dB, every loaded plug-in `pluginTailSeconds`; the sum is capped. Conservative on
 * purpose (it does not follow the cabling), and it says what it counted.
 * @param {{devices:object[]}} state rack state
 * @param {{getKind?:Function, registry?:object, pluginTailSeconds?:number, maxTailSeconds?:number}} [options]
 * @returns {{seconds:number, capped:boolean, reasons:string[]}}
 */
export function rackTailSeconds(state, { getKind = () => null, registry = createDefaultRegistry(), pluginTailSeconds = OFFLINE_LIMITS.pluginTailSeconds, maxTailSeconds = OFFLINE_LIMITS.maxTailSeconds } = {}) {
  let seconds = 0;
  const reasons = [];
  for (const device of Array.isArray(state?.devices) ? state.devices : []) {
    if (!isObject(device) || device.bypassed === true) continue;
    const adapter = adapterNameOf(registry, device, getKind);
    if (adapter === 'effect-delay') {
      const time = Math.max(0, finite(device.params?.time, 420)) / 1000;
      const feedback = Math.min(0.95, Math.max(0, finite(device.params?.feedback, 0.35)));
      const repeats = feedback <= 0 ? 1 : Math.ceil(Math.log(ECHO_FLOOR) / Math.log(feedback));
      const echoes = time * (repeats + 1);
      seconds += echoes;
      reasons.push(`${device.id}: delay echoes, ${echoes.toFixed(2)} s`);
    } else if (adapter === 'plugin' && device.plugin) {
      seconds += pluginTailSeconds;
      reasons.push(`${device.id}: plug-in release / reverb tail, ${pluginTailSeconds} s`);
    }
  }
  const capped = seconds > maxTailSeconds;
  return { seconds: Math.min(seconds, maxTailSeconds), capped, reasons };
}

/**
 * Lengths of one render. Pure.
 * @param {{state:object, project:object, media?:{length:number, sampleRate:number}|null, sampleRate?:number, preRollSeconds?:number, getKind?:Function, registry?:object}} input
 * @returns {{sampleRate:number, preRollFrames:number, contentFrames:number, frames:number, seconds:number, tail:{seconds:number, capped:boolean, reasons:string[]}}}
 */
export function planRender({ state, project, media = null, sampleRate = OFFLINE_LIMITS.defaultSampleRate, preRollSeconds = OFFLINE_LIMITS.preRollSeconds, getKind, registry }) {
  if (!Number.isInteger(sampleRate) || sampleRate < OFFLINE_LIMITS.minSampleRate || sampleRate > OFFLINE_LIMITS.maxSampleRate) {
    throw new RackExportError('invalid-input', `The sample rate must be a whole number between ${OFFLINE_LIMITS.minSampleRate} and ${OFFLINE_LIMITS.maxSampleRate} Hz.`);
  }
  const tail = rackTailSeconds(state, { getKind, registry });
  const mediaSeconds = media ? media.length / media.sampleRate : 0;
  const preRollFrames = Math.round(Math.max(0, preRollSeconds) * sampleRate);
  const contentFrames = Math.ceil((Math.max(projectSeconds(project), mediaSeconds) + tail.seconds) * sampleRate);
  const frames = preRollFrames + contentFrames;
  if (frames > OFFLINE_LIMITS.maxSeconds * sampleRate) {
    throw new RackExportError('too-long', `The export would be ${(frames / sampleRate).toFixed(0)} s long; the limit is ${OFFLINE_LIMITS.maxSeconds} s.`);
  }
  return { sampleRate, preRollFrames, contentFrames, frames, seconds: frames / sampleRate, tail };
}

// ---------------------------------------------------------------------------------------------------- scope (pure)

const INCLUDED = Object.freeze({
  synth: ['project-instrument', 'Project keys, played from the notes while a MIDI cable reaches the unit'],
  drums: ['project-instrument', 'Project drums, played from the pattern while a MIDI cable reaches the unit'],
  mixer: ['mixer', 'Channel strips (faders, pan, mute, solo), aux sends and returns, master'],
  'effect-eq': ['effect', 'Contour equaliser, the same nodes as live'],
  'effect-compressor': ['effect', 'Press compressor, the same nodes as live (the keyed sidechain needs an AudioWorklet and is used when the jack is patched)'],
  'effect-delay': ['effect', 'Drift delay, the same nodes as live'],
  patchbay: ['routing', 'Patchbay points carry the stereo signal'],
  monitor: ['output', 'Monitor: the file is what this unit sends to the speakers (its level, mute and dim apply)'],
  plugin: ['plugin', 'Plug-in host (WebCLAP / WAM 2), rendered with the offline recipe when the plug-in supports it'],
  'media-playback': ['media', 'Attached audio mix, when one is attached'],
});
const EXCLUDED = Object.freeze({
  input: 'Microphone and line inputs are live-only; nothing is captured in an offline render',
  recorder: 'The Recorder unit is live-only (microphone capture); its audio is not part of the rack mix',
  click: 'The metronome click is never part of an export',
  passive: 'This unit carries no audio of its own in the rack (its tool page owns its audio)',
});

/**
 * What an export of this rack contains and leaves out, as data. Pure: it reads the rack state and, for plug-ins, a synchronous
 * catalogue lookup. Every plug-in that is known not to render offline is listed in `warnings` as well as in `plugins`.
 * @param {{devices?:object[], cables?:object[]}} state rack state
 * @param {{getKind?:Function, pluginInfo?:(id:string)=>object|null, registry?:object, hasMedia?:boolean}} [options]
 * @returns {{source:string, format:string, included:object[], excluded:object[], plugins:object[], notes:string[], warnings:{code:string, message:string, device?:string}[]}}
 */
export function describeRackExport(state, { getKind = () => null, pluginInfo = () => null, registry = createDefaultRegistry(), hasMedia = false } = {}) {
  const devices = Array.isArray(state?.devices) ? state.devices.filter(isObject) : [];
  const cables = Array.isArray(state?.cables) ? state.cables.filter(isObject) : [];
  const included = [];
  const excluded = [];
  const plugins = [];
  const warnings = [];
  for (const device of devices) {
    const adapter = adapterNameOf(registry, device, getKind);
    const descriptor = (() => { try { return getKind(device.kind) ?? null; } catch { return null; } })();
    const row = { id: String(device.id), kind: String(device.kind) };
    if (Object.hasOwn(INCLUDED, adapter)) {
      const [role, note] = INCLUDED[adapter];
      included.push({ ...row, role, bypassed: device.bypassed === true, note: device.bypassed === true ? `bypassed: ${role === 'effect' || role === 'plugin' ? 'passes audio through' : 'silent'}` : note });
      if (adapter === 'plugin') {
        const info = device.plugin ? pluginInfo(device.plugin.pluginId) : null;
        const offline = !device.plugin ? 'empty' : info ? (info.offlineRender === false ? 'no' : 'yes') : 'unknown';
        plugins.push({ ...row, pluginId: device.plugin?.pluginId ?? null, name: info?.name ?? null, offlineRender: offline });
        if (offline === 'no') {
          warnings.push({ code: 'plugin-offline-unsupported', device: row.id, message: `${info.name ?? device.plugin.pluginId} cannot render offline (no OfflineAudioContext support in the plug-in), so it is ${info.kind === 'instrument' ? 'silent' : 'bypassed'} in the file although it is in the live sound.` });
        } else if (offline === 'unknown') {
          warnings.push({ code: 'plugin-unknown', device: row.id, message: `${device.plugin.pluginId} is not in the plug-in catalogue; it can only render if the host can load it again.` });
        }
      }
    } else if (Object.hasOwn(EXCLUDED, adapter)) {
      const hasAudioOut = Array.isArray(descriptor?.ports) ? descriptor.ports.some(p => p.dir === 'out' && p.type === 'audio' && (adapter !== 'passive' || p.id === 'out')) : adapter !== 'passive';
      if (hasAudioOut || adapter === 'click') excluded.push({ ...row, reason: EXCLUDED[adapter] });
    }
  }
  const power = devices.filter(d => d.kind === 'power');
  if (power.some(d => d.bypassed === true || d.params?.on === 0 || d.params?.on === false)) {
    warnings.push({ code: 'power-off', message: 'The rack power is off: the Monitor is silent, so an export would be silent.' });
  }
  const monitors = devices.filter(d => d.kind === 'monitor' && d.bypassed !== true);
  const fed = monitors.some(m => cables.some(c => c.to?.device === m.id && c.to?.port === 'in'));
  if (!fed) warnings.push({ code: 'no-monitor', message: 'No active Monitor unit has a cable on its Mix input, so the export would be silent. Patch the mix into a Monitor.' });
  const notes = [
    'The file is what the Monitor unit sends to the speakers: 16 bit stereo PCM, one pass of the project (no loop) plus the release and echo tails.',
    'The metronome click, microphone and line inputs, and the Recorder and Audio Editor units are not part of it.',
    hasMedia ? 'Attached audio plays through the Arranger unit.' : 'No audio mix is attached.',
  ];
  return { source: 'Monitor feed', format: 'PCM16 stereo WAV', included, excluded, plugins, notes, warnings };
}

// ---------------------------------------------------------------------------------------------------- offline engine

/**
 * The part of AudioEngine the rack runtime needs, on an offline context: a routed project graph (per-source buses, channel
 * strips, master) plus the 'midi' event stream. It never schedules anything by itself; `renderRackOffline` does.
 */
export class OfflineEngine extends EventTarget {
  /**
   * @param {BaseAudioContext} context
   * @param {object} project validated project
   */
  constructor(context, project) {
    super();
    this.context = context;
    this.project = project;
    this.graph = createGraph(context, project, false, { routed: true });
    this.graph.routing.refreshMix = () => { if (this.graph) updateMix(context, this.graph, this.project); };
    this._router = null;
    this.disposed = false;
  }

  /** Patchable handle of the routed graph (what `attachRouting` returns). */
  get routing() { return this.graph?.routing ?? null; }

  attachRouting(router = null) {
    this._router = router;
    router?.onRouting?.(this.routing);
    return this.routing;
  }

  detachRouting() {
    const router = this._router;
    this._router = null;
    if (this.graph) disposeGraph(this.graph);
    this.graph = null;
    router?.onRouting?.(null);
  }

  adoptContext(context) {
    if (context !== this.context) throw new Error('This offline engine already has an audio context.');
  }

  /** Emit one engine MIDI event (`{data:[status,d1,d2], source, timestamp}`); the runtime delivers it along the MIDI cables. */
  emitMidi(entry) {
    this.dispatchEvent(new CustomEvent('midi', { detail: entry }));
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.detachRouting();
  }
}

/**
 * Put the project's notes, drum hits and (optionally) attached audio on the routed graph, `offset` seconds late, with the same
 * voice functions the live engine uses. Returns the MIDI the live engine would emit for them (note on/off at the voice times).
 * @param {BaseAudioContext} context
 * @param {{sources:Map}} graph routed graph from createGraph
 * @param {object} project validated project
 * @param {{offsetSeconds?:number, media?:object|null}} [options] `media`: a mixed PCM object ({sampleRate, length, getChannelData})
 * @returns {{midi:{data:number[], source:string, timestamp:number}[], voices:number, dispose:()=>void}} `dispose` disconnects every voice
 */
export function scheduleProject(context, graph, project, { offsetSeconds = 0, media = null } = {}) {
  const beat = 60 / project.transport.bpm;
  const midi = [];
  const handles = [];
  let voices = 0;
  if (media) {
    const buffer = context.createBuffer(2, media.length, media.sampleRate);
    for (let channel = 0; channel < 2; channel++) buffer.getChannelData(channel).set(media.getChannelData(channel));
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(mediaBus(graph));
    source.start(offsetSeconds);
    handles.push({ cleanup: () => { try { source.disconnect(); } catch { /* Already disconnected. */ } } });
    voices++;
  }
  const velocityByte = velocity => Math.round(velocity * 127);
  for (const note of project.notes) {
    const start = offsetSeconds + note.beat * beat;
    const duration = note.duration * beat;
    handles.push(scheduleSynth(context, voiceBus(graph, 'keys'), project.instrument, note, start, duration));
    midi.push({ data: [0x90 | NOTE_CHANNEL, note.pitch, velocityByte(note.velocity)], source: 'sequence', timestamp: start });
    midi.push({ data: [0x80 | NOTE_CHANNEL, note.pitch, 0], source: 'sequence', timestamp: start + duration });
    voices++;
  }
  for (const hit of project.drums) {
    const start = offsetSeconds + hit.beat * beat;
    const voice = scheduleDrum(context, voiceBus(graph, 'drums'), hit, start);
    handles.push(voice);
    midi.push({ data: [0x90 | DRUM_CHANNEL, DRUM_PITCH[hit.voice], velocityByte(hit.velocity)], source: 'sequence', timestamp: start });
    midi.push({ data: [0x80 | DRUM_CHANNEL, DRUM_PITCH[hit.voice], 0], source: 'sequence', timestamp: voice.end });
    voices++;
  }
  midi.sort((a, b) => a.timestamp - b.timestamp); // stable: equal times keep note-on before note-off, like the engine's queue
  return { midi, voices, dispose() { for (const handle of handles.splice(0)) { try { handle.cleanup?.(); } catch { /* Already cleaned up. */ } } } };
}

// ---------------------------------------------------------------------------------------------------- render

const timeout = (promise, ms) => new Promise(resolve => {
  const timer = setTimeout(() => resolve({ timedOut: true }), ms);
  Promise.resolve(promise).then(value => { clearTimeout(timer); resolve({ value }); }, error => { clearTimeout(timer); resolve({ error }); });
});

function defaultCreateContext(channels, length, sampleRate) {
  const Context = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!Context) throw new RackExportError('unavailable', 'Offline audio rendering is unavailable in this browser.');
  return new Context(channels, length, sampleRate);
}

/** Wrap the page's plug-in loader: a catalogue entry flagged `offlineRender:false` is refused with a reason instead of being loaded. */
function guardedLoader(loadPlugin, pluginInfo) {
  if (typeof loadPlugin !== 'function') return undefined;
  return async (descriptor, options) => {
    let info = null;
    try { info = descriptor?.pluginId ? await pluginInfo?.(descriptor.pluginId) : null; } catch { info = null; }
    if (info && info.offlineRender === false) {
      throw Object.assign(new Error(`${info.name ?? descriptor.pluginId} cannot render offline (the plug-in has no OfflineAudioContext support).`), { code: 'offline-unsupported' });
    }
    return loadPlugin(descriptor, options);
  };
}

function pluginReport(runtime, state, catalogue) {
  const out = [];
  const warnings = [];
  for (const device of state.devices) {
    const adapter = runtime.getAdapter(device.id);
    if (!device.plugin || !adapter || typeof adapter.whenSettled !== 'function') continue; // an empty host has nothing to report
    const status = adapter.status ?? {};
    const info = device.plugin ? catalogue.get(device.plugin.pluginId) ?? null : null;
    const row = {
      device: device.id, pluginId: device.plugin?.pluginId ?? null, name: info?.name ?? null,
      state: status.state ?? 'empty', code: status.code ?? '', reason: status.reason ?? status.error ?? '',
      latencySamples: Number.isFinite(adapter.latencySamples) ? adapter.latencySamples : 0,
    };
    out.push(row);
    const label = row.name ?? row.pluginId ?? device.id;
    if (row.code === 'offline-unsupported') warnings.push({ code: 'plugin-offline-unsupported', device: device.id, message: `${label} cannot render offline, so it is ${info?.kind === 'instrument' ? 'silent' : 'bypassed'} in the file although it is in the live sound.` });
    else if (row.state === 'placeholder') warnings.push({ code: 'plugin-placeholder', device: device.id, message: `${label} is not running (${row.reason || row.code || 'placeholder'}); it ${info?.kind === 'instrument' ? 'is silent' : 'passes audio through'} in the file.` });
    else if (row.state === 'failed' || (row.state === 'empty' && device.plugin)) warnings.push({ code: 'plugin-failed', device: device.id, message: `${label} did not load offline (${row.reason || row.code || 'unknown reason'}); it ${info?.kind === 'instrument' ? 'is silent' : 'passes audio through'} in the file.` });
  }
  return { plugins: out, warnings };
}

/**
 * Render the rack offline. Resolves with the PCM (pre-roll already cut) and a report; rejects with `RackExportError` for a bad
 * input, or an `AbortError` DOMException when `signal` aborts (everything created is disposed either way).
 *
 * @param {object} options
 * @param {object} options.state rack state (as shown: project values overlaid), consumed by `RackRuntime.apply`
 * @param {object} options.project project to play (validated again here)
 * @param {{sampleRate:number, length:number, getChannelData:Function}|null} [options.media] mixed PCM of an attached audio mix
 * @param {(descriptor:object, options:object)=>Promise<object>} [options.loadPlugin] plug-in loader (`createPluginLoader(...)`); without it plug-in units pass audio through
 * @param {(pluginId:string)=>object|null|Promise<object|null>} [options.pluginInfo] catalogue lookup (`name`, `kind`, `offlineRender`)
 * @param {(channels:number, length:number, sampleRate:number)=>BaseAudioContext} [options.createContext] OfflineAudioContext factory
 * @param {number} [options.sampleRate] default 44100 (what the project export uses)
 * @param {AbortSignal} [options.signal] cancel
 * @param {(fraction:number)=>void} [options.onProgress] 0..1 at every chunk
 * @param {object} [options.deps] rack-core helpers (default: auto-detected)
 * @param {object} [options.registry] adapter registry (default: the rack's)
 * @param {number} [options.chunkSeconds] default 0.5
 * @param {number} [options.preRollSeconds] default 0.05
 * @param {boolean} [options.matchLivePhase] start voices at the live engine's fractional frame (default true, see `livePhaseFrames`)
 * @param {number} [options.syncMs] how long a plug-in may take to answer a sync (default 5000)
 * @param {number} [options.pluginLoadMs] how long plug-ins may take to load (default 40000)
 * @returns {Promise<{buffer:object, sampleRate:number, frames:number, seconds:number, peak:number, rms:number, report:object}>}
 */
export async function renderRackOffline(options = {}) {
  const { state, media = null, loadPlugin, pluginInfo, createContext = defaultCreateContext, sampleRate = OFFLINE_LIMITS.defaultSampleRate, signal, onProgress } = options;
  if (!isObject(state) || !Array.isArray(state.devices) || !Array.isArray(state.cables)) throw new RackExportError('invalid-input', 'The export needs a rack state with devices and cables.');
  let project;
  try { project = validateProject(options.project); } catch (error) { throw new RackExportError('invalid-input', `The project cannot be exported: ${error?.message ?? error}`); }
  if (media !== null && !(isObject(media) && Number.isInteger(media.length) && media.length > 0 && Number.isFinite(media.sampleRate) && typeof media.getChannelData === 'function')) {
    throw new RackExportError('bad-media', 'The attached audio is not a mixed PCM object.');
  }
  if (signal?.aborted) throw abortError();
  const deps = Object.freeze({ ...FALLBACK_DEPS, ...(options.deps ?? await loadCoreDeps()) });
  const registry = options.registry ?? createDefaultRegistry();
  const getKind = kind => { try { return deps.getKind(kind) ?? null; } catch { return null; } };
  const chunkSeconds = finite(options.chunkSeconds, OFFLINE_LIMITS.chunkSeconds);
  const plan = planRender({ state, project, media, sampleRate, preRollSeconds: options.preRollSeconds, getKind, registry });
  const catalogue = new Map();
  for (const device of state.devices) {
    if (device?.plugin?.pluginId && !catalogue.has(device.plugin.pluginId)) {
      let info = null;
      try { info = (await pluginInfo?.(device.plugin.pluginId)) ?? null; } catch { info = null; }
      catalogue.set(device.plugin.pluginId, info);
    }
  }
  const scope = describeRackExport(state, { getKind, pluginInfo: id => catalogue.get(id) ?? null, registry, hasMedia: media !== null });
  if (scope.warnings.some(w => w.code === 'power-off')) throw new RackExportError('power-off', scope.warnings.find(w => w.code === 'power-off').message);

  const context = createContext(2, plan.frames, plan.sampleRate);
  const engine = new OfflineEngine(context, project);
  let runtime = null;
  let failure = null;
  let cancelled = false;
  let rendering = null;
  let scheduled = null;
  const warnings = [...scope.warnings.filter(w => w.code !== 'plugin-offline-unsupported' && w.code !== 'plugin-unknown')];
  const warn = (code, message) => { if (!warnings.some(w => w.code === code)) warnings.push({ code, message }); };
  const syncMs = finite(options.syncMs, OFFLINE_LIMITS.syncMs);
  const loadMs = finite(options.pluginLoadMs, OFFLINE_LIMITS.pluginLoadMs);
  const stopAll = () => {
    try { scheduled?.dispose(); } catch { /* Already torn down. */ }
    try { runtime?.dispose(); } catch { /* Already torn down. */ }
    try { engine.dispose(); } catch { /* Already torn down. */ }
  };
  const onAbort = () => { cancelled = true; };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const services = { loadPlugin: guardedLoader(loadPlugin, id => catalogue.has(id) ? catalogue.get(id) : pluginInfo?.(id)) };
    runtime = new RackRuntime({ context, engine, registry, deps, services });
    const runtimeReport = runtime.apply(state);
    const pluginDevices = state.devices.filter(d => runtime.getAdapter(d.id)?.whenSettled);
    if (pluginDevices.length) {
      const aborted = new Promise(resolve => signal?.addEventListener('abort', () => resolve({ aborted: true }), { once: true }));
      const loaded = await Promise.race([timeout(Promise.all(pluginDevices.map(d => runtime.getAdapter(d.id).whenSettled())), loadMs), aborted]);
      if (loaded.aborted || signal?.aborted) throw abortError();
      if (loaded.timedOut) warn('plugin-timeout', `A plug-in did not finish loading within ${loadMs / 1000} s; it is left out of the file.`);
    }
    scheduled = scheduleProject(context, engine.graph, project, { offsetSeconds: (plan.preRollFrames + (options.matchLivePhase === false ? 0 : livePhaseFrames(plan.sampleRate))) / plan.sampleRate, media });
    const { midi } = scheduled;
    const syncTargets = () => state.devices.map(d => runtime.getAdapter(d.id)?.instance).filter(i => i && typeof i.sync === 'function');
    const chunkFrames = Math.max(QUANTUM, Math.round(chunkSeconds * plan.sampleRate / QUANTUM) * QUANTUM);
    let nextMidi = 0;
    const stops = [];
    for (let frame = 0; frame < plan.frames; frame += chunkFrames) stops.push(frame);
    const lookahead = 2 * chunkFrames / plan.sampleRate;
    // A stop a quarter frame early survives any rounding of the browser (it is quantised up to the render quantum): 0 stays 0.
    const handlers = stops.map(frame => context.suspend(frame === 0 ? 0 : (frame - 0.25) / plan.sampleRate).then(async () => {
      try {
        if (cancelled || failure) { stopAll(); return; }
        const now = context.currentTime;
        let posted = 0;
        while (nextMidi < midi.length && midi[nextMidi].timestamp < now + lookahead) { engine.emitMidi(midi[nextMidi++]); posted++; }
        if (posted || frame === 0) {
          const targets = syncTargets();
          if (targets.length) {
            const answered = await timeout(Promise.all(targets.map(i => i.sync())), syncMs);
            if (answered.timedOut) warn('plugin-sync-timeout', `A plug-in did not answer within ${syncMs / 1000} s while the render was running; its notes may be late.`);
            else if (answered.error) warn('plugin-sync-error', `A plug-in failed while the render was running (${String(answered.error?.message ?? answered.error).slice(0, 160)}); its output may be missing.`);
          }
        }
        try { onProgress?.(Math.min(1, now / plan.seconds)); } catch { /* A progress callback must not stop a render. */ }
      } catch (error) {
        failure ??= error;
        stopAll();
      } finally {
        context.resume().catch(() => {});
      }
    }).catch(error => { failure ??= error; }));
    rendering = context.startRendering();
    const raw = await rendering;
    await Promise.all(handlers);
    if (failure) throw failure;
    if (cancelled || signal?.aborted) throw abortError();

    const { plugins, warnings: pluginWarnings } = pluginReport(runtime, state, catalogue);
    warnings.push(...pluginWarnings);
    const channels = [0, 1].map(index => raw.getChannelData(index).subarray(plan.preRollFrames));
    const length = channels[0].length;
    let peak = 0;
    let sum = 0;
    let clipped = 0;
    let nonFinite = 0;
    for (const channel of channels) {
      for (let i = 0; i < length; i++) {
        let value = channel[i];
        if (!Number.isFinite(value)) { value = 0; channel[i] = 0; nonFinite++; }
        const magnitude = Math.abs(value);
        if (magnitude > 1) clipped++;
        if (magnitude > peak) peak = magnitude;
        sum += value * value;
      }
    }
    const rms = Math.sqrt(sum / Math.max(1, length * 2));
    if (nonFinite) warn('non-finite', `${nonFinite} samples were not finite numbers (a plug-in misbehaved) and were written as silence.`);
    if (clipped) warn('clipped', `${clipped} samples are above full scale and are clipped in the WAV file (as they are on the speakers).`);
    if (plan.tail.capped) warn('tail-capped', `Echo and plug-in tails are cut after ${OFFLINE_LIMITS.maxTailSeconds} s.`);
    if (peak < SILENT_PEAK && !warnings.some(w => w.code === 'no-monitor')) warn('silent', 'The render is silent. Check that sources reach a Monitor, that nothing is muted, and that instruments have a MIDI cable.');
    const buffer = {
      numberOfChannels: 2, length, sampleRate: plan.sampleRate, duration: length / plan.sampleRate,
      getChannelData: index => channels[index],
    };
    const report = {
      sampleRate: plan.sampleRate, frames: length, seconds: length / plan.sampleRate, preRollFrames: plan.preRollFrames, tail: plan.tail,
      peak, rms, clippedSamples: clipped, nonFinite,
      devices: runtimeReport.adapters, unresolved: runtimeReport.unresolved, errors: runtimeReport.errors, midiEvents: midi.length,
      plugins, warnings, scope,
    };
    return { buffer, sampleRate: plan.sampleRate, frames: length, seconds: buffer.duration, peak, rms, report };
  } catch (error) {
    // Silence everything, then let the context run out so it ends 'closed' and nothing stays connected (an OfflineAudioContext
    // has no close()). A context that never started is started now: with the graph disposed it renders silence quickly.
    stopAll();
    try { rendering ??= context.startRendering(); await rendering; } catch { /* Already rendering, closed or unavailable. */ }
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    stopAll();
  }
}

/**
 * Render the rack offline and write the PCM16 WAV with the existing writer (`encodeWav`, the one the project export uses).
 * Same options and failures as {@link renderRackOffline}.
 * @param {object} options see renderRackOffline
 * @returns {Promise<{blob:Blob, buffer:object, sampleRate:number, frames:number, seconds:number, peak:number, rms:number, report:object}>}
 */
export async function renderRackWav(options = {}) {
  const result = await renderRackOffline(options);
  return { ...result, blob: encodeWav(result.buffer) };
}
