// Rack UI kit pure helpers (LCD dots, seven-segment layout, ladder scaling) and the close-up URL /
// postMessage gatekeepers. No DOM needed: kit.js and closeup.js only touch `document` inside functions. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lcdDots, segmentCells, ladderLit, setControlDisabled } from '../src/rack/ui/kit.js';
import { buildEmbedUrl, buildPopoutUrl, parseEmbedMessage, EMBED_MESSAGES } from '../src/rack/ui/closeup.js';

const ORIGIN = 'https://daewaeb.example';

test('lcdDots: one dot path, bounded by cols x rows, newline and wrap rules', () => {
  const dots = text => (lcdDots(text, 8, 2).match(/M/g) ?? []).length;
  assert.equal(lcdDots('', 8, 2), '');
  assert.ok(dots('A') > 5 && dots('A') < 36, 'a glyph is at most 5 x 7 dots');
  assert.equal(dots('A'), dots('a'), 'case insensitive');
  const two = lcdDots('AB\nCD', 8, 2);
  assert.ok(/M\d+(\.5)? 8\.5|M\d+(\.5)? 9\.5|M\d+(\.5)? 1[0-4]\.5/.test(two), 'second line starts at row 8');
  const long = lcdDots('ABCDEFGHIJKL', 8, 2);
  assert.equal(long, lcdDots('ABCDEFGH\nIJKL', 8, 2), 'single long line wraps by columns');
  assert.equal(lcdDots('AB\nCD\nEF', 8, 2), lcdDots('AB\nCD', 8, 2), 'extra lines are dropped');
  assert.equal(lcdDots('ABCDEFGHIJ', 4, 1), lcdDots('ABCD', 4, 1), 'columns beyond cols are dropped');
  assert.ok(lcdDots('☃', 4, 1).length > 0, 'unknown characters show a placeholder glyph');
  const xs = [...lcdDots('WWWWWWWW', 8, 1).matchAll(/M([\d.]+) /g)].map(m => Number(m[1]));
  assert.ok(Math.max(...xs) < 8 * 6, 'never leaves the cell grid');
});

test('segmentCells: right aligned, dots attach to the previous digit, truncates on the left', () => {
  assert.deepEqual(segmentCells('12.5', 4), [{ ch: ' ', dp: false }, { ch: '1', dp: false }, { ch: '2', dp: true }, { ch: '5', dp: false }]);
  assert.deepEqual(segmentCells('123456', 3).map(c => c.ch).join(''), '456');
  assert.deepEqual(segmentCells('', 2), [{ ch: ' ', dp: false }, { ch: ' ', dp: false }]);
  assert.equal(segmentCells('a-b', 5).length, 5);
  assert.deepEqual(segmentCells('.5', 3).map(c => c.ch), [' ', ' ', '5'], 'a leading dot gets its own blank cell');
  assert.equal(segmentCells('1.2.3', 4).filter(c => c.dp).length, 2, 'a second dot makes its own cell');
});

test('ladderLit: dB scale, linear scale, silence and clamping', () => {
  const db = { segments: 12, rangeDb: 42, scale: 'db' };
  assert.equal(ladderLit(0, db), 0, 'silence lights nothing');
  assert.equal(ladderLit(-1, db), 0);
  assert.equal(ladderLit(NaN, db), 0);
  assert.equal(ladderLit(1, db), 12, '0 dBFS lights everything');
  assert.equal(ladderLit(5, db), 12, 'over 0 dBFS clamps');
  assert.equal(ladderLit(10 ** (-42 / 20) * 1.001, db), 1, 'just above the floor lights the first segment');
  assert.equal(ladderLit(10 ** (-6 / 20), db), 11, '-6 dBFS');
  const lin = { segments: 10, rangeDb: 42, scale: 'linear' };
  assert.equal(ladderLit(0.5, lin), 5);
  assert.equal(ladderLit(2, lin), 10);
  let last = -1;
  for (let l = 0.0001; l <= 1; l *= 1.3) { const n = ladderLit(l, db); assert.ok(n >= last, 'monotonic'); last = n; }
});

test('buildEmbedUrl: same-origin http(s) only, embed=1, validated session', () => {
  assert.equal(buildEmbedUrl('/tools/pianoroll/', { origin: ORIGIN }), '/tools/pianoroll/?embed=1');
  assert.equal(buildEmbedUrl(`${ORIGIN}/a/b?x=1#h`, { origin: ORIGIN, session: 'abc-123' }), '/a/b?x=1&embed=1&session=abc-123#h');
  assert.equal(buildEmbedUrl('/a?embed=0', { origin: ORIGIN }), '/a?embed=1', 'embed is forced');
  for (const bad of ['https://evil.example/x', '//evil.example/x', 'javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', 'http://daewaeb.example/x', 42, null, undefined, `/${'a'.repeat(3000)}`]) {
    assert.throws(() => buildEmbedUrl(bad, { origin: ORIGIN }), TypeError, String(bad).slice(0, 30));
  }
  for (const bad of ['a b', 'x'.repeat(81), '', '../x', 'a&embed=0', '<s>', 5, null]) {
    assert.throws(() => buildEmbedUrl('/a', { origin: ORIGIN, session: bad }), TypeError, `session ${String(bad)}`);
  }
});

