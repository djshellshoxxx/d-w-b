// Rack app: parameter mapping, overlay and command routing (src/rack/app/mappings.js). MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCommand as applyRack, createDefaultRack, RackHistory } from '../src/rack/core/rack-state.js';
import { createProject, applyCommand as applyProject } from '../src/core/project.js';
import {
  mappingOf, isProjectParam, projectValue, paramCommand, coalesceKey, overlayProject, createOverlayCache, routeCommand,
  isTransientCommand, freshState, ownsProject, WAVEFORMS
} from '../src/rack/app/mappings.js';

const project = () => createProject();
const rack = () => createDefaultRack();
const device = (state, kind) => state.devices.find(d => d.kind === kind);

test('mapped parameters are the documented ones and nothing else', () => {
  assert.deepEqual(mappingOf('bridge', 'tempo'), { scope: 'transport', field: 'bpm' });
  assert.deepEqual(mappingOf('bridge', 'level'), { scope: 'master', field: 'gain' });
  assert.deepEqual(mappingOf('mixer', 'master'), { scope: 'master', field: 'gain' });
  assert.deepEqual(mappingOf('mixer', 'pan2'), { scope: 'track', index: 1, field: 'pan' });
  assert.equal(mappingOf('mixer', 'gain9'), null, 'only eight channels exist');
  assert.equal(mappingOf('bridge', 'hp-level'), null);
  assert.equal(mappingOf('contour-eq', 'gain1'), null);
  assert.equal(isProjectParam('synth', 'cutoff'), true);
  assert.equal(isProjectParam('synth', 'level'), false);
  assert.equal(mappingOf('mixer', '__proto__'), null);
  assert.equal(mappingOf(7, 'tempo'), null);
});

test('project values read back in the rack number format', () => {
  const p = project();
  assert.equal(projectValue(p, 'bridge', 'tempo'), p.transport.bpm);
  assert.equal(projectValue(p, 'mixer', 'gain1'), p.tracks[0].gain);
  assert.equal(projectValue(p, 'mixer', 'mute2'), 0);
  assert.equal(projectValue(p, 'mixer', 'gain3'), undefined, 'no third track');
  assert.equal(projectValue(p, 'synth', 'waveform'), WAVEFORMS.indexOf(p.instrument.waveform));
  assert.equal(projectValue(null, 'bridge', 'tempo'), undefined);
});

test('paramCommand builds valid project commands and clamps to project limits', () => {
  const p = project();
  for (const [kind, param, value] of [['bridge', 'tempo', 999], ['bridge', 'tempo', 1], ['bridge', 'level', 7], ['mixer', 'pan1', -5], ['mixer', 'mute1', 1], ['mixer', 'solo2', 0.2],
    ['synth', 'cutoff', 5], ['synth', 'attack', 0], ['synth', 'release', 99], ['synth', 'waveform', 2.4]]) {
    const command = paramCommand(p, kind, param, value);
    assert.ok(command, `${kind}.${param}`);
    assert.doesNotThrow(() => applyProject(p, command), `${kind}.${param}=${value} must be accepted by the project`);
  }
  assert.equal(paramCommand(p, 'bridge', 'tempo', 999).values.bpm, 240);
  assert.equal(paramCommand(p, 'mixer', 'mute1', 1).values.mute, true);
  assert.equal(paramCommand(p, 'mixer', 'solo2', 0.2).values.solo, false);
  assert.equal(paramCommand(p, 'synth', 'waveform', 2.4).values.waveform, 'sawtooth');
  assert.equal(paramCommand(p, 'mixer', 'gain5', 0.5), null, 'no matching track');
  assert.equal(paramCommand(p, 'contour-eq', 'gain1', 0.5), null);
  assert.equal(paramCommand(p, 'bridge', 'tempo', NaN), null);
  assert.equal(coalesceKey('mixer', 'gain1'), 'rack:mixer:gain1');
});

test('overlay shows project values, shares structure and never mutates the rack', () => {
  const state = rack();
  const p = applyProject(project(), { type: 'transport.set', values: { bpm: 90 } });
  const shown = overlayProject(state, p);
  assert.equal(device(shown, 'bridge').params.tempo, 90);
  assert.notEqual(device(state, 'bridge').params.tempo, 90, 'the rack state itself is untouched');
  assert.equal(device(shown, 'sequencer'), device(state, 'sequencer'), 'unchanged devices keep identity');
  assert.equal(Object.isFrozen(shown), true);
  assert.equal(overlayProject(state, null), state);
  const cache = createOverlayCache();
  assert.equal(cache(state, p), cache(state, p), 'memoised by identity');
  const same = overlayProject(shown, p);
  assert.equal(same, shown, 'nothing differs: same object');
});

