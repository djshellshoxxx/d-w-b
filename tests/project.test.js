import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCommand, createProject, formatPosition, PROJECT_LIMITS, validateProject } from '../src/core/project.js';
import { PersistenceError, readProjectFile, SnapshotStore } from '../src/core/persistence.js';

const copy = (value) => structuredClone(value);
function freeze(value) {
  for (const child of Object.values(value)) if (child && typeof child === 'object') freeze(child);
  return Object.freeze(value);
}

test('new projects are valid, independent and portable JSON', () => {
  const first = createProject();
  const second = createProject();
  assert.notEqual(first.id, second.id);
  assert.deepEqual(validateProject(JSON.parse(JSON.stringify(first))), first);
  assert.notEqual(first.notes, second.notes);
  assert.equal(first.tracks.length, 2);
  assert.ok(first.notes.length > 0);
  assert.ok(first.drums.length > 0);
  assert.equal(first.settings.schedulerIntervalMs < first.settings.lookaheadMs, true);
});

test('validation returns independent nested data and normalizes names and ISO offsets', () => {
  const project = createProject();
  project.name = '  dæwæb session  ';
  project.updatedAt = '2026-11-20T16:30:00-08:00';
  const checked = validateProject(freeze(project));
  assert.equal(checked.name, 'dæwæb session');
  assert.equal(checked.updatedAt, '2026-11-21T00:30:00.000Z');
  checked.notes[0].pitch = 84;
  checked.tracks[0].gain = 0;
  assert.notEqual(checked.notes[0].pitch, project.notes[0].pitch);
  assert.notEqual(checked.tracks[0].gain, project.tracks[0].gain);
});

test('all supported commands are immutable and preserve unrelated state', () => {
  const original = createProject();
  original.updatedAt = '2020-01-01T00:00:00.000Z';
  freeze(original);
  const commands = [
    [{ type: 'project.rename', name: 'New session' }, (result) => assert.equal(result.name, 'New session')],
    [{ type: 'transport.set', values: { bpm: 160, beatsPerBar: 3 } }, (result) => assert.equal(result.transport.bpm, 160)],
    [{ type: 'master.set', values: { gain: 0.25 } }, (result) => assert.equal(result.master.gain, 0.25)],
    [{ type: 'track.set', id: 'keys', values: { name: 'Lead', gain: 0.2, pan: -0.5, solo: true } }, (result) => assert.equal(result.tracks[0].name, 'Lead')],
    [{ type: 'instrument.set', values: { waveform: 'square', release: 1 } }, (result) => assert.equal(result.instrument.waveform, 'square')],
    [{ type: 'notes.set', notes: [{ id: 'replacement', beat: 7.75, pitch: 84, duration: 4, velocity: 1 }] }, (result) => assert.equal(result.notes[0].id, 'replacement')],
    [{ type: 'settings.set', values: { autosave: false, heartbeatTimeoutMs: 12000 } }, (result) => assert.equal(result.settings.autosave, false)],
  ];
  const before = JSON.stringify(original);
  for (const [command, check] of commands) {
    const result = applyCommand(original, freeze(command));
    check(result);
    assert.notEqual(result.updatedAt, original.updatedAt);
    assert.deepEqual(result.drums, original.drums);
    assert.notEqual(result.drums, original.drums);
    assert.equal(result.id, original.id);
    assert.equal(JSON.stringify(original), before);
  }
});

test('no-op edits preserve update time and command arrays cannot mutate the result later', () => {
  const project = createProject();
  project.updatedAt = '2020-01-01T00:00:00.000Z';
  assert.equal(applyCommand(project, { type: 'master.set', values: { gain: project.master.gain } }).updatedAt, project.updatedAt);
  const incoming = [{ id: 'n1', beat: 0, pitch: 60, duration: 0.25, velocity: 0.5 }];
  const result = applyCommand(project, { type: 'notes.set', notes: incoming });
  incoming[0].pitch = 84;
  incoming.push({ ...incoming[0], id: 'n2' });
  assert.equal(result.notes[0].pitch, 60);
  assert.equal(result.notes.length, 1);
});

