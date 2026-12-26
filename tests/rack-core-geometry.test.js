// Geometry: EIA-310 constants, conversions and the fill-the-viewport layout solver. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RACK_WIDTH_MM, U_MM, EAR_MM, USABLE_MM, HOLE_SPACING_MM, UNIT_PX_MIN, UNIT_PX_MAX, COMPACT_BELOW_PX,
  mmToPx, pxToMm, uToPx, cabinetCountForWidth, computeLayout, nearestSlot, deviceUnits
} from '../src/rack/core/geometry.js';
import { createDefaultRack, addDevice } from '../src/rack/core/rack-state.js';
import { xorshift, int } from './rack-core-helpers.js';

const WIDTHS = [320, 390, 768, 1024, 1440, 1920, 2560];
const HEIGHTS = [568, 740, 844, 900, 1080, 1440];

const input = (w, h, state = createDefaultRack(), mode) => ({ viewportW: w, viewportH: h, devices: state.devices, cabinets: state.cabinets, mode });

test('EIA-310 constants are the real standard values', () => {
  assert.equal(RACK_WIDTH_MM, 482.6);
  assert.equal(U_MM, 44.45);
  assert.equal(USABLE_MM, 450.85);
  assert.ok(Math.abs(EAR_MM - 15.875) < 1e-9, 'ear is 5/8 inch');
  assert.ok(Math.abs(2 * EAR_MM + USABLE_MM - RACK_WIDTH_MM) < 1e-9);
  assert.equal(HOLE_SPACING_MM, 465.1);
});

test('mm, px and U conversions are consistent and validated', () => {
  assert.equal(mmToPx(U_MM, 80), 80);
  assert.equal(uToPx(3, 80), 240);
  assert.ok(Math.abs(pxToMm(mmToPx(123.4, 70), 70) - 123.4) < 1e-9);
  assert.ok(Math.abs(mmToPx(RACK_WIDTH_MM, 96) - 1042.4) < 0.5);
  for (const bad of [0, -1, NaN, Infinity, '5', null, 1e9]) assert.throws(() => mmToPx(10, bad), TypeError);
  assert.throws(() => uToPx(1, 0), TypeError);
  assert.throws(() => pxToMm(1, NaN), TypeError);
});

test('cabinet count follows the width breakpoints', () => {
  assert.deepEqual([320, 899, 900, 1499, 1500, 2560].map(cabinetCountForWidth), [1, 1, 2, 2, 3, 3]);
  assert.equal(cabinetCountForWidth(0), 1);
  assert.equal(cabinetCountForWidth(-5), 1);
  for (const bad of [NaN, '900', null, undefined]) assert.throws(() => cabinetCountForWidth(bad), TypeError);
});

test('deviceUnits: kind height, collapsed header, unknown kind', () => {
  assert.equal(deviceUnits({ kind: 'mixer' }), 3);
  assert.equal(deviceUnits({ kind: 'mixer', collapsed: true }), 1);
  assert.equal(deviceUnits({ kind: 'nope' }), 1);
  assert.equal(deviceUnits(null), 1);
});

test('layout fills the viewport width exactly and the height when content fits', () => {
  for (const w of WIDTHS) {
    for (const h of HEIGHTS) {
      const layout = computeLayout(input(w, h));
      const count = Math.min(cabinetCountForWidth(w), 3);
      assert.equal(layout.cabinets.length, count, `${w}x${h} columns`);
      let x = 0;
      for (const cab of layout.cabinets) {
        assert.equal(cab.x, x, `${w}x${h}: contiguous, no gap`);
        assert.ok(Number.isInteger(cab.w) && cab.w > 0);
        x += cab.w;
        assert.ok(cab.unitPx >= UNIT_PX_MIN && cab.unitPx <= UNIT_PX_MAX, `${w}x${h}: unit ${cab.unitPx}`);
        assert.equal(cab.compact, cab.w < COMPACT_BELOW_PX);
        const real = cab.slots.filter(s => !s.filler);
        let y = 0;
        for (const slot of cab.slots) { assert.equal(slot.y, y, 'slots are contiguous'); assert.ok(slot.h > 0); y += slot.h; }
        if (cab.scroll) {
          assert.equal(cab.unitPx, UNIT_PX_MIN, `${w}x${h}: scrolls only at the minimum unit height`);
          assert.ok(y > h);
          assert.equal(cab.slots.some(s => s.filler), false);
          assert.equal(cab.contentH, y);
        } else {
          assert.equal(y, Math.round(h), `${w}x${h}: content fills the height exactly (no unused pixels)`);
          assert.equal(cab.contentH, Math.round(h));
          if (cab.unitPx < UNIT_PX_MAX - 1e-9) assert.equal(cab.slots.some(s => s.filler), false, 'no filler when the unit scale absorbed the slack');
        }
        assert.equal(real.reduce((n, s) => n + s.u, 0), cab.units);
      }
      assert.equal(x, w, `${w}x${h}: widths sum to the viewport`);
      assert.equal(layout.compact, layout.cabinets.some(c => c.compact));
    }
  }
});

