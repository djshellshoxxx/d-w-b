// MIDI from the engine to a plugin in the rack: each jack carries its own part, and no note is left sounding when its cable, its source or the
// plugin itself goes out of the path. Real engine, runtime and plugin adapter; only the plugin is a fake that keeps count of its notes. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FALLBACK_DEPS, RackRuntime } from '../src/rack/audio/index.js';
import { getKind } from '../src/rack/core/device-kinds.js';
import { AudioEngine } from '../src/core/engine.js';
import { createProject } from '../src/core/project.js';
import { FakeContext, createManualTimers } from './rack-audio-fake.js';

const PLUGIN = { adapter: 'wclap', pluginId: 'app.daewaeb.synth', version: '0.1.0', assetSha256: 'a'.repeat(64) };
const device = (id, kind, extra = {}) => ({ id, kind, params: {}, ...extra });
const cable = (id, from, port, to, toPort = 'midi-in') => ({ id, from: { device: from, port }, to: { device: to, port: toPort } });
const NOTES_OFF = channel => [0xb0 | channel, 123, 0];

/** A rack with a sequencer (or two) and one plugin. `midi` lists the cables into the plugin as [source, port]. */
const rack = ({ midi = [['seq', 'midi-out']], bypass = [], without = [] } = {}) => {
  const devices = [device('seq', 'sequencer'), device('seq2', 'sequencer'), device('plug', 'plugin-wclap', { plugin: PLUGIN }), device('mon', 'monitor')]
    .filter(d => !without.includes(d.id)).map(d => ({ ...d, bypassed: bypass.includes(d.id) }));
  return {
    version: 1, view: 'front', selection: [], cabinets: [{ id: 'c', slots: devices.map(d => d.id) }], devices,
    cables: [...midi.map(([from, port], i) => cable(`m${i}`, from, port, 'plug')), cable('a', 'plug', 'out', 'mon', 'in')],
  };
};

const note = (beat, pitch, duration) => ({ id: `n${beat}-${pitch}`, beat, pitch, duration, velocity: 1 });
const hit = (beat, voice) => ({ beat, voice, velocity: 1 });

/** The rack editor lets a MIDI input take one cable. A test that patches two hands the runtime a state from elsewhere, without that rule. */
const LOOSE = { ...FALLBACK_DEPS, getKind };

async function rig(t, { notes = [], drums = [], bpm = 120, settings = {}, deps } = {}, state = rack()) {
  const context = new FakeContext();
  const engine = new AudioEngine();
  const base = createProject();
  const project = values => ({ ...base, notes, drums, transport: { ...base.transport, loop: false, bpm }, settings: { ...base.settings, ...settings }, ...values });
  engine.setProject(project());
  const sent = [], held = new Set();
  const plugin = {
    node: context.createGain(), kind: 'wclap', params: [], status: { state: 'ready' }, dispose() {},
    send([status, d1, d2], time) {
      sent.push({ data: [status, d1, d2], time });
      const type = status & 0xf0, key = `${status & 15}:${d1}`;
      if (type === 0x90 && d2 > 0) held.add(key);
      else if (type === 0x80 || type === 0x90) held.delete(key);
      else if (type === 0xb0 && d1 === 123) for (const other of [...held]) if (other.startsWith(`${status & 15}:`)) held.delete(other);
    },
  };
  const runtime = new RackRuntime({ context, engine, state, deps, timers: createManualTimers(), services: { loadPlugin: async () => plugin } });
  await runtime.getAdapter('plug').whenSettled();
  clearInterval(engine._timer);
  t.after(async () => { runtime.dispose(); await engine.close(); });
  /** Advance the audio clock in scheduler steps. */
  const run = seconds => { for (let left = Math.round(seconds / 0.025); left > 0; left--) { context.currentTime += 0.025; engine._tick(); } };
  const messages = () => sent.map(message => message.data);
  return { context, engine, runtime, sent, held, plugin, project, run, messages };
}

const LONG = { notes: [note(0, 60, 4)] }; // Two seconds.

test('a note is held until its own note-off when nothing changes', async t => {
  const r = await rig(t, LONG);
  await r.engine.start();
  r.run(0.5);
  assert.deepEqual([...r.held], ['0:60']);
  r.run(2);
  assert.deepEqual(r.messages(), [[0x90, 60, 127], [0x80, 60, 0]]);
});

