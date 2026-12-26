// Rack app: SessionHost (src/rack/app/session-host.js) against a fake BridgeController. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionHost, availability, peerEntries, formatMidi, GESTURE_MS, ERROR_STATUS } from '../src/rack/app/session-host.js';
import { BridgeController } from '../src/core/bridge-controller.js';

class FakeController extends EventTarget {
  constructor() {
    super();
    this.project = { transport: { bpm: 120, loop: false }, tracks: [{ id: 'keys', gain: 0.5 }] };
    this.revision = 0; this.history = []; this.future = [];
    this.writable = true; this.migrating = false; this.dirty = false; this.hasAttachedMix = false;
    this.store = {}; this.combinedStore = this.store; this.legacyStore = {};
    this.snapshots = { latest: null, previous: null };
    this.statusText = 'Ready.'; this.saveStatus = 'Not yet saved';
    this.host = { active: true, peers: new Map(), disconnect() {} };
    this.calls = []; this.closed = false; this.initFail = null;
  }
  get undoDepth() { return this.history.length; }
  get redoDepth() { return this.future.length; }
  async init() { if (this.initFail) throw this.initFail; this.calls.push('init'); }
  getStats() { return { state: 'idle', playing: false, beat: 0 }; }
  hasRecoveryBackup(which) { return which === 'latest' && this.rescue === true; }
  canMigrateRecovery() { return false; }
  async dispatch(command) {
    if (!this.writable) throw new Error('This Bridge is a viewer.');
    const next = { ...this.project, transport: { ...this.project.transport, ...command.values } };
    if (JSON.stringify(next) === JSON.stringify(this.project)) return;
    this.history.push(this.project); this.future = []; this.project = next; this.revision++;
    this.dispatchEvent(new Event('change'));
  }
  async undo() { this.future.push(this.project); this.project = this.history.pop(); this.revision++; this.dispatchEvent(new Event('change')); }
  close() { this.closed = true; }
}

const make = (extra = {}) => {
  const controller = new FakeController();
  let t = 0;
  const host = new SessionHost({ session: 'qa', create: () => controller, now: () => t, ...extra });
  const advance = ms => { t += ms; };
  return { controller, host, advance };
};

test('start() reaches ready, reports the controller status once and refuses nothing', async () => {
  const { controller, host } = make();
  const notices = [];
  host.addEventListener('notice', event => notices.push(event.detail));
  await host.start();
  assert.equal(host.ready, true);
  assert.equal(host.owner, true);
  assert.deepEqual(notices, [{ message: 'Ready.', severity: 'info' }]);
  controller.statusText = 'Recovery save failed: disk full';
  controller.dispatchEvent(new Event('status'));
  assert.deepEqual(notices.at(-1), { message: 'Recovery save failed: disk full', severity: 'error' });
});

test('a claim that ends as the last one did is answered once more, other actions repeat nothing', async () => {
  const { controller, host } = make();
  await host.start();
  const notices = [];
  host.addEventListener('notice', event => notices.push(event.detail.message));
  const report = () => { controller.statusText = 'Bridge recovery unavailable: lost.'; controller.dispatchEvent(new Event('status')); };
  report();
  await host.perform(report, { name: 'save' });
  assert.equal(notices.length, 1);
  await host.perform(report, { name: 'claim', exclusive: true });
  await host.perform(report, { name: 'claim', exclusive: true });
  assert.equal(notices.length, 3);
});

test('a controller that cannot start leaves the page usable and says why', async () => {
  const { controller, host } = make();
  controller.initFail = new Error('locks denied');
  const notices = [];
  host.addEventListener('notice', event => notices.push(event.detail));
  await host.start();
  assert.equal(host.ready, false);
  assert.deepEqual(notices[0], { message: 'locks denied', severity: 'error' });
  assert.equal(host.can().play, false);
});

test('availability: viewer, migration, replacement and attached mix switch the right controls off', async () => {
  const { controller, host } = make();
  await host.start();
  assert.equal(host.can().play, true);
  controller.writable = false;
  const viewer = host.can();
  assert.deepEqual([viewer.edit, viewer.play, viewer.save, viewer.panic, viewer.undo, viewer.claim], [false, false, false, false, false, true]);
  controller.writable = true;
  controller.migrating = true;
  assert.deepEqual([host.can().edit, host.can().claim], [false, false]);
  controller.migrating = false;
  controller.hasAttachedMix = true;
  const mixed = host.can();
  // #62's native-speed media-loop path is available while project-only save
  // remains guarded against dropping attached originals.
  assert.deepEqual([mixed.loop, mixed.save, mixed.detachMix], [true, false, true]);
  controller.hasAttachedMix = false;
  controller.rescue = true;
  assert.equal(host.can()['rescue-latest'], true);
  assert.equal(availability(null, { ready: false }).play, false);
  assert.equal(availability(controller, { ready: true, replacing: true }).edit, false);
});

