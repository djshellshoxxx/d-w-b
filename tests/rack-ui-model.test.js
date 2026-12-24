// Rack UI pure logic: value math, panel spec validation, layout wiring, move stops, rear port grouping,
// cable geometry, keyed diff and removal text. No DOM needed. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  paramDef, valueToNorm, snapValue, normToValue, formatValue, parseValue, dragNorm, keyNorm, wheelNorm, nudgeValue,
  FINISHES, ITEM_TYPES, SPEC_LIMITS, itemFootprint, normalizeSpec,
  COMPACT_DESIGN_MM, cheekPx, planRack, earPx, effectiveSide, cabinetAtX, insertionFor, keyboardMove, moveStops, stepMove,
  jackShape, CABLE_COLORS, hashSeed, cableColor, cableKind, groupRearPorts, indexCables, jackName, portPhrase, connectionRows, portOptions, decodePortValue,
  sagDrop, cableCurve, cubicPoint, curvePathD, plugAngle, clampToRect, keyedDiff, describeRemoval
} from '../src/rack/ui/model.js';
import { createDefaultRack, previewRemove } from '../src/rack/core/rack-state.js';
import { getKind, DEVICE_KINDS } from '../src/rack/core/device-kinds.js';
import { computeLayout, U_MM, RACK_WIDTH_MM } from '../src/rack/core/geometry.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);
const rack = () => createDefaultRack();

// ---------------------------------------------------------------- value math

test('paramDef: repairs bad ranges, steps and initial values', () => {
  const d = paramDef({ min: 5, max: 5, initial: 99 });
  assert.ok(d.max > d.min);
  assert.equal(d.initial, d.max);
  const o = paramDef({ options: ['a', 'b', 'c'], min: 40, max: 50 });
  assert.deepEqual([o.min, o.max, o.step], [0, 2, 1]);
  assert.equal(paramDef({ curve: 'log', min: 0, max: 10 }).curve, 'lin', 'log needs a positive min');
  assert.equal(paramDef({ curve: 'log', min: 20, max: 20000 }).curve, 'log');
  assert.equal(paramDef({ min: NaN, max: Infinity, step: -4 }).step, 0);
  assert.equal(paramDef({ unit: 'x'.repeat(50) }).unit.length, 12);
  assert.equal(paramDef().max, 1);
});

test('valueToNorm / normToValue round-trip on linear, log and stepped params', () => {
  const lin = paramDef({ min: -12, max: 12, step: 0.5 });
  const log = paramDef({ min: 20, max: 20000, curve: 'log', step: 1 });
  for (const n of [0, 0.25, 0.5, 0.75, 1]) {
    near(valueToNorm(normToValue(n, lin), lin), n, 0.5 / 24 + 1e-9);
    near(valueToNorm(normToValue(n, log), log), n, 0.01);
  }
  near(valueToNorm(632.455, log), 0.5, 0.001);
  assert.equal(normToValue(0, log), 20);
  assert.equal(normToValue(1, log), 20000);
  assert.equal(normToValue(NaN, lin), -12);
  assert.equal(normToValue(5, lin), 12);
  assert.equal(valueToNorm('x', lin), 0);
});

test('snapValue is float safe', () => {
  const d = paramDef({ min: 0, max: 1, step: 0.1 });
  assert.equal(snapValue(0.30000000000000004, d), 0.3);
  assert.equal(snapValue(0.57, d), 0.6);
  assert.equal(snapValue(7, d), 1);
});

test('formatValue and parseValue are consistent for typed entry', () => {
  const hz = paramDef({ min: 20, max: 20000, unit: ' Hz', step: 1, curve: 'log' });
  assert.equal(formatValue(1000, hz), '1 kHz');
  assert.equal(formatValue(440, hz), '440 Hz');
  assert.equal(parseValue('2k', hz), 2000);
  assert.equal(parseValue('2,5 kHz', hz), 2500);
  assert.equal(parseValue('99999', hz), 20000);
  const pct = paramDef({ min: 0, max: 1, step: 0.01 });
  assert.equal(formatValue(0.5, pct), '50 %');
  assert.equal(parseValue('75', pct), 0.75);
  assert.equal(parseValue('75%', pct), 0.75);
  const sw = paramDef({ options: ['Sine', 'Saw', 'Square'] });
  assert.equal(formatValue(1, sw), 'Saw');
  assert.equal(parseValue('square', sw), 2);
  const pan = paramDef({ min: -1, max: 1, step: 0.01 });
  assert.equal(formatValue(0, pan), 'center');
  assert.equal(formatValue(-0.5, pan), 'left 50 %');
  const sw2 = paramDef({ min: 0, max: 1, step: 1 });
  assert.equal(formatValue(1, sw2), 'on');
  for (const junk of ['', '   ', 'abc', 'x1', '1'.repeat(60), null, undefined, 5]) assert.equal(parseValue(junk, hz), null);
});

