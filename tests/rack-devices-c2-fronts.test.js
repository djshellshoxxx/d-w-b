// Tests for the WS-C2 device fronts' pure logic: EQ filter maths (RBJ biquads against closed-form values),
// compressor curve, delay taps and tap tempo, waveform / timeline scenes and readouts, export readout, patchbay
// points, the shared helpers, every front's panel spec against the device descriptor, and the plugin host view
// model. The DOM side (drag, keys, axe, screenshots) is covered by scripts/rack-devices-c2-qa.py in a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultRack } from '../src/rack/core/rack-state.js';
import { getKind } from '../src/rack/core/device-kinds.js';
import { normalizeSpec } from '../src/rack/ui/model.js';
import { EQ_BANDS } from '../src/core/effects-nodes.js';
import * as c from '../src/rack/devices/c2-common.js';
import * as eq from '../src/rack/devices/contour-eq.js';
import * as comp from '../src/rack/devices/press-compressor.js';
import * as delay from '../src/rack/devices/drift-delay.js';
import * as editor from '../src/rack/devices/audio-editor.js';
import * as arranger from '../src/rack/devices/arranger.js';
import * as exp from '../src/rack/devices/export.js';
import * as patch from '../src/rack/devices/patchbay.js';
import * as host from '../src/rack/devices/plugin-host-front.js';
import * as wclap from '../src/rack/devices/plugin-wclap.js';
import * as wam from '../src/rack/devices/plugin-wam.js';
import { sampleLive, hostStatus, SAMPLE_CLIPS } from './rack-devices-c2-fakes.js';

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} expected ${b} +-${eps}, got ${a}`);
const rack = createDefaultRack();
const dev = id => rack.devices.find(d => d.id === id);

// ------------------------------------------------------------------ EQ maths

test('EQ: the band table matches the audio engine (so the drawn curve is the heard curve)', () => {
  assert.deepEqual(EQ_BANDS.map(([type, frequency, id]) => [type, frequency, id]), [['lowshelf', 200, 'low'], ['peaking', 1000, 'mid'], ['highshelf', 3000, 'high']]);
});

test('EQ: RBJ peaking filter hits its gain at the centre and is flat far away', () => {
  for (const g of [-12, -6, -0.5, 0.5, 6, 12]) {
    const k = eq.biquadCoefficients('peaking', 1000, g, 48000, 1);
    near(eq.biquadMagnitudeDb(k, 1000, 48000), g, 1e-6, `peak ${g}`);
    near(eq.biquadMagnitudeDb(k, 20, 48000), 0, 0.2, 'flat at 20 Hz');
    near(eq.biquadMagnitudeDb(k, 20000, 48000), 0, 0.5, 'flat at 20 kHz');
  }
});

test('EQ: shelves reach their gain at the extreme and half of it at the corner', () => {
  for (const g of [-12, -4, 4, 12]) {
    const lo = eq.biquadCoefficients('lowshelf', 200, g, 48000);
    near(eq.biquadMagnitudeDb(lo, 1, 48000), g, 0.01, 'low shelf DC');
    near(eq.biquadMagnitudeDb(lo, 200, 48000), g / 2, 0.05, 'low shelf corner');
    near(eq.biquadMagnitudeDb(lo, 20000, 48000), 0, 0.3, 'low shelf top');
    const hi = eq.biquadCoefficients('highshelf', 3000, g, 48000);
    near(eq.biquadMagnitudeDb(hi, 22000, 48000), g, 0.4, 'high shelf nyquist');
    near(eq.biquadMagnitudeDb(hi, 3000, 48000), g / 2, 0.05, 'high shelf corner');
    near(eq.biquadMagnitudeDb(hi, 20, 48000), 0, 0.01, 'high shelf bottom');
  }
});

test('EQ: zero gain is exactly flat and the response is the sum of the three band responses in dB', () => {
  const freqs = c.logSpace(20, 20000, 64);
  assert.ok(eq.eqResponseDb({ low: 0, mid: 0, high: 0 }, freqs).every(v => Math.abs(v) < 1e-9));
  const params = { low: 5, mid: -7.5, high: 3 };
  const sum = eq.eqResponseDb(params, freqs);
  freqs.forEach((f, i) => near(sum[i], eq.bandResponseDb(0, 5, f) + eq.bandResponseDb(1, -7.5, f) + eq.bandResponseDb(2, 3, f), 1e-9, `f=${f}`));
});

test('EQ: sample-rate dependence is small in the audible band (maths use the context rate)', () => {
  const a = eq.eqResponseDb({ low: 6, mid: -6, high: 6 }, [100, 1000, 8000], 44100);
  const b = eq.eqResponseDb({ low: 6, mid: -6, high: 6 }, [100, 1000, 8000], 48000);
  a.forEach((v, i) => near(v, b[i], 0.35));
});

test('EQ: default parameters give a believable, finite curve scene with real axis labels', () => {
  const scene = eq.eqScene({ low: 0, mid: 0, high: 0 });
  assert.ok(scene.layers.length >= 3);
  const bad = JSON.stringify(scene);
  assert.ok(!/NaN|undefined|Infinity/.test(bad));
  assert.ok(eq.EQ_AXIS_LABELS.length >= 4);
  assert.match(eq.describeEq({ low: 3, mid: -2, high: 1 }), /low shelf \+3\.0 dB at 200 hertz, mid peak -2\.0 dB at 1 kilohertz, high shelf \+1\.0 dB at 3 kilohertz/);
  assert.ok(!/NaN|undefined/.test(JSON.stringify(eq.eqScene({ low: 99, mid: -99, high: NaN }))), 'hostile values stay finite');
});

// ------------------------------------------------------------------ compressor

test('compressor: static curve is the hard-knee law of the audio engine', () => {
  const p = { threshold: -24, ratio: 4 };
  assert.equal(comp.transferDb(p, -40), -40);
  assert.equal(comp.transferDb(p, -24), -24);
  assert.equal(comp.transferDb(p, -12), -21);
  assert.equal(comp.transferDb(p, 0), -18);
  assert.equal(comp.staticReductionDb(p, 0), 18);
  assert.equal(comp.staticReductionDb(p, -30), 0);
  assert.equal(comp.transferDb({ threshold: -24, ratio: 1 }, 0), 0, 'ratio 1:1 is a straight line');
});

test('compressor: automatic make-up gain follows the Web Audio rule (0.6 x the reduction at full scale)', () => {
  near(comp.makeupDb({ threshold: -24, ratio: 4 }), 10.8, 1e-9);
  near(comp.makeupDb({ threshold: -30, ratio: 8 }), 15.75, 1e-9);
  near(comp.makeupDb({ threshold: -12, ratio: 2 }), 3.6, 1e-9);
  assert.equal(comp.makeupDb({ threshold: 0, ratio: 12 }), 0);
  assert.equal(comp.makeupDb({ threshold: -24, ratio: 1 }), 0);
  near(comp.outputDb({ threshold: -24, ratio: 4 }, -12), -21 + 10.8, 1e-9);
  assert.ok(comp.outputDb({ threshold: -48, ratio: 12 }, 0) < 0, 'full-scale input never plots above full scale');
  assert.match(comp.describeCompressor({ threshold: -24, ratio: 4, attack: 10, release: 100 }), /make-up gain \+10\.8 dB/);
});

test('compressor: peak to dB and the reduction readout never invent numbers', () => {
  near(comp.peakToDb(0.5), -6.0206, 1e-3);
  assert.equal(comp.peakToDb(null), null);
  assert.equal(comp.peakToDb(undefined), null);
  assert.equal(comp.peakToDb(0), comp.CURVE_LO);
  assert.equal(comp.formatReduction(null), c.EM_DASH);
  assert.equal(comp.formatReduction(undefined), c.EM_DASH);
  assert.equal(comp.formatReduction(6.46), '-6.5');
  assert.equal(comp.formatReduction(0), '0.0');
  assert.equal(c.reductionSegments(null, 10, 20), 0);
  assert.equal(c.reductionSegments(0, 10, 20), 0);
  assert.equal(c.reductionSegments(0.01, 10, 20), 0);
  assert.equal(c.reductionSegments(1, 10, 20), 1);
  assert.equal(c.reductionSegments(10, 10, 20), 5);
  assert.equal(c.reductionSegments(20, 10, 20), 10);
  assert.equal(c.reductionSegments(99, 10, 20), 10);
  assert.equal(c.reductionSegments(-10, 10, 20), 5, 'sign is ignored');
});

test('compressor: scene draws the input marker only from a real reading', () => {
  const none = JSON.stringify(comp.compressorScene({ threshold: -24, ratio: 4 }, {}));
  const some = JSON.stringify(comp.compressorScene({ threshold: -24, ratio: 4 }, { inputDb: -12 }));
  assert.notEqual(none, some);
  assert.ok(!/NaN|undefined/.test(some));
  assert.match(comp.describeCompressor({ threshold: -24, ratio: 4, attack: 10, release: 100 }), /threshold -24 dB, ratio 4 to 1, attack 10 milliseconds, release 100 milliseconds, hard knee, automatic make-up gain \+10\.8 dB/);
});

// ------------------------------------------------------------------ delay

test('delay: taps follow the audio graph (dry 1-mix, echo n = mix * feedback^(n-1))', () => {
  const taps = delay.delayTaps({ time: 400, feedback: 0.5, mix: 0.5 });
  assert.deepEqual(taps[0], { t: 0, level: 0.5, dry: true, n: 0 });
  assert.deepEqual(taps.slice(1, 4).map(t => [t.t, t.level, t.n]), [[400, 0.5, 1], [800, 0.25, 2], [1200, 0.125, 3]]);
  assert.ok(taps.every(t => t.t <= delay.WINDOW_MS));
  assert.deepEqual(delay.delayTaps({ time: 400, feedback: 0, mix: 0.5 }).filter(t => !t.dry).length, 1, 'no feedback: one echo');
  assert.equal(delay.delayTaps({ time: 400, feedback: 0.9, mix: 1 }, { max: 4 }).length, 5, 'the dry tap plus at most `max` echoes');
  assert.deepEqual(delay.delayTaps({ time: NaN, feedback: 'x', mix: 5 }).every(t => Number.isFinite(t.t) && Number.isFinite(t.level)), true);
});

test('delay: tap tempo needs two taps close together and stays inside the descriptor range', () => {
  assert.deepEqual(delay.registerTap([], 1000), { taps: [1000], intervalMs: null });
  assert.deepEqual(delay.registerTap([1000], 1500), { taps: [1000, 1500], intervalMs: 500 });
  assert.deepEqual(delay.registerTap([1000, 1500], 2100), { taps: [1000, 1500, 2100], intervalMs: 550 });
  assert.deepEqual(delay.registerTap([1000], 5000), { taps: [5000], intervalMs: null }, 'a long pause restarts');
  assert.equal(delay.registerTap([1, 2, 3, 4, 5, 6], 7, { keep: 4 }).taps.length <= 4, true);
  const def = getKind('drift-delay').params.time;
  assert.equal(delay.tapToTime(437, def), 440);
  assert.equal(delay.tapToTime(5000, def), def.max);
  assert.equal(delay.tapToTime(10, def), def.min);
  assert.equal(delay.tapToTime(null, def), null);
  assert.equal(delay.formatTime(420.4), '420');
  assert.equal(delay.formatTime(null), '----');
  assert.equal(delay.formatTime(NaN), '----');
  assert.equal(delay.formatTime(123456), '9999');
});

// ------------------------------------------------------------------ editor / arranger

test('audio editor: mm:ss and the readout say "no clip" instead of inventing one', () => {
  assert.equal(editor.mmss(75.4), '1:15.4');
  assert.equal(editor.mmss(null), c.EM_DASH);
  assert.equal(editor.mmss(-1), c.EM_DASH);
  assert.equal(editor.mmss(Infinity), c.EM_DASH);
  const none = editor.editorReadout(null);
  assert.equal(none.empty, true);
  assert.match(none.lcd, /NO CLIP/);
  assert.match(editor.describeEditor(null), /no clip loaded/);
  const t = { name: 'take_03', sampleRate: 48000, channels: 2, durationSec: 12.4, status: 'ready', waveform: [[-0.5, 0.5], [-0.2, 0.3]] };
  const r = editor.editorReadout(t);
  assert.equal(r.empty, false);
  assert.match(r.title, /TAKE_03/i);
  assert.match(r.detail, /48/);
  assert.match(editor.describeEditor(t), /take_03/);
});

test('audio editor: the waveform scene reflects the peaks and the playhead, and survives bad input', () => {
  const peaks = Array.from({ length: 64 }, (_, i) => [-Math.abs(Math.sin(i / 5)), Math.abs(Math.sin(i / 5))]);
  const a = JSON.stringify(editor.editorScene(peaks, { playhead: 0.25 }));
  const b = JSON.stringify(editor.editorScene(peaks, { playhead: 0.75 }));
  assert.notEqual(a, b);
  assert.ok(!/NaN|undefined|Infinity/.test(a));
  assert.ok(!/NaN|undefined|Infinity/.test(JSON.stringify(editor.editorScene([[NaN, 5], [-9, null], 'x', null], { playhead: 9 }))));
  assert.ok(!/NaN|undefined/.test(JSON.stringify(editor.editorScene(null))));
  assert.notEqual(JSON.stringify(editor.editorScene(null)), a, 'empty is drawn differently from a clip');
});

test('arranger: stats, scene and readout come from the clips only', () => {
  const none = arranger.arrangementStats(null);
  assert.equal(none.empty, true);
  assert.equal(none.clips, 0);
  const t = { clips: SAMPLE_CLIPS.map(x => ({ ...x })), tracks: 4, durationSec: 64, playheadSec: 22, status: 'ready' };
  const s = arranger.arrangementStats(t);
  assert.equal(s.clips, 9);
  assert.equal(s.lanes, 4);
  assert.deepEqual(s.usedTracks.slice(0, 4), [true, true, true, true]);
  assert.equal(arranger.arrangementStats({ clips: [{ track: 2, start: 0, length: 4 }], tracks: 4, durationSec: 8 }).usedTracks.filter(Boolean).length, 1);
  const r = arranger.arrangerReadout(t);
  assert.equal(r.empty, false);
  assert.equal(arranger.arrangerReadout(null).empty, true);
  assert.match(arranger.describeArranger(null), /empty|no/i);
  assert.match(arranger.describeArranger(t), /9 clips/);
  const sceneJson = JSON.stringify(arranger.arrangerScene(t));
  assert.ok(!/NaN|undefined|Infinity/.test(sceneJson));
  assert.notEqual(sceneJson, JSON.stringify(arranger.arrangerScene(null)));
  assert.ok(!/NaN|undefined|Infinity/.test(JSON.stringify(arranger.arrangerScene({ clips: [{ track: -3, start: NaN, length: -4 }, { track: 99, start: 1e12, length: 1e12 }], tracks: 4, durationSec: 0 }))));
});

// ------------------------------------------------------------------ export / patchbay

test('export: readout lines are 24 columns, progress is real, buttons follow the state', () => {
  const idle = exp.exportReadout({ state: 'idle', format: 'WAV 24 BIT', filename: 'mix.wav' });
  assert.equal(idle.canRender, true);
  assert.equal(idle.canCancel, false);
  const running = exp.exportReadout({ state: 'rendering', progress: 0.42, format: 'WAV 24 BIT', filename: 'mix.wav', bytes: 1234 });
  assert.equal(running.percent, 42);
  assert.equal(running.canRender, false);
  assert.equal(running.canCancel, true);
  for (const r of [idle, running, exp.exportReadout(null), exp.exportReadout({ state: 'error' }), exp.exportReadout({ state: 'done', progress: 1 })]) {
    assert.equal(r.lines.length, 4);
    assert.ok(r.lines.every(l => l.length === 24), JSON.stringify(r.lines));
  }
  const unknown = exp.exportReadout(null);
  assert.equal(unknown.percent, null);
  assert.equal(unknown.state, null);
  assert.match(unknown.lines[0], /NO EXPORT DATA/);
  assert.match(exp.describeExport(running), /42/);
});

test('export: progress bar and byte sizes', () => {
  assert.equal(exp.progressBar(0, 10), '..........   0%');
  assert.equal(exp.progressBar(0.5, 10), '█████.....  50%');
  assert.equal(exp.progressBar(1, 10), '██████████ 100%');
  assert.equal(exp.progressBar(0.42, 10), '████......  42%');
  assert.equal(exp.progressBar(null), '----------------- ---%', 'no reading: dashes, never a bar');
  assert.equal(exp.progressBar(7, 10), '██████████ 100%', 'clamped');
  assert.equal(exp.formatBytes(0), '0 B');
  assert.equal(exp.formatBytes(1536), '1.5 KB');
  assert.equal(exp.formatBytes(18_400_000), '17.5 MB');
  assert.equal(exp.formatBytes(null), c.EM_DASH);
  assert.equal(exp.formatBytes(-4), c.EM_DASH);
});

test('patchbay: points come from the cables that really touch the unit', () => {
  const unknown = patch.patchPoints(null, 'patch');
  assert.equal(unknown.known, false);
  assert.equal(unknown.points.length, 24);
  assert.ok(unknown.points.every(p => p.state === 'normalled'));
  const state = {
    cables: [
      { from: { device: 'a', port: 'out' }, to: { device: 'patch', port: 'in-01' } },
      { from: { device: 'patch', port: 'out-01' }, to: { device: 'b', port: 'in' } },
      { from: { device: 'patch', port: 'out-02' }, to: { device: 'b', port: 'sidechain' } },
      { from: { device: 'a', port: 'out' }, to: { device: 'b', port: 'in' } },
      { from: { device: 'a', port: 'out' }, to: { device: 'patch', port: 'in-24' } }
    ]
  };
  const r = patch.patchPoints(state, 'patch');
  assert.equal(r.known, true);
  assert.equal(r.patched, 4);
  assert.equal(r.points[0].state, 'through');
  assert.equal(r.points[1].state, 'out');
  assert.equal(r.points[23].state, 'in');
  assert.equal(r.points[2].state, 'normalled');
  assert.equal(patch.patchPoints({ cables: [] }, 'patch').known, true);
  assert.equal(patch.patchPoints({ cables: [{ from: { device: 'a', port: 'x' }, to: { device: 'patch', port: 'in-99' } }, null, 5] }, 'patch').patched, 0);
  assert.match(patch.describePoint(r.points[0], true, false), /point 1/i);
  assert.match(patch.describePoint(r.points[0], false, false), /unknown|no cable data|—/i);
  assert.match(patch.describePoint(r.points[0], true, true), /bypass/i);
  assert.equal(patch.POINTS, 24);
});

// ------------------------------------------------------------------ shared helpers

test('shared helpers: honest text, lamp rule, mark geometry, extents', () => {
  assert.equal(c.signed(3.25), '+3.3');
  assert.equal(c.signed(-3, 1, ' dB'), '-3.0 dB');
  assert.equal(c.signed(0), '0.0');
  assert.equal(c.signed(-0.01), '0.0', 'no negative zero');
  assert.equal(c.signed(null), c.EM_DASH);
  assert.equal(c.plain(12.4, 0, ' ms'), '12 ms');
  assert.equal(c.plain(undefined), c.EM_DASH);
  assert.deepEqual(c.lampState({ bypassed: false }, true), { state: 'on', lit: true, text: 'Linked' });
  assert.deepEqual(c.lampState({ bypassed: false }, false), { state: 'off', lit: false, text: 'No link' });
  assert.deepEqual(c.lampState({ bypassed: true }, true), { state: 'bypassed', lit: false, text: 'Bypassed' });
  assert.deepEqual(c.lampState({}, undefined), { state: 'unknown', lit: false, text: c.EM_DASH });
  const link = { cables: [{ from: { device: 'bridge', port: 'link1' }, to: { device: 'eq', port: 'link' } }] };
  assert.equal(c.hasLinkCable(link, 'eq'), true);
  assert.equal(c.hasLinkCable(link, 'comp'), false);
  assert.equal(c.hasLinkCable(null, 'eq'), false);
  assert.deepEqual(c.markPosition(0.5), { left: 50, top: -6, angle: 0 });
  assert.equal(c.markPosition(0).angle, -135);
  assert.equal(c.markPosition(1).angle, 135);
  assert.equal(c.markPosition(9).angle, 135, 'clamped');
  assert.deepEqual(c.extent([3, 1, NaN, 5, Infinity]), { lo: 1, hi: 5 });
  assert.equal(c.extent([]), null);
  const ls = c.logSpace(20, 20000, 4);
  near(ls[1], 200, 1e-6);
  near(ls[3], 20000, 1e-6);
  assert.equal(c.logSpace(1, 10, 1).length, 2, 'at least two points');
  assert.deepEqual(c.liveOf({ meters: { a: { peak: 0.5 } } }, 'meters', 'a'), { peak: 0.5 });
  assert.deepEqual(c.liveOf(null, 'meters', 'a'), {});
  assert.deepEqual(c.liveOf({ meters: {} }, 'meters', '__proto__'), {});
  assert.deepEqual(c.liveOf({ meters: { a: 5 } }, 'meters', 'a'), {});
});

test('printed marks sit where the knob pointer will be (same value-to-position law)', () => {
  const marks = c.marksFor('contour-eq', 'low', [[-12, '-12'], [0, '0'], [12, '+12']]);
  assert.deepEqual(marks.map(m => m.text), ['-12', '0', '+12']);
  near(marks[0].at, 0, 1e-9);
  near(marks[1].at, 0.5, 1e-9);
  near(marks[2].at, 1, 1e-9);
  assert.deepEqual(c.marksFor('contour-eq', 'nope', [[0, '0']]), []);
  const th = c.marksFor('press-compressor', 'threshold', [[-48, '-48'], [0, '0']]);
  near(th[0].at, 0, 1e-9);
  near(th[1].at, 1, 1e-9);
});

// ------------------------------------------------------------------ specs against descriptors

const FRONTS = [
  ['contour-eq', eq, d => eq.eqSpec(d), 'eq'], ['press-compressor', comp, d => comp.compressorSpec(d), 'comp'], ['drift-delay', delay, d => delay.delaySpec(d), 'delay'],
  ['audio-editor', editor, d => editor.editorSpec(d), 'editor'], ['arranger', arranger, d => arranger.arrangerSpec(d), 'arranger'], ['export', exp, d => exp.exportSpec(d), 'export'],
  ['patchbay', patch, d => patch.patchbaySpec(d), null],
  ['plugin-wclap', wclap, d => host.hostSpec(d, wclap.CONFIG), 'wclap'], ['plugin-wam', wam, d => host.hostSpec(d, wam.CONFIG), 'wam']
];

test('every front module exports KIND, ACTIONS and front(), and KIND is a real descriptor', () => {
  for (const [kind, mod] of FRONTS) {
    assert.equal(mod.KIND, kind);
    assert.ok(getKind(kind), `${kind} descriptor`);
    assert.equal(typeof mod.front, 'function');
    assert.ok(Array.isArray(mod.ACTIONS) && Object.isFrozen(mod.ACTIONS), `${kind} ACTIONS frozen`);
    assert.ok(mod.ACTIONS.every(a => typeof a === 'string' && /^[a-z-]+$/.test(a)));
  }
  assert.deepEqual([...eq.ACTIONS], ['open']);
  assert.deepEqual([...exp.ACTIONS], ['open', 'render', 'cancel']);
  assert.deepEqual([...patch.ACTIONS], []);
  assert.ok(wclap.ACTIONS.includes('plugin-open') && wam.ACTIONS.includes('plugin-load-file'));
});

test('every front spec normalises, uses real parameters and ports, and matches the unit size', () => {
  const finishes = new Set(Object.keys(c.FINISHES));
  for (const [kind, , specOf, id] of FRONTS) {
    const d = id ? dev(id) : { id: 'patch', name: 'Patchbay', kind: 'patchbay', params: {} };
    const desc = getKind(kind);
    const spec = specOf(d);
    const model = normalizeSpec(spec);
    assert.equal(model.units, desc.units, `${kind} height`);
    assert.equal(model.model, desc.model, `${kind} model name`);
    const ports = new Set(desc.ports.map(p => p.id));
    for (const section of model.sections) {
      for (const item of section.items) {
        if (item.type === 'jack') { assert.ok(ports.has(item.param), `${kind} jack ${item.param} is a port`); continue; }
        if (!item.param) continue;
        if (item.param === 'power') continue;
        const def = desc.params[item.param];
        assert.ok(def, `${kind} param ${item.param}`);
        if (item.type === 'knob') {
          assert.equal(item.def.min, def.min);
          assert.equal(item.def.max, def.max);
        }
      }
    }
    assert.ok(model.sections.some(s => s.items.some(i => i.type === 'screen' || i.type === 'lcd' || i.type === 'spacer')), `${kind} has a display area`);
    assert.ok(finishes.size > 5);
  }
});

test('controls of the unit are real: every descriptor parameter that has a front knob exists', () => {
  const eqKnobs = ['low', 'mid', 'high'];
  for (const p of eqKnobs) assert.ok(getKind('contour-eq').params[p]);
  for (const p of ['threshold', 'ratio', 'attack', 'release']) assert.ok(getKind('press-compressor').params[p]);
  for (const p of ['time', 'feedback', 'width', 'mix']) assert.ok(getKind('drift-delay').params[p]);
  assert.ok(getKind('plugin-wclap').params.gain && getKind('plugin-wam').params.gain);
});

test('importing the fronts in node touches no DOM (modules are safe to load anywhere)', () => {
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(typeof eq.front, 'function');
});

// ------------------------------------------------------------------ plugin host view model

test('host view model: every state of the PLUGIN_CRT_SPEC table has its screen, lamps and buttons', () => {
  const vm = (status, device = {}) => host.viewModel(status, device, { format: 'WebCLAP' });
  const empty = vm(null);
  assert.equal(empty.mode, 'empty');
  assert.equal(empty.title, 'No plugin loaded');
  assert.equal(empty.lamps.plugin.lit, false);
  assert.equal(empty.can.open, false);
  assert.equal(empty.can.unload, false);
  assert.equal(empty.can.load, true);
  assert.match(empty.lcd[0], /^NO PLUGIN {3}$/);

  const loading = vm({ state: 'loading', name: 'Reverb', format: 'WebCLAP' });
  assert.equal(loading.mode, 'loading');
  assert.match(loading.title, /Loading Reverb/);
  assert.equal(loading.lamps.plugin.color, 'amber');
  assert.equal(loading.can.open, false);
  assert.equal(vm({ state: 'loading', busy: true }).can.load, false);

  const ready = vm(hostStatus('plugin-wclap', 'ready'));
  assert.equal(ready.mode, 'running');
  assert.equal(ready.lamps.plugin.text, 'Plugin running');
  assert.equal(ready.lamps.plugin.lit, true);
  assert.equal(ready.lamps.engine.text, 'Audio running');
  assert.equal(ready.can.open, true);
  assert.equal(ready.can.close, false);
  assert.equal(ready.can.save, true);
  assert.equal(ready.editorVisible, false);
  assert.match(ready.body, /editor is closed/i);
  assert.match(ready.lcd[1], /INIT/);

  const open = vm(hostStatus('plugin-wclap', 'editor'));
  assert.equal(open.mode, 'editor');
  assert.equal(open.editorVisible, true);
  assert.equal(open.can.close, true);
  assert.equal(open.can.open, false);
  assert.equal(open.can.save, false, 'state is not stored while the editor is open');

  const params = vm(hostStatus('plugin-wclap', 'params'));
  assert.equal(params.editorVisible, true);

  const suspended = vm(hostStatus('plugin-wclap', 'suspended'));
  assert.equal(suspended.banner, 'Audio suspended');
  assert.equal(suspended.bannerAction, 'resume');
  assert.equal(suspended.lamps.engine.color, 'amber');

  const failed = vm(hostStatus('plugin-wclap', 'failed'));
  assert.equal(failed.mode, 'failed');
  assert.match(failed.body, /could not be downloaded/);
  assert.match(failed.body, /saved state is kept/i);
  assert.equal(failed.can.retry, true);
  assert.equal(failed.lamps.plugin.color, 'red');
  assert.equal(failed.can.open, false);
  assert.equal(failed.can.unload, true);

  const unsupported = vm(hostStatus('plugin-wclap', 'unsupported'));
  assert.equal(unsupported.mode, 'unsupported');
  assert.match(unsupported.body, /cross-origin isolation/);
  assert.equal(unsupported.lamps.plugin.color, 'amber');
  assert.equal(vm({ state: 'unsupported', retryable: false }).can.retry, false);

  const bypassed = vm(hostStatus('plugin-wclap', 'ready'), { bypassed: true });
  assert.equal(bypassed.lamps.bypass.lit, true);
  assert.equal(bypassed.lamps.bypass.text, 'Bypassed');
  assert.match(bypassed.banner, /Bypassed/);
  assert.equal(vm(hostStatus('plugin-wclap', 'ready')).lamps.bypass.lit, false);
  assert.equal(vm({ state: 'empty' }, { bypassed: true }).banner, '', 'bypass notice only when a plugin runs');

  const waiting = vm({ state: 'empty', reason: 'There is no audio engine yet.' });
  assert.equal(waiting.title, 'Plugin not started', 'a stored plugin is not "no plugin"');
  assert.equal(waiting.body, 'There is no audio engine yet.');
  assert.equal(waiting.lamps.plugin.text, 'Not started');
  assert.equal(waiting.lamps.plugin.lit, false);
  assert.equal(waiting.can.unload, true);
  assert.equal(waiting.can.open, false);
  assert.match(waiting.lcd[0], /^PLUGIN {6}$/);

  const noted = { ...hostStatus('plugin-wclap', 'ready'), notice: 'The plugin state is too large.' };
  assert.equal(vm(noted).banner, 'The plugin state is too large.');
  assert.equal(vm(noted).bannerAction, '');
  assert.match(vm(noted, { bypassed: true }).banner, /Bypassed/, 'one banner at a time');
  assert.equal(vm({ ...noted, editor: 'open' }).banner, '', 'never over an open editor');
});

test('host view model: no fake numbers, em dash for an unknown audio engine, LCD rows are exactly 12 printable characters', () => {
  const vm = host.viewModel({ state: 'ready', name: 'Ünïcode ☃ Name that is long long long', audio: 'unknown', params: [] }, {}, {});
  assert.equal(vm.lamps.engine.text, `Audio ${c.EM_DASH}`);
  assert.equal(vm.lamps.engine.lit, false);
  for (const row of vm.lcd) assert.match(row, /^[\x20-\x7e]{12}$/);
  const withState = host.viewModel({ state: 'ready', stateBytes: 2048 }, {}, {});
  assert.match(withState.lcd[1], /STATE 2\.0 KB/);
  assert.match(host.viewModel({ state: 'ready', stateBytes: 12 }, {}, {}).lcd[1], /STATE 12 B/);
  assert.match(host.viewModel({ state: 'ready' }, {}, {}).lcd[1], /^-{4} {8}$/);
});

test('host: telemetry-only status maps the documented states honestly', () => {
  assert.equal(host.statusFromTelemetry('WAM 2', null), null);
  assert.equal(host.statusFromTelemetry('WAM 2', {}), null);
  assert.equal(host.statusFromTelemetry('WAM 2', { state: 'ready', presetName: 'Init' }).state, 'ready');
  assert.equal(host.statusFromTelemetry('WAM 2', { state: 'loading' }).state, 'loading');
  const sus = host.statusFromTelemetry('WAM 2', { state: 'suspended' });
  assert.equal(sus.state, 'ready');
  assert.equal(sus.audio, 'suspended');
  const missing = host.statusFromTelemetry('WAM 2', { state: 'missing' });
  assert.equal(missing.state, 'failed');
  assert.equal(missing.code, 'not-found');
  assert.equal(missing.retryable, true);
  assert.equal(host.statusFromTelemetry('WAM 2', { state: 'failed' }).state, 'failed');
  assert.equal(host.statusFromTelemetry('WAM 2', { state: 'bogus' }).state, 'empty');
});

test('host encoders: at most four, ranges from the plugin, stable signature', () => {
  const params = [
    { id: 'a', name: 'Drive', value: 0.5, min: 0, max: 1, def: 0.2, unit: '' }, { id: 'b', name: 'A very long parameter name', value: null, min: -10, max: 10, def: 0, unit: ' dB' },
    { id: 'c', name: 'C', value: 99, min: 0, max: 1, def: 0.5, unit: '' }, { id: 'd', name: 'D', value: 0, min: 5, max: 5, def: 5, unit: '' }, { id: 'e', name: 'E', value: 0, min: 0, max: 1, def: 0, unit: '' },
    { id: 'f', name: 'F', value: 0, min: 0, max: 1, def: 0, unit: '' }
  ];
  const defs = host.encoderDefs(params);
  assert.ok(defs.length <= 4);
  assert.deepEqual(defs.map(d => d.id), ['a', 'b', 'c'], 'a degenerate range (min = max) is dropped, extras cut');
  assert.equal(defs[0].initial, 0.2);
  assert.equal(defs[1].value, 0, 'missing value falls back to the plugin default, not a made-up number');
  assert.equal(defs[2].value, 1, 'clamped to the range');
  assert.ok(defs[1].label.length <= 6);
  assert.equal(defs[1].name, 'A very long parameter name');
  assert.deepEqual(host.encoderDefs(undefined), []);
  assert.deepEqual(host.encoderDefs([null, { id: 5 }]), []);
  const sig = host.encoderSignature(defs);
  assert.equal(sig, host.encoderSignature(host.encoderDefs(params.map(p => ({ ...p, value: 0.77 })))), 'values do not change the signature');
  assert.notEqual(sig, host.encoderSignature(host.encoderDefs(params.slice(1))));
});

test('host URL box accepts only http(s) URLs of sane length', () => {
  assert.equal(host.cleanUrl('https://example.test/p/index.js'), 'https://example.test/p/index.js');
  assert.equal(host.cleanUrl('  http://localhost:8080/x  '), 'http://localhost:8080/x');
  for (const bad of ['', '   ', 'javascript:alert(1)', 'data:text/javascript,1', 'file:///etc/passwd', 'ftp://x/y', 'not a url', null, undefined, 'https://' + 'a'.repeat(3000)]) assert.equal(host.cleanUrl(bad), null, String(bad).slice(0, 20));
});

test('sample live data used by the gallery is plausible and only for the C2 kinds', () => {
  const live = sampleLive(rack, { host: null });
  assert.ok(live.telemetry.eq.peak > 0 && live.telemetry.eq.peak < 1);
  assert.equal(live.telemetry.arranger.clips.length, SAMPLE_CLIPS.length);
  assert.equal(Object.keys(live.status).length, 0, 'no host status unless a story is chosen');
  assert.equal(sampleLive(rack, { host: 'failed' }).status.wam.state, 'failed');
});
