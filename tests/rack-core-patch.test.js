// Patch graph: connection rules, cycles, topological order, chains, cable validation. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultRack, validateRack, addDevice, RackError } from '../src/rack/core/rack-state.js';
import {
  canConnect, topoOrder, cablesInto, cablesFrom, findCycles, chainOf, portOf, normalizeCables, cloneData, strictKeys, checkId, isPlainObject, buildPortGraph, checkPorts
} from '../src/rack/core/patch-graph.js';

const dev = (id, kind) => ({ id, kind });
const rack = (devices, cables = []) => ({ devices, cables });
const cable = (id, from, fp, to, tp, extra = {}) => ({ id, from: { device: from, port: fp }, to: { device: to, port: tp }, ...extra });
const ref = (device, port) => ({ device, port });

test('portOf resolves port descriptors and rejects bad references', () => {
  const s = createDefaultRack();
  assert.equal(portOf(s, ref('mixer', 'ch1')).channels, 2);
  assert.equal(portOf(s, ref('mixer', 'ch1')).device, 'mixer');
  for (const bad of [null, undefined, {}, ref('nope', 'x'), ref('mixer', 'nope'), ref('mixer', 5), 'mixer.ch1']) assert.equal(portOf(s, bad), null);
});

test('canConnect enforces direction, type, existence and self-patch', () => {
  const s = rack([dev('a', 'synth'), dev('m', 'mixer'), dev('s', 'sequencer')]);
  assert.deepEqual(canConnect(s, ref('a', 'out'), ref('m', 'ch1')), { ok: true, reason: null, message: '', dualMono: false, replaces: [] });
  assert.equal(canConnect(s, ref('m', 'ch1'), ref('a', 'out')).reason, 'not-output');
  assert.equal(canConnect(s, ref('a', 'out'), ref('m', 'aux1-send')).reason, 'not-input');
  assert.equal(canConnect(s, ref('a', 'out'), ref('a', 'midi-in')).reason, 'same-device');
  assert.equal(canConnect(s, ref('s', 'midi-out'), ref('m', 'ch1')).reason, 'type-mismatch');
  assert.equal(canConnect(s, ref('a', 'out'), ref('ghost', 'in')).reason, 'unknown-device');
  assert.equal(canConnect(s, ref('a', 'zzz'), ref('m', 'ch1')).reason, 'unknown-port');
  assert.equal(canConnect(s, null, ref('m', 'ch1')).reason, 'bad-reference');
  assert.equal(canConnect(s, ref('a', 'out'), { device: 'm' }).reason, 'bad-reference');
  assert.ok(canConnect(s, ref('s', 'midi-out'), ref('a', 'midi-in')).ok);
  assert.ok(canConnect(s, ref('s', 'midi-out'), ref('a', 'midi-in')).ok);
});

test('mono into stereo needs the explicit dual-mono flag; stereo into mono is refused', () => {
  // No unit has a mono output any more, so the port rule is checked on port descriptors directly.
  const mono = { dir: 'out', type: 'audio', channels: 1 }, stereoOut = { dir: 'out', type: 'audio', channels: 2 };
  const stereoIn = { dir: 'in', type: 'audio', channels: 2 }, monoIn = { dir: 'in', type: 'audio', channels: 1 };
  assert.equal(checkPorts(mono, stereoIn, false), 'dual-mono-required');
  assert.equal(checkPorts(mono, stereoIn, true), null);
  assert.equal(checkPorts(stereoOut, monoIn, false), 'stereo-to-mono');
  assert.equal(checkPorts(stereoOut, monoIn, true), 'stereo-to-mono');
  assert.equal(checkPorts(stereoOut, stereoIn, true), 'dual-mono-invalid');
  assert.equal(checkPorts(mono, monoIn, false), null);
  const s = rack([dev('r', 'recorder'), dev('m', 'mixer'), dev('p', 'patchbay')]);
  assert.equal(canConnect(s, ref('m', 'master-out'), ref('r', 'mic')).reason, 'stereo-to-mono');
  assert.equal(canConnect(s, ref('r', 'out'), ref('m', 'ch1'), { dualMono: true }).reason, 'dual-mono-invalid');
  assert.equal(canConnect(s, ref('r', 'out'), ref('m', 'ch1'), { dualMono: 'auto' }).ok, true);
  assert.equal(canConnect(s, ref('p', 'out-02'), ref('p', 'in-03')).reason, 'same-device');
});

