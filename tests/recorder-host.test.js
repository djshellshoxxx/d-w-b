// Rack recorder host (src/rack/app/recorder-host.js) and the take-to-project helpers (recorder-attach.js), with fake
// audio, session, controller and stores: arm then record then stop, telemetry, commit to the recovery record and to the
// project mix (one project edit per take), every failure path, and the honest wording (plain capture, not an overdub). MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RecorderHost, patchedInputs, DOWNLOAD_ACTION } from '../src/rack/app/recorder-host.js';
import { buildMixWithTake, takeName, whyCannotAttach, RACK_MIX_NAME } from '../src/rack/app/recorder-attach.js';
import { deviceTelemetry } from '../src/rack/app/live.js';
import { sanitizeLive } from '../src/rack/devices/live-contract.js';
import { decodeMediaMix, encodeMediaMix } from '../src/core/media-mix.js';
import { RecorderTake } from '../src/core/recorder-take.js';
import { decodePcm16Wav } from '../src/core/media.js';
import { FakeContext, FakeNode, fakeEnv, chunk, settle, memoryStores, CAPTURE_WATCH } from './recorder-fakes.js';

const DEVICE = { id: 'rec', kind: 'recorder' };

function setup(options = {}) {
  const context = new FakeContext({ sampleRate: options.sampleRate ?? 48000 });
  const tap = new FakeNode('tap');
  const sim = fakeEnv({ context });
  const stores = memoryStores();
  Object.assign(stores.recovery, options.recovery ?? {});
  Object.assign(stores.drafts, options.drafts ?? {});
  const notices = [];
  const mic = {};
  const calls = { arm: 0, release: 0, edits: 0, downloads: [], attaches: 0 };
  const state = { devices: [{ id: 'rec', kind: 'recorder' }], cables: options.cables ?? [] };
  const audio = {
    context,
    runtime: { getAdapter: id => (id === 'rec' && !options.noAdapter ? { tap } : null) },
    micStatus: () => ({ ...mic }),
    ensure: async () => true,
    armInput: async id => { calls.arm++; mic[id] = options.armResult ?? 'live'; return mic[id]; },
    releaseInput: id => { calls.release++; mic[id] = 'idle'; }
  };
  const combined = {};
  const controller = {
    store: options.legacyStore ? {} : combined, combinedStore: combined, migrating: false,
    project: { transport: { loop: Boolean(options.loop) } }, mediaBytes: options.mediaBytes ?? null, undoDepth: 0,
    captureCheckpoint() { return { project: this.project, mediaBytes: this.mediaBytes }; },
    async attachMix(file) {
      calls.attaches++;
      if (options.refuseAttach) throw new Error('The project or connection changed while saving. Please try again.');
      this.mediaBytes = await file.arrayBuffer();
      this.undoDepth++;
    }
  };
  const session = {
    writable: options.writable !== false, controller,
    can: () => ({ attachMix: options.busy ? false : true }),
    perform: async (fn, opts) => { try { await fn(); return true; } catch (error) { notices.push({ message: error.message, severity: 'error', source: 'session' }); return false; } }
  };
  const host = new RecorderHost({
    audio, session, getState: () => state,
    notify: (message, severity, extra) => notices.push({ message, severity, ...extra }),
    onProjectEdit: () => { calls.edits++; },
    createStores: () => stores, captureEnv: sim.env,
    download: (blob, name) => calls.downloads.push({ blob, name })
  });
  const node = () => sim.world.nodes[sim.world.nodes.length - 1];
  return { host, sim, stores, notices, mic, calls, state, audio, controller, session, tap, context, node };
}

/** Arm, start, record `chunks` chunks, press Stop and let the commit finish. */
async function record(h, { chunks = 3, value = 0.4, reason = 'stopped' } = {}) {
  if (!h.mic.rec || h.mic.rec !== 'live') await h.host.rec(DEVICE);
  await h.host.rec(DEVICE);
  await settle();
  for (let i = 0; i < chunks; i++) h.node().port.emit({ type: 'pcm', channels: chunk(2048, value) });
  if (reason === 'stopped') { h.host.stop(DEVICE); h.node().port.emit({ type: 'end', reason: 'stopped' }); }
  await settle(12);
}
const messages = h => h.notices.map(n => n.message);

