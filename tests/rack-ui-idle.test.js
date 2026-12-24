// A rack at rest writes nothing: the kit is given the same readings ten times a second, and setting an attribute, a
// property or a text to the value it already has still costs style and paint work. The page as a whole is covered by
// scripts/rack_idle_checks.py. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sameReading, setAttr, setProp, setStyle, setText } from '../src/rack/ui/dom.js';
import { button, fader, ladder, lcd, led, segment, setControlDisabled } from '../src/rack/ui/kit.js';

/** Just enough DOM for the kit; every write to it is counted, the ones that change nothing too. */
function setup(t) {
  let writes = 0;
  const attribute = key => `data-${key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`;
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tagName = tag; this.attributes = new Map(); this.children = []; this.parentNode = null; this.own = '';
      const el = this, styles = new Map();
      this.dataset = new Proxy({}, {
        get: (_, key) => el.attributes.get(attribute(key)),
        set: (_, key, value) => { el.setAttribute(attribute(key), value); return true; },
        deleteProperty: (_, key) => { el.removeAttribute(attribute(key)); return true; }
      });
      this.style = { getPropertyValue: k => styles.get(k) ?? '', setProperty(k, v) { writes++; styles.set(k, String(v)); }, removeProperty(k) { writes++; styles.delete(k); } };
      this.classList = { add() {}, remove() {}, toggle(name, on) { writes++; el[`has-${name}`] = on; } };
    }
    setAttribute(k, v) { writes++; this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    hasAttribute(k) { return this.attributes.has(k); }
    removeAttribute(k) { writes++; this.attributes.delete(k); }
    append(...nodes) { writes++; for (const n of nodes) { this.children.push(n); if (n instanceof Element) n.parentNode = this; } }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    get textContent() { return this.own + this.children.map(n => n.textContent ?? n).join(''); }
    set textContent(v) { writes++; this.children = []; this.own = String(v); }
    get title() { return this.getAttribute('title') ?? ''; }
    set title(v) { this.setAttribute('title', v); }
  }
  const document = { createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag), createTextNode: text => ({ textContent: text }) };
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document });
  t.after(() => { if (prior) Object.defineProperty(globalThis, 'document', prior); else delete globalThis.document; });
  return { element: () => new Element('div'), count(fn) { const from = writes; fn(); return writes - from; } };
}

test('the helpers write once, then only what changed, also when something else wrote in between', t => {
  const { element, count } = setup(t);
  const el = element();
  for (const [write, other, read] of [
    [v => setText(el, v), v => { el.textContent = v; }, () => el.textContent],
    [v => setAttr(el, 'aria-valuenow', v), v => el.setAttribute('aria-valuenow', v), () => el.getAttribute('aria-valuenow')],
    [v => setProp(el.dataset, 'on', v), v => { el.dataset.on = v; }, () => el.dataset.on],
    [v => setStyle(el, '--p', v), v => el.style.setProperty('--p', v), () => el.style.getPropertyValue('--p')]
  ]) {
    assert.equal(count(() => write('1')), 1);
    assert.equal(count(() => write('1')), 0);
    other('2');
    assert.equal(count(() => write('1')), 1);
    assert.equal(read(), '1');
  }
  assert.equal(count(() => setAttr(el, 'aria-valuenow', 1)), 0, 'a number equals its text');
  assert.equal(count(() => { setAttr(el, 'aria-valuenow', null); setStyle(el, '--p', null); }), 2);
  assert.equal(count(() => { setAttr(el, 'aria-valuenow', null); setStyle(el, '--p', null); }), 0, 'nothing to remove');
  assert.deepEqual([el.getAttribute('aria-valuenow'), el.style.getPropertyValue('--p')], [null, '']);
  setText(el, null);
  assert.equal(el.textContent, '');
});

test('sameReading compares what a poll builds anew', () => {
  const reading = () => ({ peak: 0.25, leds: [true, false, null], clips: [{ start: 0, name: 'A' }], late: undefined, level: NaN });
  assert.equal(sameReading(reading(), reading()), true);
  assert.equal(sameReading(undefined, undefined), true);
  for (const change of [{ peak: 0.26 }, { leds: [true, true, null] }, { leds: [true, false] }, { clips: [{ start: 0, name: 'B' }] }, { more: 1 }, { level: 0 }, { leds: null }]) {
    assert.equal(sameReading(reading(), { ...reading(), ...change }), false, JSON.stringify(change));
  }
  assert.equal(sameReading({ a: undefined }, { b: undefined }), false);
  assert.equal(sameReading([], {}), false);
  assert.equal(sameReading(null, {}), false);
  assert.equal(sameReading(1, '1'), false);
});

test('a kit part that is given the same reading again writes nothing, and a new one is shown', t => {
  const { count } = setup(t);
  const lamp = led({ label: 'Play' }), display = lcd({ cols: 8 }), digits = segment({ digits: 3 }), meter = ladder({ segments: 8 });
  const slider = fader({ label: 'Level', min: 0, max: 1, value: 0 }), key = button({ label: 'Loop', mode: 'toggle', led: 'green' });
  for (const [name, set, a, b, read] of [
    ['led', v => lamp.set(v), true, false, () => lamp.el.getAttribute('aria-label')],
    ['lcd', v => display.set(v), 'ONE', 'TWO', () => display.el.textContent],
    ['segment', v => digits.set(v), '1.2', '3.4', () => digits.el.textContent],
    ['ladder', v => meter.set(v), 0.5, 0.9, () => meter.el.getAttribute('aria-valuenow')],
    ['fader', v => slider.set(v), 0.5, 0.75, () => slider.control.getAttribute('aria-valuenow')],
    ['button', v => key.set(v), true, false, () => key.control.getAttribute('aria-pressed')],
    ['disabled', v => setControlDisabled(key, v, v ? 'Viewer page' : ''), true, false, () => `${key.control.getAttribute('aria-disabled')} ${key.control.title}`]
  ]) {
    set(a);
    const first = read();
    assert.equal(count(() => { for (let i = 0; i < 10; i++) set(a); }), 0, name);
    assert.ok(count(() => set(b)) > 0, name);
    assert.notEqual(read(), first, name);
    set(a);
    assert.equal(read(), first, name);
  }
});