test('patchbay points are stereo: a unit feeds in-NN and out-NN feeds a unit, no flag needed', () => {
  const s = rack([dev('syn', 'synth'), dev('m', 'mixer'), dev('p', 'patchbay'), dev('mon', 'monitor')]);
  assert.deepEqual(canConnect(s, ref('syn', 'out'), ref('p', 'in-05')), { ok: true, reason: null, message: '', dualMono: false, replaces: [] });
  assert.deepEqual(canConnect(s, ref('p', 'out-05'), ref('m', 'ch3')), { ok: true, reason: null, message: '', dualMono: false, replaces: [] });
  assert.equal(canConnect(s, ref('m', 'master-out'), ref('p', 'in-24')).ok, true);
  assert.equal(canConnect(s, ref('p', 'out-24'), ref('mon', 'in')).ok, true);
  assert.equal(canConnect(s, ref('p', 'out-05'), ref('m', 'ch3'), { dualMono: true }).reason, 'dual-mono-invalid');
  assert.equal(canConnect(s, ref('syn', 'out'), ref('p', 'out-05')).reason, 'not-input');
  // the straight wire in-NN -> out-NN counts for loop detection: mixer -> patchbay -> mixer would be a feedback loop
  const patched = rack(s.devices, [cable('c1', 'm', 'master-out', 'p', 'in-01')]);
  assert.equal(canConnect(patched, ref('p', 'out-01'), ref('m', 'ch1')).reason, 'feedback-loop');
  assert.equal(canConnect(patched, ref('p', 'out-02'), ref('m', 'ch1')).ok, true, 'another point is a different wire');
  const through = normalizeCables(new Map(s.devices.map(d => [d.id, d])), [cable('a', 'syn', 'out', 'p', 'in-05'), cable('b', 'p', 'out-05', 'm', 'ch3')]);
  assert.deepEqual(through.map(c => c.dualMono), [undefined, undefined]);
  assert.equal(through.length, 2);
});

test('racks saved with mono patchbay jacks still load: the dual-mono flag is dropped, other patchbay cables stay', () => {
  const devices = new Map([dev('p', 'patchbay'), dev('m', 'mixer'), dev('r', 'recorder'), dev('syn', 'synth')].map(d => [d.id, d]));
  const legacy = normalizeCables(devices, [cable('a', 'p', 'out-01', 'm', 'ch1', { dualMono: true }), cable('b', 'p', 'out-02', 'r', 'mic')]);
  assert.deepEqual(legacy, [cable('a', 'p', 'out-01', 'm', 'ch1'), cable('b', 'p', 'out-02', 'r', 'mic')]);
  assert.equal('dualMono' in legacy[0], false);
  // the tolerance is only for the patchbay: every other stereo output still refuses the flag and a mono input
  assert.throws(() => normalizeCables(devices, [cable('x', 'syn', 'out', 'm', 'ch1', { dualMono: true })]), /dual-mono/i);
  assert.throws(() => normalizeCables(devices, [cable('x', 'syn', 'out', 'r', 'mic')]), /mono/i);
  assert.throws(() => normalizeCables(devices, [cable('x', 'm', 'master-out', 'p', 'in-01', { dualMono: true })]), /dual-mono/i);
  const withBay = addDevice(createDefaultRack(), { kind: 'patchbay', id: 'pb' }).state;
  const full = validateRack({ ...withBay, cables: [...withBay.cables, cable('old', 'pb', 'out-01', 'mixer', 'ch7', { dualMono: true })] });
  assert.equal(full.cables.at(-1).id, 'old');
  assert.equal(full.cables.at(-1).dualMono, undefined);
});

