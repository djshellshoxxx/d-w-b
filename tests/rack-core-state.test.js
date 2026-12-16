// Rack state: validation, hostile input, serialisation, migration and every command with undo. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateRack, createDefaultRack, serializeRack, parseRack, migrateRack, applyCommand, diffRack, RackError, COMMANDS,
  addDevice, removeDevice, moveDevice, insertIntoChain, connect, disconnect, bypass, collapse, duplicate, rename, setParam, group, ungroup,
  autoConnect, select, setView, flip, setPlugin, addCabinet, removeCabinet, batch, previewRemove, previewInsert
} from '../src/rack/core/rack-state.js';
import { findCycles, chainOf, cablesInto, cablesFrom } from '../src/rack/core/patch-graph.js';
import { DEVICE_KINDS } from '../src/rack/core/device-kinds.js';
import { TYPES, encodeEffectsPreset } from '../src/core/effects-layout.js';

const base = () => createDefaultRack();
const raw = state => JSON.parse(JSON.stringify(state));
const code = c => e => e instanceof RackError && e.code === c;
const rejects = (fn, c) => assert.throws(fn, c ? code(c) : RackError);
/** Run a command, assert the undo command restores the exact previous state, return the result. */
function undoable(state, fn) {
  const result = fn(state);
  assert.deepEqual(applyCommand(result.state, result.undo).state, state, 'undo restores the previous state');
  assert.deepEqual(validateRack(result.state), result.state);
  assert.deepEqual(findCycles(result.state), []);
  return result;
}
const slotsOf = (state, id) => state.cabinets.find(c => c.id === id).slots;

test('default studio template is valid, frozen, canonical and patched end to end', () => {
  const s = base();
  assert.equal(s.version, 1);
  assert.equal(Object.isFrozen(s) && Object.isFrozen(s.devices[0]) && Object.isFrozen(s.cables[0]), true);
  assert.deepEqual(s.cabinets.map(c => c.id), ['sources', 'mix', 'tools']);
  assert.equal(s.devices.length, 16);
  const kinds = new Set(s.devices.map(d => d.kind));
  for (const k of ['power', 'bridge', 'sequencer', 'synth', 'drums', 'mixer', 'contour-eq', 'press-compressor', 'drift-delay', 'recorder', 'audio-editor', 'arranger', 'export', 'plugin-wclap', 'plugin-wam', 'monitor']) assert.ok(kinds.has(k), k);
  assert.deepEqual(validateRack(raw(s)), s);
  assert.equal(validateRack(s).cables.length, s.cables.length);
  assert.deepEqual(chainOf(s, 'delay'), ['mixer', 'eq', 'comp', 'delay']);
  assert.equal(cablesInto(s, 'monitor', 'in').length, 1);
  for (const d of s.devices) assert.ok(cablesInto(s, d.id, 'link').length === (DEVICE_KINDS[d.kind].ports.some(p => p.id === 'link') ? 1 : 0), d.id);
  assert.equal(createDefaultRack() === createDefaultRack(), false, 'each call returns a fresh object');
  assert.deepEqual(createDefaultRack(), s);
});

test('validateRack never mutates its input and fills defaults', () => {
  const input = { version: 1, cabinets: [{ id: 'a', slots: ['x'] }], devices: [{ id: 'x', kind: 'contour-eq', params: { low: 3 } }], cables: [] };
  const copy = JSON.stringify(input);
  const out = validateRack(input);
  assert.equal(JSON.stringify(input), copy);
  assert.deepEqual(out.devices[0], { id: 'x', kind: 'contour-eq', name: 'Contour', bypassed: false, collapsed: false, params: { low: 3, mid: -3, high: 1.5 } });
  assert.deepEqual([out.view, out.selection], ['front', []]);
  assert.equal(Object.isFrozen(input), false);
  const frozenInput = validateRack(input);
  assert.notEqual(validateRack(frozenInput), undefined);
});

test('malformed top-level input is rejected', () => {
  for (const bad of [null, undefined, 5, 'x', [], { version: 1 }, { version: 2, cabinets: [], devices: [], cables: [] }, { version: '1', cabinets: [], devices: [], cables: [] }]) rejects(() => validateRack(bad));
  const ok = raw(base());
  for (const key of ['cabinets', 'devices', 'cables', 'version']) { const x = raw(ok); delete x[key]; rejects(() => validateRack(x), 'missing-key'); }
  rejects(() => validateRack({ ...raw(ok), extra: 1 }), 'unknown-key');
  rejects(() => validateRack({ ...raw(ok), view: 'side' }));
  rejects(() => validateRack({ ...raw(ok), selection: ['ghost'] }), 'invalid-slot');
  rejects(() => validateRack({ ...raw(ok), selection: ['mixer', 'mixer'] }), 'duplicate-id');
  rejects(() => validateRack({ ...raw(ok), cabinets: [] }));
});