test('commands reject unknown fields, immutable identifiers, unknown tracks and unsafe nested properties', () => {
  const project = createProject();
  const before = JSON.stringify(project);
  const badCommands = [
    {},
    { type: 'delete-everything' },
    { type: 'master.set', values: {} },
    { type: 'master.set', values: { gain: 0.2, pan: 0.1 } },
    { type: 'master.set', values: { gain: 0.2 }, name: 'extra' },
    { type: 'track.set', id: 'unknown', values: { gain: 0.2 } },
    { type: 'track.set', id: 'keys', values: { id: 'drums' } },
    { type: 'track.set', id: 'keys', values: { kind: 'drums' } },
    { type: 'notes.set', notes: [{ id: 'n1', beat: 0, pitch: 60, duration: 0.5, velocity: 1, hidden: true }] },
    JSON.parse('{"type":"settings.set","values":{"__proto__":{"polluted":true}}}'),
  ];
  for (const command of badCommands) assert.throws(() => applyCommand(project, command), TypeError);
  assert.equal(JSON.stringify(project), before);
  assert.equal(Object.prototype.polluted, undefined);
});

test('malformed projects and unsupported versions are rejected', () => {
  const project = createProject();
  const invalid = [null, [], {}, { ...project, format: 'other' }, { ...project, version: 2 }, { ...project, version: '1' }, { ...project, unknown: 1 }];
  for (const value of invalid) assert.throws(() => validateProject(value), TypeError);
  for (const field of ['transport', 'master', 'instrument', 'settings']) {
    assert.throws(() => validateProject({ ...project, [field]: null }), TypeError);
    assert.throws(() => validateProject({ ...project, [field]: { ...project[field], unknown: true } }), TypeError);
  }
});

test('only the two built-in track identities and types are accepted', () => {
  const project = createProject();
  assert.deepEqual(validateProject({ ...project, tracks: [...project.tracks].reverse() }).tracks.map((track) => track.id), ['drums', 'keys']);
  assert.throws(() => validateProject({ ...project, tracks: [project.tracks[0]] }), /Keys and Drums/);
  assert.throws(() => validateProject({ ...project, tracks: [project.tracks[0], project.tracks[0]] }), /unique/);
  const invalidKind = copy(project);
  invalidKind.tracks[0].kind = 'audio';
  assert.throws(() => validateProject(invalidKind), /built-in/);
});

test('numeric types, finite values and declared ranges are enforced', () => {
  const project = createProject();
  const invalidCommands = [
    { type: 'transport.set', values: { bpm: 39 } },
    { type: 'transport.set', values: { bpm: 241 } },
    { type: 'transport.set', values: { bpm: '120' } },
    { type: 'transport.set', values: { bpm: NaN } },
    { type: 'transport.set', values: { bpm: Infinity } },
    { type: 'transport.set', values: { beatsPerBar: 4.5 } },
    { type: 'master.set', values: { gain: 1.01 } },
    { type: 'track.set', id: 'keys', values: { pan: -1.01 } },
    { type: 'track.set', id: 'keys', values: { mute: 1 } },
    { type: 'instrument.set', values: { attack: 0.001 } },
    { type: 'instrument.set', values: { release: 3 } },
    { type: 'instrument.set', values: { cutoff: 19000 } },
    { type: 'instrument.set', values: { waveform: 'noise' } },
    { type: 'settings.set', values: { lookaheadMs: 50, schedulerIntervalMs: 50 } },
    { type: 'settings.set', values: { autosaveMs: 499 } },
    { type: 'settings.set', values: { heartbeatTimeoutMs: 20001 } },
  ];
  for (const command of invalidCommands) assert.throws(() => applyCommand(project, command), TypeError);
  const boundaries = applyCommand(project, { type: 'instrument.set', values: { attack: 0.005, release: 2, cutoff: 18000 } });
  assert.equal(boundaries.instrument.attack, 0.005);
});