test('the first Rec press arms the microphone; the second records; telemetry is read from the capture', async () => {
  const h = setup();
  assert.equal(await h.host.rec(DEVICE), true);
  assert.equal(h.calls.arm, 1);
  assert.match(messages(h).at(-1), /Microphone armed\. Press Rec again/);
  assert.equal(h.sim.world.nodes.length, 0, 'arming does not record');
  assert.deepEqual(h.host.snapshots().rec, { inputs: 1 });
  await h.host.rec(DEVICE);
  await settle();
  assert.equal(h.calls.arm, 1, 'a hot microphone is not requested again');
  const node = h.node();
  assert.ok(h.tap.targets.has(node), 'the worklet listens to the unit\'s own tap');
  node.port.emit({ type: 'pcm', channels: [new Float32Array(2048).fill(0.5), new Float32Array(2048).fill(0.25)] });
  const t = h.host.snapshots().rec;
  assert.equal(t.state, 'recording');
  assert.equal(t.channels, 2);
  assert.ok(Math.abs(t.elapsedSec - 2048 / 48000) < 1e-9);
  assert.equal(t.peakL, 0.5);
  assert.equal(t.peakR, 0.25);
  assert.equal(t.peak, 0.5);
  assert.equal(t.inputs, 1);
  assert.equal(h.host.report().phase, 'recording');
  // The level is the loudest chunk since the last read (a chunk is shorter than the faceplate's refresh), then held.
  node.port.emit({ type: 'pcm', channels: [new Float32Array(2048).fill(0.8), new Float32Array(2048).fill(0.1)] });
  node.port.emit({ type: 'pcm', channels: [new Float32Array(2048).fill(0.05), new Float32Array(2048).fill(0.02)] });
  const loud = h.host.snapshots().rec;
  assert.equal(loud.peakL, Math.fround(0.8));
  assert.equal(loud.peakR, Math.fround(0.1));
  assert.equal(h.host.snapshots().rec.peakL, Math.fround(0.8), 'held while no new chunk arrives');
  node.port.emit({ type: 'pcm', channels: [new Float32Array(2048).fill(0.05), new Float32Array(2048).fill(0.02)] });
  assert.equal(h.host.snapshots().rec.peakL, Math.fround(0.05), 'the next read shows the newer, quieter chunks');
  const clean = sanitizeLive('recorder', t);
  assert.deepEqual(clean, t, 'every field the host reports survives the live contract');
  assert.equal(await h.host.rec(DEVICE), true, 'Rec while recording does nothing');
  assert.equal(h.sim.world.nodes.length, 1);
});

test('Stop commits one take to the recovery record and to the project mix: one project edit', async () => {
  const h = setup();
  await record(h, { chunks: 4, value: 0.5 });
  assert.equal(h.stores.recovery.saves, 1);
  assert.equal(h.calls.attaches, 1);
  assert.equal(h.controller.undoDepth, 1, 'a committed take is one project edit');
  assert.equal(h.calls.edits, 1, 'the undo domain is told about the project edit');
  const mix = decodeMediaMix(h.controller.mediaBytes);
  assert.equal(mix.name, RACK_MIX_NAME);
  assert.equal(mix.tracks.length, 1);
  assert.equal(mix.tracks[0].name, 'Rack take 1');
  assert.equal(mix.tracks[0].audio.channels[0].length, 4 * 2048);
  assert.ok(Math.abs(mix.tracks[0].audio.channels[0][0] - 0.5) < 1e-3, 'the project holds the audio that was captured');
  assert.equal(mix.tracks[0].gain, 1);
  assert.equal(mix.tracks[0].pan, 0);
  const report = h.host.report();
  assert.equal(report.lastTake.committed, true);
  assert.equal(report.lastTake.attached, true);
  assert.equal(report.lastTake.frames, 4 * 2048);
  assert.ok(report.lastTake.peak > 0.49);
  assert.ok(messages(h).some(m => /attached to the project as "Rack take 1"/.test(m) && /no latency alignment/.test(m)));
  assert.ok(messages(h).every(m => !/overdub|aligned recording/i.test(m)), 'the rack never claims an aligned overdub');
  assert.equal(h.host.snapshots().rec.state, 'stopped');
  assert.ok(h.host.snapshots().rec.elapsedSec > 0.1);
  // A second take joins the same mix, again as one edit.
  await record(h, { chunks: 2, value: 0.2 });
  const two = decodeMediaMix(h.controller.mediaBytes);
  assert.deepEqual(two.tracks.map(x => x.name), ['Rack take 1', 'Rack take 2']);
  assert.equal(h.controller.undoDepth, 2);
  assert.equal(h.stores.recovery.saves, 2);
});

