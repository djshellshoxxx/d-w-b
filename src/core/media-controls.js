// Bounded control metadata only. Original audio remains inside the owner's
// validated DWMIX001 package; it is never part of a peer snapshot or command.
import { MEDIA_LIMITS } from './media.js';

const TRACK_FIELDS = ['id', 'name', 'gain', 'pan', 'mute', 'solo'];
const EDIT_FIELDS = ['gain', 'pan', 'mute', 'solo'];
const fail = message => { throw new TypeError(message); };

function record(value, fields, label, partial = false) {
  if (!value || typeof value !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(`Invalid ${label}.`);
  const keys = Reflect.ownKeys(value);
  if (keys.length > fields.length || (!partial && keys.length !== fields.length) ||
      (partial && keys.length === 0)) fail(`Invalid ${label} fields.`);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!fields.includes(key) || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value'))
      fail(`Invalid ${label} property.`);
  }
  if (!partial && fields.some(field => !Object.hasOwn(value, field))) fail(`Missing ${label} field.`);
}

function number(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    fail(`Invalid media ${label}.`);
  return Object.is(value, -0) ? 0 : value;
}

function name(value) {
  if (typeof value !== 'string' || value.length > 80 || !value.trim().length ||
      /[\u0000-\u001f\u007f-\u009f]/u.test(value)) fail('Invalid media name.');
  return value;
}

function identifier(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/u.test(value))
    fail('Invalid media track identifier.');
  return value;
}

function control(field, value) {
  if (field === 'gain') return number(value, 0, 1, 'gain');
  if (field === 'pan') return number(value, -1, 1, 'pan');
  if (typeof value !== 'boolean') fail(`Invalid media ${field}.`);
  return value;
}

export function validateMediaControls(value) {
  record(value, ['name', 'masterGain', 'tracks'], 'media controls');
  const mixName = name(value.name), masterGain = number(value.masterGain, 0, 1, 'master gain');
  const tracks = value.tracks;
  if (!Array.isArray(tracks) || Object.getPrototypeOf(tracks) !== Array.prototype ||
      tracks.length < 1 || tracks.length > MEDIA_LIMITS.maxTracks ||
      Reflect.ownKeys(tracks).length !== tracks.length + 1) fail('Invalid media control tracks.');
  const ids = new Set(), result = [];
  for (let index = 0; index < tracks.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(tracks, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) fail('Invalid media control track entry.');
    const track = descriptor.value;
    record(track, TRACK_FIELDS, 'media track controls');
    const id = identifier(track.id);
    if (ids.has(id)) fail('Duplicate media track identifier.');
    ids.add(id);
    result.push({id, name:name(track.name), gain:control('gain',track.gain),
      pan:control('pan',track.pan), mute:control('mute',track.mute), solo:control('solo',track.solo)});
  }
  return {name:mixName, masterGain, tracks:result};
}

export function mediaControlsFromMix(mix) {
  return validateMediaControls({name:mix.name, masterGain:mix.masterGain,
    tracks:mix.tracks.map(({id,name,gain,pan,mute,solo}) => ({id,name,gain,pan,mute,solo}))});
}

export function isMediaControlCommand(command) {
  if (!command || typeof command !== 'object') return false;
  // Inspect the descriptor, not a getter, before choosing the strict validator.
  const type = Object.getOwnPropertyDescriptor(command, 'type')?.value;
  return type === 'media.track.set' || type === 'media.master.set';
}

export function validateMediaCommand(command) {
  record(command, ['type', 'expectedRevision', 'id', 'values'], 'media command', true);
  const track = command.type === 'media.track.set';
  if (!track && command.type !== 'media.master.set') fail('Unsupported media command.');
  record(command, track ? ['type', 'expectedRevision', 'id', 'values'] :
    ['type', 'expectedRevision', 'values'], 'media command');
  if (!Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 0)
    fail('Media command requires a valid expectedRevision.');
  record(command.values, track ? EDIT_FIELDS : ['gain'], 'media command values', track);
  const values = {};
  for (const field of Object.keys(command.values)) values[field] = control(field, command.values[field]);
  return {type:command.type, expectedRevision:command.expectedRevision,
    ...(track ? {id:identifier(command.id)} : {}), values};
}

export function assertMediaRevision(expectedRevision, revision) {
  if (expectedRevision !== revision)
    throw new Error('Project changed before this media edit. Latest controls loaded; please retry the edit.');
}

export function applyMediaControlCommand(controls, command) {
  const checked = validateMediaCommand(command);
  if (controls === null) throw new Error('No attached media mix is available to edit.');
  const next = validateMediaControls(controls);
  if (checked.type === 'media.master.set') next.masterGain = checked.values.gain;
  else {
    const track = next.tracks.find(item => item.id === checked.id);
    if (!track) throw new Error('The selected media track does not exist.');
    Object.assign(track, checked.values);
  }
  return JSON.stringify(next) === JSON.stringify(controls) ? null : next;
}
