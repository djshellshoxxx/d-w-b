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

// Patchbay points are stereo (an L/R jack pair per point). Every audio output in the rack is stereo, so a mono jack
// could never be fed (a stereo output may not feed a mono input) and nothing could use the unit. The jack ids are
// unchanged, so stored racks stay valid (see normalizeCables for the one legacy cable shape).
const patchbayPorts = () => range(24, n => n).flatMap(n => {
  const id = String(n).padStart(2, '0');
  return [
    audioIn(`in-${id}`, `Point ${n} in`, 'rear'),
    audioOut(`out-${id}`, `Point ${n} out`, 'rear')
  ];
});
const patchbayPaths = () => range(24, n => [`in-${String(n).padStart(2, '0')}`, `out-${String(n).padStart(2, '0')}`]);

const pluginPorts = () => [
  audioIn('in', 'Audio in'), audioIn('sidechain', 'Sidechain in', 'rear', { sidechain: true }), midiIn('front'),
  ...range(4, n => port(`mod${n}`, `Param mod ${n}`, 'in', 'cv', 'rear')), audioOut('out', 'Audio out')
];
const pluginParams = () => ({ gain: { label: 'Output trim', min: -24, max: 12, step: 0.5, initial: 0, unit: ' dB' } });

/**
 * Raw descriptor table (models, heights and port sets follow docs/HARDWARE_REFERENCE.md section 4).
 * `role` drives autoConnect; `delay` flags a device whose internal path may close a feedback loop;
 * `paths` lists internal [inPort, outPort] signal paths (default: every non-link input reaches every
 * non-link output); `feed` names the sequencer output port that drives an instrument.
 */
