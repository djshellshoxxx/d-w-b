// The rack mix: metronome path, pan law, attached mix, solo and which of several mixers plays the project. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RackRuntime, createDefaultRegistry, FALLBACK_DEPS } from '../src/rack/audio/index.js';
import { AudioEngine } from '../src/core/engine.js';
import { createProject, applyCommand as applyProject } from '../src/core/project.js';
import { applyCommand, createDefaultRack, parseRack, serializeRack, validateRack } from '../src/rack/core/rack-state.js';
import { overlayProject } from '../src/rack/app/mappings.js';
import { FakeContext, createManualTimers, audible, wired } from './rack-audio-fake.js';

const run = (state, ...commands) => commands.reduce((rack, command) => applyCommand(rack, command).state, state);
const set = (id, param, value) => ({ type: 'setParam', id, param, value });
const duplicateMixer = { type: 'duplicate', id: 'mixer', routing: 'none' };
const cable = (from, port, to, jack) => ({ type: 'connect', from: { device: from, port }, to: { device: to, port: jack }, replace: true });
const unplug = (state, device, port) => ({ type: 'disconnect', id: state.cables.find(c => c.to.device === device && c.to.port === port).id });

/** The production runtime and engine on a fake context, wired to the project the way the Bridge page wires them. */
function rig(rack = createDefaultRack(), options = {}) {
  const context = new FakeContext();
  const timers = createManualTimers();
  const engine = new AudioEngine({ context });
  engine.setProject(createProject());
  const edits = [];
  // Like the page: a value the project already has is an echo, not an edit.
  const edit = (target, values, command) => {
    if (Object.entries(values).every(([key, value]) => target[key] === value)) return;
    edits.push({ ...command, values });
    engine.setProject(applyProject(engine.project, { ...command, values }));
  };
  const services = {
    setTrack: (id, values) => edit(engine.project.tracks.find(t => t.id === id), values, { type: 'track.set', id }),
    setMaster: gain => edit(engine.project.master, { gain }, { type: 'master.set' }),
    setInstrument: values => edit(engine.project.instrument, values, { type: 'instrument.set' }),
  };
  const runtime = new RackRuntime({ context, engine, timers, services, ...options });
  clearInterval(engine._timer);
  const play = state => runtime.apply(overlayProject(state, engine.project));
  const report = play(rack);
  assert.deepEqual([report.errors, report.unresolved], [[], []]);
  const gainOf = (mixer, channel) => runtime.getAdapter(mixer).inputs[channel].out.keys().next().value.gain.value;
  return {
    context, timers, engine, runtime, edits, play, gainOf, rack,
    bus: name => engine.routing.sources.get(name),
    heard: name => audible(engine.routing.sources.get(name), context.destination),
    /** How many mixers sum a project strip. Two is +6 dB. */
    sums: id => engine.routing.strips.get(id).output.out.size,
    trackGain: id => engine.graph.channels.get(id).gain.gain.value,
    close: () => { runtime.dispose(); return engine.close(); },
  };
}

// ---- metronome -----------------------------------------------------------------------

test('the metronome is heard in the default rack, stops with the mains and is wired once after a rebuild', async () => {
  const r = rig();
  assert.ok(r.heard('click'), 'the click bus reaches the output');
  for (const id of ['mixer', 'eq', 'comp', 'delay', 'monitor']) {
    for (const node of Object.values(r.runtime.getAdapter(id).inputs)) assert.ok(!wired(r.bus('click'), node), `the click never enters ${id}`);
  }
  r.play(run(r.rack, set('power', 'on', 0)));
  assert.ok(!r.heard('click'), 'mains off silences it');
  r.play(r.rack);
  const old = r.bus('click');
  r.engine._rebuildGraph();
  assert.notEqual(r.bus('click'), old);
  assert.equal(old.out.size, 0, 'the retired bus is released');
  assert.deepEqual([...r.bus('click').out.values()], [1]);
  assert.ok(r.heard('click'));
  await r.close();
});

