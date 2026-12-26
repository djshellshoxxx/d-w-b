// Device kind descriptors: ports, params, heights, single source of truth with effects-layout. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEVICE_KINDS, PORT_TYPES, getKind, mainPort, findKindPort, RACK_LIMITS, ID_PATTERN } from '../src/rack/core/device-kinds.js';
import { TYPES } from '../src/core/effects-layout.js';
import { PROJECT_LIMITS } from '../src/core/project.js';

const EXPECTED = ['power', 'bridge', 'sequencer', 'synth', 'drums', 'mixer', 'contour-eq', 'press-compressor', 'drift-delay', 'recorder',
  'audio-editor', 'arranger', 'export', 'patchbay', 'plugin-wclap', 'plugin-wam', 'monitor'];

test('heights and models follow the hardware reference (42U across the default studio)', () => {
  const units = Object.fromEntries(Object.entries(DEVICE_KINDS).map(([k, d]) => [k, d.units]));
  assert.deepEqual(units, { power: 1, bridge: 2, sequencer: 4, synth: 2, drums: 2, mixer: 3, 'contour-eq': 1, 'press-compressor': 1, 'drift-delay': 1,
    recorder: 3, 'audio-editor': 4, arranger: 4, export: 2, patchbay: 2, 'plugin-wclap': 5, 'plugin-wam': 5, monitor: 2 });
  assert.deepEqual(Object.values(DEVICE_KINDS).map(d => d.model).filter(m => /^(BR-01|PC-4|SY-2|MX-5|EQ-3|CP-1|DL-2|RC-3|WE-4|AR-4|EX-2|PB-48|PWR-8|HX-C|HX-W)$/.test(m)).length, 15);
});

test('all required device kinds exist, are frozen and carry the descriptor fields', () => {
  assert.deepEqual(Object.keys(DEVICE_KINDS).sort(), [...EXPECTED].sort());
  assert.equal(Object.isFrozen(DEVICE_KINDS), true);
  for (const [kind, d] of Object.entries(DEVICE_KINDS)) {
    assert.equal(d.kind, kind);
    assert.equal(d.vendor, 'dæwæb');
    assert.ok(d.name.length > 0 && d.model.length > 0 && d.hardwareRef.length > 10, kind);
    assert.ok(Number.isInteger(d.units) && d.units >= 1 && d.units <= 6, kind);
    assert.equal(Object.isFrozen(d), true);
    assert.equal(Object.isFrozen(d.ports), true);
    assert.equal(Object.isFrozen(d.params), true);
    assert.equal(typeof d.role, 'string');
  }
});

test('ports are well formed: unique ids, valid dir/type/channels/side, text labels', () => {
  for (const d of Object.values(DEVICE_KINDS)) {
    const ids = new Set();
    for (const p of d.ports) {
      assert.match(p.id, ID_PATTERN);
      assert.equal(ids.has(p.id), false, `${d.kind}.${p.id} duplicated`);
      ids.add(p.id);
      assert.ok(['in', 'out'].includes(p.dir));
      assert.ok(Object.hasOwn(PORT_TYPES, p.type));
      assert.ok(p.channels === 1 || p.channels === 2);
      assert.ok(['front', 'rear'].includes(p.side));
      assert.ok(p.label.length > 0);
      if (p.channels === 2) { assert.equal(p.type, 'audio'); assert.equal(p.pair, true); }
      if (p.sidechain) { assert.equal(p.dir, 'in'); assert.equal(p.optional, true); }
    }
    for (const [i, o] of d.paths) {
      assert.equal(findKindPort(d.kind, i)?.dir, 'in', `${d.kind} path in ${i}`);
      assert.equal(findKindPort(d.kind, o)?.dir, 'out', `${d.kind} path out ${o}`);
    }
  }
});

