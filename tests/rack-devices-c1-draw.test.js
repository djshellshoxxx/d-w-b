// Pure draw helpers of the C1 rack devices: scenes, formatters, piano roll, drum steps, synth sketch, charts.
// No DOM: scenes are plain data and serialise to escaped SVG strings. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  scene, sceneToSvg, rectsPath, polylinePath, segmentsPath, clamp, fin, EM_DASH,
  formatBbt, formatClock, formatPeakDb, formatHz, formatSeconds, lcdRow, formatBpm,
  pitchRange, rollGeometry, rollPlayhead, rollScene, stepScene, DRUM_LANES,
  WAVEFORMS, wavePoints, lowpassDb, envelopePoints, stripLit, STRIP_SEGMENTS, synthScene,
  gridSegments, waveformScene, spectrumScene, curveScene, levelStrip
} from '../src/rack/devices/draw/index.js';

const hasText = (sc, re) => sc.texts.some(t => re.test(t.text));
const finitePath = d => !/NaN|Infinity|undefined/.test(d);

test('number helpers bound hostile input', () => {
  assert.equal(fin(NaN, 3), 3);
  assert.equal(fin('5', 2), 2);
  assert.equal(fin(Infinity, 1), 1);
  assert.equal(clamp(9, 0, 4), 4);
  assert.equal(clamp(-9, 0, 4), 0);
  assert.equal(clamp(NaN, 1, 4), 1);
  assert.equal(EM_DASH, '—');
});

test('path builders emit finite, compact data and drop bad points', () => {
  assert.equal(rectsPath([]), '');
  assert.match(rectsPath([[1, 2, 3, 4]]), /^M/);
  assert.ok(finitePath(rectsPath([[NaN, 2, 3, 4], [1, 2, 3, 4]])));
  assert.ok(finitePath(polylinePath([[0, 0], [1, NaN], [2, 2]])));
  assert.equal(polylinePath([]), '');
  assert.ok(finitePath(segmentsPath([[0, 0, 1, 1], [NaN, 0, 1, 1]])));
  assert.match(polylinePath([[0, 0], [5, 5], [9, 0]], true), /z$/i);
});

test('scene() validates keys, caps layers and texts, strips control characters', () => {
  const layers = Array.from({ length: 40 }, (_, i) => ({ key: `l${i}`, cls: 'bars', d: 'M0 0' }));
  layers.push({ key: 'Bad Key', d: 'M0 0' }, { key: 'l1', d: 'M9 9' }, null);
  const texts = Array.from({ length: 40 }, (_, i) => ({ key: `t${i}`, x: 1, y: 1, text: 'a\u0000b\nc' }));
  const sc = scene(99999, -5, layers, texts, { label: 'x'.repeat(500) });
  assert.ok(sc.layers.length <= 24 && sc.texts.length <= 24);
  assert.equal(new Set(sc.layers.map(l => l.key)).size, sc.layers.length);
  assert.ok(!sc.layers.some(l => l.key === 'Bad Key'));
  assert.ok(sc.w <= 4000 && sc.h >= 1);
  assert.ok(sc.label.length <= 160);
  assert.ok(!sc.texts.some(t => /[\u0000-\u001f]/.test(t.text)));
});

test('sceneToSvg escapes text and attributes', () => {
  const sc = scene(10, 10, [{ key: 'a', cls: 'x"><script>', d: 'M0 0' }], [{ key: 't', x: 1, y: 2, text: '<b>&"x"</b>' }], { label: '"><img onerror=1>' });
  const svg = sceneToSvg(sc);
  assert.ok(!/<script|<b>|<img/.test(svg));
  assert.match(svg, /&lt;b&gt;&amp;&quot;x&quot;&lt;\/b&gt;/);
  assert.match(svg, /^<svg /);
});

test('formatters give honest fallbacks and exact values', () => {
  assert.equal(formatBbt(undefined), '---.-.--');
  assert.equal(formatBbt(NaN), '---.-.--');
  assert.match(formatBbt(0), /^001\.1\.00$/);
  assert.match(formatBbt(5.5, 4), /^002\.2\.\d\d$/);
  assert.equal(formatClock(undefined), '--:--:--.-');
  assert.equal(formatClock(-1), '--:--:--.-');
  assert.equal(formatClock(3723.4), '01:02:03.4');
  assert.equal(formatClock(360000), '--:--:--.-');
  assert.equal(formatPeakDb(undefined), EM_DASH);
  assert.equal(formatPeakDb(0), '-inf');
  assert.equal(formatPeakDb(1), '+0.0');
  assert.equal(formatPeakDb(0.5), '-6.0');
  assert.equal(formatHz(undefined), EM_DASH);
  assert.equal(formatHz(440), '440 Hz');
  assert.equal(formatHz(8000), '8 kHz');
  assert.equal(formatSeconds(undefined), EM_DASH);
  assert.match(formatSeconds(0.2), /200 ms/);
  assert.match(formatSeconds(2), /2(\.0+)? s/);
  assert.equal(formatBpm(undefined), EM_DASH);
  assert.equal(formatBpm(120), '120.0');
  assert.equal(formatBpm(97.5), '97.5');
});

