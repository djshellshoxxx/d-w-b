// Rack app: action registry (src/rack/app/actions.js): every action a device front can emit has a real handler. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createActions, collectActionNames, toolOfKind, PLUGIN_ACTION } from '../src/rack/app/actions.js';

function make({ writable = true } = {}) {
  const log = [];
  const notices = [];
  const controller = {
    project: { transport: { loop: false, metronome: false, beatsPerBar: 4 } },
    play: async () => log.push('play'), pause: () => log.push('pause'), stop: () => log.push('stop'), panic: () => log.push('panic'),
    newProject: async () => log.push('new'), save: async () => log.push('save'), exportWav: async () => log.push('export'),
    undo: async () => log.push('project-undo'), redo: async () => log.push('project-redo'), preview: async (...a) => log.push(['preview', ...a])
  };
  const session = {
    controller, get writable() { return writable; },
    perform: async (fn, options) => { log.push(['perform', options?.name ?? '', Boolean(options?.exclusive)]); await fn(); return true; },
    edit: async command => { log.push(['edit', command]); return true; }
  };
  const audio = { ensure: async () => { log.push('ensure'); return true; }, armInput: async id => { log.push(['arm', id]); return 'live'; }, releaseInput: id => log.push(['release', id]) };
  const sequencer = {};
  const ui = {
    get: () => sequencer, patch: (name, values) => { Object.assign(sequencer, values); log.push(['ui', name, values]); return true; },
    toggleNight: next => { log.push(['night', next]); return true; }, powerSequence: on => { log.push(['sequence', on]); return true; }
  };
  const plugins = { handleAction: async (...a) => { log.push(['plugin', ...a]); return true; } };
  const actions = createActions({
    session, audio, ui, notice: (message, severity) => notices.push({ message, severity }), plugins: () => plugins,
    openTool: (device, options) => log.push(['open', device.kind, options.popOut]), openStudio: section => log.push(['studio', section ?? null]),
    pickFile: kind => log.push(['pick', kind]), undoRedo: which => log.push(['undoRedo', which]), triggerDrum: (voice, velocity) => { log.push(['drum', voice, velocity]); return true; },
    popOutRequested: () => false
  });
  return { actions, log, notices, ui, sequencer };
}
const dev = (kind, id = kind) => ({ id, kind });

test('every action name the loaded fronts can emit has a handler for the kinds that emit it', async () => {
  const names = await collectActionNames();
  assert.ok(names.length > 20, 'the fronts expose their actions');
  const { actions } = make();
  for (const name of names) assert.equal(actions.has(name), true, `no handler for action "${name}"`);
  const devices = await import('../src/rack/devices/index.js');
  for (const [kind, mod] of Object.entries(devices.KINDS)) {
    for (const name of mod.ACTIONS ?? []) assert.equal(actions.has(name, kind), true, `${kind}: no handler for "${name}"`);
  }
});

test('bridge transport keys drive the controller; Play makes sure audio exists first', async () => {
  const { actions, log } = make();
  await actions.run(dev('bridge'), 'play');
  assert.deepEqual(log.slice(0, 3), [['perform', 'play', false], 'ensure', 'play']);
  await actions.run(dev('bridge'), 'pause');
  await actions.run(dev('bridge'), 'stop');
  await actions.run(dev('bridge'), 'panic');
  assert.deepEqual(log.filter(x => typeof x === 'string'), ['ensure', 'play', 'pause', 'stop', 'panic']);
});

test('toggle keys follow the key value; time signature stays within 3..7; project keys pick files or run exclusively', async () => {
  const { actions, log } = make();
  await actions.run(dev('bridge'), 'loop', { value: 1 });
  await actions.run(dev('bridge'), 'loop', { value: 0 });
  await actions.run(dev('bridge'), 'click');
  assert.deepEqual(log.filter(x => x[0] === 'edit').map(x => x[1].values), [{ loop: true }, { loop: false }, { metronome: true }]);
  log.length = 0;
  await actions.run(dev('bridge'), 'time-sig-down');
  await actions.run(dev('bridge'), 'time-sig-up');
  assert.deepEqual(log.map(x => x[1].values.beatsPerBar), [3, 5]);
  log.length = 0;
  await actions.run(dev('bridge'), 'new');
  await actions.run(dev('bridge'), 'open-project');
  await actions.run(dev('bridge'), 'attach-mix');
  await actions.run(dev('bridge'), 'checkpoints');
  await actions.run(dev('bridge'), 'undo');
  assert.deepEqual(log, [['perform', 'new', true], 'new', ['pick', 'project'], ['pick', 'mix'], ['studio', 'checkpoints'], ['undoRedo', 'undo']]);
});