test('malformed devices, params, plugins and slots are rejected', () => {
  const mk = patch => { const x = raw(base()); patch(x); return x; };
  const cases = {
    'unknown-kind': x => { x.devices[0].kind = 'toaster'; },
    'invalid-id': x => { x.devices[0].id = 'bad id'; x.cabinets[0].slots[0] = 'bad id'; },
    'duplicate-id': x => { x.devices[1].id = x.devices[0].id; },
    'invalid-name': x => { x.devices[0].name = ''; },
    'invalid-param': x => { x.devices[6].params.low = 99; },
    'unknown-key': x => { x.devices[6].params.bogus = 1; },
    'invalid-slot': x => { x.cabinets[0].slots.push('ghost'); },
    'missing-key': x => { delete x.devices[0].kind; }
  };
  for (const [c, patch] of Object.entries(cases)) rejects(() => validateRack(mk(patch)), c);
  for (const name of ['a\u0000b', 'a‮b', 'x'.repeat(65), 5, null]) rejects(() => validateRack(mk(x => { x.devices[0].name = name; })), 'invalid-name');
  for (const value of [NaN, Infinity, '1', null, true]) rejects(() => validateRack(mk(x => { x.devices[6].params.low = value; })));
  rejects(() => validateRack(mk(x => { x.cabinets[1].slots.push('power'); })), 'invalid-slot'); // placed twice
  rejects(() => validateRack(mk(x => { x.cabinets[0].slots.pop(); })), 'invalid-slot'); // unplaced
  rejects(() => validateRack(mk(x => { x.devices[0].bypassed = 'yes'; })));
  rejects(() => validateRack(mk(x => { x.devices[0].side = 'top'; })));
  rejects(() => validateRack(mk(x => { x.devices[0].plugin = { adapter: 'wam', pluginId: 'a', version: '1', assetSha256: 'a'.repeat(64) }; })), 'invalid-plugin');
  const plugin = { adapter: 'wclap', pluginId: 'com.example.synth', version: '1.2.0', assetSha256: 'a'.repeat(64) };
  const wclap = base().devices.findIndex(d => d.kind === 'plugin-wclap');
  assert.ok(validateRack(mk(x => { x.devices[wclap].plugin = plugin; })).devices[wclap].plugin.pluginId);
  for (const patch of [{ adapter: 'wam' }, { pluginId: 'bad id!' }, { version: '' }, { assetSha256: 'A'.repeat(64) }, { assetSha256: 'a'.repeat(63) }, { state: '***' }, { state: 'abc' }]) {
    rejects(() => validateRack(mk(x => { x.devices[wclap].plugin = { ...plugin, ...patch }; })), 'invalid-plugin');
  }
  rejects(() => validateRack(mk(x => { x.devices[wclap].plugin = { ...plugin, extra: 1 }; })), 'unknown-key');
});

test('prototype-pollution keys are rejected anywhere and never reach Object.prototype', () => {
  const base1 = JSON.stringify(raw(base()));
  const spots = [
    s => s.replace('{"version":1', '{"__proto__":{"polluted":true},"version":1'),
    s => s.replace('"id":"power"', '"id":"power","__proto__":{"polluted":true}'),
    s => s.replace('"params":{"on":1}', '"params":{"on":1,"constructor":{"prototype":{"polluted":true}}}'),
    s => s.replace('"from":{"device":"bridge"', '"from":{"__proto__":{"polluted":true},"device":"bridge"'),
    s => s.replace('"slots":["power"', '"constructor":1,"slots":["power"'),
    s => s.replace('"selection":[]', '"selection":[],"prototype":{}')
  ];
  for (const spot of spots) {
    const text = spot(base1);
    assert.notEqual(text, base1);
    rejects(() => validateRack(JSON.parse(text)));
    rejects(() => parseRack(text));
  }
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  rejects(() => applyCommand(base(), JSON.parse('{"type":"rename","id":"mixer","name":"x","__proto__":{"polluted":true}}')), 'forbidden-key');
  rejects(() => applyCommand(base(), JSON.parse('{"type":"setParam","id":"mixer","param":"__proto__","value":1}')));
  rejects(() => applyCommand(base(), { type: 'toString' }), 'bad-command');
  rejects(() => applyCommand(base(), { type: '__proto__' }), 'bad-command');
  assert.equal({}.polluted, undefined);
});

test('size limits: devices, cables, cabinets, cabinet height, total bytes', () => {
  const tooMany = { version: 1, cabinets: [{ id: 'a', slots: [] }], devices: Array.from({ length: 65 }, (_, i) => ({ id: `d${i}`, kind: 'power' })), cables: [] };
  rejects(() => validateRack(tooMany), 'limit');
  const cabinets = Array.from({ length: 9 }, (_, i) => ({ id: `c${i}`, slots: [] }));
  rejects(() => validateRack({ version: 1, cabinets, devices: [], cables: [] }));
  const tall = { version: 1, cabinets: [{ id: 'a', slots: Array.from({ length: 17 }, (_, i) => `m${i}`) }], devices: Array.from({ length: 17 }, (_, i) => ({ id: `m${i}`, kind: 'mixer' })), cables: [] };
  rejects(() => validateRack(tall), 'limit'); // 17 * 3U = 51U > 48U
  tall.devices.pop(); tall.cabinets[0].slots.pop();
  assert.doesNotThrow(() => validateRack(tall)); // exactly 48U
  const blob = 'A'.repeat(100000);
  const plug = i => ({ id: `p${i}`, kind: 'plugin-wam', plugin: { adapter: 'wam', pluginId: 'x', version: '1', assetSha256: 'b'.repeat(64), state: blob } });
  const big = n => ({ version: 1, cabinets: [{ id: 'a', slots: Array.from({ length: n }, (_, i) => `p${i}`) }], devices: Array.from({ length: n }, (_, i) => plug(i)), cables: [] });
  assert.doesNotThrow(() => validateRack(big(2)));
  rejects(() => validateRack(big(3)), 'too-large');
  rejects(() => validateRack({ ...big(1), devices: [{ ...plug(0), plugin: { ...plug(0).plugin, state: 'A'.repeat(131076) } }] }), 'invalid-plugin');
  rejects(() => parseRack(' '.repeat(262145)), 'too-large');
});