test('a click unit, if the rack has one, is the only way out for the metronome', async () => {
  const deps = { ...FALLBACK_DEPS, getKind: () => null };
  const unit = { id: 'click', kind: 'metronome', params: {} }, monitor = { id: 'monitor', kind: 'monitor', params: {} };
  const patched = [{ id: 'c1', from: { device: 'click', port: 'out' }, to: { device: 'monitor', port: 'in' } }];
  const r = rig({ devices: [monitor], cables: [] }, { deps, registry: createDefaultRegistry() });
  assert.ok(r.heard('click'));
  r.play({ devices: [monitor, unit], cables: [] });
  assert.ok(!r.heard('click'), 'unpatched unit: silent, not doubled');
  r.play({ devices: [monitor, unit], cables: patched });
  assert.ok(r.heard('click'));
  assert.equal(r.bus('click').out.size, 1);
  r.play({ devices: [monitor], cables: [] });
  r.timers.flush();
  assert.ok(r.heard('click'), 'without the unit the click is heard again');
  await r.close();
});

// ---- balance against the export ------------------------------------------------------

test('project sources reach the mixer with their own channel count, so pan follows the export', async () => {
  const r = rig();
  for (const id of ['synth', 'drums', 'arranger']) assert.notEqual(r.runtime.getAdapter(id).outputs.out.channelCountMode, 'explicit', id);
  const { inputs } = r.runtime.getAdapter('mixer');
  for (let n = 1; n <= 8; n++) assert.notEqual(inputs[`ch${n}`].channelCountMode, 'explicit', `one pan law on every channel: ch${n}`);
  await r.close();
});

test('new default racks play the attached mix at the export level; saved racks keep their value', () => {
  const mixer = state => state.devices.find(d => d.id === 'mixer').params;
  const fresh = createDefaultRack();
  assert.equal(fresh.cables.find(c => c.from.device === 'arranger').to.port, 'ch5');
  assert.equal(mixer(fresh).gain5, 1);
  for (const n of [1, 2, 3, 4, 6, 7, 8]) assert.equal(mixer(fresh)[`gain${n}`], 0.7);
  const saved = JSON.parse(serializeRack(run(fresh, set('mixer', 'gain5', 0.7))));
  assert.equal(mixer(parseRack(JSON.stringify(saved))).gain5, 0.7);
  delete saved.devices.find(d => d.id === 'mixer').params.gain5;
  assert.equal(mixer(validateRack(saved)).gain5, 0.7, 'a file without the value still means 0.7');
});

test('solo never silences the attached mix, but mute does', async () => {
  const r = rig();
  const solo = value => r.engine.setProject(applyProject(r.engine.project, { type: 'track.set', id: 'keys', values: { solo: value } }));
  solo(true);
  assert.equal(r.trackGain('drums'), 0);
  assert.equal(r.gainOf('mixer', 'ch5'), 1, 'the export plays it too');
  assert.equal(r.gainOf('mixer', 'ch3'), 0, 'other channels obey solo');
  solo(false);
  const soloRecorder = run(r.rack, set('mixer', 'solo3', 1));
  r.play(soloRecorder);
  assert.equal(r.trackGain('keys'), 0);
  assert.equal(r.gainOf('mixer', 'ch5'), 1, 'one rule for every solo key');
  r.play(run(soloRecorder, set('mixer', 'mute5', 1)));
  assert.equal(r.gainOf('mixer', 'ch5'), 0);
  await r.close();
});

test('the solo exemption follows the attached mix through its cables and never covers another source', async () => {
  const base = createDefaultRack();
  const moved = run(base, unplug(base, 'mixer', 'ch5'), { type: 'addDevice', kind: 'contour-eq', id: 'eq2' },
    cable('arranger', 'out', 'eq2', 'in'), cable('eq2', 'out', 'mixer', 'ch7'), cable('wclap', 'out', 'mixer', 'ch5'), set('mixer', 'solo3', 1));
  const r = rig(moved);
  assert.equal(r.gainOf('mixer', 'ch7'), 0.7, 'through an effect');
  assert.equal(r.gainOf('mixer', 'ch5'), 0, 'a plugin on the old channel obeys solo');
  // What feeds a sidechain is not heard, so it does not count.
  r.play(run(moved, { type: 'addDevice', kind: 'press-compressor', id: 'duck' }, cable('eq2', 'out', 'duck', 'in'), cable('wam', 'out', 'duck', 'sidechain'), cable('duck', 'out', 'mixer', 'ch7')));
  assert.equal(r.gainOf('mixer', 'ch7'), 0.7);
  // A recorder plays its own takes, whatever is patched into it.
  r.play(run(base, cable('arranger', 'out', 'recorder', 'in'), set('mixer', 'solo8', 1)));
  assert.equal(r.gainOf('mixer', 'ch3'), 0);
  // A second mixer that also carries a plugin is not the attached mix any more.
  const sub = run(base, unplug(base, 'mixer', 'ch5'), duplicateMixer, cable('arranger', 'out', 'mixer-2', 'ch1'),
    cable('mixer-2', 'master-out', 'mixer', 'ch6'), set('mixer', 'solo3', 1));
  r.play(sub);
  assert.equal(r.gainOf('mixer', 'ch6'), 0.7);
  r.play(run(sub, cable('wclap', 'out', 'mixer-2', 'ch2')));
  assert.equal(r.gainOf('mixer', 'ch6'), 0);
  await r.close();
});

