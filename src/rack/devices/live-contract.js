// Live telemetry contract between the rack app and the device fronts. `TELEMETRY` documents, per device kind,
// the fields the app must supply in `live.telemetry[deviceId]` (and `live.meters[deviceId] = {peak, rms}`);
// `sanitizeLive(kind, raw)` is the single gate every front reads through: unknown keys dropped, numbers
// clamped, strings stripped of control characters and capped, arrays bounded, anything of the wrong type
// treated as "no reading" (undefined). Fronts show an em dash for an undefined field and never invent a
// value. Pure data and functions, no DOM. MIT licence.

const N = (min, max, doc, o = {}) => ({ t: 'num', min, max, int: o.int === true, doc });
const B = doc => ({ t: 'bool', doc });
const E = (values, doc) => ({ t: 'enum', values, doc });
const S = (max, doc) => ({ t: 'str', max, doc });
const A = (max, item, doc) => ({ t: 'arr', max, item, doc });
const O = (fields, doc) => ({ t: 'obj', fields, doc });

const LINK = E(['connected', 'connecting', 'disconnected', 'standalone'], 'Session link state: connected glows, everything else is dark with its label.');
const ENGINE = E(['running', 'suspended', 'closed', 'interrupted', 'unavailable'], 'AudioContext / engine state.');

const NOTE = O({ beat: N(0, 64, 'Start in beats'), pitch: N(0, 127, 'MIDI note', { int: true }), duration: N(0, 64, 'Length in beats'), velocity: N(0, 1, 'Velocity 0..1') });
const HIT = O({ beat: N(0, 64, 'Beat'), voice: E(['kick', 'snare', 'hat'], 'Drum voice'), velocity: N(0, 1, 'Velocity 0..1') });

/**
 * Per-kind telemetry field specs (`{t:'num'|'bool'|'enum'|'str'|'arr'|'obj', ..., doc}`). The `doc` strings are the
 * contract the app implements; the tests assert that every documented field survives `sanitizeLive`.
 */