for (const [name, change] of [
  ['its MIDI cable is pulled', { midi: [] }],
  ['the cable moves to the other jack', { midi: [['seq', 'midi-out-drums']] }],
  ['the sequencer is bypassed', { bypass: ['seq'] }],
  ['the sequencer is removed', { midi: [], without: ['seq'] }],
]) {
  test(`a held note is released at once when ${name}, and Stop and Panic add nothing to the unpatched plugin`, async t => {
    const r = await rig(t, LONG);
    await r.engine.start();
    r.run(0.5);
    r.runtime.apply(rack(change));
    assert.deepEqual(r.messages(), [[0x90, 60, 127], NOTES_OFF(0)]);
    assert.equal(r.sent.at(-1).time, r.context.currentTime, 'on the audio clock, now');
    assert.equal(r.held.size, 0);
    if (change.midi?.length) return;
    r.engine.stop();
    r.engine.panic();
    assert.equal(r.sent.length, 2);
  });
}

test('a bypassed plugin still gets the release: un-bypassing later brings no old note back', async t => {
  for (const end of ['stop', 'panic', 'note']) {
    const r = await rig(t, { notes: [note(0, 60, 1), note(3, 64, 1)] });
    await r.engine.start();
    r.run(0.3);
    r.runtime.apply(rack({ bypass: ['plug'] }));
    if (end === 'note') r.run(1.4); else r.engine[end]();
    assert.equal(r.held.size, 0, end);
    assert.equal(r.messages().filter(([status]) => status === 0x90).length, 1, `${end}: no new note starts while bypassed`);
    r.runtime.apply(rack());
    assert.equal(r.held.size, 0, `${end}, after un-bypass`);
  }
});

test('nothing is sent when nothing is held: unpatching a silent plugin, or a jack whose notes are over', async t => {
  const r = await rig(t, { notes: [note(0, 60, 0.5)], drums: [hit(0, 'kick')] });
  r.runtime.apply(rack({ midi: [] }));
  assert.deepEqual(r.messages(), []);
  r.runtime.apply(rack());
  await r.engine.start();
  r.run(1);
  assert.equal(r.sent.length, 2);
  r.runtime.apply(rack({ midi: [] }));
  assert.equal(r.sent.length, 2);
});

test('losing one of two jacks releases only the notes of that jack', async t => {
  const both = { midi: [['seq', 'midi-out'], ['seq', 'midi-out-drums']] };
  const r = await rig(t, { notes: [note(0, 60, 4)], drums: [hit(0, 'kick')], deps: LOOSE }, rack(both));
  await r.engine.start();
  r.run(0.05);
  assert.deepEqual([...r.held].sort(), ['0:60', '9:36']);
  r.runtime.apply(rack({ midi: [['seq', 'midi-out']] }));
  assert.deepEqual(r.sent.slice(2).map(message => message.data), [NOTES_OFF(9)]);
  assert.deepEqual([...r.held], ['0:60']);
  r.runtime.apply(rack({ midi: [] }));
  assert.equal(r.held.size, 0);
});

test('pulling one jack does not send the notes of the other one again', async t => {
  const r = await rig(t, { notes: [note(0, 60, 4)], drums: [hit(0, 'kick'), hit(0.1, 'snare')], deps: LOOSE }, rack({ midi: [['seq', 'midi-out'], ['seq', 'midi-out-drums']] }));
  r.plugin.midiAhead = true;
  await r.engine.start();
  const hits = () => r.sent.filter(({ data }) => data[0] === 0x99).map(({ data }) => data[1]);
  while (!hits().length) r.run(0.025);
  assert.ok(r.sent.at(-1).time > r.context.currentTime, 'sent ahead: not due yet');
  r.runtime.apply(rack({ midi: [['seq', 'midi-out-drums']] }));
  r.run(0.5);
  assert.deepEqual(hits(), [36, 38], 'each drum once');
});

test('a second cable that still carries the notes keeps them; a note is released when the last one goes', async t => {
  const r = await rig(t, { ...LONG, deps: LOOSE }, rack({ midi: [['seq', 'midi-out'], ['seq2', 'midi-out']] }));
  await r.engine.start();
  r.run(0.5);
  assert.deepEqual(r.messages(), [[0x90, 60, 127]], 'two sequencers play one project: every message arrives once');
  r.runtime.apply(rack({ midi: [['seq2', 'midi-out']] }));
  assert.deepEqual([...r.held], ['0:60']);
  assert.equal(r.sent.length, 1);
  r.runtime.apply(rack({ midi: [] }));
  assert.equal(r.held.size, 0);
});