test('dragNorm: 200 px full range, shift fine, touch coarser, clamped', () => {
  near(dragNorm({ startNorm: 0.5, startY: 300, y: 200 }), 1);
  near(dragNorm({ startNorm: 0.5, startY: 300, y: 250 }), 0.75);
  near(dragNorm({ startNorm: 0.5, startY: 300, y: 250, shift: true }), 0.525);
  near(dragNorm({ startNorm: 0.5, startY: 300, y: 250, coarse: true }), 0.5 + 50 / 160);
  assert.equal(dragNorm({ startNorm: 0.1, startY: 0, y: 500 }), 0);
});

test('keyNorm / wheelNorm: arrows, paging, ends, fine modes, unhandled keys', () => {
  const d = paramDef({ min: 0, max: 100, step: 1 });
  near(keyNorm('ArrowUp', { norm: 0.5, def: d }), 0.51);
  near(keyNorm('ArrowDown', { norm: 0.5, def: d, shift: true }), 0.499);
  near(keyNorm('PageUp', { norm: 0.95, def: d }), 1);
  assert.equal(keyNorm('Home', { norm: 0.4, def: d }), 0);
  assert.equal(keyNorm('End', { norm: 0.4, def: d }), 1);
  assert.equal(keyNorm('a', { norm: 0.4, def: d }), null);
  const coarse = paramDef({ min: 0, max: 4, step: 1 });
  near(keyNorm('ArrowRight', { norm: 0, def: coarse }), 0.25, 1e-9);
  near(wheelNorm({ norm: 0.5, deltaY: -100, def: d }), 0.51);
  near(wheelNorm({ norm: 0.5, deltaY: 100, def: paramDef({ min: 0, max: 1 }), fine: true }), 0.499);
  near(wheelNorm({ norm: 0, deltaY: 100, def: d }), 0);
});

// ---------------------------------------------------------------- spec

test('normalizeSpec: defaults, finish, units and footprint', () => {
  const m = normalizeSpec({ units: 3, theme: { finish: 'champagne', accent: '#ff8800' }, name: 'Test', model: 'T-1', sections: [{ caption: 'A', items: [{ type: 'knob', param: 'x', label: 'X' }, { type: 'screen', w: 100, h: 50 }] }] });
  assert.equal(m.units, 3);
  assert.equal(m.finish, 'champagne');
  assert.equal(m.accent, '#ff8800');
  assert.equal(m.power, false, 'power lamp is opt in; ears carry the lamp');
  near(m.heightMm, U_MM * 3 - 0.79, 1e-9);
  assert.equal(m.widthMm, RACK_WIDTH_MM);
  assert.equal(m.sections[0].grow, 1, 'screen sections grow by default');
  assert.ok(m.sections[0].basisMm > 100);
  assert.ok(FINISHES.includes('black'));
  assert.ok(ITEM_TYPES.includes('screen'));
});

test('normalizeSpec: rejects hostile structure and prototype keys', () => {
  for (const bad of [null, [], 'x', 5]) assert.throws(() => normalizeSpec(bad), TypeError);
  assert.throws(() => normalizeSpec(JSON.parse('{"__proto__":{"x":1},"sections":[]}')), TypeError);
  assert.throws(() => normalizeSpec(JSON.parse('{"sections":[{"items":[{"type":"knob","constructor":1}]}]}')), TypeError);
  assert.throws(() => normalizeSpec({ sections: new Array(SPEC_LIMITS.sections + 1).fill({ items: [] }) }), TypeError);
  assert.throws(() => normalizeSpec({ sections: [{ items: new Array(SPEC_LIMITS.itemsPerSection + 1).fill({ type: 'led' }) }] }), TypeError);
  const many = new Array(SPEC_LIMITS.sections).fill(0).map(() => ({ items: new Array(30).fill({ type: 'led' }) }));
  assert.throws(() => normalizeSpec({ sections: many }), TypeError, 'total item cap');
  assert.equal({}.polluted, undefined);
});

