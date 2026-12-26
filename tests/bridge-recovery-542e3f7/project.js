const range = (min, max) => Object.freeze({ min, max });

export const PROJECT_LIMITS = Object.freeze({
  maxJsonBytes: 512 * 1024,
  maxNotes: 512,
  maxDrums: 96,
  nameLength: 80,
  idLength: 80,
  sequenceBeats: 8,
  bpm: range(40, 240),
  beatsPerBar: range(3, 7),
  gain: range(0, 1),
  pan: range(-1, 1),
  attack: range(0.005, 1),
  release: range(0.05, 2),
  cutoff: range(200, 18000),
  lookaheadMs: range(50, 250),
  schedulerIntervalMs: range(10, 50),
  autosaveMs: range(500, 5000),
  heartbeatTimeoutMs: range(4000, 20000),
});

const TRANSPORT_FIELDS = ['bpm', 'beatsPerBar', 'loop', 'loopStart', 'loopEnd', 'metronome'];
const INSTRUMENT_FIELDS = ['waveform', 'attack', 'release', 'cutoff'];
const SETTINGS_FIELDS = ['lookaheadMs', 'schedulerIntervalMs', 'autosave', 'autosaveMs', 'heartbeatTimeoutMs'];
const TRACK_EDIT_FIELDS = ['name', 'gain', 'pan', 'mute', 'solo'];
const PROJECT_FIELDS = ['format', 'version', 'id', 'name', 'updatedAt', 'transport', 'master', 'tracks', 'instrument', 'notes', 'drums', 'settings'];
const WAVEFORMS = new Set(['sine', 'triangle', 'sawtooth', 'square']);
const DRUM_VOICES = new Set(['kick', 'snare', 'hat']);

function fail(message) {
  throw new TypeError(message);
}