test('loop bounds must be ordered quarter-beat positions in the sequence', () => {
  const project = createProject();
  for (const values of [{ loopStart: 0.1 }, { loopEnd: 8.25 }, { loopStart: 4, loopEnd: 4 }, { loopStart: 5, loopEnd: 4 }, { loopStart: -0.25 }]) {
    assert.throws(() => applyCommand(project, { type: 'transport.set', values }), TypeError);
  }
  const result = applyCommand(project, { type: 'transport.set', values: { loopStart: 7.75, loopEnd: 8 } });
  assert.equal(result.transport.loopStart, 7.75);
});

test('note bounds include long release tails but reject duplicate IDs and invalid event data', () => {
  const project = createProject();
  const boundaryNotes = [
    { id: 'low', beat: 0, pitch: 48, duration: 0.25, velocity: 0.05 },
    { id: 'high', beat: 7.75, pitch: 84, duration: 4, velocity: 1 },
  ];
  assert.deepEqual(applyCommand(project, { type: 'notes.set', notes: boundaryNotes }).notes, boundaryNotes);
  for (const invalid of [{ pitch: 60.5 }, { pitch: 85 }, { beat: 8 }, { duration: 0.24 }, { duration: 4.01 }, { velocity: 0 }, { velocity: 1.01 }]) {
    assert.throws(() => applyCommand(project, { type: 'notes.set', notes: [{ ...boundaryNotes[0], ...invalid }] }), TypeError);
  }
  assert.throws(() => applyCommand(project, { type: 'notes.set', notes: [boundaryNotes[0], boundaryNotes[0]] }), /unique/);
  assert.deepEqual(applyCommand(project, { type: 'notes.set', notes: [] }).notes, []);
});

test('event and property limits are checked, including sparse and accessor arrays', () => {
  const project = createProject();
  const notes = Array.from({ length: PROJECT_LIMITS.maxNotes }, (_, index) => ({ id: `n${index}`, beat: 0, pitch: 60, duration: 0.25, velocity: 0.5 }));
  assert.equal(validateProject({ ...project, notes }).notes.length, PROJECT_LIMITS.maxNotes);
  assert.throws(() => validateProject({ ...project, notes: [...notes, { ...notes[0], id: 'extra' }] }), /limit/);
  const tooManyDrums = Array.from({ length: PROJECT_LIMITS.maxDrums + 1 }, (_, index) => ({ beat: index / 16, voice: 'hat', velocity: 0.5 }));
  assert.throws(() => validateProject({ ...project, drums: tooManyDrums }), /limit/);
  assert.throws(() => validateProject({ ...project, notes: new Array(1) }), /dense/);
  const decorated = [notes[0]];
  decorated.extra = true;
  assert.throws(() => validateProject({ ...project, notes: decorated }), /dense/);
  let accessed = false;
  const accessors = [];
  Object.defineProperty(accessors, '0', { enumerable: true, get: () => { accessed = true; return notes[0]; } });
  assert.throws(() => validateProject({ ...project, notes: accessors }), /ordinary/);
  assert.equal(accessed, false);
});

test('unknown drum voices and duplicate events are rejected', () => {
  const project = createProject();
  assert.throws(() => validateProject({ ...project, drums: [{ beat: 0, voice: 'tom', velocity: 0.5 }] }), /voice/);
  assert.throws(() => validateProject({ ...project, drums: [project.drums[0], project.drums[0]] }), /once/);
});