test('lcdRow pads and clips to the column count', () => {
  assert.equal(lcdRow('AB', 5), 'AB   ');
  assert.equal(lcdRow('ABCDEFGH', 5), 'ABCDE');
  assert.equal(lcdRow('AB', 5, 'right'), '   AB');
  assert.equal(lcdRow(undefined, 3).length, 3);
});

test('pitchRange keeps a sane window for empty, narrow and hostile notes', () => {
  assert.deepEqual(pitchRange([]), { lo: 48, hi: 84 });
  assert.deepEqual(pitchRange(undefined), { lo: 48, hi: 84 });
  const r = pitchRange([{ pitch: 60 }, { pitch: 61 }]);
  assert.ok(r.hi - r.lo >= 11 && r.lo <= 60 && r.hi >= 61);
  const hostile = pitchRange([{ pitch: NaN }, { pitch: 9999 }, null]);
  assert.ok(Number.isFinite(hostile.lo) && Number.isFinite(hostile.hi) && hostile.hi > hostile.lo);
});

test('roll geometry and playhead stay inside the scene', () => {
  const g = rollGeometry({ w: 270, h: 142, beats: 8, lo: 48, hi: 84, drumLanes: true });
  for (const k of ['kw', 'gx', 'gw', 'gh', 'rows', 'rowH']) assert.ok(Number.isFinite(g[k]), k);
  assert.ok(g.gx + g.gw <= 270.001 && g.gh <= 142);
  const d = rollPlayhead(g, 142, 4, 8);
  assert.ok(finitePath(d) && d.length > 0);
  assert.ok(finitePath(rollPlayhead(g, 142, NaN, 8)));
});

test('rollScene shows real notes and drum hits, with honest empty and no-data states', () => {
  const notes = [{ beat: 0, pitch: 60, duration: 1, velocity: 0.9 }, { beat: 2, pitch: 64, duration: 2, velocity: 0.4 }, { beat: 4, pitch: 67, duration: 1, velocity: 0.1 }];
  const drums = [{ beat: 0, voice: 'kick', velocity: 1 }, { beat: 1, voice: 'hat', velocity: 0.5 }];
  const sc = rollScene({ notes, drums, beats: 8, playheadBeat: 3, w: 270, h: 142 });
  assert.equal(sc.empty, false);
  assert.ok(sc.layers.some(l => l.key === 'play' && l.d));
  assert.ok(sc.layers.filter(l => /^n\d$/.test(l.key) && l.d).length >= 2);
  assert.ok(sc.layers.every(l => finitePath(l.d)));
  const none = rollScene({ noData: true, w: 270, h: 142 });
  assert.ok(hasText(none, /NO DATA/));
  assert.ok(none.texts.some(t => t.text.includes(EM_DASH)));
  const empty = rollScene({ notes: [], drums: [], beats: 8, w: 270, h: 142 });
  assert.ok(!hasText(empty, /NO DATA/) || empty.empty === true);
  const hostile = rollScene({ notes: [{ beat: NaN, pitch: 1e9, duration: -3, velocity: 'x' }, null], drums: [{ beat: 'a', voice: 'zzz' }], beats: -1, w: NaN, h: NaN });
  assert.ok(hostile.layers.every(l => finitePath(l.d)));
});

test('rollScene without a playhead draws no playhead', () => {
  const sc = rollScene({ notes: [{ beat: 0, pitch: 60, duration: 1, velocity: 1 }], beats: 8, playheadBeat: null, w: 200, h: 100 });
  const play = sc.layers.find(l => l.key === 'play');
  assert.ok(!play || play.d === '');
});

test('stepScene lights exactly the steps that exist and reports no data honestly', () => {
  assert.deepEqual([...DRUM_LANES], ['hat', 'snare', 'kick']);
  const drums = [{ beat: 0, voice: 'kick', velocity: 1 }, { beat: 0.25, voice: 'kick', velocity: 0.5 }, { beat: 1, voice: 'snare', velocity: 0.9 }];
  const sc = stepScene({ drums, beats: 8, playheadBeat: 2, w: 200, h: 40 });
  assert.equal(sc.empty, false);
  const count = key => (sc.layers.find(l => l.key === key)?.d.match(/M/g) ?? []).length;
  assert.equal(count('on') + count('acc'), 3);
  assert.equal(count('off'), 96 - 3);
  assert.equal(count('acc'), 2);
  const none = stepScene({ w: 200, h: 40 });
  assert.equal(none.empty, true);
  assert.ok(hasText(none, /NO DATA/));
  assert.equal(stepScene({ drums: [], w: 200, h: 40 }).empty, false);
});