test('inputs take one cable unless multi; fan-out is free; replace swaps the cable', () => {
  const s = rack([dev('a', 'synth'), dev('b', 'drums'), dev('m', 'mixer'), dev('mon', 'monitor')],
    [cable('c1', 'a', 'out', 'm', 'ch1')]);
  assert.equal(canConnect(s, ref('b', 'out'), ref('m', 'ch1')).reason, 'input-occupied');
  const swap = canConnect(s, ref('b', 'out'), ref('m', 'ch1'), { replace: true });
  assert.deepEqual([swap.ok, swap.replaces], [true, ['c1']]);
  assert.equal(canConnect(s, ref('a', 'out'), ref('m', 'ch1')).reason, 'duplicate');
  assert.ok(canConnect(s, ref('a', 'out'), ref('m', 'ch2')).ok, 'fan-out');
  const multi = rack(s.devices, [cable('c1', 'a', 'out', 'mon', 'in')]);
  const more = canConnect(multi, ref('b', 'out'), ref('mon', 'in'));
  assert.deepEqual([more.ok, more.replaces], [true, []], 'multi input accepts a second cable');
});

test('cable limit is enforced', () => {
  const devices = [dev('s', 'sequencer'), ...Array.from({ length: 5 }, (_, i) => dev(`d${i}`, 'drums'))];
  const full = Array.from({ length: 256 }, (_, i) => cable(`c${i}`, 's', 'midi-out', 'd0', 'midi-in'));
  const s = rack(devices, full);
  assert.equal(canConnect(s, ref('s', 'midi-out'), ref('d1', 'midi-in')).reason, 'cable-limit');
});

test('feedback loops are rejected, except through a delay device', () => {
  const chain = rack([dev('a', 'contour-eq'), dev('b', 'press-compressor')], [cable('c1', 'a', 'out', 'b', 'in')]);
  const loop = canConnect(chain, ref('b', 'out'), ref('a', 'in'));
  assert.equal(loop.ok, false);
  assert.equal(loop.reason, 'feedback-loop');
  const withDelay = rack([dev('a', 'contour-eq'), dev('d', 'drift-delay')], [cable('c1', 'a', 'out', 'd', 'in')]);
  assert.equal(canConnect(withDelay, ref('d', 'out'), ref('a', 'in')).ok, true, 'a loop through the delay is legal feedback');
  const longer = rack([dev('a', 'contour-eq'), dev('b', 'press-compressor'), dev('c', 'contour-eq')],
    [cable('c1', 'a', 'out', 'b', 'in'), cable('c2', 'b', 'out', 'c', 'in')]);
  assert.equal(canConnect(longer, ref('c', 'out'), ref('a', 'in')).reason, 'feedback-loop');
  assert.equal(findCycles(longer).length, 0);
});

test('aux send/return through an effect is not a loop; master back into a channel is', () => {
  const s = rack([dev('m', 'mixer'), dev('d', 'contour-eq')], [cable('c1', 'm', 'aux1-send', 'd', 'in')]);
  assert.equal(canConnect(s, ref('d', 'out'), ref('m', 'aux1-return')).ok, true);
  const patched = rack(s.devices, [...s.cables, cable('c2', 'd', 'out', 'm', 'aux1-return')]);
  assert.deepEqual(findCycles(patched), []);
  assert.equal(canConnect(patched, ref('m', 'master-out'), ref('m', 'ch1')).reason, 'same-device');
  const viaFx = rack([dev('m', 'mixer'), dev('fx', 'contour-eq')], [cable('c1', 'm', 'master-out', 'fx', 'in')]);
  assert.equal(canConnect(viaFx, ref('fx', 'out'), ref('m', 'ch3')).reason, 'feedback-loop');
});