test('serialize/parse round trip, hostile text and size cap', () => {
  const s = base();
  const text = serializeRack(s);
  assert.ok(text.length < 262144);
  assert.deepEqual(parseRack(text), s);
  assert.equal(serializeRack(parseRack(text)), text);
  for (const bad of ['', 'nope', '{', 'null', '[]', '"x"', '123', '{"version":1}', `${text}x`]) rejects(() => parseRack(bad));
  rejects(() => parseRack(5));
  rejects(() => parseRack(undefined));
  rejects(() => serializeRack({ version: 1 }));
});

test('migrateRack accepts v1, rejects the future, and converts the legacy Effects layout', () => {
  const s = base();
  assert.deepEqual(migrateRack(raw(s)), s);
  rejects(() => migrateRack({ ...raw(s), version: 2 }), 'unsupported-version');
  rejects(() => migrateRack({ version: 0, devices: [] }), 'unsupported-version');
  rejects(() => migrateRack(null));
  rejects(() => migrateRack([]));
  const legacy = {
    version: 1, view: 'connections',
    devices: [
      { id: 'delay-1', kind: 'delay', bypassed: false, collapsed: true, params: { time: 300, feedback: 0.2, width: 1, mix: 0.4 } },
      { id: 'eq-1', kind: 'eq', bypassed: true, collapsed: false, params: { low: 4, mid: 0, high: -2 } },
      { id: 'clap', kind: 'webclap', bypassed: false, collapsed: false, params: {} }
    ],
    chain: ['eq-1', 'delay-1', 'clap']
  };
  const migrated = migrateRack(legacy);
  assert.equal(migrated.view, 'rear');
  const eq = migrated.devices.find(d => d.id === 'eq-1'), delay = migrated.devices.find(d => d.id === 'delay-1');
  assert.deepEqual([eq.kind, eq.bypassed, eq.params.low], ['contour-eq', true, 4]);
  assert.deepEqual([delay.kind, delay.collapsed, delay.params.time], ['drift-delay', true, 300]);
  assert.equal(migrated.devices.some(d => d.id === 'eq'), false, 'template effects were replaced');
  const order = chainOf(migrated, 'eq-1');
  assert.deepEqual(order, ['mixer', 'eq-1', 'delay-1'], 'legacy chain order preserved');
  assert.equal(cablesFrom(migrated, 'delay-1', 'out').length, 2, 'still feeds monitor and export');
  assert.ok(migrated.devices.some(d => d.kind === 'plugin-wclap'));
  assert.deepEqual(migrateRack({ format: 'daewaeb.effects', version: 1, layout: legacy }), migrated);
  const real = JSON.parse(encodeEffectsPreset({ version: 1, view: 'front', devices: [{ id: 'q', kind: 'compressor', bypassed: false, collapsed: false, params: Object.fromEntries(Object.entries(TYPES.compressor.parameters).map(([k, v]) => [k, v.initial])) }], chain: ['q'] }));
  assert.equal(migrateRack(real).devices.filter(d => d.kind === 'press-compressor').length, 1);
  rejects(() => migrateRack({ version: 1, devices: [{ id: 'x', kind: 'eq', params: { low: 99, mid: 0, high: 0 } }], chain: ['x'] }));
  assert.equal(Object.hasOwn(COMMANDS, 'addDevice'), true);
});

test('addDevice: defaults, ids, placement, params, limits and errors', () => {
  const s = base();
  const r = undoable(s, st => addDevice(st, { kind: 'synth' }));
  const added = r.state.devices.at(-1);
  assert.deepEqual([added.id, added.name, added.kind], ['synth-2', 'Instruments', 'synth']);
  assert.deepEqual(r.changes.map(c => c.op).sort(), ['device-added', 'layout-changed']);
  assert.ok(slotsOf(r.state, 'sources').includes('synth-2'), 'goes to the emptiest cabinet (all tie at 14U, first wins)');
  const placed = addDevice(s, { kind: 'power', id: 'p2', cabinet: 'mix', index: 1, params: { on: 0 }, name: '  Spare  ' }).state;
  assert.deepEqual(slotsOf(placed, 'mix').slice(0, 3), ['mixer', 'p2', 'eq']);
  assert.deepEqual([placed.devices.at(-1).name, placed.devices.at(-1).params.on], ['Spare', 0]);
  assert.equal(addDevice(addDevice(s, { kind: 'synth' }).state, { kind: 'synth' }).state.devices.at(-1).id, 'synth-3');
  rejects(() => addDevice(s, { kind: 'toaster' }), 'unknown-kind');
  rejects(() => addDevice(s, {}), 'missing-key');
  rejects(() => addDevice(s, { kind: 'power', id: 'mixer' }), 'duplicate-id');
  rejects(() => addDevice(s, { kind: 'power', id: 'bad id' }), 'invalid-id');
  for (const id of ['__proto__', 'constructor', 'toString', 'prototype']) rejects(() => addDevice(s, { kind: 'power', id }), 'invalid-id');
  for (const id of ['__proto__', 'constructor']) rejects(() => addCabinet(s, { id }), 'invalid-id');
  rejects(() => validateRack({ version: 1, cabinets: [{ id: 'a', slots: ['__proto__'] }], devices: [{ id: '__proto__', kind: 'power' }], cables: [] }), 'invalid-id');
  rejects(() => addDevice(s, { kind: 'power', cabinet: 'nope' }), 'unknown-cabinet');
  rejects(() => addDevice(s, { kind: 'power', cabinet: 'mix', index: 99 }), 'invalid-index');
  rejects(() => addDevice(s, { kind: 'power', cabinet: 'mix', index: -1 }), 'invalid-index');
  rejects(() => addDevice(s, { kind: 'power', cabinet: 'mix', index: 1.5 }), 'invalid-index');
  rejects(() => addDevice(s, { kind: 'power', params: { on: 7 } }), 'invalid-param');
  rejects(() => addDevice(s, { kind: 'power', params: { nope: 1 } }), 'unknown-key');
  rejects(() => addDevice(s, { kind: 'power', unknownOption: 1 }), 'unknown-key');
  rejects(() => addDevice(s, { kind: 'power', plugin: {} }), 'invalid-plugin');
  let full = s;
  for (let i = s.devices.length; i < 64; i++) full = addDevice(full, { kind: 'power' }).state;
  assert.equal(full.devices.length, 64);
  rejects(() => addDevice(full, { kind: 'power' }), 'limit');
  assert.equal(addDevice(s, { kind: 'power', id: undefined }).state.devices.length, 17, 'undefined options are ignored');
});

