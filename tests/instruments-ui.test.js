import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeInstrumentPreset } from '../src/core/instrument-preset.js';

// Exercise the real page module and asynchronous file handler. Native focus,
// downloads and audio remain covered by the browser workstation journey.
async function page(t) {
  class Element extends EventTarget {
    constructor(value = '') { super(); this.value = value; this.children = []; }
    set value(value) { this._value = String(value); }
    get value() { return this._value; }
    get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
    get firstChild() { return this.children[0]; }
    append(...children) { this.children.push(...children); }
    setAttribute() {}
    focus() {}
  }
  const elements = new Map();
  const document = Object.assign(new EventTarget(), {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element(id === 'instrument-octave' ? '4' : ''));
      return elements.get(id);
    },
    createElement() { return new Element(); },
    createTextNode(textContent) { return { textContent }; },
  });
  for (const [name, value] of Object.entries({ document, window: new EventTarget(), requestAnimationFrame: () => 0 })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
  await import('../src/instruments.js?test=' + crypto.randomUUID());
  const control = name => document.getElementById('instrument-' + name);
  return {
    control,
    event(name, type) { control(name).dispatchEvent(new Event(type)); },
    open(file) { control('file').files = [file]; control('file').dispatchEvent(new Event('change')); },
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));
function deferredPreset(cutoff = 3200, waveform = 'square') {
  const bytes = new TextEncoder().encode(encodeInstrumentPreset({ waveform, attack: 0.02, release: 0.4, cutoff })).buffer;
  let finish;
  const pending = new Promise(resolve => { finish = () => resolve(bytes); });
  return { file: { size: bytes.byteLength, arrayBuffer: () => pending }, finish };
}

test('pending instrument preset cannot overwrite a draft before its change event', async t => {
  const ui = await page(t);
  for (const [field, draft] of [['attack', '0.12'], ['release', '0.8'], ['cutoff', '6400'], ['waveform', 'sine']]) {
    ui.event('reset', 'click');
    const pending = deferredPreset();
    ui.open(pending.file);
    ui.control(field).value = draft;
    ui.event(field, 'input');
    pending.finish();
    await flush();
    assert.equal(ui.control(field).value, draft, field + ' draft was replaced by a stale preset');
    assert.equal(ui.control('status').textContent, 'Default sound restored.');
    ui.event(field, 'change');
    assert.equal(ui.control(field).value, draft);
    assert.equal(ui.control('status').textContent, 'Sound updated. Play a note to audition.');
  }
});

test('starting an instrument control gesture supersedes a pending preset before input', async t => {
  const ui = await page(t);
  for (const field of ['waveform', 'attack', 'release', 'cutoff']) {
    const before = ui.control(field).value;
    const pending = deferredPreset();
    ui.open(pending.file);
    ui.event(field, 'pointerdown');
    pending.finish();
    await flush();
    assert.equal(ui.control(field).value, before, field + ' changed underneath an active gesture');
  }
});

test('fresh preset reads, latest-file ownership and reset remain functional after edits', async t => {
  const ui = await page(t);
  ui.control('cutoff').value = '6400';
  ui.event('cutoff', 'input');
  ui.event('cutoff', 'change');
  const old = deferredPreset(2400), latest = deferredPreset(3600, 'sine');
  ui.open(old.file);
  ui.open(latest.file);
  latest.finish();
  await flush();
  old.finish();
  await flush();
  assert.equal(ui.control('cutoff').value, '3600');
  assert.equal(ui.control('waveform').value, 'sine');
  const reset = deferredPreset();
  ui.open(reset.file);
  ui.event('reset', 'click');
  reset.finish();
  await flush();
  assert.equal(ui.control('cutoff').value, '8000');
  assert.equal(ui.control('waveform').value, 'triangle');
  const fresh = deferredPreset();
  ui.open(fresh.file);
  fresh.finish();
  await flush();
  assert.equal(ui.control('cutoff').value, '3200');
  assert.equal(ui.control('waveform').value, 'square');
  assert.equal(ui.control('status').textContent, 'Preset opened. Play a note to audition.');
});