test('findCycles reports device loops; topoOrder is stable and complete', () => {
  const devices = [dev('a', 'contour-eq'), dev('b', 'press-compressor'), dev('c', 'contour-eq')];
  const bad = rack(devices, [cable('c1', 'a', 'out', 'b', 'in'), cable('c2', 'b', 'out', 'c', 'in'), cable('c3', 'c', 'out', 'a', 'in')]);
  assert.deepEqual(findCycles(bad), [['a', 'b', 'c']]);
  assert.throws(() => normalizeCables(new Map(devices.map(d => [d.id, d])), bad.cables), e => e instanceof RackError && e.code === 'feedback-loop');
  const s = createDefaultRack();
  const order = topoOrder(s);
  assert.deepEqual([...order].sort(), s.devices.map(d => d.id).sort());
  const at = id => order.indexOf(id);
  assert.ok(at('bridge') < at('sequencer') && at('sequencer') < at('synth') && at('synth') < at('mixer'));
  assert.ok(at('mixer') < at('eq') && at('eq') < at('comp') && at('comp') < at('delay') && at('delay') < at('monitor'));
  assert.deepEqual(topoOrder(s), order, 'deterministic');
  assert.deepEqual(topoOrder(rack([])), []);
  const free = rack([dev('z', 'power'), dev('y', 'power'), dev('x', 'power')]);
  assert.deepEqual(topoOrder(free), ['z', 'y', 'x'], 'unconstrained devices keep rack order');
});

test('topoOrder never drops a device even in a device-level loop (aux send/return)', () => {
  const s = rack([dev('m', 'mixer'), dev('fx', 'contour-eq')], [cable('c1', 'm', 'aux1-send', 'fx', 'in'), cable('c2', 'fx', 'out', 'm', 'aux1-return')]);
  assert.deepEqual(findCycles(s), []);
  assert.deepEqual(topoOrder(s), ['m', 'fx']);
});

test('cablesInto/cablesFrom filter by device and port', () => {
  const s = createDefaultRack();
  assert.equal(cablesInto(s, 'mixer').length, 5 + 1);
  assert.equal(cablesInto(s, 'mixer', 'ch1').length, 1);
  assert.equal(cablesFrom(s, 'bridge').length, 13, '11 session links and the clock to two units');
  assert.equal(cablesFrom(s, 'sequencer', 'midi-out').length, 1);
  assert.equal(cablesFrom(s, 'sequencer', 'midi-out-drums').length, 1);
  assert.deepEqual(cablesFrom(s, 'ghost'), []);
});

test('chainOf walks the effect chain with its end caps and handles odd inputs', () => {
  const s = createDefaultRack();
  assert.deepEqual(chainOf(s, 'comp'), ['mixer', 'eq', 'comp', 'delay']);
  assert.deepEqual(chainOf(s, 'eq'), ['mixer', 'eq', 'comp', 'delay']);
  assert.deepEqual(chainOf(s, 'ghost'), []);
  assert.deepEqual(chainOf(s, 'power'), ['power']);
  assert.deepEqual(chainOf(s, 'wclap'), ['wclap']);
});

test('normalizeCables rejects every malformed cable', () => {
  const devices = new Map(createDefaultRack().devices.map(d => [d.id, d]));
  const good = cable('c1', 'synth', 'out', 'mixer', 'ch1');
  assert.equal(normalizeCables(devices, [good]).length, 1);
  const bad = [
    { ...good, id: 'bad id' }, { ...good, extra: 1 }, { ...good, from: { device: 'synth' } }, { ...good, from: { device: 'ghost', port: 'out' } },
    { ...good, to: { device: 'mixer', port: 'zzz' } }, { ...good, dualMono: false }, { ...good, dualMono: true },
    cable('c1', 'synth', 'out', 'synth', 'midi-in'), cable('c1', 'mixer', 'ch1', 'synth', 'out'), cable('c1', 'sequencer', 'midi-out', 'mixer', 'ch1')
  ];
  for (const item of bad) assert.throws(() => normalizeCables(devices, [item]), RackError, JSON.stringify(item));
  assert.throws(() => normalizeCables(devices, [good, { ...good }]), RackError, 'duplicate id');
  assert.throws(() => normalizeCables(devices, [good, { ...good, id: 'c2' }]), RackError, 'duplicate pair');
  assert.throws(() => normalizeCables(devices, [good, cable('c2', 'drums', 'out', 'mixer', 'ch1')]), RackError, 'two cables into one input');
  assert.throws(() => normalizeCables(devices, 'nope'), RackError);
  assert.throws(() => normalizeCables(devices, Array.from({ length: 257 }, (_, i) => ({ ...good, id: `c${i}` }))), e => e.code === 'limit');
  assert.throws(() => normalizeCables(devices, [JSON.parse('{"id":"c1","__proto__":{"x":1},"from":{"device":"synth","port":"out"},"to":{"device":"mixer","port":"ch1"}}')]), RackError);
});