test('addDevice with autoConnect patches Reason-style', () => {
  const s = base();
  const synth = addDevice(s, { kind: 'synth', autoConnect: true }).state;
  const id = 'synth-2';
  assert.equal(cablesInto(synth, id, 'link').length, 1, 'bridge link');
  assert.equal(cablesInto(synth, id, 'midi-in')[0].from.device, 'sequencer');
  assert.equal(cablesFrom(synth, id, 'out')[0].to.port, 'ch6', 'first free mixer channel');
  const fx = addDevice(s, { kind: 'press-compressor', autoConnect: true }).state;
  assert.deepEqual(chainOf(fx, 'press-compressor'), ['mixer', 'eq', 'comp', 'delay', 'press-compressor']);
  assert.equal(cablesFrom(fx, 'press-compressor', 'out').length, 2, 'before the sinks, feeding monitor and export');
  assert.equal(cablesInto(fx, 'monitor', 'in')[0].from.device, 'press-compressor');
  assert.equal(cablesInto(fx, 'press-compressor', 'sidechain').length, 0, 'sidechain left unpatched');
  const host = addDevice(s, { kind: 'plugin-wam', autoConnect: true }).state;
  assert.equal(cablesInto(host, 'plugin-wam', 'in').length, 0, 'an empty plugin host is not spliced into the master chain');
  const loaded = addDevice(s, { kind: 'plugin-wam', autoConnect: true, plugin: { adapter: 'wam', pluginId: 'p', version: '1', assetSha256: 'c'.repeat(64) } }).state;
  assert.equal(cablesInto(loaded, 'plugin-wam', 'in').length, 1);
  const rec = addDevice(s, { kind: 'recorder', autoConnect: true }).state;
  assert.equal(cablesFrom(rec, 'recorder-2', 'out')[0].to.port, 'ch6');
  const mon = addDevice(removeDevice(s, 'monitor').state, { kind: 'monitor', autoConnect: true }).state;
  assert.equal(cablesInto(mon, 'monitor', 'in')[0].from.device, 'delay');
  const seq = addDevice(s, { kind: 'sequencer', autoConnect: true }).state;
  assert.equal(cablesFrom(seq, 'sequencer-2', 'midi-out').length, 0, 'instruments already have a sequencer');
  const unrelated = addDevice(removeDevice(s, 'mixer').state, { kind: 'press-compressor', autoConnect: true }).state;
  assert.equal(cablesInto(unrelated, 'press-compressor', 'in').length, 0, 'no mixer, nothing to insert into');
});

test('removeDevice: plain, closeGap, leaveBlank, selection, undo', () => {
  const s = base();
  const plain = undoable(s, st => removeDevice(st, 'comp'));
  assert.equal(plain.state.devices.some(d => d.id === 'comp'), false);
  assert.equal(plain.state.cables.some(c => c.from.device === 'comp' || c.to.device === 'comp'), false);
  assert.equal(cablesInto(plain.state, 'delay', 'in').length, 0, 'gap stays open without closeGap');
  assert.equal(slotsOf(plain.state, 'mix').includes('comp'), false);
  const closed = undoable(s, st => removeDevice(st, { id: 'comp', closeGap: true }));
  assert.equal(cablesInto(closed.state, 'delay', 'in')[0].from.device, 'eq');
  assert.deepEqual(chainOf(closed.state, 'eq'), ['mixer', 'eq', 'delay']);
  const blank = removeDevice(s, { id: 'comp', leaveBlank: true }).state;
  assert.equal(slotsOf(blank, 'mix')[2], null);
  const sel = removeDevice(select(s, { ids: ['comp', 'eq'] }).state, 'comp').state;
  assert.deepEqual(sel.selection, ['eq']);
  rejects(() => removeDevice(s, 'ghost'), 'unknown-device');
  rejects(() => removeDevice(s, {}), 'missing-key');
  const last = ['power', 'bridge', 'sequencer', 'synth', 'drums', 'recorder'].reduce((st, id) => removeDevice(st, id).state, s);
  assert.deepEqual(slotsOf(last, 'sources'), [], 'an empty cabinet is allowed');
});