test('names, IDs, calendar timestamps and ordinary object properties are validated', () => {
  const project = createProject();
  for (const name of ['', '   ', 'line\nbreak', 'x'.repeat(PROJECT_LIMITS.nameLength + 1)]) assert.throws(() => validateProject({ ...project, name }), TypeError);
  for (const id of ['', '../project', 'x'.repeat(PROJECT_LIMITS.idLength + 1)]) assert.throws(() => validateProject({ ...project, id }), TypeError);
  for (const updatedAt of ['today', '2026-02-30T00:00:00.000Z', '2026-01-01T00:00:00', '2026-01-01T24:00:00Z', '2026-13-01T00:00:00Z']) assert.throws(() => validateProject({ ...project, updatedAt }), TypeError);
  assert.equal(validateProject({ ...project, updatedAt: '2000-02-29T00:00:00Z' }).updatedAt, '2000-02-29T00:00:00.000Z');
  assert.throws(() => validateProject({ ...project, updatedAt: '1900-02-29T00:00:00Z' }), TypeError);
  let accessed = false;
  const getterProject = copy(project);
  Object.defineProperty(getterProject, 'name', { enumerable: true, get: () => { accessed = true; return 'name'; } });
  assert.throws(() => validateProject(getterProject), /ordinary/);
  assert.equal(accessed, false);
  assert.throws(() => validateProject(Object.assign(Object.create({ inherited: true }), project)), /plain/);
  const symbolic = copy(project);
  symbolic[Symbol('extra')] = true;
  assert.throws(() => validateProject(symbolic), TypeError);
});

test('project files round-trip, accept a UTF-8 BOM and reject invalid schemas', async () => {
  const project = createProject();
  assert.deepEqual(await readProjectFile(new Blob([JSON.stringify(project)])), project);
  assert.deepEqual(await readProjectFile(new Blob(['\uFEFF', JSON.stringify(project)])), project);
  await assert.rejects(readProjectFile(new Blob(['{broken'])), /not valid project JSON/);
  await assert.rejects(readProjectFile(new Blob([JSON.stringify({ ...project, version: 999 })])), /version/);
  await assert.rejects(readProjectFile(null), /Select a project file/);
});

test('project file size is checked before reading and against actual UTF-8 content', async () => {
  let read = false;
  await assert.rejects(readProjectFile({ size: PROJECT_LIMITS.maxJsonBytes + 1, text: async () => { read = true; return '{}'; } }), /512 KiB/);
  assert.equal(read, false);
  await assert.rejects(readProjectFile({ size: 1, text: async () => 'æ'.repeat(PROJECT_LIMITS.maxJsonBytes / 2 + 1) }), /512 KiB/);
  await assert.rejects(readProjectFile({ size: 1, text: async () => { throw new Error('read failed'); } }), /could not be read/);
});

test('missing browser storage is reported and no successful memory fallback is claimed', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: undefined });
  try {
    const store = new SnapshotStore('unit-test');
    await assert.rejects(store.read(), (error) => error instanceof PersistenceError && error.code === 'storage-unavailable');
    await assert.rejects(store.save(createProject()), /unavailable/);
    await assert.rejects(store.clear(), /unavailable/);
    await assert.rejects(store.save({}), TypeError);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'indexedDB', previous);
    else delete globalThis.indexedDB;
  }
});

test('storage denial and quota errors have actionable messages', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  try {
    for (const [name, code] of [['SecurityError', 'storage-denied'], ['QuotaExceededError', 'quota-exceeded']]) {
      Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: { open() { throw new DOMException('blocked', name); } } });
      const store = new SnapshotStore(`unit-${name}`);
      await assert.rejects(store.save(createProject()), (error) => error.code === code && /Download a project file/.test(error.message));
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, 'indexedDB', previous);
    else delete globalThis.indexedDB;
  }
});

test('musical positions use quarter-note beats and fixed hundredth-beat ticks', () => {
  assert.equal(formatPosition(0, 4), '001.1.00');
  assert.equal(formatPosition(0.25, 4), '001.1.25');
  assert.equal(formatPosition(3.99, 4), '001.4.99');
  assert.equal(formatPosition(4, 4), '002.1.00');
  assert.equal(formatPosition(3, 3), '002.1.00');
  assert.equal(formatPosition(8, 4), '003.1.00');
  assert.throws(() => formatPosition(NaN, 4), TypeError);
  assert.throws(() => formatPosition(-1, 4), TypeError);
  assert.throws(() => formatPosition(0, 0), TypeError);
});