test('hardware-style port sets: Bridge, mixer, recorder, monitor, sidechains, plugin hosts', () => {
  const bridge = DEVICE_KINDS.bridge.ports;
  assert.equal(bridge.filter(p => p.type === 'link' && p.dir === 'out').length, 12);
  assert.ok(bridge.some(p => p.id === 'clock' && p.type === 'cv'));
  const mixer = DEVICE_KINDS.mixer.ports;
  assert.equal(mixer.filter(p => /^ch\d$/.test(p.id) && p.channels === 2 && p.dir === 'in').length, 8);
  for (const id of ['aux1-send', 'aux2-send', 'aux1-return', 'aux2-return', 'master-out', 'headphone']) assert.ok(findKindPort('mixer', id), id);
  assert.equal(findKindPort('mixer', 'headphone').side, 'front');
  assert.equal(findKindPort('recorder', 'mic').side, 'front');
  assert.equal(findKindPort('recorder', 'mic').channels, 1);
  assert.equal(findKindPort('recorder', 'in').side, 'front');
  assert.equal(findKindPort('monitor', 'headphone').side, 'front');
  assert.equal(findKindPort('monitor', 'speakers').dir, 'out');
  assert.equal(findKindPort('sequencer', 'midi-in').side, 'front');
  assert.equal(findKindPort('sequencer', 'midi-out').type, 'midi');
  assert.equal(findKindPort('press-compressor', 'sidechain').sidechain, true);
  for (const k of ['plugin-wclap', 'plugin-wam']) {
    const ports = DEVICE_KINDS[k].ports;
    assert.ok(ports.some(p => p.id === 'in' && p.channels === 2) && ports.some(p => p.id === 'out' && p.channels === 2));
    assert.ok(ports.some(p => p.type === 'midi' && p.dir === 'in'));
    assert.equal(findKindPort(k, 'sidechain').sidechain, true);
  }
  assert.equal(DEVICE_KINDS.patchbay.ports.length, 48);
  // stereo points: every audio output in the rack is stereo, so mono jacks could never be fed
  assert.ok(DEVICE_KINDS.patchbay.ports.every(p => p.channels === 2 && p.pair === true && p.type === 'audio'));
  for (const n of ['01', '12', '24']) { assert.equal(findKindPort('patchbay', `in-${n}`).dir, 'in'); assert.equal(findKindPort('patchbay', `out-${n}`).dir, 'out'); }
  for (const n of [1, 2, 3, 4]) { assert.equal(findKindPort('sequencer', `gate${n}`).type, 'cv'); assert.equal(findKindPort('sequencer', `pitch${n}`).dir, 'out'); }
  for (const [kind, d] of Object.entries(DEVICE_KINDS)) if (d.role === 'instrument') {
    const feed = findKindPort('sequencer', d.feed);
    assert.ok(feed && feed.type === 'midi' && feed.dir === 'out', `${kind} is fed by a sequencer MIDI output`);
    assert.equal(findKindPort(kind, 'midi-in').type, 'midi');
  }
  assert.equal(findKindPort('synth', 'midi-in').side, 'front');
  assert.equal(findKindPort('plugin-wam', 'midi-in').side, 'front');
  assert.equal(findKindPort('recorder', 'headphone').side, 'front');
  assert.equal(findKindPort('bridge', 'headphone').side, 'front');
  assert.equal(DEVICE_KINDS['drift-delay'].delay, true);
  assert.equal(DEVICE_KINDS.power.ports.length, 0);
});

test('effect params are the effects-layout parameters (single source of truth)', () => {
  const pairs = [['contour-eq', 'eq'], ['press-compressor', 'compressor'], ['drift-delay', 'delay']];
  for (const [kind, legacy] of pairs) {
    assert.deepEqual(DEVICE_KINDS[kind].params, TYPES[legacy].parameters, kind);
    assert.equal(DEVICE_KINDS[kind].name, TYPES[legacy].name);
  }
  assert.equal(DEVICE_KINDS.bridge.params.tempo.min, PROJECT_LIMITS.bpm.min);
  assert.equal(DEVICE_KINDS.synth.params.cutoff.max, PROJECT_LIMITS.cutoff.max);
});

test('every param has a sane range and an in-range initial value', () => {
  for (const d of Object.values(DEVICE_KINDS)) {
    for (const [key, p] of Object.entries(d.params)) {
      assert.ok(Number.isFinite(p.min) && Number.isFinite(p.max) && p.min < p.max, `${d.kind}.${key}`);
      assert.ok(p.initial >= p.min && p.initial <= p.max, `${d.kind}.${key} initial`);
      assert.equal(typeof p.label, 'string');
    }
  }
});

test('getKind and findKindPort never throw and never leak prototype members', () => {
  assert.equal(getKind('synth'), DEVICE_KINDS.synth);
  for (const bad of ['nope', '', '__proto__', 'constructor', 'toString', 'hasOwnProperty', null, undefined, 5, {}, []]) assert.equal(getKind(bad), null, String(bad));
  assert.equal(findKindPort('synth', 'nope'), null);
  assert.equal(findKindPort('nope', 'out'), null);
});

test('mainPort prefers the flagged master output and skips sidechains', () => {
  assert.equal(mainPort('mixer', 'out').id, 'master-out');
  assert.equal(mainPort('press-compressor', 'in').id, 'in');
  assert.equal(mainPort('synth', 'in'), null);
  assert.equal(mainPort('synth', 'in', 'midi').id, 'midi-in');
  assert.equal(mainPort('recorder', 'in').id, 'in');
  assert.equal(mainPort('nope', 'in'), null);
});

test('PORT_TYPES covers audio, midi, link and cv with connector hints; limits are fixed', () => {
  assert.deepEqual(Object.keys(PORT_TYPES), ['audio', 'midi', 'link', 'cv']);
  for (const t of Object.values(PORT_TYPES)) assert.ok(t.label && t.connector && t.color);
  assert.equal(RACK_LIMITS.maxDevices, 64);
  assert.equal(RACK_LIMITS.maxCables, 256);
  assert.equal(RACK_LIMITS.maxBytes, 262144);
  assert.equal(RACK_LIMITS.maxUndo, 100);
});