test('perform: one run per control, exclusive blocks others, errors become notices', async () => {
  const { host } = make();
  await host.start();
  const notices = [];
  host.addEventListener('notice', event => notices.push(event.detail));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = host.perform(() => gate, { name: 'save' });
  assert.equal(host.isPending('save'), true);
  assert.equal(await host.perform(() => {}, { name: 'save' }), false, 'second request on a busy control is ignored');
  release();
  assert.equal(await first, true);
  assert.equal(host.isPending('save'), false);
  const slow = host.perform(() => gate, { name: 'open', exclusive: true });
  assert.equal(host.can().edit, false, 'replacing blocks edits');
  assert.equal(await host.perform(() => {}, { name: 'new', exclusive: true }), false);
  await slow;
  assert.equal(host.can().edit, true);
  assert.equal(await host.perform(() => { throw new Error('Mix file is outside supported limits.'); }), false);
  assert.deepEqual(notices.at(-1), { message: 'Mix file is outside supported limits.', severity: 'error' });
  const settled = [];
  host.addEventListener('settled', event => settled.push(event.detail));
  await host.perform(() => {}, { name: 'x' });
  assert.deepEqual(settled, [{ name: 'x', ok: true }]);
});

test('edit: one knob gesture is one project undo step; a pause or another control starts a new step', async () => {
  const { controller, host, advance } = make();
  await host.start();
  await host.edit({ type: 'transport.set', values: { bpm: 121 } }, 'k');
  advance(50);
  await host.edit({ type: 'transport.set', values: { bpm: 122 } }, 'k');
  advance(50);
  await host.edit({ type: 'transport.set', values: { bpm: 123 } }, 'k');
  assert.equal(controller.project.transport.bpm, 123);
  assert.equal(controller.undoDepth, 1, 'three moves, one undo step');
  await controller.undo();
  assert.equal(controller.project.transport.bpm, 120, 'undo restores the value from before the gesture');
  await controller.dispatch({ type: 'transport.set', values: { bpm: 130 } });
  advance(GESTURE_MS + 1);
  await host.edit({ type: 'transport.set', values: { bpm: 131 } }, 'k');
  assert.equal(controller.undoDepth, 2, 'after a pause the next move is a new step');
  await host.edit({ type: 'transport.set', values: { bpm: 140 } }, 'other');
  assert.equal(controller.undoDepth, 3, 'a different control is a new step');
});

test('edit: a gesture that passes back through its start value never undoes the edit before it', async () => {
  const { controller, host, advance } = make();
  await host.start();
  await controller.dispatch({ type: 'transport.set', values: { loop: true } }); // A, unrelated to the knob
  const bpm = async value => { await host.edit({ type: 'transport.set', values: { bpm: value } }, 'k'); advance(50); };
  await bpm(124);
  assert.equal(controller.undoDepth, 2);
  await bpm(120); // back at the start: the knob's own step is gone, A is the newest one
  assert.deepEqual([controller.project.transport, controller.undoDepth], [{ bpm: 120, loop: true }, 1]);
  await bpm(123);
  assert.deepEqual(controller.project.transport, { bpm: 123, loop: true }, 'A survives the rest of the drag');
  assert.equal(controller.undoDepth, 2, 'A and one step for the rest of the gesture');
  await bpm(122);
  assert.equal(controller.undoDepth, 2, 'later moves still coalesce');
  await controller.undo();
  assert.deepEqual(controller.project.transport, { bpm: 120, loop: true });
  await controller.undo();
  assert.deepEqual(controller.project.transport, { bpm: 120, loop: false });
});

test('edit: three quick clicks on a mute key keep the project that was just opened', async t => {
  const previous = globalThis.document;
  globalThis.document = new EventTarget();
  // Production controller, history and file reader; only election and browser storage are left out.
  const bridge = new BridgeController('gesture-open');
  bridge.engine.setProject(bridge.project);
  bridge.init = async () => bridge;
  bridge.writable = true;
  bridge.checkpoint = async () => {};
  bridge.queueSave = () => {};
  t.after(async () => {
    await bridge.close().catch(() => {});
    if (previous === undefined) delete globalThis.document; else globalThis.document = previous;
  });
  const { host, advance } = make({ create: () => bridge });
  await host.start();
  const original = structuredClone(bridge.project);
  const song = { ...structuredClone(original), name: 'Loaded Song', notes: original.notes.slice(0, 3) };
  assert.equal(await host.perform(() => bridge.load(new Blob([JSON.stringify(song)])), { name: 'open', exclusive: true }), true);
  assert.deepEqual(bridge.project, song);
  const muted = () => bridge.project.tracks.find(track => track.id === 'keys').mute;
  for (const mute of [true, false, true]) {
    assert.equal(await host.edit({ type: 'track.set', id: 'keys', values: { mute } }, 'track:keys:mute'), true);
    advance(200);
    assert.equal(muted(), mute);
    assert.deepEqual([bridge.project.name, bridge.project.notes.length], ['Loaded Song', 3], `opened project kept at mute ${mute}`);
  }
  assert.equal(bridge.undoDepth, 2, 'the opened project and one mute step');
  await bridge.undo();
  assert.deepEqual(bridge.project, song);
  await bridge.undo();
  assert.deepEqual(bridge.project, original);
  await bridge.redo();
  assert.deepEqual(bridge.project, song, 'redo brings the opened project back');
});