test('normalizeSpec: clamps numbers, strips control characters and unknown colours', () => {
  const m = normalizeSpec({ units: 99, theme: { finish: 'rainbow', accent: 'url(javascript:alert(1))', legend: 'red; background:url(x)' }, name: 'A\u0000B\u001f\u007fC', sections: [{ caption: 'x'.repeat(500), items: [{ type: 'knob', param: 'p', label: '<img onerror=1>', size: 9999 }] }] });
  assert.equal(m.units, 6);
  assert.equal(m.finish, 'black');
  assert.equal(m.accent, undefined);
  assert.equal(m.legend, undefined);
  assert.equal(m.name, 'ABC');
  assert.ok(m.sections[0].caption.length <= 40);
  const knob = m.sections[0].items[0];
  assert.ok(knob.size <= 40, `size ${knob.size}`);
  assert.equal(knob.label, '<img onerror=1>', 'labels stay text (rendered with textContent)');
  assert.throws(() => normalizeSpec({ sections: [{ items: [{ type: 'nope' }] }] }), /unknown item type/);
});

test('normalizeSpec: LCD keeps newlines, other text drops control characters', () => {
  const lcdItem = normalizeSpec({ sections: [{ items: [{ type: 'lcd', cols: 8, rows: 2, text: 'AB\nCD\u0001' }, { type: 'legend', text: 'x\ny' }] }] }).sections[0].items;
  assert.equal(lcdItem[0].text, 'AB\nCD');
  assert.equal(lcdItem[1].text, 'xy');
});

test('itemFootprint: positive and bounded for every type', () => {
  for (const type of ITEM_TYPES) {
    const item = normalizeSpec({ sections: [{ items: [{ type, param: type === 'knob' || type === 'fader' ? 'p' : undefined, text: 'T', cols: 16, rows: 2, digits: 4, segments: 8, w: 40, h: 20, size: 12 }] }] }).sections[0].items[0];
    const f = itemFootprint(item);
    assert.ok(f.w > 0 && f.w < 400 && f.h > 0 && f.h < 300, `${type} ${JSON.stringify(f)}`);
  }
});

// ---------------------------------------------------------------- layout wiring

test('planRack: fills the viewport, picks rack vs compact mode and a positive mm', () => {
  const state = rack();
  for (const [w, h] of [[320, 568], [390, 844], [768, 1024], [1024, 768], [1440, 900], [1920, 1080], [2560, 1440]]) {
    const plan = planRack({ viewportW: w, viewportH: h, devices: state.devices, cabinets: state.cabinets, mode: 'front' });
    const sum = plan.cabinets.reduce((a, c) => a + c.w, 0);
    assert.equal(sum, w, `widths sum to ${w}`);
    for (const c of plan.cabinets) {
      assert.ok(c.mm > 0 && Number.isFinite(c.mm));
      assert.ok(c.cheek >= 5 && c.cheek <= 14);
      assert.equal(c.layout, c.compact ? 'compact' : 'rack');
      assert.ok(c.innerW <= c.w);
      if (c.layout === 'rack') assert.ok(c.mm <= c.unitPx / U_MM + 1e-3 && c.mm <= c.innerW / RACK_WIDTH_MM + 1e-3);
      else assert.ok(c.mm >= 1.4 && c.mm <= 3.4);
    }
    assert.equal(plan.compact, w < 640 * (plan.cabinets.length === 1 ? 1 : 2) || plan.cabinets.some(c => c.compact));
  }
  assert.equal(COMPACT_DESIGN_MM, 168);
  const wide = planRack({ viewportW: 2560, viewportH: 1440, devices: state.devices, cabinets: state.cabinets });
  assert.equal(wide.cabinets.length, 3);
  assert.equal(wide.cabinets.every(c => !c.scroll), true, '14U x 3 fit 1440 px at 2560 wide');
});