const RAW = [
  { kind: 'power', name: 'Lightning', model: 'PWR-8', units: 1, role: 'power', ports: [],
    params: { on: { label: 'Mains', min: 0, max: 1, step: 1, initial: 1, unit: '' } },
    hardwareRef: 'Furman PL-PLUS C / M-8x2: 1U power conditioner, rocker switch and pilot lamp' },
  { kind: 'bridge', name: 'Bridge', model: 'BR-01', units: 2, role: 'clock', tool: 'bridge',
    ports: [...range(12, n => port(`link${n}`, `Link ${n}`, 'out', 'link', 'rear')), port('clock', 'Clock out', 'out', 'cv', 'rear'), audioOut('headphone', 'Phones', 'front')],
    params: { tempo: { label: 'Tempo', min: PROJECT_LIMITS.bpm.min, max: PROJECT_LIMITS.bpm.max, step: 1, initial: 120, unit: ' BPM' }, level: pct('Level', 0.7), 'hp-level': pct('Phones', 0.6) },
    paths: [], hardwareRef: 'MOTU MIDI Timepiece AV / Alesis ADAT XT: rack sync master with time display, transport and session ports' },
  { kind: 'sequencer', name: 'Piano Roll', model: 'PC-4', units: 4, role: 'sequencer', tool: 'piano-roll',
    ports: [
      linkIn(), midiIn('front', 'midi-in'), port('sync-in', 'Sync in', 'in', 'cv', 'rear'),
      port('midi-out', 'MIDI out', 'out', 'midi', 'rear'), port('midi-out-drums', 'Drums out', 'out', 'midi', 'rear'),
      ...range(4, n => port(`gate${n}`, `Gate ${n}`, 'out', 'cv', 'rear')), ...range(4, n => port(`pitch${n}`, `Pitch CV ${n}`, 'out', 'cv', 'rear'))
    ],
    params: {}, hardwareRef: 'Yamaha QY700 / Alesis MMT-8 hardware sequencers with a large graphic LCD, MIDI DIN in front' },
  { kind: 'synth', name: 'Instruments', model: 'SY-2', units: 2, role: 'instrument', tool: 'instruments', feed: 'midi-out',
    ports: [
      linkIn(), midiIn('front'), port('gate-in', 'Gate in', 'in', 'cv', 'rear'), port('pitch-in', 'Pitch CV in', 'in', 'cv', 'rear'),
      port('mod', 'Mod in (cutoff)', 'in', 'cv', 'rear'), audioOut('out', 'Audio out')
    ],
    params: {
      level: pct('Level', 0.7),
      waveform: { label: 'Waveform', min: 0, max: 3, step: 1, initial: 1, unit: '', options: ['sine', 'triangle', 'sawtooth', 'square'] },
      attack: { label: 'Attack', min: PROJECT_LIMITS.attack.min, max: PROJECT_LIMITS.attack.max, step: 0.005, initial: 0.01, unit: ' s', curve: 'log' },
      release: { label: 'Release', min: PROJECT_LIMITS.release.min, max: PROJECT_LIMITS.release.max, step: 0.01, initial: 0.2, unit: ' s', curve: 'log' },
      cutoff: { label: 'Cutoff', min: PROJECT_LIMITS.cutoff.min, max: PROJECT_LIMITS.cutoff.max, step: 10, initial: 8000, unit: ' Hz', curve: 'log' }
    },
    hardwareRef: 'Korg Triton Rack / Roland XV-5080: 2U sound module, four real-time knobs, MIDI in and phones at the front' },
  { kind: 'drums', name: 'Drums', model: 'DR-2', units: 2, role: 'instrument', tool: 'instruments', feed: 'midi-out-drums',
    ports: [linkIn(), midiIn('rear'), port('clock-in', 'Clock in', 'in', 'cv', 'rear'), audioOut('out', 'Audio out')],
    params: { level: pct('Level', 0.65) }, hardwareRef: 'Roland TR-style rack drum machine: clock in, MIDI in and a stereo output pair' },
  { kind: 'mixer', name: 'Mixer', model: 'MX-5', units: 3, role: 'mixer', tool: 'mixer',
    ports: [
      linkIn(),
      ...range(8, n => audioIn(`ch${n}`, `Ch ${n} in`)),
      audioOut('aux1-send', 'Aux 1 send'), audioOut('aux2-send', 'Aux 2 send'),
      audioIn('aux1-return', 'Aux 1 return'), audioIn('aux2-return', 'Aux 2 return'),
      audioOut('master-out', 'Master out', 'rear', { main: true }), audioOut('headphone', 'Phones', 'front')
    ],
    params: mixerParams(), paths: mixerPaths(), hardwareRef: 'Alesis iMultiMix 9R / PreSonus StudioLive RM16AI: 3U rack mixer, strips with faders and meters, aux send/return, phones' },
  { kind: 'contour-eq', name: EFFECT_TYPES.eq.name, model: 'EQ-3', units: 1, role: 'effect', tool: 'effects', effect: 'eq',
    ports: [linkIn(), audioIn('in', 'Audio in'), audioOut('out', 'Audio out')],
    params: copyParams(EFFECT_TYPES.eq.parameters), hardwareRef: 'Behringer Ultra-Q PEQ2200 / dbx 215s: 1U equaliser with LED in/out ladders' },
  { kind: 'press-compressor', name: EFFECT_TYPES.compressor.name, model: 'CP-1', units: 1, role: 'effect', tool: 'effects', effect: 'compressor',
    ports: [linkIn(), audioIn('in', 'Audio in'), audioIn('sidechain', 'Sidechain in', 'rear', { sidechain: true }), audioOut('out', 'Audio out')],
    params: copyParams(EFFECT_TYPES.compressor.parameters), hardwareRef: 'dbx 166xs / UREI 1176: compressor with gain-reduction ladder and sidechain insert' },
  { kind: 'drift-delay', name: EFFECT_TYPES.delay.name, model: 'DL-2', units: 1, role: 'effect', tool: 'effects', effect: 'delay', delay: true,
    ports: [linkIn(), audioIn('in', 'Audio in'), audioOut('out', 'Audio out')],
    params: copyParams(EFFECT_TYPES.delay.parameters), hardwareRef: 'TC Electronic D-Two / Zoom RFX-2000: 1U delay with tap tempo and numeric time display' },
  { kind: 'recorder', name: 'Recorder', model: 'RC-3', units: 3, role: 'source', tool: 'recorder',
    ports: [linkIn(), audioIn('in', 'Line in', 'front'), port('mic', 'Mic in', 'in', 'audio', 'front', { mono: true }), audioOut('out', 'Playback out'), audioOut('headphone', 'Phones', 'front')],
    params: {
      'input-gain': pct('Input gain', 0.5), monitor: pct('Monitor', 0.5),
      phantom: { label: '48 V', min: 0, max: 1, step: 1, initial: 0, unit: '' }
    },
    hardwareRef: 'Alesis ADAT HD24 / Tascam DA-30: 3U recorder, bar meters, combo mic/line inputs and phones on the front' },
  { kind: 'audio-editor', name: 'Audio Editor', model: 'WE-4', units: 4, role: 'source', tool: 'audio-editor',
    ports: [linkIn(), audioOut('out', 'Audio out')], params: { level: pct('Level', 0.7) },
    hardwareRef: 'Akai S6000 / Alesis MasterLink ML-9600: sampler-editor with a large screen, jog wheel and trim controls' },
  { kind: 'arranger', name: 'Arranger', model: 'AR-4', units: 4, role: 'source', tool: 'arranger',
    ports: [linkIn(), audioOut('out', 'Audio out')], params: { level: pct('Level', 0.7) },
    hardwareRef: 'Roland VS-2480 / Alesis HD24: timeline workstation with wide screen, jog wheel and locate keys' },
  { kind: 'export', name: 'Export', model: 'EX-2', units: 2, role: 'sink', tool: 'export',
    ports: [linkIn(), audioIn('in', 'Mix in', 'rear', { multi: true })], params: {}, paths: [],
    hardwareRef: 'Alesis MasterLink ML-9600 / Tascam CD-RW900: 2U mastering recorder with a create-file button' },
  { kind: 'patchbay', name: 'Patchbay', model: 'PB-48', units: 2, role: 'utility',
    ports: patchbayPorts(), params: {}, paths: patchbayPaths(),
    hardwareRef: 'Behringer Ultrapatch Pro PX3000: 24 normalled channels, 48 balanced jacks, normal/half-normal/thru' },
  { kind: 'plugin-wclap', name: 'WebCLAP', model: 'HX-C', units: 5, role: 'host', adapter: 'wclap',
    ports: pluginPorts(), params: pluginParams(), hardwareRef: 'Muse Research Receptor: plugin host rack with a monitor window, push encoders and MIDI in on the front' },
  { kind: 'plugin-wam', name: 'WAM 2', model: 'HX-W', units: 5, role: 'host', adapter: 'wam',
    ports: pluginPorts(), params: pluginParams(), hardwareRef: 'Muse Research Receptor: plugin host rack with a monitor window, push encoders and MIDI in on the front' },
  { kind: 'monitor', name: 'Monitor', model: 'MN-2', units: 2, role: 'sink',
    ports: [audioIn('in', 'Mix in', 'rear', { multi: true }), audioOut('speakers', 'Speakers out'), audioOut('headphone', 'Phones', 'front')],
    params: { level: pct('Level', 0.8), 'hp-level': pct('Phones', 0.6) },
    hardwareRef: 'Mackie Big Knob / PreSonus Monitor Station: monitor controller, speaker outs at the rear and phones on the front' }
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