test('a cabled input records without the microphone; Stop on an idle unit lets the microphone go', async () => {
  const h = setup({ cables: [{ id: 'c1', from: { device: 'synth', port: 'out' }, to: { device: 'rec', port: 'in' } }] });
  assert.equal(patchedInputs(h.state, 'rec'), 1);
  assert.equal(h.host.snapshots().rec.inputs, 1);
  await h.host.rec(DEVICE);
  await settle();
  assert.equal(h.calls.arm, 0, 'no permission prompt for a cable');
  assert.equal(h.host.report().phase, 'recording');
  h.node().port.emit({ type: 'pcm', channels: chunk(2048, 0.3) });
  h.host.stop(DEVICE);
  h.node().port.emit({ type: 'end', reason: 'stopped' });
  await settle(12);
  assert.equal(h.stores.recovery.saves, 1);
  assert.equal(h.calls.release, 0, 'ending a take does not drop the input');
  h.host.stop(DEVICE);
  assert.equal(h.calls.release, 1, 'Stop with nothing recording releases the microphone');
  assert.equal(h.host.snapshots().rec.state, undefined, 'the unit is idle again');
  assert.equal(patchedInputs({ cables: [{ to: { device: 'rec', port: 'out' } }, { to: { device: 'other', port: 'in' } }] }, 'rec'), 0);
});

test('permission denied and unsupported are explained and nothing starts', async () => {
  for (const [status, pattern] of [['denied', /denied/], ['unsupported', /cannot capture/], ['error', /could not be opened/]]) {
    const h = setup({ armResult: status });
    await h.host.rec(DEVICE);
    assert.match(messages(h).at(-1), pattern, status);
    assert.equal(h.notices.at(-1).severity, 'warning', status);
    assert.equal(h.sim.world.nodes.length, 0, status);
    assert.equal(h.host.report().phase, 'idle', status);
  }
});

test('a viewer page cannot use the microphone', async () => {
  const h = setup({ writable: false });
  assert.equal(await h.host.rec(DEVICE), false);
  assert.equal(h.calls.arm, 0);
  assert.match(messages(h)[0], /viewer/);
});

test('a lost input mid-take keeps what was recorded and commits it with the reason', async () => {
  const h = setup();
  await h.host.rec(DEVICE);
  await h.host.rec(DEVICE);
  await settle();
  h.node().port.emit({ type: 'pcm', channels: chunk(2048, 0.4) });
  h.mic.rec = 'error';
  h.sim.clock.advance(CAPTURE_WATCH);
  await settle(12);
  assert.ok(messages(h).some(m => /interrupted \(Input disconnected\)/.test(m)));
  assert.match(messages(h).at(-1), /^Interrupted \(Input disconnected\)\. Take saved/, 'the final message keeps the reason (one notice slot)');
  assert.equal(h.notices.at(-1).severity, 'warning');
  assert.equal(h.stores.recovery.saves, 1, 'the part that was captured is saved');
  assert.equal(h.host.report().lastTake.frames, 2048);
  assert.equal(h.host.report().lastTake.reason, 'Input disconnected');
  assert.notEqual(h.host.snapshots().rec.state, 'stopped', 'a lost microphone shows its own state, not STOPPED');
});