test('edit: queued edits run in order and never interleave their undo', async () => {
  const { controller, host } = make();
  await host.start();
  const runs = [];
  for (let bpm = 101; bpm <= 119; bpm++) runs.push(host.edit({ type: 'transport.set', values: { bpm } }, 'drag'));
  await Promise.all(runs);
  assert.equal(controller.project.transport.bpm, 119);
  assert.equal(controller.undoDepth, 1);
});

test('edit on a viewer page is refused with the controller message and changes nothing', async () => {
  const { controller, host } = make();
  await host.start();
  controller.writable = false;
  const notices = [];
  host.addEventListener('notice', event => notices.push(event.detail));
  assert.equal(await host.edit({ type: 'transport.set', values: { bpm: 90 } }, 'k'), false);
  assert.equal(controller.project.transport.bpm, 120);
  assert.match(notices.at(-1).message, /viewer/);
});

test('MIDI: bounded log, per-second rate, freeze and clear; garbage is ignored', async () => {
  const { controller, host, advance } = make();
  await host.start();
  const send = detail => controller.dispatchEvent(new CustomEvent('midi', { detail }));
  send({ data: [0x90, 60, 100], timestamp: 12.5, source: 'keys' });
  send({ data: [0x90, 300, 100], timestamp: 1, source: 'bad' });
  send({ data: 'x' });
  send(null);
  assert.equal(host.midiTotal, 1);
  assert.deepEqual(formatMidi(host.midiLog[0]), { time: '12.500', bytes: '90 3C 64', source: 'keys' });
  for (let i = 0; i < 20; i++) send({ data: [0x80, 60, 0], timestamp: i, source: 'keys' });
  assert.equal(host.midiLog.length, 8);
  assert.equal(host.midiRate(), 21);
  advance(1500);
  assert.equal(host.midiRate(), 0);
  host.freezeMidi(true);
  assert.equal(host.midiFrozen, true);
  host.clearMidi();
  assert.equal(host.midiTotal, 0);
  assert.equal(formatMidi({ data: [1], timestamp: NaN, source: 's' }).time, '—');
});

test('peers are summarised from the handshake only, and only while this page owns the session', async () => {
  const { controller, host } = make();
  await host.start();
  controller.host.peers.set('a', { id: 'a', kind: 'mixer', state: 'connected', lastSeen: 5, commands: 2, midiEvents: 1 });
  assert.deepEqual(host.peers(), [{ id: 'a', kind: 'mixer', state: 'connected', lastSeen: 5, commands: 2, midiEvents: 1 }]);
  controller.host.active = false;
  assert.deepEqual(host.peers(), []);
  assert.deepEqual(peerEntries(null, true), []);
});

test('unload guard: unsaved project work, a running action or a migration; never after dispose', async () => {
  const { controller, host } = make();
  assert.equal(host.hasUnsavedWork(), false, 'not started');
  await host.start();
  assert.equal(host.hasUnsavedWork(), false);
  controller.dirty = true;
  assert.equal(host.hasUnsavedWork(), true);
  controller.writable = false;
  assert.equal(host.hasUnsavedWork(), false, 'a viewer has nothing to lose');
  controller.writable = true; controller.dirty = false;
  controller.store = { needsRewrite: true };
  assert.equal(host.hasUnsavedWork(), true, 'the browser lost the attached mix and only this page has it');
  controller.store.needsRewrite = false;
  assert.equal(host.hasUnsavedWork(), false);
  let release;
  const running = host.perform(() => new Promise(resolve => { release = resolve; }), { name: 'save' });
  assert.equal(host.hasUnsavedWork(), true);
  release();
  await running;
  host.dispose();
  assert.equal(controller.closed, true);
  assert.equal(host.hasUnsavedWork(), false);
  assert.equal(await host.perform(() => {}), false);
});

test('error status wording matches the old Bridge page rule', () => {
  for (const text of ['Recovery save failed: x', 'Storage unavailable', 'Peer did not respond', 'Invalid project']) assert.equal(ERROR_STATUS.test(text), true, text);
  for (const text of ['Ready.', 'New project opened. Playback is stopped.']) assert.equal(ERROR_STATUS.test(text), false, text);
});