export const TELEMETRY = Object.freeze({
  power: Object.freeze({
    audioState: E(['running', 'suspended', 'closed', 'interrupted'], 'Real AudioContext.state.'),
    sampleRate: N(8000, 384000, 'Real AudioContext.sampleRate (Hz).'),
    baseLatency: N(0, 5, 'Real AudioContext.baseLatency (seconds).'),
    outlets: A(8, { t: 'bool' }, 'Eight outlet states, true = the unit on that outlet is powered.'),
    nightMode: B('Rack lighting (lamp slider) state.')
  }),
  bridge: Object.freeze({
    position: N(0, 9e6, 'Transport position in beats since the start.'),
    playing: B('Transport is running.'),
    paused: B('Transport is paused (not stopped).'),
    bpm: N(1, 999, 'Project tempo.'),
    beatsPerBar: N(1, 32, 'Time signature numerator.', { int: true }),
    loop: B('Loop on.'),
    click: B('Metronome on.'),
    master: N(0, 1, 'Master level 0..1.'),
    owner: B('This page owns the audio engine (Web Locks owner); false = read-only peer.'),
    peers: A(12, O({ name: S(24, 'Peer / tool name'), connected: B('Handshake completed, heartbeat alive') }), 'Session peers in link order; a LED glows only when connected is true.'),
    saveStatus: E(['saved', 'saving', 'unsaved', 'error', 'recovering'], 'Project persistence state.'),
    projectName: S(48, 'Project name.'),
    canEdit: B('Authoritative edit action is available.'),
    canPlay: B('Authoritative play action is available.'),
    canLoop: B('Authoritative loop action is available.'),
    canAttachMix: B('Authoritative attachMix action is available.'),
    canSave: B('Authoritative save action is available.'),
    canExportWav: B('Authoritative exportWav action is available.'),
    canPanic: B('Authoritative panic action is available.'),
    canCancel: B('Stop and pause remain available during replacement.'),
    canUndo: B('Undo available.'),
    canRedo: B('Redo available.'),
    attachedMix: S(48, 'Name of the attached portable mix (empty/absent = none).'),
    link: LINK,
    engine: ENGINE
  }),
  sequencer: Object.freeze({
    notes: A(512, NOTE, 'Project notes for the thumbnail.'),
    drums: A(256, HIT, 'Project drum hits.'),
    beats: N(1, 64, 'Pattern length in beats (default 8).'),
    playheadBeat: N(0, 64, 'Playhead inside the loop, in beats.'),
    bpm: N(1, 999, 'Tempo.'),
    beatsPerBar: N(1, 32, 'Beats per bar.', { int: true }),
    midiPerSec: N(0, 100000, 'Session-wide engine event rate (not an external MIDI device).'),
    status: E(['ready', 'playing', 'stopped', 'suspended', 'disconnected', 'standalone', 'connecting'], 'Tool status label.'),
    playing: B('Transport running (mirror).'),
    tool: E(['select', 'draw', 'erase'], 'Active editing tool in the piano roll.'),
    snap: N(0, 5, 'Snap index 0..5 (1/1 .. 1/32).', { int: true }),
    velocity: N(1, 127, 'Default note velocity.', { int: true }),
    link: LINK,
    engine: ENGINE
  }),
  synth: Object.freeze({
    peak: N(0, 4, 'Real output peak (linear).'),
    voices: N(0, 64, 'Sounding voices, if known.', { int: true }),
    link: LINK,
    engine: ENGINE
  }),
  drums: Object.freeze({
    drums: A(256, HIT, 'Project drum hits.'),
    beats: N(1, 64, 'Pattern length in beats.'),
    playheadBeat: N(0, 64, 'Playhead in beats.'),
    peak: N(0, 4, 'Real output peak (linear).'),
    link: LINK,
    engine: ENGINE
  }),
  mixer: Object.freeze({
    channels: A(16, O({ id: S(24, 'Channel / track id'), name: S(16, 'Channel name'), peak: N(0, 4, 'Real channel peak (linear)') }), 'Per-channel meter + name, in strip order.'),
    master: N(0, 4, 'Real master peak (linear).'),
    link: LINK,
    engine: ENGINE
  }),
  monitor: Object.freeze({
    peak: N(0, 4, 'Real mix peak (linear).'),
    peakL: N(0, 4, 'Real left peak (linear), when the engine splits channels.'),
    peakR: N(0, 4, 'Real right peak (linear).'),
    engine: ENGINE
  }),
  recorder: Object.freeze({
    state: E(['idle', 'armed', 'recording', 'paused', 'playing', 'stopped', 'unavailable', 'denied'], 'Recorder state machine.'),
    elapsedSec: N(0, 359999, 'Elapsed take time (s).'),
    peak: N(0, 4, 'Real input peak (linear).'),
    peakL: N(0, 4, 'Real left input peak.'),
    peakR: N(0, 4, 'Real right input peak.'),
    inputs: N(0, 64, 'Detected audio inputs, if known.', { int: true }),
    channels: N(1, 2, 'Capture channels (1 mono, 2 stereo).', { int: true }),
    phantomSupported: B('True only if the host can really switch 48 V (browsers cannot).'),
    link: LINK,
    engine: ENGINE
  }),
  // Kinds below belong to workstream C2; documented here so one gate serves the whole rack.
  'contour-eq': Object.freeze({ peak: N(0, 4, 'Output peak.'), peakIn: N(0, 4, 'Input peak.'), spectrum: A(128, { t: 'num', min: 0, max: 1 }, 'Real analyser bins 0..1.') }),
  'press-compressor': Object.freeze({
    gainReduction: N(0, 60, 'Gain reduction (dB, positive), read from the compressor.'), peakIn: N(0, 4, 'Input peak.'), peakOut: N(0, 4, 'Output peak.'),
    sidechain: E(['open', 'pending', 'keyed', 'unavailable'], 'Sidechain jack: open (no cable, self-keyed), pending (keyed processor loading), keyed (the cable keys the gain reduction), unavailable (this browser cannot run the keyed processor).')
  }),
  'drift-delay': Object.freeze({ timeMs: N(0, 20000, 'Effective delay time (ms).'), peakIn: N(0, 4, 'Input peak.'), peakOut: N(0, 4, 'Output peak.') }),
  'audio-editor': Object.freeze({ waveform: A(1024, { t: 'arr', max: 2, item: { t: 'num', min: -1, max: 1 } }, 'min/max pairs per column.'), playhead: N(0, 1, 'Playhead fraction.'), durationSec: N(0, 359999, 'Length (s).'), name: S(48, 'Clip name.'), sampleRate: N(8000, 384000, 'Rate (Hz).'), channels: N(1, 8, 'Channels.', { int: true }), status: E(['ready', 'playing', 'stopped', 'empty', 'error'], 'Status.') }),
  arranger: Object.freeze({ clips: A(256, O({ track: N(0, 63, 'Track index', { int: true }), start: N(0, 359999, 'Start (s)'), length: N(0, 359999, 'Length (s)'), name: S(24, 'Name') }), 'Timeline clips.'), tracks: N(0, 64, 'Track count.', { int: true }), playheadSec: N(0, 359999, 'Playhead (s).'), durationSec: N(0, 359999, 'Arrangement length (s).'), status: E(['ready', 'playing', 'stopped', 'empty', 'error'], 'Status.') }),
  export: Object.freeze({ state: E(['idle', 'rendering', 'done', 'error', 'cancelled'], 'Render state.'), progress: N(0, 1, 'Progress 0..1.'), format: S(16, 'Format label.'), filename: S(64, 'Output file name.'), bytes: N(0, 4e9, 'Output size.', { int: true }) }),
  patchbay: Object.freeze({ patched: N(0, 48, 'Patched points.', { int: true }) }),
  'plugin-wclap': Object.freeze({ state: E(['loading', 'ready', 'missing', 'failed', 'suspended'], 'Plugin state.'), presetName: S(32, 'Preset name.'), params: A(4, O({ name: S(16, 'Name'), value: N(0, 1, 'Normalised value') }), 'First exposed parameters.') }),
  'plugin-wam': Object.freeze({ state: E(['loading', 'ready', 'missing', 'failed', 'suspended'], 'Plugin state.'), presetName: S(32, 'Preset name.'), params: A(4, O({ name: S(16, 'Name'), value: N(0, 1, 'Normalised value') }), 'First exposed parameters.') })
});

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const clampNum = (v, spec) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  const c = Math.min(spec.max, Math.max(spec.min, v));
  return spec.int ? Math.round(c) : c;
};