test('the 60 second limit ends the take and says so', async () => {
  const h = setup();
  await h.host.rec(DEVICE);
  await h.host.rec(DEVICE);
  await settle();
  h.node().port.emit({ type: 'pcm', channels: chunk(2048, 0.4) });
  h.node().port.emit({ type: 'end', reason: 'limit' });
  await settle(12);
  assert.ok(messages(h).some(m => /60 second limit/.test(m)));
  assert.match(messages(h).at(-1), /^60 second limit reached\. Take saved/);
  assert.equal(h.host.report().lastTake.reason, 'limit');
  assert.equal(h.stores.recovery.saves, 1);
});

test('stop with no data cancels without a take; a failed start is reported as an error', async () => {
  const h = setup();
  await h.host.rec(DEVICE);
  await h.host.rec(DEVICE);
  await settle();
  h.host.stop(DEVICE);
  h.node().port.emit({ type: 'end', reason: 'stopped' });
  await settle(12);
  assert.ok(messages(h).some(m => /canceled: no audio was captured/.test(m)));
  assert.equal(h.host.report().lastTake, null);
  assert.equal(h.stores.recovery.saves, 0);
  assert.equal(h.calls.attaches, 0);
  const g = setup();
  g.mic.rec = 'live';
  g.context.state = 'running';
  g.sim.env.addWorklet = async () => { throw new Error('module failed to load'); };
  await g.host.rec(DEVICE);
  await settle(12);
  assert.ok(g.notices.some(n => /could not run: module failed to load/.test(n.message) && n.severity === 'error' && n.sticky));
});

test('storage failure: the take is attached, the warning offers a WAV download that really is the take', async () => {
  const h = setup({ recovery: { failSave: Object.assign(new Error('Local media recovery storage is full.'), { code: 'quota-exceeded' }) } });
  await record(h, { chunks: 3, value: 0.3 });
  const warning = h.notices.find(n => /not written to local recovery/.test(n.message));
  assert.ok(warning, 'the user is told the take is not in local recovery');
  assert.match(warning.message, /full/);
  assert.equal(warning.sticky, true);
  assert.equal(warning.action.id, DOWNLOAD_ACTION);
  assert.equal(h.host.report().lastTake.committed, false);
  assert.equal(h.host.report().lastTake.attached, true);
  assert.equal(h.host.action(DOWNLOAD_ACTION), true);
  assert.equal(h.calls.downloads.length, 1);
  assert.match(h.calls.downloads[0].name, /\.wav$/);
  const wav = decodePcm16Wav(await h.calls.downloads[0].blob.arrayBuffer());
  assert.equal(wav.channels[0].length, 3 * 2048);
  assert.equal(h.host.action('something-else'), false);
});

test('nothing saved anywhere is an error with a download action, never a quiet loss', async () => {
  const h = setup({ legacyStore: true, recovery: { failSave: new Error('Browser denied local media recovery storage.') } });
  await record(h);
  const error = h.notices.find(n => n.severity === 'error' && /NOT saved/.test(n.message));
  assert.ok(error, messages(h).join(' | '));
  assert.equal(error.action.id, DOWNLOAD_ACTION);
  assert.match(error.message, /Migrate recovery/);
  assert.equal(h.calls.attaches, 0);
});

test('why a take is not in the project: every refusal is explained and the take stays in local recovery', async () => {
  const cases = [
    ['legacy recovery', { legacyStore: true }, /Migrate recovery/],
    ['loop on', { loop: true }, /Loop is on/],
    ['project busy', { busy: true }, /busy/],
    ['not the owner at commit time', { writable: true }, null]
  ];
  for (const [label, options, pattern] of cases.slice(0, 3)) {
    const h = setup(options);
    await record(h);
    assert.equal(h.stores.recovery.saves, 1, label);
    assert.equal(h.host.report().lastTake.attached, false, label);
    assert.match(h.host.report().lastTake.note, pattern, label);
    const warning = h.notices.find(n => /Not attached to the project/.test(n.message));
    assert.ok(warning && warning.sticky && warning.severity === 'warning', label);
    assert.equal(warning.action?.id, DOWNLOAD_ACTION, `${label}: the take can be downloaded from the tray`);
    assert.equal(h.calls.attaches, 0, label);
    assert.equal(h.calls.edits, 0, label);
  }
  const h = setup({ refuseAttach: true });
  await record(h);
  assert.equal(h.host.report().lastTake.attached, false);
  assert.equal(h.stores.recovery.saves, 1);
  assert.equal(h.calls.edits, 0, 'a refused attach is not a project edit');
});