test('overlapping notes of one pitch, and a note that began while the plugin was bypassed, do not hide a held one', async t => {
  const r = await rig(t, { notes: [note(0, 60, 1), { ...note(0.5, 60, 3), id: 'b' }, note(1.5, 64, 1)] });
  await r.engine.start();
  r.run(0.6); // Both have started and the first is over.
  r.plugin.send = ([status, d1, d2], time) => { r.sent.push({ data: [status, d1, d2], time }); };
  r.runtime.apply(rack({ midi: [] }));
  assert.deepEqual(r.messages().at(-1), NOTES_OFF(0));
  const s = await rig(t, { notes: [note(0, 60, 4), { ...note(1, 60, 1), id: 'b' }] });
  await s.engine.start();
  s.run(0.3);
  s.runtime.apply(rack({ bypass: ['plug'] }));
  s.run(0.4);
  s.runtime.apply(rack());
  s.run(0.1);
  s.runtime.apply(rack({ midi: [] }));
  assert.deepEqual(s.messages(), [[0x90, 60, 127], NOTES_OFF(0)]);
});

test('an injected note is released when the device it came from goes away', async t => {
  const r = await rig(t, { deps: LOOSE }, rack({ midi: [['seq', 'midi-out'], ['seq2', 'midi-out']] }));
  r.runtime.sendMidi('seq2', { status: 0x90, d1: 50, d2: 80, t: 0 });
  r.runtime.apply(rack());
  assert.deepEqual(r.messages(), [[0x90, 50, 80], NOTES_OFF(0)]);
});

test('MIDI out carries the melody and Drums out the drums, each with its own all-notes-off', async t => {
  const song = { notes: [note(0, 72, 0.5)], drums: [hit(1, 'kick'), hit(2, 'snare'), hit(3, 'hat')] };
  const play = async (...ports) => {
    const r = await rig(t, { ...song, deps: LOOSE }, rack({ midi: ports.map(port => ['seq', port]) }));
    assert.deepEqual(r.runtime.getReport().midiRoutes.find(route => route.to === 'plug')?.from, ports.length ? ['seq'] : undefined, 'routes still name devices');
    await r.engine.start();
    r.run(1.9);
    r.engine.preview(50, 1, 5);
    await new Promise(resolve => setTimeout(resolve, 0));
    r.run(0.1);
    r.engine.stop();
    return r.messages();
  };
  const melody = [[0x90, 72, 127], [0x80, 72, 0], [0x90, 50, 127], NOTES_OFF(0)];
  const drums = [36, 38, 42].flatMap(pitch => [[0x99, pitch, 127], [0x89, pitch, 0]]).concat([NOTES_OFF(9)]);
  assert.deepEqual(await play('midi-out'), melody);
  assert.deepEqual(await play('midi-out-drums'), drums);
  const both = await play('midi-out', 'midi-out-drums');
  assert.equal(both.length, melody.length + drums.length, 'both jacks: everything, once');
});

test('Panic always says all notes off, Stop only when something can sound', async t => {
  const r = await rig(t, {});
  const log = [];
  r.engine.addEventListener('midi', event => log.push(event.detail.data));
  r.engine.stop();
  assert.deepEqual(log, []);
  r.engine.panic();
  assert.deepEqual(log, [NOTES_OFF(0), NOTES_OFF(9)]);
  assert.deepEqual(r.messages(), [NOTES_OFF(0)]);
  await r.engine.start();
  await r.engine.preview(60, 1, 1);
  log.length = 0;
  r.engine.panic();
  assert.deepEqual(log, [NOTES_OFF(0), NOTES_OFF(9)], 'once, not twice');
});

test('a listener that answers all notes off with Panic does not run for ever', async t => {
  const r = await rig(t, {});
  const log = [];
  r.engine.addEventListener('midi', event => {
    log.push(event.detail.data);
    if (log.length < 20) r.engine.panic(); // Without the limit a fault would hang the test.
  });
  r.engine.panic();
  assert.deepEqual(log, [NOTES_OFF(0), NOTES_OFF(9)]);
  await r.engine.preview(60, 1, 1);
  log.length = 0;
  r.engine.panic();
  assert.ok(log.some(data => data[0] === 0xb0) && log.some(data => data[0] === 0xb9), 'both channels, also with a note to cancel');
  log.length = 0;
  r.engine.panic();
  assert.deepEqual(log, [NOTES_OFF(0), NOTES_OFF(9)], 'and the next Panic works');
});