function cleanValue(spec, v, depth = 0) {
  if (depth > 3) return undefined;
  switch (spec.t) {
    case 'num': return clampNum(v, spec);
    case 'bool': return typeof v === 'boolean' ? v : undefined;
    case 'enum': return typeof v === 'string' && spec.values.includes(v) ? v : undefined;
    case 'str': return typeof v === 'string' ? v.replace(CONTROL, '').slice(0, spec.max) : undefined;
    case 'arr': {
      if (!Array.isArray(v)) return undefined;
      const out = [];
      for (const item of v.length > spec.max * 4 ? v.slice(0, spec.max * 4) : v) {
        const c = cleanValue(spec.item, item, depth + 1);
        if (c !== undefined) out.push(c);
        if (out.length >= spec.max) break;
      }
      return out;
    }
    case 'obj': {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
      const out = {};
      for (const [key, sub] of Object.entries(spec.fields)) {
        const c = Object.hasOwn(v, key) ? cleanValue(sub, v[key], depth + 1) : undefined;
        if (c === undefined) return undefined;
        out[key] = c;
      }
      return out;
    }
    default: return undefined;
  }
}

/**
 * Validate and clamp one device's telemetry. Never throws, never mutates `raw`, returns only fields that
 * are documented for the kind and have the right type; the rest are simply absent (= no reading).
 * @param {string} kind device kind
 * @param {any} raw telemetry object from `live.telemetry[deviceId]`
 * @returns {Record<string, any>}
 */
export function sanitizeLive(kind, raw) {
  const spec = typeof kind === 'string' && Object.hasOwn(TELEMETRY, kind) ? TELEMETRY[kind] : null;
  const out = {};
  if (!spec || raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  try {
    for (const [key, field] of Object.entries(spec)) {
      if (!Object.hasOwn(raw, key)) continue;
      const v = cleanValue(field, raw[key]);
      if (v !== undefined) out[key] = v;
    }
  } catch { return {}; }
  return out;
}

/**
 * Validate a meter reading `{peak, rms}` (linear 0..4).
 * @param {any} raw
 * @returns {{peak?:number, rms?:number}}
 */
export function sanitizeMeter(raw) {
  const out = {};
  if (raw === null || typeof raw !== 'object') return out;
  try {
    for (const key of ['peak', 'rms']) {
      const v = Object.hasOwn(raw, key) ? clampNum(raw[key], { min: 0, max: 4 }) : undefined;
      if (v !== undefined) out[key] = v;
    }
  } catch { return {}; }
  return out;
}

/**
 * Field names documented for a kind (for the app and for tests).
 * @param {string} kind
 * @returns {string[]}
 */
export function telemetryFields(kind) { return Object.hasOwn(TELEMETRY, kind) ? Object.keys(TELEMETRY[kind]) : []; }