test('open: Bridge opens the Studio dialog, other units open their tool close-up; release events do nothing', async () => {
  const { actions, log } = make();
  await actions.run(dev('bridge'), 'open');
  await actions.run(dev('mixer'), 'open');
  await actions.run(dev('mixer'), 'open', { value: 0 });
  assert.deepEqual(log, [['studio', null], ['open', 'mixer', false]]);
  assert.equal(toolOfKind('sequencer'), 'piano-roll');
  assert.equal(toolOfKind('power'), null);
});

test('synth audition and drum pads play real sound; a viewer cannot', async () => {
  const { actions, log, notices } = make();
  await actions.run(dev('synth'), 'audition', { value: 1 });
  await actions.run(dev('synth'), 'audition', { value: 0 });
  assert.deepEqual(log.filter(x => x[0] === 'preview'), [['preview', 60, 0.8, 0.5]]);
  log.length = 0;
  await actions.run(dev('drums'), 'trigger', { voice: 'snare', value: 1 });
  await actions.run(dev('drums'), 'trigger', { voice: 'snare', value: 0 });
  await actions.run(dev('drums'), 'trigger', { voice: 'cowbell', value: 1 });
  assert.deepEqual(log.filter(x => x[0] === 'drum'), [['drum', 'snare', 0.9]]);
  assert.equal(notices.length, 1, 'an unknown voice is reported, not played');
  const viewer = make({ writable: false });
  assert.equal(await viewer.actions.run(dev('drums'), 'trigger', { voice: 'kick', value: 1 }), false);
  assert.match(viewer.notices[0].message, /viewer/);
});

test('recorder keys arm the microphone honestly and open the close-up', async () => {
  const { actions, log } = make();
  await actions.run(dev('recorder', 'rec1'), 'rec');
  await actions.run(dev('recorder', 'rec1'), 'stop');
  assert.deepEqual(log, [['arm', 'rec1'], ['open', 'recorder', false], ['release', 'rec1']]);
});

test('sequencer unit: tools set page-only preferences, transport and undo go to the project', async () => {
  const { actions, log, sequencer } = make();
  await actions.run(dev('sequencer'), 'tool-draw', { value: 1 });
  await actions.run(dev('sequencer'), 'tool-erase', { value: 0 });
  assert.equal(sequencer.tool, 'draw', 'a toggle switching off does not select the tool');
  await actions.run(dev('sequencer'), 'snap');
  await actions.run(dev('sequencer'), 'snap');
  assert.equal(sequencer.snap, 2);
  await actions.run(dev('sequencer'), 'undo');
  assert.ok(log.some(x => x[0] === 'perform' && x[1] === 'undo'));
  assert.ok(log.includes('project-undo'));
});

test('power keys and plug-in host actions are routed; unknown actions are said out loud', async () => {
  const { actions, log, notices } = make();
  await actions.run(dev('power'), 'night-mode', { value: 1 });
  await actions.run(dev('power'), 'sequence', { value: 1 });
  await actions.run(dev('power'), 'sequence', { value: 0 });
  assert.deepEqual(log, [['night', true], ['sequence', true], ['sequence', false]]);
  log.length = 0;
  await actions.run(dev('plugin-wclap', 'wclap'), 'plugin-load', { pluginId: 'x' });
  assert.deepEqual(log, [['plugin', 'wclap', 'plugin-load', { pluginId: 'x' }]]);
  assert.equal(PLUGIN_ACTION.test('resume-audio'), true);
  assert.equal(PLUGIN_ACTION.test('format-disk'), false);
  assert.equal(await actions.run(dev('mixer'), 'self-destruct'), false);
  assert.match(notices.at(-1).message, /not wired/);
  assert.equal(await actions.run(null, 'play'), false);
});

test('a throwing handler becomes a notice, never an exception', async () => {
  const { actions, notices } = make();
  const bad = createActions({ ...{ session: { controller: {}, perform: async () => { throw new Error('boom'); }, edit: async () => true, writable: true }, audio: {}, ui: {}, notice: (m, s) => notices.push({ m, s }), plugins: () => null, openTool() {}, openStudio() {}, pickFile() {}, undoRedo() {}, triggerDrum: () => true } });
  assert.equal(await bad.run(dev('bridge'), 'save'), false);
  assert.deepEqual(notices.at(-1), { m: 'boom', s: 'error' });
  const none = createActions({ session: { controller: {} }, audio: {}, ui: {}, notice: (m, s) => notices.push({ m, s }), plugins: () => null, openTool() {}, openStudio() {}, pickFile() {}, undoRedo() {}, triggerDrum: () => true });
  assert.equal(await none.run(dev('bridge'), 'plugin-load'), false);
  assert.match(notices.at(-1).m, /plug-in host/);
  void actions;
});