test('previewRemove names the exact routes and refuses to guess for complex devices', () => {
  const s = base();
  const p = previewRemove(s, 'comp');
  assert.equal(p.simple, true);
  assert.deepEqual(p.replacements.map(r => [r.from.device, r.to.device]), [['eq', 'delay']]);
  assert.deepEqual(p.removed.map(c => c.id).sort(), cablesInto(s, 'comp').concat(cablesFrom(s, 'comp')).map(c => c.id).sort());
  assert.equal(p.affected.every(c => c.from.port !== 'link'), true);
  const d = previewRemove(s, 'delay');
  assert.equal(d.simple, true);
  assert.deepEqual(d.replacements.map(r => r.to.device).sort(), ['export', 'monitor']);
  const m = previewRemove(s, 'mixer');
  assert.deepEqual([m.simple, m.reason], [false, 'not-a-simple-chain']);
  assert.equal(previewRemove(s, 'synth').reason, 'no-through-path');
  assert.equal(previewRemove(s, 'power').simple, false);
  const sc = connect(s, { from: { device: 'drums', port: 'out' }, to: { device: 'comp', port: 'sidechain' } }).state;
  assert.deepEqual([previewRemove(sc, 'comp').simple, previewRemove(sc, 'comp').reason], [false, 'not-a-simple-chain']);
  assert.equal(removeDevice(sc, { id: 'comp', closeGap: true }).state.cables.some(c => c.from.device === 'eq' && c.to.device === 'delay'), false, 'no guessed bridge when not simple');
  rejects(() => previewRemove(s, 'ghost'), 'unknown-device');
  const fb = connect(s, { from: { device: 'delay', port: 'out' }, to: { device: 'eq', port: 'in' }, replace: true }).state;
  const gap = previewRemove(fb, 'delay');
  assert.equal(gap.simple, false, 'closing the gap around a delay that breaks a feedback loop is refused');
});

test('moveDevice changes placement only: boundary semantics, cross cabinet, no-ops', () => {
  const s = base();
  const cables = JSON.stringify(s.cables);
  const to = (id, cabinet, index) => moveDevice(s, { id, cabinet, index });
  assert.deepEqual(slotsOf(to('power', 'sources', 3).state, 'sources'), ['bridge', 'sequencer', 'power', 'synth', 'drums', 'recorder']);
  assert.deepEqual(slotsOf(to('drums', 'sources', 0).state, 'sources'), ['drums', 'power', 'bridge', 'sequencer', 'synth', 'recorder']);
  assert.deepEqual(slotsOf(to('power', 'sources', 6).state, 'sources'), ['bridge', 'sequencer', 'synth', 'drums', 'recorder', 'power']);
  assert.equal(to('bridge', 'sources', 1).state, s, 'dropping on its own boundary is a no-op');
  assert.equal(to('bridge', 'sources', 2).state, s);
  const cross = undoable(s, st => moveDevice(st, { id: 'synth', cabinet: 'tools', index: 0 }));
  assert.deepEqual(slotsOf(cross.state, 'tools')[0], 'synth');
  assert.equal(slotsOf(cross.state, 'sources').includes('synth'), false);
  assert.equal(JSON.stringify(cross.state.cables), cables, 'cables untouched by a move');
  assert.deepEqual(moveDevice(s, { id: 'synth', cabinet: 'tools' }).state.cabinets[2].slots.at(-1), 'synth', 'default: append');
  assert.deepEqual(slotsOf(moveDevice(s, { id: 'synth' }).state, 'sources').at(-1), 'synth', 'default cabinet: current');
  rejects(() => moveDevice(s, { id: 'synth', cabinet: 'nope' }), 'unknown-cabinet');
  rejects(() => moveDevice(s, { id: 'synth', cabinet: 'tools', index: 99 }), 'invalid-index');
  rejects(() => moveDevice(s, { id: 'ghost' }), 'unknown-device');
  const crowded = raw(s);
  for (let i = 0; i < 11; i++) { crowded.devices.push({ id: `x${i}`, kind: 'mixer' }); crowded.cabinets[2].slots.push(`x${i}`); }
  crowded.devices.push({ id: 'y0', kind: 'power' }); crowded.cabinets[2].slots.push('y0');
  const full = validateRack(crowded); // tools cabinet is exactly 48U
  rejects(() => moveDevice(full, { id: 'power', cabinet: 'tools' }), 'limit');
});

test('insertIntoChain splices a device into a cable and previewInsert shows the replacement', () => {
  const s = addDevice(base(), { kind: 'contour-eq', id: 'eq2' }).state;
  const target = cablesInto(s, 'comp', 'in')[0];
  const preview = previewInsert(s, 'eq2', target.id);
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.replaced, target);
  assert.deepEqual(preview.add.map(a => [a.from.device, a.to.device]), [['eq', 'eq2'], ['eq2', 'comp']]);
  assert.deepEqual(previewInsert(s, 'eq2', { cable: target.id }).add, preview.add);
  const r = undoable(s, st => insertIntoChain(st, { id: 'eq2', cable: target.id }));
  assert.deepEqual(chainOf(r.state, 'eq2'), ['mixer', 'eq', 'eq2', 'comp', 'delay']);
  assert.equal(r.state.cables.some(c => c.id === target.id), true, 'downstream cable keeps its identity');
  assert.equal(r.state.cables.length, s.cables.length + 1);
  assert.equal(previewInsert(s, 'eq', target.id).reason, 'same-device');
  assert.equal(previewInsert(s, 'synth', target.id).reason, 'no-through-path');
  rejects(() => previewInsert(s, 'eq2', 'nocable'), 'unknown-cable');
  rejects(() => insertIntoChain(s, { id: 'eq', cable: target.id }), 'same-device');
  rejects(() => insertIntoChain(r.state, { id: 'eq2', cable: cablesInto(r.state, 'delay', 'in')[0].id }), 'input-occupied');
});

