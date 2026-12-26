// Rack parameter <-> project mapping (pure, no DOM, no audio). Some rack parameters are not rack data at all: the
// project owns them, so the Bridge controller stays the single source of truth shared with the tool pages.
//
//   bridge.tempo                    <-> project.transport.bpm
//   bridge.level, mixer.master      <-> project.master.gain
//   mixer.gainN / panN / muteN / soloN (N = 1, 2 ...)  <-> project.tracks[N - 1] gain / pan / mute / solo
//     (only the first mixer in device order, the one the audio runtime gives the project's strips to; a further mixer
//     is an ordinary rack unit with its own values)
//   synth.waveform / attack / release / cutoff <-> project.instrument
//
// Every other parameter (EQ bands, drums level, plugin trim ...) is plain rack state and goes through rack history.
// `overlayProject` shows the project values on top of a rack state (the rack history never records them: no
// double undo, no echo), `paramCommand` turns a rack knob move into a project command. MIT licence.

import { PROJECT_LIMITS } from '../../core/project.js';

/** Instrument waveform names in the order of the synth `waveform` option index. */
export const WAVEFORMS = Object.freeze(['sine', 'triangle', 'sawtooth', 'square']);

const TRACK_FIELD = /^(gain|pan|mute|solo)([1-9][0-9]?)$/;
const INSTRUMENT = Object.freeze(['waveform', 'attack', 'release', 'cutoff']);

const onOff = value => (value ? 1 : 0);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const isNum = value => typeof value === 'number' && Number.isFinite(value);

/**
 * Where a rack parameter lives. Returns null for plain rack parameters.
 * @param {string} kind device kind
 * @param {string} param parameter id
 * @returns {{scope:'transport'|'master'|'track'|'instrument', index?:number, field?:string}|null}
 */
export function mappingOf(kind, param) {
  if (typeof kind !== 'string' || typeof param !== 'string') return null;
  if (kind === 'bridge') {
    if (param === 'tempo') return { scope: 'transport', field: 'bpm' };
    if (param === 'level') return { scope: 'master', field: 'gain' };
    return null;
  }
  if (kind === 'mixer') {
    if (param === 'master') return { scope: 'master', field: 'gain' };
    const m = TRACK_FIELD.exec(param);
    if (m) {
      const index = Number(m[2]) - 1;
      if (index >= 0 && index < 8) return { scope: 'track', index, field: m[1] };
    }
    return null;
  }
  if (kind === 'synth' && INSTRUMENT.includes(param)) return { scope: 'instrument', field: param };
  return null;
}

/**
 * True when this device's mapped parameters stand for the project: every unit except a second or later mixer.
 * @param {object} state rack state
 * @param {{id:string, kind:string}} device
 * @returns {boolean}
 */
export const ownsProject = (state, device) => device.kind !== 'mixer' || state.devices.find(d => d.kind === 'mixer')?.id === device.id;

/**
 * True when the project owns this parameter.
 * @param {string} kind
 * @param {string} param
 * @returns {boolean}
 */
export const isProjectParam = (kind, param) => mappingOf(kind, param) !== null;

/**
 * The project's value for a mapped rack parameter, converted to the rack's number format.
 * @param {object|null} project validated project
 * @param {string} kind
 * @param {string} param
 * @returns {number|undefined} undefined when unmapped or when the project has no such track
 */
export function projectValue(project, kind, param) {
  const map = mappingOf(kind, param);
  if (!map || !project) return undefined;
  if (map.scope === 'transport') return isNum(project.transport?.[map.field]) ? project.transport[map.field] : undefined;
  if (map.scope === 'master') return isNum(project.master?.gain) ? project.master.gain : undefined;
  if (map.scope === 'instrument') {
    const value = project.instrument?.[map.field];
    if (map.field === 'waveform') { const i = WAVEFORMS.indexOf(value); return i < 0 ? undefined : i; }
    return isNum(value) ? value : undefined;
  }
  const track = project.tracks?.[map.index];
  if (!track) return undefined;
  const value = track[map.field];
  if (map.field === 'mute' || map.field === 'solo') return typeof value === 'boolean' ? onOff(value) : undefined;
  return isNum(value) ? value : undefined;
}

/**
 * The project command a rack parameter change means. Pure; the controller validates and applies it.
 * @param {object|null} project validated project (track ids come from it)
 * @param {string} kind
 * @param {string} param
 * @param {number} value rack value
 * @returns {object|null} `{type, ...}` project command, or null when the parameter is not project-owned
 *   (or the project has no matching track)
 */
