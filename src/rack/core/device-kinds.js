// Rack device descriptors: ports, params, heights (U), roles. Pure data, no DOM.
// Single source of truth for what every rack unit can plug into. MIT licence.
import { TYPES as EFFECT_TYPES } from '../../core/effects-layout.js';
import { PROJECT_LIMITS } from '../../core/project.js';

/** Hard bounds shared by validators, commands and layout. */
export const RACK_LIMITS = Object.freeze({
  maxDevices: 64,
  maxCables: 256,
  maxCabinets: 8,
  maxSlots: 64,
  maxCabinetU: 48,
  maxIdLength: 64,
  maxNameLength: 64,
  maxBytes: 256 * 1024,
  maxUndo: 100,
  maxPluginState: 128 * 1024,
  maxBatch: 64
});

/** Allowed id characters for devices, cables, cabinets and groups. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Cable/port signal types with connector style (UI hint) and display label. */
export const PORT_TYPES = Object.freeze({
  audio: Object.freeze({ type: 'audio', label: 'Audio', connector: 'trs-6.35mm', color: '#e2a03f' }),
  midi: Object.freeze({ type: 'midi', label: 'MIDI', connector: 'din-5', color: '#4f8fe0' }),
  link: Object.freeze({ type: 'link', label: 'Session link', connector: 'rj', color: '#58c47a' }),
  cv: Object.freeze({ type: 'cv', label: 'CV / gate', connector: 'ts-3.5mm', color: '#c85fd0' })
});

/**
 * Recursively freeze plain JSON-like data (internal helper shared by the rack core).
 * @param {any} value
 * @returns {any} the same value, frozen
 */
export const deepFreeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
};

const port = (id, label, dir, type, side, extra = {}) => {
  const channels = type === 'audio' && extra.mono !== true ? 2 : 1;
  const out = { id, label, dir, type, channels, side };
  if (channels === 2) out.pair = true;
  if (extra.multi) out.multi = true;
  if (extra.main) out.main = true;
  if (extra.sidechain) { out.sidechain = true; out.optional = true; }
  return out;
};
const audioIn = (id, label, side = 'rear', extra) => port(id, label, 'in', 'audio', side, extra);
const audioOut = (id, label, side = 'rear', extra) => port(id, label, 'out', 'audio', side, extra);
const linkIn = () => port('link', 'Session link', 'in', 'link', 'rear');
const midiIn = (side = 'rear', id = 'midi-in') => port(id, 'MIDI in', 'in', 'midi', side);
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1));

const pct = (label, initial, extra = {}) => ({ label, min: 0, max: 1, step: 0.01, initial, unit: '', ...extra });
const copyParams = source => Object.fromEntries(Object.entries(source).map(([k, v]) => [k, { ...v }]));

const mixerParams = () => {
  const params = { master: pct('Master', 0.7), 'aux1-return': pct('Aux 1 return', 0.5), 'aux2-return': pct('Aux 2 return', 0.5), 'hp-level': pct('Phones', 0.6) };
  for (const n of range(8, x => x)) {
    params[`gain${n}`] = pct(`Ch ${n} gain`, 0.7);
    params[`pan${n}`] = { label: `Ch ${n} pan`, min: -1, max: 1, step: 0.01, initial: 0, unit: '' };
    params[`mute${n}`] = { label: `Ch ${n} mute`, min: 0, max: 1, step: 1, initial: 0, unit: '' };
    params[`solo${n}`] = { label: `Ch ${n} solo`, min: 0, max: 1, step: 1, initial: 0, unit: '' };
  }
  return params;
};

const mixerPaths = () => {
  const paths = [];
  const outs = ['master-out', 'aux1-send', 'aux2-send', 'headphone'];
  for (const n of range(8, x => x)) for (const o of outs) paths.push([`ch${n}`, o]);
  for (const r of ['aux1-return', 'aux2-return']) for (const o of ['master-out', 'headphone']) paths.push([r, o]);
  return paths;
};