test('every device appears exactly once, in order, across the columns at every size', () => {
  const state = createDefaultRack();
  const expected = state.cabinets.flatMap(c => c.slots);
  for (const w of WIDTHS) {
    const layout = computeLayout(input(w, 900));
    const seen = layout.cabinets.flatMap(c => c.slots.filter(s => !s.filler).map(s => s.deviceId));
    assert.deepEqual(seen, expected, `${w}: order preserved`);
    for (const cab of layout.cabinets) for (const s of cab.slots.filter(x => !x.filler)) {
      const source = state.cabinets.find(c => c.id === s.cabinet);
      assert.equal(source.slots[s.index], s.deviceId, 'each slot maps back to its source cabinet and index');
    }
  }
});

test('phones: one compact scrolling cabinet at the minimum unit height', () => {
  const layout = computeLayout(input(390, 844));
  assert.equal(layout.cabinets.length, 1);
  const [cab] = layout.cabinets;
  assert.deepEqual([cab.x, cab.w, cab.compact, cab.scroll, cab.unitPx, cab.units], [0, 390, true, true, 52, 42]);
  assert.equal(layout.compact, true);
});

test('wide screens use three cabinets without scrolling and per-cabinet unit height fills each', () => {
  const layout = computeLayout(input(1920, 1080));
  assert.deepEqual(layout.cabinets.map(c => c.w), [640, 640, 640]);
  assert.equal(layout.compact, false);
  assert.deepEqual(layout.cabinets.map(c => c.scroll), [false, false, false]);
  assert.deepEqual(layout.cabinets.map(c => c.units), [14, 14, 14]);
  for (const cab of layout.cabinets) {
    assert.ok(Math.abs(cab.unitPx - 1080 / 14) < 1e-9);
    assert.equal(cab.slots.some(s => s.filler), false, 'exactly full, no blank panel');
  }
  const tall = computeLayout(input(1920, 1440));
  for (const cab of tall.cabinets) {
    assert.equal(cab.unitPx, UNIT_PX_MAX, 'unit height is capped at 96 px');
    assert.equal(cab.slots.at(-1).filler, true, 'the remainder becomes a blank panel');
    assert.equal(cab.slots.at(-1).y + cab.slots.at(-1).h, 1440);
  }
});

test('user cabinets are merged or split to match the column count', () => {
  const state = createDefaultRack();
  const one = computeLayout(input(1920, 1080, { devices: state.devices, cabinets: [{ id: 'all', slots: state.cabinets.flatMap(c => c.slots) }] }));
  assert.equal(one.cabinets.length, 3, 'a single cabinet splits across three columns');
  const units = one.cabinets.map(c => c.units);
  assert.equal(units.reduce((a, b) => a + b, 0), 42);
  assert.ok(Math.max(...units) - Math.min(...units) <= 4, `balanced: ${units}`);
  const merged = computeLayout(input(768, 1000));
  assert.equal(merged.cabinets.length, 1);
  assert.deepEqual(merged.cabinets[0].sources, ['sources', 'mix', 'tools']);
  const two = computeLayout(input(1024, 1000));
  assert.equal(two.cabinets.length, 2);
  assert.equal(two.cabinets[0].sources.length + two.cabinets[1].sources.length >= 3, true);
  const few = computeLayout({ viewportW: 2560, viewportH: 900, devices: [{ id: 'p', kind: 'power' }], cabinets: [{ id: 'a', slots: ['p'] }] });
  assert.equal(few.cabinets.length, 1, 'cannot split a single device');
  assert.equal(few.cabinets[0].w, 2560, 'still fills the width');
  const empty = computeLayout({ viewportW: 1920, viewportH: 600, devices: [], cabinets: [{ id: 'a', slots: [] }] });
  assert.equal(empty.cabinets.length, 1);
  assert.deepEqual(empty.cabinets[0].slots.map(s => [s.filler, s.y, s.h]), [[true, 0, 600]]);
  const blanks = computeLayout({ viewportW: 800, viewportH: 600, devices: [{ id: 'p', kind: 'power' }], cabinets: [{ id: 'a', slots: ['p', null, 'ghost'] }] });
  assert.deepEqual(blanks.cabinets[0].slots.filter(s => !s.filler).map(s => [s.deviceId, s.u]), [['p', 1], [null, 1], [null, 1]]);
});

