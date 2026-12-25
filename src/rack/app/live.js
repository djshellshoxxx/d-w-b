// Live data for the rack fronts (pure, no DOM): turns what the app really knows (project, engine stats,
// analyser meters, session peers, microphone status, plugin status) into `live = {meters, status, telemetry}`
// following src/rack/devices/live-contract.js. Rules: a value is only reported when it was really read; when
// audio has not started there are no meter readings; nothing is estimated, smoothed or animated here. Fields
// the app cannot know stay absent so the fronts print an em dash. MIT licence.
import { getKind } from '../core/device-kinds.js';
import { featureConnection } from '../../bridge-rack.js';

/** Beats in the project's sequence (the engine plays eight beats, see PROJECT_LIMITS.sequenceBeats). */
export const SEQUENCE_BEATS = 8;
/** Number of Bridge session lamps. */
export const SESSION_LAMPS = 12;
/** What the compressor's sidechain jack is doing (the audio adapter's report). */
export const SIDECHAIN_STATES = Object.freeze(['open', 'pending', 'keyed', 'unavailable']);
/** Tool kinds that join the session as peers (SessionHost accepts exactly these). */
export const PEER_KINDS = Object.freeze(['piano-roll', 'mixer']);

const isNum = v => typeof v === 'number' && Number.isFinite(v);
const num = (v, min, max) => (isNum(v) ? Math.min(max, Math.max(min, v)) : undefined);
const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, max) : undefined);
const put = (target, key, value) => { if (value !== undefined) target[key] = value; return target; };

/**
 * Sliding one-second event counter (MIDI events per second). The caller supplies the clock.
 */
export class RateCounter {
  #times = [];
  #total = 0;