test('connect/disconnect: errors carry the canConnect reason; replace; ids; ports', () => {
  const s = base();
  const from = { device: 'synth', port: 'out' };
  const r = undoable(s, st => connect(st, { from, to: { device: 'recorder', port: 'in' } }));
  assert.equal(cablesInto(r.state, 'recorder', 'in').length, 1);
  rejects(() => connect(s, { from, to: { device: 'mixer', port: 'ch1' } }), 'duplicate');
  rejects(() => connect(s, { from: { device: 'drums', port: 'out' }, to: { device: 'mixer', port: 'ch1' } }), 'input-occupied');
  const swapped = connect(s, { from: { device: 'drums', port: 'out' }, to: { device: 'mixer', port: 'ch1' }, replace: true }).state;
  assert.equal(cablesInto(swapped, 'mixer', 'ch1')[0].from.device, 'drums');
  assert.equal(swapped.cables.length, s.cables.length);
  assert.ok(connect(s, { from: { device: 'delay', port: 'out' }, to: { device: 'mixer', port: 'aux1-return' } }).state, 'an aux return from the master chain is a separate port path');
  rejects(() => connect(s, { from: { device: 'comp', port: 'out' }, to: { device: 'eq', port: 'in' }, replace: true }), 'feedback-loop');
  rejects(() => connect(s, { from: { device: 'sequencer', port: 'midi-out' }, to: { device: 'mixer', port: 'ch7' } }), 'type-mismatch');
  rejects(() => connect(s, { from, to: { device: 'ghost', port: 'x' } }), 'unknown-device');
  rejects(() => connect(s, { from }), 'missing-key');
  rejects(() => connect(s, { from, to: { device: 'recorder', port: 'in' }, id: 'bad id' }), 'invalid-id');
  assert.equal(connect(s, { from, to: { device: 'recorder', port: 'in' }, id: 'mine' }).state.cables.at(-1).id, 'mine');
  const bay = addDevice(s, { kind: 'patchbay' }).state;
  rejects(() => connect(bay, { from: { device: 'patchbay', port: 'out-01' }, to: { device: 'recorder', port: 'in' }, dualMono: true }), 'dual-mono-invalid');
  const through = connect(connect(bay, { from: { device: 'bridge', port: 'headphone' }, to: { device: 'patchbay', port: 'in-02' } }).state, { from: { device: 'patchbay', port: 'out-02' }, to: { device: 'recorder', port: 'in' } }).state;
  assert.equal(through.cables.at(-1).dualMono, undefined, 'stereo to stereo: no dual-mono flag');
  assert.equal(through.cables.at(-2).to.port, 'in-02', 'a stereo output feeds a patchbay input');
  const id = s.cables[0].id;
  const d = undoable(s, st => disconnect(st, id));
  assert.equal(d.state.cables.length, s.cables.length - 1);
  assert.equal(disconnect(s, { device: 'mixer', port: 'ch1' }).state.cables.some(c => c.to.port === 'ch1'), false);
  assert.equal(disconnect(s, { device: 'synth', port: 'out' }).state.cables.some(c => c.from.device === 'synth' && c.from.port === 'out'), false);
  rejects(() => disconnect(s, 'nocable'), 'unknown-cable');
  rejects(() => disconnect(s, { device: 'mixer', port: 'zzz' }), 'unknown-port');
  rejects(() => disconnect(s, { device: 'ghost', port: 'x' }), 'unknown-device');
  rejects(() => disconnect(s, {}));
});

test('bypass, collapse, rename, setParam: values, toggles, grouping, errors', () => {
  const s = base();
  assert.equal(undoable(s, st => bypass(st, 'eq')).state.devices.find(d => d.id === 'eq').bypassed, true);
  assert.equal(bypass(bypass(s, 'eq').state, 'eq').state.devices.find(d => d.id === 'eq').bypassed, false);
  assert.equal(bypass(s, { id: 'eq', value: false }).state, s, 'no-op returns the same state');
  assert.equal(bypass(s, { id: 'eq', value: true }).state.cables.length, s.cables.length, 'bypass keeps cables');
  rejects(() => bypass(s, { id: 'eq', value: 'yes' }), 'invalid-value');
  rejects(() => bypass(s, 'ghost'), 'unknown-device');
  assert.equal(undoable(s, st => collapse(st, 'eq')).state.devices.find(d => d.id === 'eq').collapsed, true);
  const g = group(s, { ids: ['eq', 'comp'] }).state;
  const collapsed = collapse(g, 'eq').state;
  assert.deepEqual(collapsed.devices.filter(d => d.collapsed).map(d => d.id), ['eq', 'comp']);
  assert.deepEqual(collapse(g, { id: 'eq', group: false }).state.devices.filter(d => d.collapsed).map(d => d.id), ['eq']);
  assert.equal(undoable(s, st => rename(st, { id: 'eq', name: ' Bright EQ ' })).state.devices.find(d => d.id === 'eq').name, 'Bright EQ');
  for (const name of ['', '   ', 'x'.repeat(65), 'a\nb', 7]) rejects(() => rename(s, { id: 'eq', name }), 'invalid-name');
  assert.equal(undoable(s, st => setParam(st, { id: 'eq', param: 'low', value: 6 })).state.devices.find(d => d.id === 'eq').params.low, 6);
  assert.equal(setParam(s, { id: 'eq', param: 'low', value: -12 }).state.devices.find(d => d.id === 'eq').params.low, -12);
  for (const value of [12.5, -13, NaN, Infinity, '3', null, undefined]) rejects(() => setParam(s, { id: 'eq', param: 'low', value }));
  rejects(() => setParam(s, { id: 'eq', param: 'nope', value: 1 }), 'unknown-param');
  rejects(() => setParam(s, { id: 'eq', param: 'toString', value: 1 }), 'unknown-param');
  rejects(() => setParam(s, { id: 'ghost', param: 'low', value: 1 }), 'unknown-device');
  for (const kind of ['contour-eq', 'press-compressor', 'drift-delay']) {
    for (const [key, def] of Object.entries(DEVICE_KINDS[kind].params)) {
      const id = { 'contour-eq': 'eq', 'press-compressor': 'comp', 'drift-delay': 'delay' }[kind];
      assert.equal(setParam(s, { id, param: key, value: def.max }).state.devices.find(d => d.id === id).params[key], def.max);
      rejects(() => setParam(s, { id, param: key, value: def.max + 1 }), 'invalid-param');
    }
  }
});