test('planRack equals computeLayout plus scale fields', () => {
  const s = rack();
  const input = { viewportW: 1920, viewportH: 1080, devices: s.devices, cabinets: s.cabinets, mode: 'rear' };
  const plain = computeLayout(input), plan = planRack(input);
  assert.equal(plan.mode, 'rear');
  assert.deepEqual(plan.cabinets.map(c => c.slots), plain.cabinets.map(c => c.slots));
});

test('cheekPx / earPx / effectiveSide / cabinetAtX', () => {
  assert.equal(cheekPx(100), 5);
  assert.equal(cheekPx(10000), 14);
  assert.equal(earPx(1, false), 26, 'never narrower than the control');
  assert.equal(earPx(1, true), 44);
  assert.equal(earPx(3, false), Math.round(15.875 * 3));
  assert.equal(effectiveSide({}, 'rear'), 'rear');
  assert.equal(effectiveSide({ side: 'front' }, 'rear'), 'front', 'per-unit override wins');
  assert.equal(effectiveSide({ side: 'rear' }, 'front'), 'rear');
  assert.equal(effectiveSide(undefined, 'front'), 'front');
  const cabs = [{ x: 0, w: 100 }, { x: 100, w: 100 }, { x: 200, w: 100 }];
  assert.deepEqual([-5, 0, 99, 100, 250, 999].map(x => cabinetAtX(cabs, x)), [0, 0, 0, 1, 2, 2]);
});

test('insertionFor: nearest boundary from measured rectangles (fixed and flowing heights)', () => {
  const column = { id: 'mix', top: 100, units: [
    { deviceId: 'a', top: 100, height: 50, cabinet: 'mix', index: 0 },
    { deviceId: 'b', top: 150, height: 120, cabinet: 'mix', index: 1 },
    { deviceId: 'c', top: 270, height: 50, cabinet: 'mix', index: 2 }
  ] };
  assert.deepEqual(insertionFor(column, 90), { boundary: 0, y: 0, cabinet: 'mix', index: 0 });
  const mid = insertionFor(column, 160);
  assert.equal(mid.boundary, 1);
  assert.equal(mid.index, 1);
  assert.equal(mid.y, 50, 'y is relative to the column top');
  assert.equal(insertionFor(column, 205).boundary, 1, 'nearer to the top of b (150) than the top of c (270)');
  assert.equal(insertionFor(column, 262).boundary, 2);
  const end = insertionFor(column, 900);
  assert.equal(end.boundary, 3);
  assert.equal(end.index, 3, 'dropping after the last unit inserts at length');
});

test('keyboardMove / moveStops / stepMove', () => {
  const state = rack();
  const mix = state.cabinets.find(c => c.id === 'mix');
  const id = mix.slots[2];
  assert.deepEqual(keyboardMove(state, id, 'up'), { id, cabinet: 'mix', index: 1 });
  assert.deepEqual(keyboardMove(state, id, 'down'), { id, cabinet: 'mix', index: 4 }, 'index is an insertion boundary of the unmoved list');
  assert.equal(keyboardMove(state, mix.slots[0], 'up'), null);
  assert.equal(keyboardMove(state, mix.slots.at(-1), 'down'), null);
  const first = state.cabinets[0];
  assert.equal(keyboardMove(state, first.slots[0], 'left'), null);
  assert.equal(keyboardMove(state, 'nope', 'up'), null);
  const hop = keyboardMove(state, first.slots[1], 'right');
  assert.equal(hop.cabinet, state.cabinets[1].id);
  const stops = moveStops(state, id, 'mix');
  assert.equal(stops.length, mix.slots.length, 'one no-op boundary removed');
  assert.ok(!stops.includes(2 + 1));
  assert.deepEqual(moveStops(state, id, 'tools').length, state.cabinets[2].slots.length + 1);
  assert.deepEqual(moveStops(state, id, 'zzz'), []);
  let p = { cabinet: 'mix', boundary: 2 };
  p = stepMove(state, id, p, 'down');
  assert.equal(p.boundary, 4, 'skips the no-op boundary');
  p = stepMove(state, id, p, 'up');
  assert.equal(p.boundary, 2);
  p = stepMove(state, id, { cabinet: 'mix', boundary: 0 }, 'up');
  assert.equal(p.boundary, 0, 'stays at the edge');
  const hopped = stepMove(state, id, { cabinet: 'mix', boundary: 3 }, 'right');
  assert.equal(hopped.cabinet, 'tools');
  assert.ok(hopped.boundary >= 0 && hopped.boundary <= state.cabinets[2].slots.length);
  assert.deepEqual(stepMove(state, id, { cabinet: 'sources', boundary: 1 }, 'left'), { cabinet: 'sources', boundary: 1 });
});