export function paramCommand(project, kind, param, value) {
  const map = mappingOf(kind, param);
  if (!map || !project || !isNum(value)) return null;
  if (map.scope === 'transport') return { type: 'transport.set', values: { bpm: clamp(Math.round(value), PROJECT_LIMITS.bpm.min, PROJECT_LIMITS.bpm.max) } };
  if (map.scope === 'master') return { type: 'master.set', values: { gain: clamp(value, 0, 1) } };
  if (map.scope === 'instrument') {
    if (map.field === 'waveform') return { type: 'instrument.set', values: { waveform: WAVEFORMS[clamp(Math.round(value), 0, WAVEFORMS.length - 1)] } };
    const limit = PROJECT_LIMITS[map.field];
    return { type: 'instrument.set', values: { [map.field]: limit ? clamp(value, limit.min, limit.max) : value } };
  }
  const track = project.tracks?.[map.index];
  if (!track) return null;
  const values = map.field === 'mute' || map.field === 'solo' ? { [map.field]: value >= 0.5 } : { [map.field]: map.field === 'gain' ? clamp(value, 0, 1) : clamp(value, -1, 1) };
  return { type: 'track.set', id: track.id, values };
}

/**
 * Key that groups the edits of one knob gesture, so the project history records one step per gesture.
 * @param {string} deviceId
 * @param {string} param
 * @returns {string}
 */
export const coalesceKey = (deviceId, param) => `rack:${deviceId}:${param}`;

/**
 * The mapped values of one device, from the project (only those that differ from the device's own values).
 * @param {{kind:string, params:object}} device
 * @param {object} project
 * @returns {Record<string, number>}
 */
export function deviceOverlay(device, project) {
  const out = {};
  for (const key of Object.keys(device.params)) {
    const value = projectValue(project, device.kind, key);
    if (value !== undefined && !Object.is(device.params[key], value)) out[key] = value;
  }
  return out;
}

/**
 * The rack state as shown and played: project-owned parameters read from the project. Structure is shared (an
 * unchanged device keeps its object identity, so the chassis' keyed diff touches only what changed) and the
 * result is frozen. The rack history and the saved rack never contain these overrides.
 * @param {object} state rack state
 * @param {object|null} project validated project
 * @returns {object} `state` itself when nothing differs
 */
export function overlayProject(state, project) {
  if (!state || !project) return state;
  let changed = false;
  const devices = state.devices.map(device => {
    if (!ownsProject(state, device)) return device;
    const patch = deviceOverlay(device, project);
    if (!Object.keys(patch).length) return device;
    changed = true;
    return Object.freeze({ ...device, params: Object.freeze({ ...device.params, ...patch }) });
  });
  if (!changed) return state;
  return Object.freeze({ ...state, devices: Object.freeze(devices) });
}

/**
 * Same as {@link overlayProject} but remembers the last result for one (state, project) pair, so a polling
 * caller gets a stable identity until either input changes.
 * @returns {(state:object, project:object|null)=>object}
 */
export function createOverlayCache() {
  let lastState = null;
  let lastProject = null;
  let lastResult = null;
  return (state, project) => {
    if (state === lastState && project === lastProject && lastResult) return lastResult;
    lastState = state;
    lastProject = project;
    lastResult = overlayProject(state, project);
    return lastResult;
  };
}

const TRANSIENT_TYPES = Object.freeze(['select', 'setView', 'flip']);

/**
 * True for commands that only change what is shown (selection, view, flip): allowed on a read-only page and
 * never saved or recorded in history.
 * @param {object} command
 * @returns {boolean}
 */
export function isTransientCommand(command) {
  if (!command || typeof command !== 'object') return false;
  if (command.type === 'batch') return Array.isArray(command.commands) && command.commands.length > 0 && command.commands.every(isTransientCommand);
  return TRANSIENT_TYPES.includes(command.type);
}

/**
 * Split a rack command into the part that is rack data and the project commands it implies. A `setParam` on a
 * project-owned parameter becomes a project command only (the rack history never sees it); a batch is split
 * command by command. Unknown devices or parameters are left to the rack command layer to reject.
 * @param {object} command rack command
 * @param {object} state rack state (current history state)
 * @param {object|null} project validated project
 * @returns {{rack:object|null, project:Array<{command:object, key:string}>}} `key` groups one knob gesture
 */
export function routeCommand(command, state, project) {
  const route = { rack: command, project: [] };
  if (!command || typeof command !== 'object') return route;
  const split = single => {
    if (single?.type !== 'setParam' || typeof single.id !== 'string' || typeof single.param !== 'string') return false;
    const device = state?.devices?.find(d => d.id === single.id);
    if (!device || !ownsProject(state, device)) return false;
    const mapped = paramCommand(project, device.kind, single.param, single.value);
    if (!mapped) return false;
    route.project.push({ command: mapped, key: coalesceKey(device.id, single.param) });
    return true;
  };
  if (command.type === 'batch' && Array.isArray(command.commands)) {
    const rest = command.commands.filter(sub => !split(sub));
    route.rack = rest.length === command.commands.length ? command : rest.length === 0 ? null : { ...command, commands: rest };
    return route;
  }
  if (split(command)) route.rack = null;
  return route;
}

/**
 * The same rack state with every device (and the state itself) as a new object. Pushing it to the chassis makes
 * every unit re-read its values, which snaps a control back after a refused change.
 * @param {object} state
 * @returns {object}
 */
export function freshState(state) {
  return Object.freeze({ ...state, devices: Object.freeze(state.devices.map(device => Object.freeze({ ...device }))) });
}