// Accept JSON-shaped records only. Inspect descriptors before reading values so
// imported objects cannot run getters while validation is in progress.
function object(value, fields, label, partial = false) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object.`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail(`${label} must be a plain object.`);
  const keys = Reflect.ownKeys(value);
  if (keys.length > fields.length) fail(`${label} contains too many properties.`);
  for (const key of keys) {
    if (typeof key !== 'string' || !fields.includes(key)) fail(`${label} contains an unsupported property.`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) fail(`${label} must contain ordinary data properties.`);
  }
  if (!partial && fields.some((key) => !Object.hasOwn(value, key))) fail(`${label} is missing a required property.`);
  if (partial && keys.length === 0) fail(`${label} must contain at least one property.`);
  return value;
}

function array(value, max, label) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) fail(`${label} must be an array.`);
  if (value.length > max) fail(`${label} exceeds the limit of ${max} items.`);
  if (Reflect.ownKeys(value).length !== value.length + 1) fail(`${label} must be a dense array without extra properties.`);
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) fail(`${label} must contain ordinary array entries.`);
  }
  return value;
}

function number(value, min, max, label, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    fail(`${label} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}.`);
  }
  return Object.is(value, -0) ? 0 : value;
}

function bounded(value, bounds, label, integer = false) {
  return number(value, bounds.min, bounds.max, label, integer);
}

function boolean(value, label) {
  if (typeof value !== 'boolean') fail(`${label} must be true or false.`);
  return value;
}

function name(value, label) {
  if (typeof value !== 'string' || value.length > PROJECT_LIMITS.nameLength || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) fail(`${label} must be a name of 1–${PROJECT_LIMITS.nameLength} characters.`);
  const result = value.trim();
  if (!result) fail(`${label} cannot be empty.`);
  return result;
}

function identifier(value, label) {
  if (typeof value !== 'string' || value.length > PROJECT_LIMITS.idLength || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)) fail(`${label} must be a valid identifier of 1–${PROJECT_LIMITS.idLength} characters.`);
  return value;
}

function timestamp(value, label) {
  if (typeof value !== 'string' || value.length > 35) fail(`${label} must be an ISO date and time.`);
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-](\d{2}):(\d{2}))$/u.exec(value);
  if (!match) fail(`${label} must be an ISO date and time with a timezone.`);
  const [, year, month, day, hour, minute, second, offsetHour, offsetMinute] = match;
  const calendarYear = Number(year);
  const leapYear = calendarYear % 4 === 0 && (calendarYear % 100 !== 0 || calendarYear % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][Number(month) - 1];
  if (Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > daysInMonth || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59 || Number(offsetHour || 0) > 23 || Number(offsetMinute || 0) > 59) fail(`${label} is not a valid date and time.`);
  const time = Date.parse(value);
  if (!Number.isFinite(time)) fail(`${label} is not a valid date and time.`);
  const normalized = new Date(time).toISOString();
  if (!/^\d{4}-/u.test(normalized)) fail(`${label} must use a four-digit calendar year.`);
  return normalized;
}

function gridBeat(value, min, max, label) {
  const result = number(value, min, max, label);
  if (!Number.isInteger(result * 4)) fail(`${label} must use quarter-beat steps.`);
  return result;
}

function transport(value) {
  object(value, TRANSPORT_FIELDS, 'Transport');
  const result = {
    bpm: bounded(value.bpm, PROJECT_LIMITS.bpm, 'Tempo'),
    beatsPerBar: bounded(value.beatsPerBar, PROJECT_LIMITS.beatsPerBar, 'Beats per bar', true),
    loop: boolean(value.loop, 'Loop'),
    loopStart: gridBeat(value.loopStart, 0, 7.75, 'Loop start'),
    loopEnd: gridBeat(value.loopEnd, 0.25, 8, 'Loop end'),
    metronome: boolean(value.metronome, 'Metronome'),
  };
  if (result.loopStart >= result.loopEnd) fail('Loop end must be after loop start.');
  return result;
}

function tracks(value) {
  array(value, 2, 'Tracks');
  if (value.length !== 2) fail('This prototype requires the Keys and Drums tracks.');
  const seen = new Set();
  return value.map((track) => {
    object(track, ['id', 'name', 'kind', 'gain', 'pan', 'mute', 'solo'], 'Track');
    if ((track.id !== 'keys' || track.kind !== 'synth') && (track.id !== 'drums' || track.kind !== 'drums')) fail('Only the built-in Keys and Drums tracks are supported.');
    if (seen.has(track.id)) fail('Track identifiers must be unique.');
    seen.add(track.id);
    return {
      id: track.id,
      name: name(track.name, 'Track name'),
      kind: track.kind,
      gain: bounded(track.gain, PROJECT_LIMITS.gain, 'Track gain'),
      pan: bounded(track.pan, PROJECT_LIMITS.pan, 'Track pan'),
      mute: boolean(track.mute, 'Track mute'),
      solo: boolean(track.solo, 'Track solo'),
    };
  });
}

export function validateInstrument(value) {
  object(value, INSTRUMENT_FIELDS, 'Instrument');
  if (!WAVEFORMS.has(value.waveform)) fail('Instrument waveform is not supported.');
  return {
    waveform: value.waveform,
    attack: bounded(value.attack, PROJECT_LIMITS.attack, 'Instrument attack'),
    release: bounded(value.release, PROJECT_LIMITS.release, 'Instrument release'),
    cutoff: bounded(value.cutoff, PROJECT_LIMITS.cutoff, 'Instrument cutoff'),
  };
}

function notes(value) {
  array(value, PROJECT_LIMITS.maxNotes, 'Notes');
  const seen = new Set();
  return value.map((note) => {
    object(note, ['id', 'beat', 'pitch', 'duration', 'velocity'], 'Note');
    const id = identifier(note.id, 'Note identifier');
    if (seen.has(id)) fail('Note identifiers must be unique.');
    seen.add(id);
    return {
      id,
      beat: number(note.beat, 0, 7.75, 'Note beat'),
      pitch: number(note.pitch, 48, 84, 'Note pitch', true),
      duration: number(note.duration, 0.25, 4, 'Note duration'),
      velocity: number(note.velocity, 0.05, 1, 'Note velocity'),
    };
  });
}

function drums(value) {
  array(value, PROJECT_LIMITS.maxDrums, 'Drum pattern');
  const seen = new Set();
  return value.map((hit) => {
    object(hit, ['beat', 'voice', 'velocity'], 'Drum hit');
    if (!DRUM_VOICES.has(hit.voice)) fail('Drum voice is not supported.');
    const beat = number(hit.beat, 0, 7.75, 'Drum beat');
    const key = `${hit.voice}:${beat}`;
    if (seen.has(key)) fail('A drum voice may only occur once at each beat.');
    seen.add(key);
    return { beat, voice: hit.voice, velocity: number(hit.velocity, 0.05, 1, 'Drum velocity') };
  });
}

function settings(value) {
  object(value, SETTINGS_FIELDS, 'Settings');
  const result = {
    lookaheadMs: bounded(value.lookaheadMs, PROJECT_LIMITS.lookaheadMs, 'Lookahead', true),
    schedulerIntervalMs: bounded(value.schedulerIntervalMs, PROJECT_LIMITS.schedulerIntervalMs, 'Scheduler interval', true),
    autosave: boolean(value.autosave, 'Autosave'),
    autosaveMs: bounded(value.autosaveMs, PROJECT_LIMITS.autosaveMs, 'Autosave interval', true),
    heartbeatTimeoutMs: bounded(value.heartbeatTimeoutMs, PROJECT_LIMITS.heartbeatTimeoutMs, 'Heartbeat timeout', true),
  };
  if (result.schedulerIntervalMs >= result.lookaheadMs) fail('Scheduler interval must be shorter than lookahead.');
  return result;
}

export function validateProject(value) {
  object(value, PROJECT_FIELDS, 'Project');
  if (value.format !== 'daewaeb.project') fail('This is not a dæwæb project.');
  if (value.version !== 1) fail('This project version is not supported.');
  object(value.master, ['gain'], 'Master');
  const result = {
    format: 'daewaeb.project',
    version: 1,
    id: identifier(value.id, 'Project identifier'),
    name: name(value.name, 'Project name'),
    updatedAt: timestamp(value.updatedAt, 'Project update time'),
    transport: transport(value.transport),
    master: { gain: bounded(value.master.gain, PROJECT_LIMITS.gain, 'Master gain') },
    tracks: tracks(value.tracks),
    instrument: validateInstrument(value.instrument),
    notes: notes(value.notes),
    drums: drums(value.drums),
    settings: settings(value.settings),
  };
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength > PROJECT_LIMITS.maxJsonBytes) fail('This project is too large for the Bridge prototype.');
  return result;
}

export function createProject() {
  if (!globalThis.crypto?.randomUUID) throw new Error('A secure browser context is required to create a project.');
  const pitches = [60, 64, 67, 72, 67, 64, 62, 67, 57, 60, 64, 69, 64, 60, 59, 62];
  return validateProject({
    format: 'daewaeb.project',
    version: 1,
    id: globalThis.crypto.randomUUID(),
    name: 'First light',
    updatedAt: new Date().toISOString(),
    transport: { bpm: 120, beatsPerBar: 4, loop: true, loopStart: 0, loopEnd: 8, metronome: false },
    master: { gain: 0.7 },
    tracks: [
      { id: 'keys', name: 'Keys', kind: 'synth', gain: 0.7, pan: 0, mute: false, solo: false },
      { id: 'drums', name: 'Drums', kind: 'drums', gain: 0.65, pan: 0, mute: false, solo: false },
    ],
    instrument: { waveform: 'triangle', attack: 0.01, release: 0.2, cutoff: 8000 },
    notes: pitches.map((pitch, index) => ({ id: `n${index + 1}`, beat: index * 0.5, pitch, duration: 0.4, velocity: 0.7 })),
    drums: [
      ...[0, 2, 4, 6].map((beat) => ({ beat, voice: 'kick', velocity: 0.85 })),
      ...[1, 3, 5, 7].map((beat) => ({ beat, voice: 'snare', velocity: 0.65 })),
      ...Array.from({ length: 16 }, (_, index) => ({ beat: index * 0.5, voice: 'hat', velocity: index % 2 ? 0.35 : 0.5 })),
    ],
    settings: { lookaheadMs: 100, schedulerIntervalMs: 25, autosave: true, autosaveMs: 1000, heartbeatTimeoutMs: 8000 },
  });
}

export function applyCommand(project, command) {
  const next = validateProject(project);
  const before = JSON.stringify(next);
  object(command, ['type', 'name', 'id', 'values', 'notes'], 'Command', true);
  if (typeof command.type !== 'string' || command.type.length > 64) fail('Command type is required.');
  const setValues = (fields, target) => {
    object(command, ['type', 'values'], 'Command');
    object(command.values, fields, 'Command values', true);
    Object.assign(target, command.values);
  };
  switch (command.type) {
    case 'project.rename':
      object(command, ['type', 'name'], 'Command');
      next.name = command.name;
      break;
    case 'transport.set':
      setValues(TRANSPORT_FIELDS, next.transport);
      break;
    case 'master.set':
      setValues(['gain'], next.master);
      break;
    case 'track.set': {
      object(command, ['type', 'id', 'values'], 'Command');
      const target = next.tracks.find((track) => track.id === command.id);
      if (!target) fail('The selected track does not exist.');
      object(command.values, TRACK_EDIT_FIELDS, 'Track values', true);
      Object.assign(target, command.values);
      break;
    }
    case 'instrument.set':
      setValues(INSTRUMENT_FIELDS, next.instrument);
      break;
    case 'notes.set':
      object(command, ['type', 'notes'], 'Command');
      next.notes = command.notes;
      break;
    case 'settings.set':
      setValues(SETTINGS_FIELDS, next.settings);
      break;
    default:
      fail('This command is not supported.');
  }
  const result = validateProject(next);
  if (JSON.stringify(result) !== before) result.updatedAt = new Date().toISOString();
  return result;
}

export function formatPosition(beat, beatsPerBar = 4) {
  number(beat, 0, Number.MAX_SAFE_INTEGER / 100, 'Position');
  number(beatsPerBar, 1, 32, 'Beats per bar', true);
  const ticks = Math.floor(beat * 100 + 1e-7);
  const wholeBeat = Math.floor(ticks / 100);
  const bar = Math.floor(wholeBeat / beatsPerBar) + 1;
  return `${String(bar).padStart(3, '0')}.${wholeBeat % beatsPerBar + 1}.${String(ticks % 100).padStart(2, '0')}`;
}