// ---------------------------------------------------------------- ports and rear grouping

test('jackShape by port type', () => {
  assert.equal(jackShape({ type: 'midi', id: 'midi-in' }), 'din5');
  assert.equal(jackShape({ type: 'link', id: 'link' }), 'rj');
  assert.equal(jackShape({ type: 'cv', id: 'clock' }), 'bnc');
  assert.equal(jackShape({ type: 'cv', id: 'pitch1' }), 'mini');
  assert.equal(jackShape({ type: 'audio', id: 'mic' }), 'xlr');
  assert.equal(jackShape({ type: 'audio', id: 'in' }), 'trs');
});

test('groupRearPorts: every kind groups all of its rear ports exactly once, stereo stays one port', () => {
  const ids = [...new Set(rack().devices.map(d => d.kind))];
  assert.ok(ids.length >= 10);
  for (const kind of ids) {
    const descriptor = getKind(kind);
    for (const side of ['rear', 'front']) {
      const groups = groupRearPorts(descriptor, side);
      const seen = groups.flatMap(g => g.ports.map(p => p.id));
      assert.equal(new Set(seen).size, seen.length, `${kind} ${side}: no port twice`);
      assert.deepEqual([...seen].sort(), descriptor.ports.filter(p => p.side === side).map(p => p.id).sort(), `${kind} ${side}: no port lost`);
      for (const g of groups) assert.ok(g.ports.length <= 12 && g.caption.length > 0);
    }
  }
  const mixer = getKind('mixer');
  const pair = groupRearPorts(mixer).flatMap(g => g.ports).find(p => p.channels === 2);
  assert.ok(pair?.pair === true || pair?.channels === 2);
});

test('groupRearPorts: crowded pads are chunked by eight with ranges in the caption', () => {
  const ports = Array.from({ length: 14 }, (_, i) => ({ id: `l${i}`, type: 'link', dir: 'out', side: 'rear', label: `Link ${i}` }));
  const groups = groupRearPorts({ ports }, 'rear');
  assert.deepEqual(groups.map(g => g.ports.length), [8, 6]);
  assert.match(groups[0].caption, /1-8$/);
  assert.match(groups[1].caption, /9-14$/);
});

test('indexCables / jackName / portPhrase / connectionRows / portOptions / decodePortValue', () => {
  const state = rack();
  const index = indexCables(state);
  const c = state.cables[0];
  assert.ok(index.get(`${c.from.device}\u0000${c.from.port}`).includes(c));
  assert.ok(index.get(`${c.to.device}\u0000${c.to.port}`).includes(c));
  assert.match(jackName('Press', { label: 'In', type: 'audio', dir: 'in' }, 'L'), /^Press: In, left, audio input$/);
  assert.match(jackName('X', { label: 'Out', type: 'midi', dir: 'out' }), /midi output$/);
  assert.match(portPhrase(state, c.from), /·/);
  assert.equal(portPhrase(state, { device: 'ghost', port: 'p' }), 'ghost · p');
  const rows = connectionRows(state);
  assert.equal(rows.length, state.cables.length);
  assert.ok(rows.every(r => r.id && r.text.includes(' to ') && r.kind in CABLE_COLORS));
  const outs = portOptions(state, 'out');
  assert.ok(outs.length > 10 && outs.every(o => o.ok && o.reason === ''));
  const ins = portOptions(state, 'in', { device: 'eq', port: 'out' });
  assert.ok(ins.some(o => o.ok) && ins.some(o => !o.ok && o.reason.length > 0), 'invalid options carry the reason');
  const decoded = decodePortValue(outs[0].value);
  assert.deepEqual(decoded, { device: outs[0].device, port: outs[0].port });
  for (const bad of [null, undefined, '', 'a', 'a\u0000', '\u0000b', 'a\u0000b\u0000c', 5]) assert.equal(decodePortValue(bad), null);
});

