import test from 'node:test';
import assert from 'node:assert/strict';
import { MediaControlsView } from '../src/media-controls.js';

// Run the real shared view and event handlers. Native focus, drag event order,
// layout, sessions and rendered audio are covered by bridge_stem_checks.py.
function setup(t, dispatch = async () => {}) {
  class Element extends EventTarget {
    constructor(tag) { super(); this.tagName = tag; this.children = []; this.dataset = {}; this.attributes = new Map(); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    getAttribute(key) { return this.attributes.get(key) ?? null; }
    set value(value) { this._value = String(value); }
    get value() { return this._value; }
    set innerHTML(_) { assert.fail('Media labels must never be interpreted as HTML'); }
  }
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {configurable: true, value: {createElement: tag => new Element(tag)}});
  t.after(() => prior ? Object.defineProperty(globalThis, 'document', prior) : delete globalThis.document);
  const root = new Element('section');
  const state = {attached: true, editable: true, revision: 4, authority: {}, epoch: 'first', media: {
    name: 'Saved mix', masterGain: 0.8,
    tracks: [{id: 'a', name: '<img src=x onerror=alert(1)>', gain: 0.75, pan: -1, mute: false, solo: false}],
  }};
  const calls = [];
  const view = new MediaControlsView(root, {read: () => state, dispatch: command => {
    calls.push(command);
    return dispatch(command);
  }});
  t.after(() => view.close());
  function find(node, id) {
    if (node.id === id) return node;
    for (const child of node.children) {
      const match = find(child, id);
      if (match) return match;
    }
  }
  const control = id => find(root, id);
  const event = (id, type, properties = {}) => control(id).dispatchEvent(Object.assign(new Event(type), properties));
  function draft(id, value) {
    event(id, 'pointerdown');
    control(id).value = value;
    event(id, 'input');
  }
  return {state, root, view, calls, control, event, draft};
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('stem gesture survives same-revision snapshots and submits once with its captured revision', async t => {
  let finish;
  const ui = setup(t, () => new Promise(resolve => { finish = resolve; }));
  const id = 'media-track-0-gain';
  ui.draft(id, '0.55');
  ui.state.media = structuredClone(ui.state.media);
  ui.view.render();
  assert.equal(ui.control(id).value, '0.55');
  assert.equal(ui.control(id + '-value').textContent, '55%');
  assert.equal(ui.calls.length, 0);
  ui.event(id, 'change');
  assert.deepEqual(ui.calls, [{type: 'media.track.set', expectedRevision: 4, id: 'a', values: {gain: 0.55}}]);
  for (const other of ['media-master-gain', id, 'media-track-0-pan', 'media-track-0-mute', 'media-track-0-solo']) {
    assert.equal(ui.control(other).disabled, true);
  }
  ui.event(id, 'change');
  ui.event('media-track-0-mute', 'click');
  assert.equal(ui.calls.length, 1, 'pending acknowledgement must prevent duplicate or overlapping changes');
  ui.state.media.tracks[0].gain = 0.55;
  ui.state.revision++;
  ui.view.render();
  finish();
  await flush();
  assert.equal(ui.control(id).disabled, false);
  assert.equal(ui.control(id).value, '0.55');
});

test('replacement media cancels a held stem gesture before input and never rebases onto reused track IDs', async t => {
  const ui = setup(t);
  const id = 'media-track-0-gain';
  ui.event(id, 'pointerdown');
  ui.state.revision++;
  ui.state.media = {...ui.state.media, name: 'Replacement', tracks: [{...ui.state.media.tracks[0], gain: 0.2}]};
  ui.view.render();
  ui.control(id).value = '0.9';
  ui.event(id, 'input');
  ui.event(id, 'change');
  assert.equal(ui.calls.length, 0);
  assert.equal(ui.control(id).value, '0.2');
  assert.match(ui.control('media-controls-status').textContent, /unfinished stem edit was canceled/);
  ui.draft(id, '0.3');
  ui.event(id, 'change');
  await flush();
  assert.deepEqual(ui.calls, [{type: 'media.track.set', expectedRevision: 5, id: 'a', values: {gain: 0.3}}]);
});

test('new authority, lost connection and a changed revision cancel unfinished ranges and buttons', async t => {
  const ui = setup(t);
  ui.draft('media-master-gain', '0.4');
  ui.state.authority = {};
  ui.view.render();
  ui.event('media-master-gain', 'change');
  assert.equal(ui.control('media-master-gain').value, '0.8');
  ui.event('media-track-0-solo', 'pointerdown');
  ui.state.revision++;
  ui.view.render();
  ui.event('media-track-0-solo', 'click');
  assert.equal(ui.calls.length, 0);
  ui.draft('media-track-0-pan', '0.5');
  ui.state.editable = false;
  ui.state.reason = 'Bridge disconnected. Reconnect to edit the attached stems.';
  ui.view.render();
  ui.event('media-track-0-pan', 'change');
  assert.equal(ui.calls.length, 0);
  assert.equal(ui.control('media-track-0-pan').value, '-1');
  assert.equal(ui.control('media-track-0-pan').disabled, true);
  assert.match(ui.control('media-controls-status').textContent, /Bridge disconnected/);
});

test('blur after replacement cancellation cannot rebase trailing input onto the new media', async t => {
  const ui = setup(t);
  const id = 'media-track-0-gain';
  ui.event(id, 'pointerdown');
  ui.state.revision++;
  ui.state.media.tracks[0].gain = 0.2;
  ui.view.render();
  ui.event(id, 'blur');
  ui.control(id).value = '0.9';
  ui.event(id, 'input');
  ui.event(id, 'change');
  assert.equal(ui.calls.length, 0, 'blur must not turn the canceled gesture tail into a new revision-pinned edit');
  assert.equal(ui.control(id).value, '0.2');
  assert.match(ui.control('media-controls-status').textContent, /unfinished stem edit was canceled/);
  ui.draft(id, '0.3');
  ui.event(id, 'change');
  await flush();
  assert.deepEqual(ui.calls, [{type: 'media.track.set', expectedRevision: 5, id: 'a', values: {gain: 0.3}}]);
});

test('blur cancels an active range gesture while a deliberate Arrow-key retry still works', async t => {
  const ui = setup(t);
  const id = 'media-track-0-gain';
  ui.draft(id, '0.4');
  ui.event(id, 'blur');
  ui.control(id).value = '0.9';
  ui.event(id, 'input');
  ui.event(id, 'change');
  assert.equal(ui.calls.length, 0, 'an unfocused drag must not restart from a trailing input event');
  assert.equal(ui.control(id).value, '0.75');
  ui.event(id, 'keydown', {key: 'ArrowLeft'});
  ui.control(id).value = '0.74';
  ui.event(id, 'input');
  ui.event(id, 'change');
  await flush();
  assert.deepEqual(ui.calls, [{type: 'media.track.set', expectedRevision: 4, id: 'a', values: {gain: 0.74}}]);
});

test('blur cancels a button gesture while a deliberate Enter-key retry still works', async t => {
  const ui = setup(t);
  ui.event('media-track-0-mute', 'pointerdown');
  ui.event('media-track-0-mute', 'blur');
  ui.event('media-track-0-mute', 'click');
  assert.equal(ui.calls.length, 0, 'a blurred button must not treat the old click as fresh intent');
  assert.equal(ui.control('media-track-0-mute').getAttribute('aria-pressed'), 'false');
  ui.event('media-track-0-mute', 'keydown', {key: 'Enter'});
  ui.event('media-track-0-mute', 'click');
  await flush();
  assert.deepEqual(ui.calls, [{type: 'media.track.set', expectedRevision: 4, id: 'a', values: {mute: true}}]);
});

test('no-op, Escape and rejected stem changes retain authoritative values and allow a fresh retry', async t => {
  const ui = setup(t, async () => { throw new Error('Project changed; please retry.'); });
  const id = 'media-track-0-gain';
  ui.draft(id, '0.4');
  ui.control(id).value = '0.75';
  ui.event(id, 'input');
  ui.event(id, 'change');
  assert.equal(ui.calls.length, 0, 'a gesture returned to its original value must not change playback or history');
  ui.draft(id, '0.4');
  ui.event(id, 'keydown', {key: 'Escape'});
  ui.event(id, 'change');
  assert.equal(ui.calls.length, 0);
  assert.equal(ui.control(id).value, '0.75');
  ui.draft(id, '0.4');
  ui.event(id, 'change');
  await flush();
  assert.equal(ui.control(id).value, '0.75');
  assert.equal(ui.control(id).disabled, false);
  assert.match(ui.control('media-controls-status').textContent, /please retry/);
  ui.event('media-track-0-mute', 'keydown', {key: 'Enter'});
  ui.event('media-track-0-mute', 'click');
  await flush();
  assert.deepEqual(ui.calls.at(-1), {type: 'media.track.set', expectedRevision: 4, id: 'a', values: {mute: true}});
});

test('media labels stay literal and unavailable old-host or detached state exposes no editable stems', t => {
  const ui = setup(t);
  assert.equal(ui.control('media-track-0-name').textContent, '<img src=x onerror=alert(1)>');
  assert.equal(ui.control('media-track-0-name').children.length, 0);
  assert.equal(ui.control('media-track-0-gain').getAttribute('aria-label'), '<img src=x onerror=alert(1)> gain');
  ui.state.media = null;
  ui.view.render();
  assert.equal(ui.root.hidden, false);
  assert.equal(ui.view.body.hidden, true);
  assert.match(ui.control('media-controls-status').textContent, /unavailable from this Bridge/);
  ui.state.attached = false;
  ui.view.render();
  assert.equal(ui.root.hidden, true);
});

test('media submix keyboard intent pins its revision and closed views cannot submit later events', async t => {
  const ui = setup(t);
  ui.event('media-master-gain', 'keydown', {key: 'ArrowLeft'});
  ui.control('media-master-gain').value = '0.79';
  ui.event('media-master-gain', 'input');
  ui.event('media-master-gain', 'change');
  await flush();
  assert.deepEqual(ui.calls, [{type: 'media.master.set', expectedRevision: 4, values: {gain: 0.79}}]);
  ui.view.close();
  ui.event('media-track-0-mute', 'click');
  assert.equal(ui.calls.length, 1);
});