const patchbayPorts = () => range(24, n => n).flatMap(n => {
  const id = String(n).padStart(2, '0');
  return [
    audioIn(`in-${id}`, `Point ${n} in`, 'rear', { mono: true }),
    audioOut(`out-${id}`, `Point ${n} out`, 'rear', { mono: true })
  ];
});
const patchbayPaths = () => range(24, n => [`in-${String(n).padStart(2, '0')}`, `out-${String(n).padStart(2, '0')}`]);

const pluginPorts = () => [
  audioIn('in', 'Audio in'), audioIn('sidechain', 'Sidechain in', 'rear', { sidechain: true }), midiIn('rear'),
  audioOut('out', 'Audio out')
];
const pluginParams = () => ({ gain: { label: 'Output trim', min: -24, max: 12, step: 0.5, initial: 0, unit: ' dB' } });

/**
 * Raw descriptor table. `role` drives autoConnect; `delay` flags a device whose internal path
 * may close a feedback loop; `paths` lists internal [inPort, outPort] signal paths
 * (default: every non-link input reaches every non-link output).
 */
const RAW = [
  { kind: 'power', name: 'Lightning', model: 'PW-1', units: 1, role: 'power', ports: [],
    params: { on: { label: 'Mains', min: 0, max: 1, step: 1, initial: 1, unit: '' } },
    hardwareRef: 'Furman PL-8 style 1U power conditioner with switch and pilot lamp' },
  { kind: 'bridge', name: 'Bridge', model: 'BR-01', units: 2, role: 'clock', tool: 'bridge',
    ports: [...range(12, n => port(`link${n}`, `Link ${n}`, 'out', 'link', 'rear')), port('clock', 'Clock out', 'out', 'cv', 'rear')],
    params: { tempo: { label: 'Tempo', min: PROJECT_LIMITS.bpm.min, max: PROJECT_LIMITS.bpm.max, step: 1, initial: 120, unit: ' BPM' }, level: pct('Level', 0.7) },
    paths: [], hardwareRef: 'Rackmount master clock / sync box (Roland SBX-1 class) with session link hub' },
  { kind: 'sequencer', name: 'Piano Roll', model: 'PR-3', units: 3, role: 'sequencer', tool: 'piano-roll',
    ports: [linkIn(), midiIn('front', 'midi-in'), port('midi-out', 'MIDI out', 'out', 'midi', 'rear')],
    params: {}, hardwareRef: 'Hardware sequencer / MPC-style note grid with MIDI DIN in front, out at rear' },
  { kind: 'synth', name: 'Instruments', model: 'SY-1', units: 3, role: 'instrument', tool: 'instruments',
    ports: [linkIn(), midiIn('rear'), port('mod', 'Mod CV in', 'in', 'cv', 'rear'), audioOut('out', 'Audio out')],
    params: {
      level: pct('Level', 0.7),
      waveform: { label: 'Waveform', min: 0, max: 3, step: 1, initial: 1, unit: '', options: ['sine', 'triangle', 'sawtooth', 'square'] },
      attack: { label: 'Attack', min: PROJECT_LIMITS.attack.min, max: PROJECT_LIMITS.attack.max, step: 0.005, initial: 0.01, unit: ' s', curve: 'log' },
      release: { label: 'Release', min: PROJECT_LIMITS.release.min, max: PROJECT_LIMITS.release.max, step: 0.01, initial: 0.2, unit: ' s', curve: 'log' },
      cutoff: { label: 'Cutoff', min: PROJECT_LIMITS.cutoff.min, max: PROJECT_LIMITS.cutoff.max, step: 10, initial: 8000, unit: ' Hz', curve: 'log' }
    },
    hardwareRef: 'Rackmount virtual-analog module (Korg MS-20 / Moog Sub-style voice with CV in)' },
  { kind: 'drums', name: 'Drums', model: 'DR-2', units: 2, role: 'instrument', tool: 'instruments',
    ports: [linkIn(), midiIn('rear'), port('clock-in', 'Clock in', 'in', 'cv', 'rear'), audioOut('out', 'Audio out')],
    params: { level: pct('Level', 0.65) }, hardwareRef: 'Rackmount drum machine (Roland TR-style, clock in and stereo out)' },
  { kind: 'mixer', name: 'Mixer', model: 'MX-8', units: 4, role: 'mixer', tool: 'mixer',
    ports: [
      linkIn(),
      ...range(8, n => audioIn(`ch${n}`, `Ch ${n} in`)),
      audioOut('aux1-send', 'Aux 1 send'), audioOut('aux2-send', 'Aux 2 send'),
      audioIn('aux1-return', 'Aux 1 return'), audioIn('aux2-return', 'Aux 2 return'),
      audioOut('master-out', 'Master out', 'rear', { main: true }), audioOut('headphone', 'Phones', 'front')
    ],
    params: mixerParams(), paths: mixerPaths(), hardwareRef: 'Rack line mixer (Mackie 1202 / Allen & Heath ZED class): 8 stereo ch, 2 aux, master, phones' },
  { kind: 'contour-eq', name: EFFECT_TYPES.eq.name, model: 'EQ-3', units: 2, role: 'effect', tool: 'effects', effect: 'eq',
    ports: [linkIn(), audioIn('in', 'Audio in'), audioOut('out', 'Audio out')],
    params: copyParams(EFFECT_TYPES.eq.parameters), hardwareRef: 'Three-band program equaliser (API 550 / Neve 1073 style)' },
  { kind: 'press-compressor', name: EFFECT_TYPES.compressor.name, model: 'CP-1', units: 2, role: 'effect', tool: 'effects', effect: 'compressor',
    ports: [linkIn(), audioIn('in', 'Audio in'), audioIn('sidechain', 'Sidechain in', 'rear', { sidechain: true }), audioOut('out', 'Audio out')],
    params: copyParams(EFFECT_TYPES.compressor.parameters), hardwareRef: 'FET/VCA compressor with external sidechain (UREI 1176 / dbx 160 class)' },
  { kind: 'drift-delay', name: EFFECT_TYPES.delay.name, model: 'DL-2', units: 2, role: 'effect', tool: 'effects', effect: 'delay', delay: true,
    ports: [linkIn(), audioIn('in', 'Audio in'), audioOut('out', 'Audio out')],
    params: copyParams(EFFECT_TYPES.delay.parameters), hardwareRef: 'Tape/analogue echo (Roland RE-201 Space Echo / Boss DD-class)' },
  { kind: 'recorder', name: 'Recorder', model: 'RC-2', units: 2, role: 'source', tool: 'recorder',
    ports: [linkIn(), audioIn('in', 'Line in', 'front'), port('mic', 'Mic in', 'in', 'audio', 'front', { mono: true }), audioOut('out', 'Playback out')],
    params: { 'input-gain': { label: 'Input gain', min: 0, max: 1, step: 0.01, initial: 0.5, unit: '' } },
    hardwareRef: 'Multitrack field recorder (Tascam DP / Zoom R-series): combo mic/line inputs on the front panel' },
  { kind: 'audio-editor', name: 'Audio Editor', model: 'AE-1', units: 3, role: 'source', tool: 'audio-editor',
    ports: [linkIn(), audioOut('out', 'Audio out')], params: { level: pct('Level', 0.7) },
    hardwareRef: 'Hardware sampler / waveform editor with trim display (Akai MPC / Roland SP class)' },
  { kind: 'arranger', name: 'Arranger', model: 'AR-1', units: 3, role: 'source', tool: 'arranger',
    ports: [linkIn(), audioOut('out', 'Audio out')], params: { level: pct('Level', 0.7) },
    hardwareRef: 'Hardware timeline arranger / song mode sequencer (Akai MPC Song mode class)' },
  { kind: 'export', name: 'Export', model: 'EX-1', units: 1, role: 'sink', tool: 'export',
    ports: [linkIn(), audioIn('in', 'Mix in', 'rear', { multi: true })], params: {}, paths: [],
    hardwareRef: 'Rack CD/digital mastering recorder (Tascam CD-RW class)' },
  { kind: 'patchbay', name: 'Patchbay', model: 'PB-24', units: 1, role: 'utility',
    ports: patchbayPorts(), params: {}, paths: patchbayPaths(),
    hardwareRef: 'ART P48 / Behringer PX3000 style 1U patchbay, 24 normalled points' },
  { kind: 'plugin-wclap', name: 'WebCLAP', model: 'PH-C', units: 2, role: 'host', adapter: 'wclap',
    ports: pluginPorts(), params: pluginParams(), hardwareRef: 'Plugin host rack unit (UAD-2 / Waves SoundGrid style) running a CLAP module' },
  { kind: 'plugin-wam', name: 'WAM 2', model: 'PH-W', units: 2, role: 'host', adapter: 'wam',
    ports: pluginPorts(), params: pluginParams(), hardwareRef: 'Plugin host rack unit (UAD-2 / Waves SoundGrid style) running a Web Audio Module' },
  { kind: 'monitor', name: 'Monitor', model: 'MN-2', units: 2, role: 'sink',
    ports: [audioIn('in', 'Mix in', 'rear', { multi: true }), audioOut('speakers', 'Speakers out'), audioOut('headphone', 'Phones', 'front')],
    params: { level: pct('Level', 0.8), 'hp-level': pct('Phones', 0.6) },
    hardwareRef: 'Monitor controller (Mackie Big Knob / PreSonus Monitor Station): speaker out, phones jack at the front' }
];