test('routeCommand sends mapped knob moves to the project and plain ones to the rack, also inside batches', () => {
  const state = rack();
  const p = project();
  const bridge = device(state, 'bridge');
  const eq = device(state, 'contour-eq');
  const mapped = routeCommand({ type: 'setParam', id: bridge.id, param: 'tempo', value: 100 }, state, p);
  assert.equal(mapped.rack, null);
  assert.deepEqual(mapped.project[0].command, { type: 'transport.set', values: { bpm: 100 } });
  const plain = routeCommand({ type: 'setParam', id: eq.id, param: Object.keys(eq.params)[0], value: 1 }, state, p);
  assert.equal(plain.project.length, 0);
  assert.ok(plain.rack);
  const batch = { type: 'batch', commands: [{ type: 'setParam', id: bridge.id, param: 'tempo', value: 100 }, { type: 'bypass', id: eq.id }] };
  const split = routeCommand(batch, state, p);
  assert.equal(split.project.length, 1);
  assert.deepEqual(split.rack, { type: 'batch', commands: [{ type: 'bypass', id: eq.id }] });
  const unknown = routeCommand({ type: 'setParam', id: 'nope', param: 'tempo', value: 1 }, state, p);
  assert.ok(unknown.rack, 'unknown devices are left to the rack core to reject');
  assert.deepEqual(routeCommand(null, state, p), { rack: null, project: [] });
});

test('only the first mixer in device order stands for the project; further mixers are plain rack units', () => {
  const p = applyProject(project(), { type: 'track.set', id: project().tracks[0].id, values: { gain: 0.42 } });
  const two = applyRack(rack(), { type: 'duplicate', id: 'mixer', routing: 'none' }).state;
  const at = (state, id) => state.devices.find(d => d.id === id);
  const shown = overlayProject(two, p);
  assert.equal(at(shown, 'mixer').params.gain1, 0.42);
  assert.equal(at(shown, 'mixer-2'), at(two, 'mixer-2'), 'the second mixer shows its own values');
  assert.equal(ownsProject(two, at(two, 'mixer')), true);
  assert.equal(ownsProject(two, at(two, 'mixer-2')), false);
  for (const id of ['bridge', 'synth', 'eq']) assert.equal(ownsProject(two, at(two, id)), true, id);
  for (const [param, value] of [['gain1', 0.1], ['pan2', 1], ['mute1', 1], ['solo2', 1], ['master', 0.2]]) {
    const first = routeCommand({ type: 'setParam', id: 'mixer', param, value }, two, p);
    assert.equal(first.rack, null, param);
    assert.equal(first.project.length, 1, param);
    const second = { type: 'setParam', id: 'mixer-2', param, value };
    assert.deepEqual(routeCommand(second, two, p), { rack: second, project: [] }, param);
  }
  const batch = { type: 'batch', commands: [{ type: 'setParam', id: 'mixer', param: 'gain1', value: 0.3 }, { type: 'setParam', id: 'mixer-2', param: 'gain1', value: 0.4 }] };
  const split = routeCommand(batch, two, p);
  assert.deepEqual([split.project.length, split.rack.commands], [1, [batch.commands[1]]]);
  const alone = applyRack(two, { type: 'removeDevice', id: 'mixer' }).state;
  assert.equal(at(overlayProject(alone, p), 'mixer-2').params.gain1, 0.42, 'the next mixer takes over');
  assert.equal(routeCommand({ type: 'setParam', id: 'mixer-2', param: 'gain1', value: 0.1 }, alone, p).rack, null);
});

test('transient commands are exactly select, setView and flip (alone or batched)', () => {
  assert.equal(isTransientCommand({ type: 'select', ids: [] }), true);
  assert.equal(isTransientCommand({ type: 'batch', commands: [{ type: 'setView', view: 'rear' }, { type: 'flip', id: 'x' }] }), true);
  assert.equal(isTransientCommand({ type: 'batch', commands: [{ type: 'setView', view: 'rear' }, { type: 'bypass', id: 'x' }] }), false);
  assert.equal(isTransientCommand({ type: 'batch', commands: [] }), false);
  assert.equal(isTransientCommand({ type: 'setParam' }), false);
  assert.equal(isTransientCommand(undefined), false);
});

test('freshState gives every device a new identity with equal values', () => {
  const state = rack();
  const fresh = freshState(state);
  assert.notEqual(fresh, state);
  fresh.devices.forEach((d, i) => { assert.notEqual(d, state.devices[i]); assert.deepEqual(d, state.devices[i]); });
});

test('a mapped move never enters rack history (no double undo)', () => {
  const history = new RackHistory(rack());
  const bridge = device(history.state, 'bridge');
  const route = routeCommand({ type: 'setParam', id: bridge.id, param: 'tempo', value: 100 }, history.state, project());
  assert.equal(route.rack, null);
  assert.equal(history.canUndo, false);
});