// ---- several mixers ------------------------------------------------------------------

test('a second mixer never doubles the mix and works as a mixer of its own', async () => {
  const r = rig();
  const two = run(r.rack, duplicateMixer, set('mixer-2', 'gain1', 0.2), set('mixer-2', 'master', 0.3));
  r.play(two);
  assert.deepEqual([r.sums('keys'), r.sums('drums'), r.engine.routing.master.input.inputs.size], [1, 1, 1]);
  const second = r.runtime.getAdapter('mixer-2');
  const master = second.outputs['master-out'];
  assert.ok(!wired(r.bus('keys'), master), 'unpatched: nothing from the project');
  for (let n = 1; n <= 8; n++) assert.ok(audible(second.inputs[`ch${n}`], master), `ch${n}`);
  assert.ok(!wired(second.inputs.ch1, r.engine.routing.master.input), 'its channels do not reach the project master');
  assert.equal(r.gainOf('mixer-2', 'ch1'), 0.2);
  assert.deepEqual(r.edits, [], 'its first two channels and master are not project values');
  r.play(run(two, { type: 'bypass', id: 'mixer-2', value: true }));
  assert.equal(r.sums('keys'), 1);
  await r.close();
});

test('solo belongs to one mixer: adding or soloing a second one leaves the first alone', async () => {
  const r = rig();
  const soloed = run(r.rack, set('mixer', 'solo3', 1));
  r.play(soloed);
  assert.equal(r.trackGain('keys'), 0);
  const two = run(soloed, duplicateMixer, set('mixer-2', 'solo3', 0));
  r.play(two);
  assert.equal(r.trackGain('keys'), 0, 'the first mixer is still soloing channel 3');
  r.play(run(two, set('mixer', 'solo3', 0), set('mixer-2', 'solo4', 1)));
  assert.ok(r.trackGain('keys') > 0);
  assert.equal(r.gainOf('mixer-2', 'ch3'), 0);
  assert.ok(r.gainOf('mixer', 'ch3') > 0);
  // Soloing Keys silences the channel a sub-mix arrives on, not the sub-mix inside the second mixer.
  r.engine.setProject(applyProject(r.engine.project, { type: 'track.set', id: 'keys', values: { solo: true } }));
  r.play(run(two, set('mixer', 'solo3', 0)));
  assert.equal(r.gainOf('mixer', 'ch3'), 0);
  assert.ok(r.gainOf('mixer-2', 'ch3') > 0);
  r.play(run(two, set('mixer', 'solo3', 0), { type: 'duplicate', id: 'mixer-2', newId: 'mixer-3', routing: 'none' }));
  assert.ok(r.gainOf('mixer-3', 'ch3') > 0, 'also for a mixer added while Keys is soloed');
  r.play(run(two, { type: 'removeDevice', id: 'mixer' }));
  assert.equal(r.gainOf('mixer-2', 'ch3'), 0, 'as the only mixer it obeys Keys');
  r.play(run(two, set('mixer-2', 'solo4', 0)));
  assert.ok(r.gainOf('mixer-2', 'ch3') > 0, 'and is on its own again after Undo');
  await r.close();
});