test('waveform sketch points are bounded and shaped per kind', () => {
  for (const kind of WAVEFORMS) {
    const pts = wavePoints(kind, 2);
    assert.ok(pts.length >= 4, kind);
    for (const [x, y] of pts) assert.ok(x >= 0 && x <= 1.0001 && y >= -1.0001 && y <= 1.0001, `${kind} ${x} ${y}`);
  }
  assert.ok(wavePoints('square', 1).every(([, y]) => Math.abs(y) === 1 || Math.abs(y) === 0));
  assert.ok(wavePoints('sine', 99).length < 400);
  assert.ok(wavePoints('nope', 1).length > 4);
});

test('low-pass and envelope maths', () => {
  assert.ok(Math.abs(lowpassDb(1, 8000)) < 0.001);
  assert.ok(Math.abs(lowpassDb(8000, 8000) + 3.0103) < 0.01);
  assert.ok(lowpassDb(16000, 8000) < lowpassDb(8000, 8000));
  const fast = envelopePoints(0.001, 0.01), slow = envelopePoints(2, 4);
  assert.ok(fast[1][0] < slow[1][0]);
  assert.deepEqual([fast[0], fast.at(-1)], [[0, 0], [1, 0]]);
  assert.ok(envelopePoints(NaN, -1).every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)));
});

test('stripLit maps a real peak onto the strip and nothing without one', () => {
  assert.equal(stripLit(undefined), 0);
  assert.equal(stripLit(0), 0);
  assert.equal(stripLit(NaN), 0);
  assert.equal(stripLit(1), STRIP_SEGMENTS);
  assert.equal(stripLit(10), STRIP_SEGMENTS);
  assert.ok(stripLit(0.1) > 0 && stripLit(0.1) < STRIP_SEGMENTS);
  assert.ok(stripLit(0.5) > stripLit(0.1));
});

test('synthScene reflects the parameters, is bounded and never invents a peak', () => {
  const sc = synthScene({ waveform: 'sawtooth', attack: 0.5, release: 1.5, cutoff: 1000, level: 0.5, peak: 0.25, w: 118, h: 54 });
  assert.ok(hasText(sc, /WAVE SAW/) && hasText(sc, /LPF 1 kHz/) && hasText(sc, /ENV/));
  assert.ok(sc.texts.some(t => /500 ms/.test(t.text)) && sc.texts.some(t => /1\.5 s|1500 ms/.test(t.text)));
  assert.ok(hasText(sc, /PEAK -12\.0 dB/));
  assert.ok(sc.layers.every(l => finitePath(l.d)));
  const noPeak = synthScene({});
  assert.ok(noPeak.texts.some(t => t.text === `PEAK ${EM_DASH}`));
  assert.equal(noPeak.layers.find(l => l.key === 'stripon').d, '');
  const byIndex = synthScene({ waveform: 2 });
  assert.ok(hasText(byIndex, /WAVE SAW/));
  const hostile = synthScene({ waveform: NaN, attack: -5, release: Infinity, cutoff: 1e12, level: 9, w: 1, h: 1 });
  assert.ok(hostile.layers.every(l => finitePath(l.d)));
});

test('chart scenes: honest empty states and bounded drawing', () => {
  const g = gridSegments(100, 40, 4, 2);
  assert.ok(Array.isArray(g) && g.length > 0);
  const wf = waveformScene([[-0.5, 0.5], [-1, 1], [0, 0]], { w: 100, h: 40, playhead: 0.5 });
  assert.equal(wf.empty, false);
  assert.ok(wf.layers.every(l => finitePath(l.d)));
  assert.equal(waveformScene(undefined, { w: 100, h: 40 }).empty, true);
  assert.ok(hasText(waveformScene([], { w: 100, h: 40 }), /NO AUDIO/));
  assert.equal(spectrumScene(undefined, {}).empty, true);
  assert.ok(hasText(spectrumScene(null, {}), /NO SIGNAL/));
  assert.equal(spectrumScene([0.1, 0.5, 1, 2, -1, NaN], {}).empty, false);
  assert.ok(spectrumScene([0.1, 0.5, 1, 2, -1, NaN], {}).layers.every(l => finitePath(l.d)));
  const cv = curveScene(x => 1 - x, { w: 100, h: 40 });
  assert.ok(cv.layers.every(l => finitePath(l.d)));
  assert.ok(curveScene(() => NaN, { w: 100, h: 40 }).layers.every(l => finitePath(l.d)));
});

test('levelStrip lights from the left in proportion to a real level', () => {
  const none = levelStrip(undefined, 10, 100, 4);
  assert.equal(none.on.length, 0);
  assert.equal(none.off.length, 10);
  const half = levelStrip(0.1, 10, 100, 4);
  assert.equal(half.on.length + half.off.length, 10);
  assert.ok(half.on.length > 0 && half.on.length < 10);
  assert.equal(levelStrip(2, 10, 100, 4).on.length, 10);
});