test('buildPopoutUrl: same page without embed', () => {
  assert.equal(buildPopoutUrl('/tools/x/?a=1', { origin: ORIGIN, session: 's1' }), '/tools/x/?a=1&session=s1');
  assert.equal(buildPopoutUrl('/tools/x/', { origin: ORIGIN }), '/tools/x/');
  assert.throws(() => buildPopoutUrl('https://evil.example/', { origin: ORIGIN }), TypeError);
});

test('parseEmbedMessage: origin, source and shape are all checked', () => {
  const win = {};
  const ok = (data, extra = {}) => parseEmbedMessage({ origin: ORIGIN, source: win, data, ...extra }, { origin: ORIGIN, source: win });
  assert.deepEqual(ok({ source: 'dwb-embed', type: 'ready' }), { type: 'ready' });
  assert.deepEqual(ok({ source: 'dwb-embed', type: 'close' }), { type: 'close' });
  assert.deepEqual(ok({ source: 'dwb-embed', type: 'title', title: 'Piano\u0000 Roll' }), { type: 'title', title: 'Piano Roll' });
  assert.equal(ok({ source: 'dwb-embed', type: 'title', title: 'x'.repeat(500) }).title.length, 80);
  assert.equal(ok({ source: 'dwb-embed', type: 'title', title: 42 }), null);
  assert.equal(ok({ source: 'dwb-embed', type: 'eval' }), null);
  assert.equal(ok({ source: 'other', type: 'ready' }), null);
  assert.equal(ok({ type: 'ready' }), null);
  for (const data of [null, undefined, 'ready', 7, [], [{ source: 'dwb-embed', type: 'ready' }]]) assert.equal(ok(data), null);
  assert.equal(ok({ source: 'dwb-embed', type: 'ready' }, { origin: 'https://evil.example' }), null, 'wrong origin');
  assert.equal(ok({ source: 'dwb-embed', type: 'ready' }, { source: {} }), null, 'wrong window');
  assert.equal(parseEmbedMessage(null, { origin: ORIGIN, source: win }), null);
  assert.equal(parseEmbedMessage({ origin: ORIGIN, source: null, data: { source: 'dwb-embed', type: 'ready' } }, { origin: ORIGIN, source: null }), null, 'no live iframe');
  assert.deepEqual([...EMBED_MESSAGES], ['ready', 'close', 'title']);
});

// Just enough of an element: capture listeners run before the control's own bubble listeners, as in browsers.
const fakeControl = () => {
  const attrs = {}, listeners = [];
  return {
    dataset: {}, title: '', attrs,
    setAttribute(k, v) { attrs[k] = v; }, getAttribute: k => attrs[k] ?? null, removeAttribute(k) { delete attrs[k]; if (k === 'title') this.title = ''; },
    addEventListener(type, fn, capture) { listeners.push({ type, fn, capture: capture === true || capture?.capture === true }); },
    dispatch(type, extra = {}) {
      let stopped = false;
      const e = { type, ...extra, defaultPrevented: false, preventDefault() { e.defaultPrevented = true; }, stopImmediatePropagation() { stopped = true; } };
      let reached = false;
      for (const l of [...listeners.filter(x => x.capture), { type, fn: () => { reached = true; } }]) if (l.type === type && !stopped) l.fn(e);
      return { reached, prevented: e.defaultPrevented };
    }
  };
};

test('setControlDisabled: no pointer, wheel, key or double-click effect, and says why', () => {
  const control = fakeControl();
  setControlDisabled({ control }, true, 'Not connected');
  assert.equal(control.attrs['aria-disabled'], 'true');
  assert.equal(control.dataset.disabled, '1');
  assert.equal(control.title, 'Not connected');
  for (const type of ['pointerdown', 'click', 'dblclick']) assert.equal(control.dispatch(type).reached, false, type);
  assert.deepEqual(control.dispatch('wheel', { deltaY: 1 }), { reached: false, prevented: false }, 'the page may still scroll');
  for (const key of ['Enter', ' ', 'F2', 'Delete', 'Backspace', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End']) {
    assert.equal(control.dispatch('keydown', { key }).reached, false, key);
  }
  assert.deepEqual(control.dispatch('keydown', { key: 'Tab' }), { reached: true, prevented: false }, 'focus is not trapped');
  setControlDisabled({ control }, false);
  assert.equal(control.attrs['aria-disabled'], 'false');
  assert.equal(control.title, '');
  assert.equal(control.dispatch('pointerdown').reached, true);
});