test('the next mixer keeps soloing after the removed one, which was soloing too, is gone', async () => {
  const r = rig();
  const two = run(r.rack, duplicateMixer, set('mixer', 'solo3', 1), set('mixer-2', 'solo4', 1));
  r.play(two);
  r.play(run(two, { type: 'removeDevice', id: 'mixer' }));
  assert.equal(r.trackGain('keys'), 0);
  r.timers.flush();
  assert.equal(r.trackGain('keys'), 0);
  r.play(run(two, { type: 'removeDevice', id: 'mixer' }, set('mixer-2', 'solo4', 0)));
  assert.ok(r.trackGain('keys') > 0);
  await r.close();
});

test('removing the project mixer hands the strips to the next one at once, and Undo hands them back, without editing the project', async () => {
  const r = rig();
  const edit = (command) => r.engine.setProject(applyProject(r.engine.project, command));
  edit({ type: 'track.set', id: 'keys', values: { gain: 0.42, pan: -0.5 } });
  edit({ type: 'track.set', id: 'drums', values: { mute: true } });
  edit({ type: 'master.set', values: { gain: 0.9 } });
  const project = r.engine.project;
  const two = run(r.rack, duplicateMixer, set('mixer-2', 'gain1', 0.1), set('mixer-2', 'master', 0.2), set('mixer-2', 'solo6', 1),
    cable('synth', 'out', 'mixer-2', 'ch1'), cable('mixer-2', 'master-out', 'eq', 'in'));
  r.play(two);
  assert.ok(!wired(r.engine.routing.master.output, r.runtime.getAdapter('mixer-2').outputs['master-out']));
  assert.ok(r.trackGain('keys') > 0);

  const alone = run(two, { type: 'removeDevice', id: 'mixer' });
  r.play(alone);
  assert.equal(r.sums('keys'), 1, 'not summed twice while the removed mixer fades out');
  assert.equal(r.runtime.getAdapter('mixer-2').inputs.ch1, r.engine.routing.strips.get('keys').input);
  assert.equal(r.trackGain('keys'), 0, 'its own solo now counts for the project strips');
  assert.ok(audible(r.engine.routing.strips.get('keys').output, r.context.destination));
  r.timers.flush();
  assert.equal(r.trackGain('keys'), 0, 'disposing of the old mixer does not undo that');
  assert.deepEqual([r.sums('keys'), r.engine.routing.master.input.inputs.size], [1, 1]);

  r.play(two);
  assert.equal(r.runtime.getAdapter('mixer').inputs.ch1, r.engine.routing.strips.get('keys').input);
  assert.notEqual(r.runtime.getAdapter('mixer-2').inputs.ch1, r.engine.routing.strips.get('keys').input);
  assert.equal(r.sums('keys'), 1);
  assert.equal(r.gainOf('mixer-2', 'ch1'), 0, 'its own channel 6 solo is local again');
  assert.equal(r.trackGain('keys'), 0.42);
  assert.deepEqual(r.edits, []);
  assert.deepEqual(r.engine.project, project);
  await r.close();
});

test('a mixer that gives the project back keeps its own master level', async () => {
  const r = rig();
  const master = r.engine.project.master.gain;
  const first = run(r.rack, duplicateMixer, set('mixer-2', 'master', master));
  r.play(run(first, { type: 'removeDevice', id: 'mixer' }));
  r.play(first);
  const own = [...r.runtime.getAdapter('mixer-2').inputs['aux1-return'].out.keys()][0].out.keys().next().value.out.keys().next().value;
  assert.equal(own.kind, 'gain');
  assert.equal(own.gain.value, master);
  await r.close();
});

test('removing and restoring the only mixer inside the fade does not double the mix', async () => {
  const r = rig();
  r.play(run(r.rack, { type: 'removeDevice', id: 'mixer' }));
  r.play(r.rack);
  assert.equal(r.sums('keys'), 1);
  r.timers.flush();
  assert.equal(r.sums('keys'), 1);
  assert.ok(audible(r.engine.routing.strips.get('keys').output, r.context.destination));
  await r.close();
});

test('an engine graph rebuild gives the new strips to the project mixer only', async () => {
  const r = rig();
  r.play(run(r.rack, duplicateMixer));
  r.engine._rebuildGraph();
  assert.deepEqual([r.sums('keys'), r.sums('drums'), r.engine.routing.master.input.inputs.size], [1, 1, 1]);
  assert.equal(r.runtime.getAdapter('mixer').inputs.ch1, r.engine.routing.strips.get('keys').input);
  await r.close();
});