test('collapsed devices shrink to 1U and grow the unit height', () => {
  const state = createDefaultRack();
  const collapsed = state.devices.map(d => ({ ...d, collapsed: d.id === 'mixer' }));
  const a = computeLayout({ viewportW: 1920, viewportH: 1080, devices: state.devices, cabinets: state.cabinets });
  const b = computeLayout({ viewportW: 1920, viewportH: 1080, devices: collapsed, cabinets: state.cabinets });
  assert.equal(b.cabinets[1].units, a.cabinets[1].units - 2);
  assert.ok(b.cabinets[1].unitPx > a.cabinets[1].unitPx);
  const asMap = computeLayout({ viewportW: 1920, viewportH: 1080, devices: new Map(collapsed.map(d => [d.id, d])), cabinets: state.cabinets });
  assert.deepEqual(asMap, b);
});

test('rear mode lays out identically and is echoed', () => {
  const front = computeLayout(input(1440, 900, createDefaultRack(), 'front'));
  const rear = computeLayout(input(1440, 900, createDefaultRack(), 'rear'));
  assert.equal(rear.mode, 'rear');
  assert.deepEqual({ ...rear, mode: 'front' }, front);
});

test('nearestSlot snaps to the closest boundary and maps back to the source cabinet', () => {
  const layout = computeLayout(input(1920, 1080));
  const cab = layout.cabinets[0];
  const real = cab.slots.filter(s => !s.filler);
  assert.deepEqual(nearestSlot(cab, -50), { boundary: 0, y: 0, cabinet: 'sources', index: 0 });
  const second = real[1];
  assert.deepEqual(nearestSlot(cab, second.y + 2), { boundary: 1, y: second.y, cabinet: 'sources', index: 1 });
  assert.deepEqual(nearestSlot(cab, second.y - 2), { boundary: 1, y: second.y, cabinet: 'sources', index: 1 });
  const last = real.at(-1);
  assert.deepEqual(nearestSlot(cab, 99999), { boundary: real.length, y: last.y + last.h, cabinet: 'sources', index: real.length });
  assert.deepEqual(nearestSlot({ id: 'z', slots: [] }, 10), { boundary: 0, y: 0, cabinet: 'z', index: 0 });
  assert.deepEqual(nearestSlot(second.y + 2, cab), nearestSlot(cab, second.y + 2), 'either argument order');
  assert.throws(() => nearestSlot(null, 1), TypeError);
  assert.throws(() => nearestSlot(cab, NaN), TypeError);
  const merged = computeLayout(input(768, 900)).cabinets[0];
  const boundary = merged.slots.find(s => s.cabinet === 'mix' && s.index === 0);
  assert.deepEqual(nearestSlot(merged, boundary.y), { boundary: merged.slots.indexOf(boundary), y: boundary.y, cabinet: 'mix', index: 0 });
});

test('invalid layout input is rejected, never silently accepted', () => {
  const ok = input(1000, 800);
  for (const bad of [null, undefined, 5, {}, { ...ok, viewportW: 0 }, { ...ok, viewportH: -1 }, { ...ok, viewportW: NaN }, { ...ok, viewportH: Infinity }, { ...ok, viewportW: '1000' },
    { ...ok, viewportW: 1e6 }, { ...ok, mode: 'side' }, { ...ok, cabinets: 'x' }, { ...ok, devices: 'x' }, { ...ok, cabinets: [null] }, { ...ok, cabinets: [{ id: 'a', slots: 5 }] },
    { ...ok, cabinets: Array.from({ length: 9 }, (_, i) => ({ id: `c${i}`, slots: [] })) }]) {
    assert.throws(() => computeLayout(bad), TypeError, JSON.stringify(bad)?.slice(0, 60));
  }
});

test('seeded fuzz: random viewports and racks always fill the width and never overflow the clamp', () => {
  const r = xorshift(20240607);
  for (let run = 0; run < 400; run++) {
    let state = createDefaultRack();
    for (let i = 0, n = int(r, 0, 14); i < n; i++) state = addDevice(state, { kind: ['power', 'mixer', 'synth', 'patchbay', 'monitor'][int(r, 0, 4)] }).state;
    const w = int(r, 280, 3000), h = int(r, 400, 2000);
    const layout = computeLayout(input(w, h, state));
    let x = 0;
    for (const cab of layout.cabinets) {
      assert.equal(cab.x, x); x += cab.w;
      assert.ok(cab.unitPx >= UNIT_PX_MIN - 1e-9 && cab.unitPx <= UNIT_PX_MAX + 1e-9);
      const bottom = cab.slots.at(-1).y + cab.slots.at(-1).h;
      if (!cab.scroll) assert.equal(bottom, Math.round(h));
      else assert.ok(bottom >= h - 1);
    }
    assert.equal(x, w);
    const ids = layout.cabinets.flatMap(c => c.slots.filter(s => s.deviceId).map(s => s.deviceId));
    assert.equal(ids.length, state.devices.length);
    assert.equal(new Set(ids).size, ids.length);
  }
});