test('duplicate copies settings under a new identity and routes only as asked', () => {
  let s = base();
  s = setParam(s, { id: 'eq', param: 'low', value: 5 }).state;
  const none = undoable(s, st => duplicate(st, 'eq'));
  const copy = none.state.devices.find(d => d.id === 'eq-2');
  assert.deepEqual([copy.name, copy.params.low, copy.kind], ['Contour copy', 5, 'contour-eq']);
  assert.deepEqual(slotsOf(none.state, 'mix').slice(1, 3), ['eq', 'eq-2'], 'placed right after the original');
  assert.equal(none.state.cables.length, s.cables.length, 'no routing copied by default');
  assert.deepEqual(none.skipped, []);
  const inputs = duplicate(s, { id: 'eq', routing: 'inputs' }).state;
  assert.deepEqual(cablesInto(inputs, 'eq-2').map(c => c.from.device).sort(), ['bridge', 'mixer'].sort());
  const both = duplicate(s, { id: 'eq', routing: 'both' });
  assert.equal(both.skipped.length, 1, 'the downstream input is already taken and is reported');
  assert.equal(both.skipped[0].reason, 'input-occupied');
  const mon = duplicate(s, { id: 'delay', routing: 'outputs' });
  assert.deepEqual(cablesFrom(mon.state, 'delay-2', 'out').map(c => c.to.device), ['monitor', 'export'], 'multi inputs accept the copy');
  const named = duplicate(s, { id: 'eq', newId: 'eq-b', name: 'Mid EQ', cabinet: 'tools', index: 0 }).state;
  assert.equal(slotsOf(named, 'tools')[0], 'eq-b');
  assert.equal(named.devices.find(d => d.id === 'eq-b').name, 'Mid EQ');
  const grouped = duplicate(group(s, { ids: ['eq', 'comp'] }).state, 'eq').state;
  assert.equal(grouped.devices.find(d => d.id === 'eq-2').group, undefined, 'a copy does not join the group');
  rejects(() => duplicate(s, { id: 'eq', routing: 'weird' }), 'invalid-value');
  rejects(() => duplicate(s, { id: 'eq', newId: 'mixer' }), 'duplicate-id');
  rejects(() => duplicate(s, 'ghost'), 'unknown-device');
});

test('group/ungroup, select/setView/flip are transient session changes where documented', () => {
  const s = base();
  const g = undoable(s, st => group(st, { ids: ['eq', 'comp', 'delay'] }));
  assert.deepEqual(g.state.devices.filter(d => d.group === 'g1').map(d => d.id), ['eq', 'comp', 'delay']);
  assert.equal(group(g.state, { ids: ['bridge', 'power'] }).state.devices.find(d => d.id === 'bridge').group, 'g2');
  assert.equal(group(g.state, { ids: ['bridge', 'power'], group: 'g1' }).state.devices.filter(d => d.group === 'g1').length, 5);
  rejects(() => group(s, { ids: ['eq'] }), 'invalid-value');
  rejects(() => group(s, { ids: ['eq', 'eq'] }), 'invalid-value');
  rejects(() => group(s, { ids: ['eq', 'ghost'] }), 'unknown-device');
  assert.equal(ungroup(g.state, { group: 'g1' }).state.devices.some(d => d.group), false);
  assert.deepEqual(ungroup(g.state, { ids: ['eq'] }).state.devices.filter(d => d.group).map(d => d.id), ['comp', 'delay']);
  rejects(() => ungroup(s, {}), 'invalid-value');
  rejects(() => ungroup(s, { group: 'g1', ids: [] }), 'invalid-value');
  const sel = select(s, { ids: ['eq', 'comp'] });
  assert.deepEqual([sel.state.selection, sel.transient], [['eq', 'comp'], true]);
  rejects(() => select(s, { ids: ['ghost'] }), 'invalid-slot');
  rejects(() => select(s, { ids: 'eq' }));
  const v = setView(s, { view: 'rear' });
  assert.deepEqual([v.state.view, v.transient], ['rear', true]);
  rejects(() => setView(s, { view: 'top' }));
  const f = flip(s, { id: 'eq', side: 'rear' });
  assert.deepEqual([f.state.devices.find(d => d.id === 'eq').side, f.transient], ['rear', true]);
  assert.equal('side' in flip(f.state, { id: 'eq', side: null }).state.devices.find(d => d.id === 'eq'), false);
  rejects(() => flip(s, { id: 'eq', side: 'up' }));
  assert.equal(applyCommand(s, { type: 'batch', commands: [{ type: 'select', ids: [] }] }).transient, true);
});

test('setPlugin, cabinets and restore', () => {
  const s = base();
  const plugin = { adapter: 'wam', pluginId: 'com.example.reverb', version: '2.0.1', assetSha256: 'd'.repeat(64), state: 'QUJDRA==' };
  const loaded = undoable(s, st => setPlugin(st, { id: 'wam', plugin }));
  assert.deepEqual(loaded.state.devices.find(d => d.id === 'wam').plugin, plugin);
  assert.equal('plugin' in setPlugin(loaded.state, { id: 'wam', plugin: null }).state.devices.find(d => d.id === 'wam'), false);
  rejects(() => setPlugin(s, { id: 'wclap', plugin }), 'invalid-plugin');
  rejects(() => setPlugin(s, { id: 'eq', plugin }), 'invalid-plugin');
  const cab = undoable(s, st => addCabinet(st, {}));
  assert.deepEqual(cab.state.cabinets.at(-1), { id: 'cab1', slots: [] });
  assert.equal(addCabinet(s).state.cabinets.length, 4);
  assert.equal(addCabinet(s, { id: 'spare' }).state.cabinets.at(-1).id, 'spare');
  rejects(() => addCabinet(s, { id: 'mix' }), 'duplicate-id');
  let many = s;
  for (let i = 0; i < 5; i++) many = addCabinet(many).state;
  rejects(() => addCabinet(many), 'limit');
  assert.equal(removeCabinet(cab.state, 'cab1').state.cabinets.length, 3);
  rejects(() => removeCabinet(s, 'mix'), 'cabinet-not-empty');
  rejects(() => removeCabinet(s, 'ghost'), 'unknown-cabinet');
  const lone = validateRack({ version: 1, cabinets: [{ id: 'a', slots: [] }], devices: [], cables: [] });
  rejects(() => removeCabinet(lone, 'a'), 'limit');
  assert.deepEqual(applyCommand(s, { type: 'restore', state: raw(loaded.state) }).state, loaded.state);
  rejects(() => applyCommand(s, { type: 'restore', state: { version: 1 } }));
});