const defaultPaths = ports => {
  const ins = ports.filter(p => p.dir === 'in' && p.type !== 'link');
  const outs = ports.filter(p => p.dir === 'out' && p.type !== 'link');
  return ins.flatMap(i => outs.map(o => [i.id, o.id]));
};

const build = raw => {
  const ids = new Set();
  for (const p of raw.ports) {
    if (ids.has(p.id)) throw new Error(`duplicate port ${raw.kind}.${p.id}`);
    ids.add(p.id);
  }
  return deepFreeze({
    ...raw, vendor: 'dæwæb', ports: raw.ports, paths: raw.paths ?? defaultPaths(raw.ports),
    delay: raw.delay === true, hardwareRef: raw.hardwareRef
  });
};

/** Frozen map kind -> descriptor. */
export const DEVICE_KINDS = Object.freeze(Object.fromEntries(RAW.map(raw => [raw.kind, build(raw)])));

/**
 * Descriptor lookup.
 * @param {string} kind
 * @returns {object|null} frozen descriptor or null when the kind is unknown (never throws).
 */
export function getKind(kind) {
  return typeof kind === 'string' && Object.hasOwn(DEVICE_KINDS, kind) ? DEVICE_KINDS[kind] : null;
}

/**
 * Find a port on a kind.
 * @param {string} kind
 * @param {string} portId
 * @returns {object|null}
 */
export function findKindPort(kind, portId) {
  const descriptor = getKind(kind);
  return descriptor?.ports.find(p => p.id === portId) ?? null;
}

/**
 * Primary (non-sidechain) port of a direction/type: the port flagged `main`, else the first.
 * Used for chains, insertion and auto routing.
 * @param {string} kind
 * @param {'in'|'out'} dir
 * @param {string} [type]
 * @returns {object|null}
 */
export function mainPort(kind, dir, type = 'audio') {
  const descriptor = getKind(kind);
  const candidates = descriptor?.ports.filter(p => p.dir === dir && p.type === type && !p.sidechain) ?? [];
  return candidates.find(p => p.main) ?? candidates[0] ?? null;
}