test('cableKind classifies link, midi, clock, cv, effect and audio cables', () => {
  const state = rack();
  const kinds = new Set(state.cables.map(c => cableKind(state, c)));
  for (const k of kinds) assert.ok(k in CABLE_COLORS, k);
  assert.ok(kinds.has('link') && kinds.has('audio'));
  assert.equal(cableKind(state, { from: { device: 'x', port: 'y' }, to: { device: 'x', port: 'z' } }), 'audio', 'unknown ports fall back to audio');
});

test('hashSeed and cableColor: stable, in range, hue shifted at most 8 degrees', () => {
  assert.equal(hashSeed('c1'), hashSeed('c1'));
  assert.notEqual(hashSeed('c1'), hashSeed('c2'));
  for (const id of ['a', 'b', 'cable-17', '']) { const s = hashSeed(id); assert.ok(s >= 0 && s < 1); }
  const hue = css => Number(/hsl\(([\d.]+)/.exec(css)[1]);
  const base = hue(cableColor(CABLE_COLORS.audio, 0.5));
  for (const seed of [0, 0.25, 0.75, 0.999]) {
    const d = Math.abs(((hue(cableColor(CABLE_COLORS.audio, seed)) - base + 540) % 360) - 180);
    assert.ok(d <= 8.01, `hue delta ${d}`);
  }
  assert.match(cableColor('#ffffff', 0.5, 50), /^hsl\(/);
});

// ---------------------------------------------------------------- cable geometry

test('sagDrop: HARDWARE_REFERENCE formula, scale and bounds', () => {
  near(sagDrop(100, { tension: 1, scale: 1, seed: 0.5 }), 0.28 * 100 + 28);
  near(sagDrop(0, { seed: 0.5 }), 28);
  assert.ok(sagDrop(100, { seed: 0 }) < sagDrop(100, { seed: 1 }));
  assert.ok(sagDrop(100, { scale: 2 }) > sagDrop(100, { scale: 1 }));
  assert.ok(sagDrop(1e9, { scale: 1 }) <= 260);
  assert.ok(sagDrop(500, { tension: 0 }) < sagDrop(500, { tension: 1 }));
});

test('cableCurve / cubicPoint / curvePathD / plugAngle / clampToRect', () => {
  const a = { x: 10, y: 20 }, b = { x: 210, y: 20 };
  const c = cableCurve(a, b, { seed: 0.5 });
  assert.deepEqual(c.p0, a);
  assert.deepEqual(c.p1, b);
  assert.equal(c.c0.x, a.x);
  assert.equal(c.c1.x, b.x);
  assert.ok(c.c0.y > a.y && c.drop === c.c0.y - a.y, 'control points hang straight below the ends');
  assert.deepEqual(cubicPoint(c, 0), a);
  assert.deepEqual(cubicPoint(c, 1), b);
  const mid = cubicPoint(c, 0.5);
  assert.ok(mid.y > a.y + 10 && Math.abs(mid.x - 110) < 1e-9, 'sags in the middle');
  assert.match(curvePathD(c), /^M10 20C10 \d+(\.\d)? 210 \d+(\.\d)? 210 20$/);
  near(plugAngle(c, 'start'), Math.PI / 2);
  near(plugAngle(c, 'end'), Math.PI / 2);
  assert.equal(plugAngle({ p0: a, c0: a, c1: b, p1: b }, 'start'), Math.PI / 2, 'degenerate curve');
  const rect = { left: 0, top: 0, right: 100, bottom: 50 };
  assert.deepEqual(clampToRect({ x: 50, y: 25 }, rect), { x: 50, y: 25, clamped: false });
  assert.deepEqual(clampToRect({ x: -4, y: 80 }, rect), { x: 0, y: 50, clamped: true });
});

// ---------------------------------------------------------------- diff and removal

test('keyedDiff reports added, removed, changed and reorder', () => {
  const a = { id: 'a' }, b = { id: 'b' }, c = { id: 'c' };
  assert.deepEqual(keyedDiff([a, b], [a, b]), { added: [], removed: [], changed: [], order: false });
  const b2 = { id: 'b', v: 1 };
  assert.deepEqual(keyedDiff([a, b], [a, b2, c]), { added: ['c'], removed: [], changed: ['b'], order: false });
  assert.deepEqual(keyedDiff([a, b, c], [c, a]), { added: [], removed: ['b'], changed: [], order: true });
  assert.deepEqual(keyedDiff([], []), { added: [], removed: [], changed: [], order: false });
});

test('describeRemoval turns previewRemove into dialog text', () => {
  const state = rack();
  const phrase = ref => portPhrase(state, ref);
  const plan = previewRemove(state, 'comp');
  const d = describeRemoval(plan, phrase);
  assert.match(d.summary, /^Remove Press\. 3 cables will be disconnected\.$/);
  assert.equal(d.lines.filter(l => !l.startsWith('Reconnect')).length, plan.removed.length);
  assert.equal(d.canReconnect, plan.simple && plan.replacements.length > 0);
  const empty = describeRemoval({ name: 'X', removed: [], affected: [], simple: false, replacements: [], reason: '' }, phrase);
  assert.equal(empty.summary, 'Remove X. It has no cables.');
  assert.equal(empty.canReconnect, false);
  assert.match(describeRemoval({ name: 'Y', removed: [plan.removed[0]], simple: false, replacements: [] }, phrase).summary, /1 cable will/);
});

const byKey = (value, key, def, shift = false) => nudgeValue(value, keyNorm(key, { norm: valueToNorm(value, def), def, shift }), def);
const byWheel = (value, deltaY, def, fine = false) => nudgeValue(value, wheelNorm({ norm: valueToNorm(value, def), deltaY, def, fine }), def);

test('nudgeValue: a log curve near its minimum still moves by one step (synth attack and release)', () => {
  const attack = paramDef(getKind('synth').params.attack);
  assert.equal(byKey(0.01, 'ArrowUp', attack), 0.015);
  assert.equal(byKey(0.01, 'ArrowDown', attack), 0.005);
  assert.equal(byWheel(0.01, -100, attack), 0.015);
  assert.equal(byKey(0.005, 'ArrowDown', attack), 0.005, 'the ends stay put');
  const release = paramDef(getKind('synth').params.release);
  let v = release.max;
  for (let i = 0; i < 1000 && v > release.min; i++) v = byKey(v, 'ArrowDown', release);
  assert.equal(v, release.min);
});

test('nudgeValue: fine adjust never does nothing, and never goes the wrong way', () => {
  const tempo = paramDef(getKind('bridge').params.tempo);
  assert.equal(byKey(120, 'ArrowUp', tempo, true), 121);
  assert.equal(byWheel(120, 100, tempo, true), 119);
  const unit = paramDef({ min: 0, max: 1, step: 0.01 });
  assert.equal(byKey(0.5, 'ArrowDown', unit, true), 0.49);
  assert.ok(byKey(0.503, 'ArrowUp', unit, true) > 0.503, 'an off-grid value moves in the requested direction');
  assert.equal(nudgeValue(0.5, valueToNorm(0.5, unit), unit), 0.5, 'no requested move, no change');
});

test('nudgeValue: every rack parameter responds to arrows, Shift and the fine wheel', () => {
  const stuck = [];
  for (const kind of Object.keys(DEVICE_KINDS)) {
    for (const [name, raw] of Object.entries(getKind(kind).params)) {
      const def = paramDef(raw);
      for (const v of [def.min, def.initial, def.max]) {
        for (const up of [true, false]) {
          if (up ? v === def.max : v === def.min) continue;
          for (const next of [byKey(v, up ? 'ArrowUp' : 'ArrowDown', def), byKey(v, up ? 'ArrowUp' : 'ArrowDown', def, true), byWheel(v, up ? -1 : 1, def, true)]) {
            if (up ? !(next > v) : !(next < v)) stuck.push(`${kind}.${name} ${v} ${up ? 'up' : 'down'}`);
          }
        }
      }
    }
  }
  assert.deepEqual(stuck, []);
});

test('a spec item keeps the reason it is disabled', () => {
  const spec = { units: 1, sections: [{ items: [{ type: 'knob', disabled: 'Not available' }, { type: 'knob' }] }] };
  const [a, b] = normalizeSpec(spec).sections[0].items;
  assert.equal(a.disabled, 'Not available');
  assert.equal(b.disabled, undefined);
});