test('cloneData and strictKeys reject hostile data without mutating it', () => {
  const polluted = JSON.parse('{"a":{"__proto__":{"x":1}}}');
  assert.throws(() => cloneData(polluted), e => e.code === 'forbidden-key');
  assert.throws(() => cloneData({ constructor: 1 }), e => e.code === 'forbidden-key');
  assert.throws(() => cloneData({ prototype: 1 }), e => e.code === 'forbidden-key');
  assert.throws(() => cloneData({ n: NaN }), RackError);
  assert.throws(() => cloneData({ n: Infinity }), RackError);
  assert.throws(() => cloneData({ u: undefined }), RackError);
  assert.deepEqual(cloneData({ u: undefined, v: 1 }, { dropUndefined: true }), { v: 1 });
  assert.throws(() => cloneData({ f() {} }), RackError);
  assert.throws(() => cloneData(new Date()), RackError);
  assert.throws(() => cloneData(Object.defineProperty({}, 'g', { get() { return 1; }, enumerable: true })), RackError);
  assert.throws(() => cloneData({ [Symbol('s')]: 1 }), RackError);
  let deep = {};
  for (let i = 0; i < 20; i++) deep = { d: deep };
  assert.throws(() => cloneData(deep), e => e.code === 'too-deep');
  assert.throws(() => cloneData(Array.from({ length: 5000 }, () => 1)), e => e.code === 'too-large');
  assert.throws(() => cloneData('x'.repeat(300000)), e => e.code === 'too-large');
  assert.throws(() => cloneData([, 1]), RackError, 'sparse arrays are rejected');
  const frozen = Object.freeze({ a: Object.freeze([1, 2]) });
  assert.deepEqual(cloneData(frozen), { a: [1, 2] });
  assert.equal(({}).x, undefined, 'Object.prototype untouched');
  assert.throws(() => strictKeys({}, ['b'], [], 'x'), e => e.code === 'missing-key');
  assert.throws(() => strictKeys({ a: 1, z: 1 }, ['a'], [], 'x'), e => e.code === 'unknown-key');
  assert.throws(() => strictKeys([], [], [], 'x'), RackError);
  assert.throws(() => strictKeys(null, [], [], 'x'), RackError);
  assert.doesNotThrow(() => strictKeys({ a: 1 }, ['a'], ['b'], 'x'));
  assert.equal(isPlainObject(Object.create(null)), true);
  assert.equal(isPlainObject(new Map()), false);
  for (const id of ['', 'a b', 'a'.repeat(65), 5, null, '__proto__!', 'é', '__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 'valueOf']) assert.throws(() => checkId(id, 'x'), RackError, String(id));
  assert.equal(checkId('ok-1_A', 'x'), 'ok-1_A');
});

test('port graph omits a delay device internal path only', () => {
  const s = rack([dev('d', 'drift-delay'), dev('e', 'contour-eq')]);
  const graph = buildPortGraph(s.devices, []);
  assert.equal(graph.has('d\u0000in'), false, 'delay path cut');
  assert.equal(graph.get('e\u0000in').includes('e\u0000out'), true);
  assert.equal(validateRack({ version: 1, cabinets: [{ id: 'c', slots: ['d', 'e'] }], devices: s.devices, cables: [] }).devices.length, 2);
});
