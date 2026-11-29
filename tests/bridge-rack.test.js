import test from 'node:test';
import assert from 'node:assert/strict';
import { featureConnection, BridgeRackView } from '../src/bridge-rack.js';

test('rack powers on only after a matching acknowledged connection', () => {
  const other = [{ kind: 'mixer', state: 'connected' }];
  assert.equal(featureConnection('piano-roll', other, true).powered, false);
  assert.equal(featureConnection('mixer', [{ kind: 'mixer', state: 'connecting' }], true).powered, false);
  assert.equal(featureConnection('mixer', other, true).powered, true);
});

test('loss of Bridge ownership or heartbeat extinguishes a device', () => {
  assert.equal(featureConnection('mixer', [{ kind: 'mixer', state: 'connected' }], false).powered, false);
  for (const state of ['stale', 'disconnected']) assert.equal(featureConnection('mixer', [{ kind: 'mixer', state }], true).powered, false);
});

test('one surviving connection keeps its feature available, without lighting other features', () => {
  const peers = [{ kind: 'mixer', state: 'disconnected' }, { kind: 'mixer', state: 'connected' }];
  assert.deepEqual(featureConnection('mixer', peers, true), { state: 'connected', powered: true, count: 1 });
  assert.equal(featureConnection('effects', peers, true).powered, false);
  assert.equal(featureConnection('mixer', [], true).powered, false);
});


test('note screen clears on disconnect and restores unchanged notes on reconnect', t => {
  const element = () => ({ attributes: {}, style: {}, setAttribute(key, value) { this.attributes[key] = String(value); } });
  const previousDocument = globalThis.document;
  globalThis.document = { createElementNS: () => element() };
  t.after(() => { if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument; });
  const shapes = { children: [], replaceChildren(...children) { this.children = children; } };
  const playhead = element();
  const preview = { ...element(), querySelector(selector) { return selector === '[data-note-shapes]' ? shapes : playhead; } };
  const rack = new BridgeRackView(null);
  const project = { notes: [{ pitch: 60, beat: 1, duration: 0.5, velocity: 0.8 }] };
  rack.renderNotePreview(preview, false, project, { playing: true, beat: 2 });
  assert.equal(shapes.children.length, 0);
  assert.equal(playhead.style.display, 'none');
  rack.renderNotePreview(preview, true, project, { playing: true, beat: 2 });
  assert.equal(shapes.children.length, 1);
  assert.equal(playhead.style.display, '');
  assert.equal(playhead.attributes.transform, 'translate(60 0)');
  rack.renderNotePreview(preview, true, project, { playing: true, state: 'suspended', beat: 2 });
  assert.equal(playhead.style.display, 'none');
  rack.renderNotePreview(preview, false, project, { playing: true, beat: 3 });
  assert.equal(shapes.children.length, 0);
  assert.equal(playhead.style.display, 'none');
  assert.match(preview.attributes['aria-label'], /disconnected/);
  rack.renderNotePreview(preview, true, project, { playing: false, beat: 0 });
  assert.equal(shapes.children.length, 1);
  assert.equal(playhead.style.display, 'none');
  assert.equal(preview.attributes['aria-label'], 'Current eight-beat note pattern');
});