test('autoConnect on its own and the batch command', () => {
  const s = base();
  assert.equal(autoConnect(s, 'eq').state, s, 'already patched: nothing to do');
  const orphan = addDevice(s, { kind: 'drums', id: 'drums-b' }).state;
  const wired = undoable(orphan, st => autoConnect(st, { id: 'drums-b' }));
  assert.equal(cablesInto(wired.state, 'drums-b').length, 3, 'link, midi and clock in; its output goes to a mixer channel');
  assert.equal(cablesFrom(wired.state, 'drums-b', 'out')[0].to.port, 'ch6');
  rejects(() => autoConnect(s, 'ghost'), 'unknown-device');
  const b = undoable(s, st => batch(st, { commands: [
    { type: 'addDevice', kind: 'press-compressor', id: 'c2' },
    { type: 'insertIntoChain', id: 'c2', cable: cablesInto(s, 'delay', 'in')[0].id },
    { type: 'bypass', id: 'c2' }
  ] }));
  assert.deepEqual(chainOf(b.state, 'c2'), ['mixer', 'eq', 'comp', 'c2', 'delay']);
  assert.equal(b.state.devices.find(d => d.id === 'c2').bypassed, true);
  assert.deepEqual(batch(s, { commands: [] }).state, s);
  assert.equal(batch(s, { commands: [] }).transient, undefined);
  rejects(() => batch(s, { commands: [{ type: 'bypass', id: 'eq' }, { type: 'bypass', id: 'ghost' }] }), 'unknown-device');
  rejects(() => batch(s, { commands: [{ type: 'batch', commands: [] }] }), 'bad-command');
  rejects(() => batch(s, { commands: Array.from({ length: 65 }, () => ({ type: 'bypass', id: 'eq' })) }), 'limit');
  rejects(() => batch(s, { commands: 'x' }), 'limit');
});

test('applyCommand dispatch, unknown commands and untrusted states', () => {
  const s = base();
  assert.equal(applyCommand(s, { type: 'bypass', id: 'eq' }).state.devices.find(d => d.id === 'eq').bypassed, true);
  for (const bad of [null, undefined, 'bypass', 5, [], {}, { type: 5 }, { type: 'nope' }, { type: 'applyCommand' }]) rejects(() => applyCommand(s, bad), 'bad-command');
  rejects(() => applyCommand(s, { type: 'bypass' }), 'missing-key');
  rejects(() => applyCommand(s, { type: 'rename', id: 'eq', name: 'x', extra: 1 }), 'unknown-key');
  rejects(() => bypass(s, { type: 'rename', id: 'eq' }), 'bad-command');
  const thawed = structuredClone(s);
  assert.equal(applyCommand(thawed, { type: 'bypass', id: 'eq' }).state.devices.find(d => d.id === 'eq').bypassed, true, 'unfrozen states are re-validated');
  rejects(() => applyCommand({ version: 1 }, { type: 'bypass', id: 'eq' }));
  assert.deepEqual(Object.keys(COMMANDS).sort(), ['addCabinet', 'addDevice', 'autoConnect', 'batch', 'bypass', 'collapse', 'connect', 'disconnect', 'duplicate', 'flip',
    'group', 'insertIntoChain', 'moveDevice', 'removeCabinet', 'removeDevice', 'rename', 'restore', 'select', 'setParam', 'setPlugin', 'setView', 'ungroup']);
  assert.equal(Object.isFrozen(COMMANDS), true);
});

test('unchanged parts keep their identity across commands and diffRack describes changes', () => {
  const s = base();
  const next = setParam(s, { id: 'eq', param: 'low', value: 3 }).state;
  assert.notEqual(next.devices, s.devices);
  assert.equal(next.devices.find(d => d.id === 'comp'), s.devices.find(d => d.id === 'comp'));
  assert.equal(next.cables, s.cables);
  assert.equal(next.cabinets, s.cabinets);
  assert.deepEqual(diffRack(s, next), [{ op: 'device-changed', id: 'eq', fields: ['params'] }]);
  assert.deepEqual(diffRack(s, s), []);
  const moved = moveDevice(s, { id: 'power', cabinet: 'mix', index: 0 });
  assert.deepEqual(moved.changes, [{ op: 'layout-changed' }]);
  const removed = removeDevice(s, 'comp');
  const ops = removed.changes.map(c => c.op);
  assert.ok(ops.includes('device-removed') && ops.includes('cable-removed') && ops.includes('layout-changed'));
  assert.deepEqual(diffRack(s, select(s, { ids: ['eq'] }).state), [{ op: 'selection-changed' }]);
  assert.deepEqual(diffRack(s, setView(s, { view: 'rear' }).state), [{ op: 'view-changed' }]);
});