  /**
   * Count one event.
   * @param {number} now milliseconds (monotonic)
   */
  push(now) {
    this.#times.push(now);
    this.#total++;
    if (this.#times.length > 4096) this.#times.splice(0, this.#times.length - 4096);
  }

  /**
   * Events in the last second.
   * @param {number} now
   * @returns {number}
   */
  rate(now) {
    const floor = now - 1000;
    let i = 0;
    while (i < this.#times.length && this.#times[i] < floor) i++;
    if (i) this.#times.splice(0, i);
    return this.#times.length;
  }

  /** @returns {number} all events counted since creation or the last clear */
  get total() { return this.#total; }

  /** Forget everything. */
  clear() { this.#times.length = 0; this.#total = 0; }
}

/**
 * Engine / AudioContext state as the contract's enum. No context yet reads as "suspended" (audio starts on
 * the first gesture).
 * @param {string|undefined} state `idle|running|suspended|closed|interrupted`
 * @returns {'running'|'suspended'|'closed'|'interrupted'}
 */
export function engineLabel(state) {
  if (state === 'running' || state === 'closed' || state === 'interrupted') return state;
  return 'suspended';
}

/**
 * Persistence label of the project for the Bridge display.
 * @param {{text?:string, dirty?:boolean}} save controller.saveStatus text and dirty flag
 * @returns {'saved'|'saving'|'unsaved'|'error'|undefined}
 */
export function saveLabel({ text: status, dirty } = {}) {
  if (typeof status !== 'string') return undefined;
  if (/^(Save failed|Storage unavailable)/i.test(status)) return 'error';
  if (/^Saving/i.test(status)) return 'saving';
  if (dirty === true || /^(Not yet saved|Autosave off|New edits)/i.test(status)) return 'unsaved';
  if (/^(Saved|Recovered|Migrated)/i.test(status)) return 'saved';
  return undefined;
}

/**
 * Session link state of one device, from real facts only.
 *   peer tools (Piano Roll, Mixer): the handshake of the SessionHost (`connected` only after an acknowledged ready);
 *   units rendered by the owner's own engine (Instruments, Drums): connected while this page owns the session
 *   and a Bridge link cable reaches the unit; everything else runs standalone.
 * @param {{id:string, kind:string}} device
 * @param {object} state rack state
 * @param {{ownerOnline:boolean, entries:Array<{kind:string,state:string}>}} session
 * @returns {'connected'|'connecting'|'disconnected'|'standalone'}
 */
export function linkState(device, state, session) {
  const descriptor = getKind(device.kind);
  const tool = descriptor?.tool;
  if (tool && PEER_KINDS.includes(tool)) {
    if (!session.ownerOnline) return 'disconnected';
    const matches = session.entries.filter(peer => peer.kind === tool);
    if (!matches.length) return 'standalone';
    const info = featureConnection(tool, session.entries, true);
    if (info.powered) return 'connected';
    if (info.state === 'connecting') return 'connecting';
    return 'disconnected';
  }
  if (device.kind === 'synth' || device.kind === 'drums') {
    if (!session.ownerOnline) return 'disconnected';
    return hasBridgeLink(state, device.id) ? 'connected' : 'standalone';
  }
  return 'standalone';
}

/**
 * True when a cable runs from a Bridge unit that is switched on to this device's `link` jack.
 * @param {object} state rack state
 * @param {string} deviceId
 * @returns {boolean}
 */
export function hasBridgeLink(state, deviceId) {
  const bridges = new Map(state.devices.filter(d => d.kind === 'bridge').map(d => [d.id, d]));
  return state.cables.some(c => c.to.device === deviceId && c.to.port === 'link' && bridges.has(c.from.device) && !bridges.get(c.from.device).bypassed);
}

/**
 * The twelve Bridge session lamps in link-port order (lamp n = Link n). A lamp is lit only for a unit whose link is
 * really up; an unpatched link port is dark and says so.
 * @param {object} state
 * @param {{ownerOnline:boolean, entries:Array}} session
 * @returns {Array<{name:string, connected:boolean}>} trailing unpatched ports are trimmed
 */
export function sessionLamps(state, session) {
  const bridge = state.devices.find(d => d.kind === 'bridge' && !d.bypassed) ?? state.devices.find(d => d.kind === 'bridge');
  if (!bridge) return [];
  const byId = new Map(state.devices.map(d => [d.id, d]));
  const lamps = [];
  for (let n = 1; n <= SESSION_LAMPS; n++) {
    const cable = state.cables.find(c => c.from.device === bridge.id && c.from.port === `link${n}`);
    const target = cable ? byId.get(cable.to.device) : null;
    if (!target) { lamps.push({ name: 'Unpatched', connected: false }); continue; }
    lamps.push({ name: text(target.name, 24) || target.kind, connected: !bridge.bypassed && linkState(target, state, session) === 'connected' });
  }
  while (lamps.length && lamps[lamps.length - 1].name === 'Unpatched') lamps.pop();
  return lamps;
}

/**
 * Microphone status of the runtime's input adapter as the recorder state enum.
 * @param {string|undefined} status `idle|arming|live|denied|unsupported|error`
 * @returns {'idle'|'armed'|'denied'|'unavailable'}
 */
export function recorderState(status) {
  if (status === 'live') return 'armed';
  if (status === 'denied') return 'denied';
  if (status === 'unsupported' || status === 'error') return 'unavailable';
  return 'idle';
}

/**
 * Eight outlet states: outlet n is lit when mains is on and the n-th unit after the power unit is not bypassed.
 * `sequenceStep` (a held SEQUENCE key) lights outlets one by one up to that count while mains is still off.
 * @param {object} state
 * @param {number} [sequenceStep] number of outlets the sequence has reached
 * @returns {boolean[]}
 */
export function outletStates(state, sequenceStep = 0) {
  const power = state.devices.filter(d => d.kind === 'power');
  const mainsOn = power.length > 0 && power.every(d => !d.bypassed && d.params.on >= 0.5);
  const others = state.devices.filter(d => d.kind !== 'power');
  return Array.from({ length: 8 }, (_, i) => {
    const unit = others[i];
    if (!unit) return false;
    if (mainsOn) return !unit.bypassed;
    return i < sequenceStep && !unit.bypassed;
  });
}

function notesOf(project) {
  const out = [];
  for (const n of project?.notes ?? []) {
    const beat = num(n.beat, 0, 64), pitch = num(n.pitch, 0, 127), duration = num(n.duration, 0, 64), velocity = num(n.velocity, 0, 1);
    if (beat !== undefined && pitch !== undefined && duration !== undefined && velocity !== undefined) out.push({ beat, pitch, duration, velocity });
    if (out.length >= 512) break;
  }
  return out;
}

function hitsOf(project) {
  const out = [];
  for (const d of project?.drums ?? []) {
    const beat = num(d.beat, 0, 64), velocity = num(d.velocity, 0, 1);
    if (beat !== undefined && velocity !== undefined && ['kick', 'snare', 'hat'].includes(d.voice)) out.push({ beat, voice: d.voice, velocity });
    if (out.length >= 256) break;
  }
  return out;
}

/** Patched patchbay points: each of the 24 normalled pairs counts once when any cable touches it. */
function patchedPoints(state, deviceId) {
  const points = new Set();
  for (const c of state.cables) {
    for (const end of [c.from, c.to]) {
      if (end.device !== deviceId) continue;
      const m = /^(?:in|out)-(\d\d)$/.exec(end.port);
      if (m) points.add(m[1]);
    }
  }
  return points.size;
}

function peakReading(meters, id) {
  const reading = meters?.[id];
  return reading && isNum(reading.peak) ? Math.min(4, Math.max(0, reading.peak)) : undefined;
}

function mixerChannels(project, meters, id) {
  const reading = meters?.[id];
  if (!reading?.channels) return undefined;
  const out = [];
  for (let n = 1; n <= 8; n++) {
    const channel = reading.channels[`ch${n}`];
    if (!channel || !isNum(channel.peak)) continue;
    const track = project?.tracks?.[n - 1];
    out.push({ id: `ch${n}`, name: text(track?.name || `Ch ${n}`, 16) || `Ch ${n}`, peak: Math.min(4, Math.max(0, channel.peak)) });
  }
  return out.length ? out : undefined;
}

/**
 * Telemetry of one device (unsanitised plain data; the fronts pass it through `sanitizeLive`).
 * @param {object} device rack device (as shown)
 * @param {object} input see {@link buildLive}
 * @returns {object}
 */
export function deviceTelemetry(device, input) {
  const { state, project, stats, meters, context, session, ui = {}, mic = {}, exportState } = input;
  const t = {};
  const engine = engineLabel(stats?.state);
  const link = () => linkState(device, state, session);
  const meter = peakReading(meters, device.id);
  switch (device.kind) {
    case 'power': {
      if (context && typeof context.state === 'string') t.audioState = engineLabel(context.state);
      put(t, 'sampleRate', num(context?.sampleRate, 8000, 384000));
      put(t, 'baseLatency', num(context?.baseLatency, 0, 5));
      t.outlets = outletStates(state, ui.powerSequence ?? 0);
      t.nightMode = ui.nightMode === true;
      break;
    }
    case 'bridge': {
      const beat = num(stats?.beat, 0, 9e6);
      put(t, 'position', beat);
      if (stats) {
        t.playing = stats.playing === true;
        t.paused = !t.playing && beat !== undefined && beat > 0 && beat < SEQUENCE_BEATS;
      }
      if (project) {
        put(t, 'bpm', num(project.transport.bpm, 1, 999));
        put(t, 'beatsPerBar', num(project.transport.beatsPerBar, 1, 32));
        t.loop = project.transport.loop === true;
        t.click = project.transport.metronome === true;
        put(t, 'master', num(project.master.gain, 0, 1));
        put(t, 'projectName', text(project.name, 48));
      }
      t.owner = session.ownerOnline === true;
      const lamps = sessionLamps(state, session);
      if (lamps.length) t.peers = lamps;
      put(t, 'saveStatus', saveLabel(session.save));
      t.canUndo = session.canUndo === true;
      t.canRedo = session.canRedo === true;
      // app.js reports a boolean (a mix is attached); a name string is also accepted. The faceplate shows the text and locks Loop.
      put(t, 'attachedMix', session.attachedMix === true ? 'Attached' : session.attachedMix ? text(session.attachedMix, 48) : undefined);
      if (stats) t.engine = engine;
      break;
    }
    case 'sequencer': {
      if (project) {
        t.notes = notesOf(project);
        t.drums = hitsOf(project);
        t.beats = SEQUENCE_BEATS;
        put(t, 'bpm', num(project.transport.bpm, 1, 999));
        put(t, 'beatsPerBar', num(project.transport.beatsPerBar, 1, 32));
      }
      const beat = num(stats?.beat, 0, 64);
      put(t, 'playheadBeat', beat);
      put(t, 'midiPerSec', num(session.midiPerSec, 0, 100000));
      const l = link();
      t.link = l;
      if (stats) {
        t.playing = stats.playing === true;
        t.status = l === 'connected' ? (engine === 'suspended' ? 'suspended' : stats.playing ? 'playing' : 'ready') : l;
        t.engine = engine;
      }
      if (ui.sequencer) {
        if (['select', 'draw', 'erase'].includes(ui.sequencer.tool)) t.tool = ui.sequencer.tool;
        put(t, 'snap', isNum(ui.sequencer.snap) ? Math.min(5, Math.max(0, Math.round(ui.sequencer.snap))) : undefined);
        put(t, 'velocity', isNum(ui.sequencer.velocity) ? Math.min(127, Math.max(1, Math.round(ui.sequencer.velocity))) : undefined);
      }
      break;
    }
    case 'synth':
      put(t, 'peak', meter);
      t.link = link();
      if (stats) t.engine = engine;
      break;
    case 'drums':
      if (project) { t.drums = hitsOf(project); t.beats = SEQUENCE_BEATS; }
      put(t, 'playheadBeat', num(stats?.beat, 0, 64));
      put(t, 'peak', meter);
      t.link = link();
      if (stats) t.engine = engine;
      break;
    case 'mixer': {
      put(t, 'channels', mixerChannels(project, meters, device.id));
      put(t, 'master', meter);
      t.link = link();
      if (stats) t.engine = engine;
      break;
    }
    case 'monitor':
      put(t, 'peak', meter);
      if (stats) t.engine = engine;
      break;
    case 'recorder':
      t.state = recorderState(mic[device.id]);
      put(t, 'peak', meter);
      t.phantomSupported = false;
      t.link = link();
      if (stats) t.engine = engine;
      // The recorder host's real readings (recording state, sample-counted elapsed time, chunk peaks, input count) win.
      if (input.recorders?.[device.id]) Object.assign(t, input.recorders[device.id]);
      break;
    case 'contour-eq':
      put(t, 'peak', meter);
      break;
    case 'press-compressor': {
      put(t, 'peakOut', meter);
      const reading = meters?.[device.id];
      put(t, 'gainReduction', num(reading?.gainReduction, 0, 60));
      if (SIDECHAIN_STATES.includes(reading?.sidechain)) t.sidechain = reading.sidechain;
      break;
    }
    case 'drift-delay':
      put(t, 'timeMs', num(device.params.time, 0, 20000));
      put(t, 'peakOut', meter);
      break;
    case 'export': {
      if (['idle', 'rendering', 'done', 'error', 'cancelled'].includes(exportState)) t.state = exportState;
      // The export host's job (audio/offline.js render of the rack): progress, the file it made, its size and format.
      const job = input.exportDetail;
      if (job && typeof job === 'object') {
        put(t, 'progress', num(job.progress, 0, 1));
        put(t, 'filename', text(job.filename, 80) || undefined);
        put(t, 'bytes', num(job.bytes, 0, 4e9));
        put(t, 'format', text(job.format, 24) || undefined);
      }
      break;
    }
    case 'patchbay':
      t.patched = Math.min(48, patchedPoints(state, device.id));
      break;
    default:
      break;
  }
  return t;
}

/**
 * The `live` object for `RackView.update(state, live)`.
 * @param {object} input
 * @param {object} input.state rack state as shown
 * @param {object|null} input.project validated project
 * @param {object|null} input.stats `engine.getStats()` (null before the engine exists)
 * @param {object|null} input.meters `runtime.readMeters()` (null when audio has not started or is not running)
 * @param {{state?:string, sampleRate?:number, baseLatency?:number}|null} input.context real AudioContext facts
 * @param {object} input.session `{ownerOnline, entries, save:{text,dirty}, canUndo, canRedo, attachedMix, midiPerSec}`
 * @param {object} [input.ui] app-side unit settings `{nightMode, powerSequence, sequencer:{tool,snap,velocity}}`
 * @param {Record<string,string>} [input.mic] microphone status by recorder device id
 * @param {Record<string,object>} [input.recorders] RecorderHost.snapshots(): recorder telemetry by device id
 * @param {string} [input.exportState] state of the WAV export the app started
 * @param {{progress?:number, filename?:string, bytes?:number, format?:string}} [input.exportDetail] the export host's job (rack render)
 * @param {Record<string,object>} [input.pluginStatus] PluginController.getAllStatus()
 * @returns {{meters:object, status:object, telemetry:object}}
 */
export function buildLive(input) {
  const { state, meters, pluginStatus } = input;
  const live = { meters: {}, status: {}, telemetry: {} };
  const running = input.context?.state === 'running' && meters;
  if (running) {
    for (const [id, reading] of Object.entries(meters)) {
      if (reading && isNum(reading.peak)) live.meters[id] = { peak: reading.peak, ...(isNum(reading.rms) ? { rms: reading.rms } : {}) };
    }
  }
  const effective = running ? { ...input, meters } : { ...input, meters: null };
  for (const device of state.devices) {
    const t = deviceTelemetry(device, effective);
    if (Object.keys(t).length) live.telemetry[device.id] = t;
  }
  if (pluginStatus) for (const [id, status] of Object.entries(pluginStatus)) live.status[id] = status;
  return live;
}