test('project caps are explained: eight tracks, one sample rate', async () => {
  const wav = async (rate, frames = 64) => { const t = new RecorderTake(rate); t.append(chunk(frames, 0.1, 1)); return t.finish().wav.arrayBuffer(); };
  const tracks = [];
  for (let i = 1; i <= 8; i++) tracks.push({ id: `part-${i}`, name: `T${i}`, gain: 1, pan: 0, mute: false, solo: false, bytes: await wav(48000) });
  const full = encodeMediaMix({ name: 'Full', masterGain: 1, tracks });
  const a = setup({ mediaBytes: full });
  await record(a);
  assert.match(a.host.report().lastTake.note, /Maximum eight tracks/);
  assert.equal(a.stores.recovery.saves, 1);
  const other = encodeMediaMix({ name: 'Other', masterGain: 1, tracks: [{ id: 'part-1', name: 'T', gain: 1, pan: 0, mute: false, solo: false, bytes: await wav(44100) }] });
  const b = setup({ mediaBytes: other });
  await record(b);
  assert.match(b.host.report().lastTake.note, /same sample rate/);
});

test('a partial recording from an earlier session blocks Rec until it is dealt with', async () => {
  const h = setup({ drafts: { bytes: new Uint8Array(8).buffer, token: 'e'.repeat(32) } });
  h.mic.rec = 'live';
  await h.host.rec(DEVICE);
  await settle();
  assert.equal(h.sim.world.nodes.length, 0);
  assert.ok(h.notices.some(n => /partial recording/.test(n.message) && n.severity === 'warning'));
});

test('unreadable local recovery is reported, and recording still works', async () => {
  const h = setup({ recovery: { failRead: new Error('Browser denied local media recovery storage.') } });
  await record(h);
  assert.ok(h.notices.some(n => /Local take recovery is unavailable/.test(n.message) && n.sticky));
  assert.equal(h.host.report().lastTake.frames, 3 * 2048, 'the take exists in memory');
  assert.equal(h.stores.recovery.saves, 0);
  assert.equal(h.host.report().lastTake.attached, true, 'and joined the project');
});

test('removing the unit mid-take ends it and keeps the audio; closing the page releases at once', async () => {
  const h = setup();
  await h.host.rec(DEVICE);
  await h.host.rec(DEVICE);
  await settle();
  h.node().port.emit({ type: 'pcm', channels: chunk(2048, 0.4) });
  h.host.sync({ devices: [{ id: 'rec' }] });
  assert.equal(h.host.report().phase, 'recording', 'the unit is still there');
  h.host.sync({ devices: [] });
  await settle(12);
  assert.equal(h.host.report().lastTake.reason, 'The Recorder unit was removed');
  assert.equal(h.stores.recovery.saves, 1);

  const g = setup();
  await g.host.rec(DEVICE);
  await g.host.rec(DEVICE);
  await settle();
  g.node().port.emit({ type: 'pcm', channels: chunk(2048, 0.4) });
  g.host.dispose({ persisted: false });
  await settle(12);
  assert.equal(g.host.report().phase, 'idle');
  assert.equal(g.stores.recovery.saves, 0, 'a closing page cannot write; the active-take draft is what survives');
  assert.ok(!g.tap.targets.has(g.node()), 'the worklet no longer listens');
  assert.equal(await g.host.rec(DEVICE), true);
  assert.equal(g.sim.world.nodes.length, 1, 'a disposed host starts nothing');

  const p = setup();
  await p.host.rec(DEVICE);
  await p.host.rec(DEVICE);
  await settle();
  p.node().port.emit({ type: 'pcm', channels: chunk(2048, 0.4) });
  p.host.dispose({ persisted: true });
  await settle(12);
  assert.equal(p.host.report().lastTake.reason, 'Page suspended');
});

test('no recorder adapter or no audio context is a clear message', async () => {
  const h = setup({ noAdapter: true });
  h.mic.rec = 'live';
  await h.host.rec(DEVICE);
  assert.match(messages(h).at(-1), /no live audio input/);
  assert.equal(h.sim.world.nodes.length, 0);
});

test('the live telemetry of the unit follows the host: recording overrides the armed state', async () => {
  const h = setup();
  await h.host.rec(DEVICE);
  const input = { state: h.state, mic: { rec: 'live' }, meters: { rec: { peak: 0.1 } }, stats: null, session: {}, recorders: h.host.snapshots() };
  assert.equal(deviceTelemetry({ id: 'rec', kind: 'recorder', params: {} }, input).state, 'armed');
  await h.host.rec(DEVICE);
  await settle();
  h.node().port.emit({ type: 'pcm', channels: chunk(2048, 0.4) });
  const live = deviceTelemetry({ id: 'rec', kind: 'recorder', params: {} }, { ...input, recorders: h.host.snapshots() });
  assert.equal(live.state, 'recording');
  assert.ok(live.elapsedSec > 0);
  assert.deepEqual(sanitizeLive('recorder', live).state, 'recording');
});

// ---- attach helpers

test('takeName and whyCannotAttach', () => {
  assert.equal(takeName(0), 'Rack take 1');
  assert.equal(takeName(7), 'Rack take 8');
  assert.equal(takeName(-3), 'Rack take 1');
  const store = {};
  const base = { writable: true, controller: { store, combinedStore: store, migrating: false, project: { transport: { loop: false } } }, can: () => ({ attachMix: true }) };
  assert.equal(whyCannotAttach(base), null);
  assert.match(whyCannotAttach({ ...base, writable: false }), /not the session owner/);
  assert.match(whyCannotAttach({ ...base, controller: null }), /not the session owner/);
  assert.match(whyCannotAttach({ ...base, controller: { ...base.controller, migrating: true } }), /migration/);
  assert.match(whyCannotAttach({ ...base, controller: { ...base.controller, store: {} } }), /combined recovery/);
  assert.match(whyCannotAttach({ ...base, controller: { ...base.controller, project: { transport: { loop: true } } } }), /Loop/);
  assert.match(whyCannotAttach({ ...base, can: () => ({ attachMix: false }) }), /busy/);
});

test('buildMixWithTake: hostile and oversized input is refused before anything is built', async () => {
  const take = new RecorderTake(48000);
  take.append(chunk(256, 0.2, 1));
  const wav = await take.finish().wav.arrayBuffer();
  const built = await buildMixWithTake(null, wav, 'Rack take 1');
  assert.equal(built.trackCount, 1);
  assert.equal(decodeMediaMix(built.bytes).tracks[0].name, 'Rack take 1');
  await assert.rejects(() => buildMixWithTake(null, new ArrayBuffer(10), 'x'), /not a WAV/);
  await assert.rejects(() => buildMixWithTake(null, new Uint8Array(100), 'x'), /not a WAV/);
  const junk = new ArrayBuffer(100);
  await assert.rejects(() => buildMixWithTake(null, junk, 'x'), /RIFF|WAV/);
  await assert.rejects(() => buildMixWithTake(new ArrayBuffer(100), wav, 'x'), /media mix/i);
  const name = await buildMixWithTake(null, wav, '  <b>\u0007name</b>  ' + 'x'.repeat(200));
  const tracks = decodeMediaMix(name.bytes).tracks;
  assert.ok(tracks[0].name.length <= 80 && !/[\u0000-\u001f]/.test(tracks[0].name), 'control characters and length are cleaned by the shared importer');
  const again = await buildMixWithTake(built.bytes, wav, 'Rack take 2');
  assert.equal(again.trackCount, 2);
  assert.notEqual(decodeMediaMix(again.bytes).tracks[0].id, decodeMediaMix(again.bytes).tracks[1].id);
});
