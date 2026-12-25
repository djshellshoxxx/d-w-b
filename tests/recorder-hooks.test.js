// The small hooks the rack recorder path adds to existing modules: actions.js delegates Rec/Stop to `deps.recorder`,
// live.js merges the host's readings into the recorder telemetry, mic.js reports a device that goes away. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createActions } from '../src/rack/app/actions.js';
import { deviceTelemetry } from '../src/rack/app/live.js';
import { sanitizeLive } from '../src/rack/devices/live-contract.js';
import { createMicCapture } from '../src/rack/audio/adapters/mic.js';
import { FakeNode, FakeStream, FakeTrack, FakeContext } from './recorder-fakes.js';

function actionsWith(recorder) {
  const log = [];
  const session = { controller: { project: { transport: {} } }, writable: true, perform: async () => true, edit: async () => true };
  const audio = { ensure: async () => true, armInput: async id => { log.push(['arm', id]); return 'live'; }, releaseInput: id => log.push(['release', id]) };
  const actions = createActions({
    session, audio, ui: { get: () => ({}), patch: () => true, toggleNight: () => true, powerSequence: () => true },
    notice: () => {}, plugins: () => ({ handleAction: async () => true }), openTool: () => log.push('open'), openStudio: () => {},
    pickFile: () => {}, undoRedo: () => {}, triggerDrum: () => true, popOutRequested: () => false, ...(recorder ? { recorder } : {})
  });
  return { actions, log };
}

test('Rec and Stop go to the recorder host when the page has one, and nothing else happens', async () => {
  const calls = [];
  const recorder = { rec: async device => { calls.push(['rec', device.id]); return 'rec-result'; }, stop: device => { calls.push(['stop', device.id]); return 'stop-result'; } };
  const { actions, log } = actionsWith(recorder);
  const device = { id: 'rec1', kind: 'recorder' };
  assert.equal(await actions.run(device, 'rec', { pressed: true }), true);
  assert.equal(await actions.run(device, 'stop', { pressed: true }), true);
  assert.deepEqual(calls, [['rec', 'rec1'], ['stop', 'rec1']]);
  assert.deepEqual(log, [], 'neither the old arm path nor the close-up ran');
});

test('without a recorder host the older Rec/Stop behaviour is unchanged', async () => {
  const { actions, log } = actionsWith(null);
  const device = { id: 'rec1', kind: 'recorder' };
  await actions.run(device, 'rec', { pressed: true });
  await actions.run(device, 'stop', { pressed: true });
  assert.deepEqual(log, [['arm', 'rec1'], 'open', ['release', 'rec1']]);
});

const base = { state: { devices: [], cables: [] }, mic: {}, meters: {}, stats: null, session: {} };
const recorderDevice = { id: 'rec1', kind: 'recorder', params: {} };

test('recorder telemetry: the host readings win over the microphone state, and everything survives the live contract', () => {
  const armed = deviceTelemetry(recorderDevice, { ...base, mic: { rec1: 'live' } });
  assert.equal(armed.state, 'armed');
  const reading = { state: 'recording', elapsedSec: 2.5, channels: 2, peakL: 0.5, peakR: 0.25, peak: 0.5, inputs: 2 };
  const live = deviceTelemetry(recorderDevice, { ...base, mic: { rec1: 'live' }, recorders: { rec1: reading } });
  for (const [key, value] of Object.entries(reading)) assert.equal(live[key], value, key);
  assert.deepEqual(sanitizeLive('recorder', live), live);
  const other = deviceTelemetry(recorderDevice, { ...base, mic: { rec1: 'live' }, recorders: { rec2: reading } });
  assert.equal(other.state, 'armed', 'another unit\'s reading is not borrowed');
  assert.equal(deviceTelemetry(recorderDevice, { ...base, mic: { rec1: 'denied' } }).state, 'denied');
});

test('recorder telemetry: hostile numbers from a reading are clamped or dropped by the contract', () => {
  const live = deviceTelemetry(recorderDevice, { ...base, recorders: { rec1: { state: 'recording', elapsedSec: -5, peakL: NaN, peakR: 1e9, channels: 99, inputs: 1e6 } } });
  const clean = sanitizeLive('recorder', live);
  assert.ok(!('peakL' in clean) || Number.isFinite(clean.peakL));
  assert.ok(!('elapsedSec' in clean) || clean.elapsedSec >= 0);
  assert.ok(!('channels' in clean) || clean.channels <= 2);
  assert.ok(!('inputs' in clean) || clean.inputs <= 64);
});

// ---- mic.js: a device that goes away

function micWith(track) {
  const stream = new FakeStream([track]);
  const statuses = [];
  const dest = new FakeNode('dest');
  const context = new FakeContext();
  const mic = createMicCapture(context, {
    mediaDevices: { getUserMedia: async () => stream }, destinationNode: dest,
    onStatus: (status, detail) => statuses.push([status, detail])
  });
  return { mic, statuses, stream, context };
}

test('mic capture: an unplugged device ends the stream and reports an error instead of staying live', async () => {
  const track = new FakeTrack();
  const { mic, statuses, stream } = micWith(track);
  assert.equal(await mic.arm(), 'live');
  track.unplug();
  assert.equal(mic.status, 'error');
  assert.deepEqual(statuses.at(-1), ['error', 'The input device was disconnected.']);
  assert.ok(stream.tracks.every(t => t.stopped));
  assert.equal(await mic.arm(), 'live', 'it can be armed again');
});

test('mic capture: a track that ends after Stop/release does not change the status again', async () => {
  const track = new FakeTrack();
  const { mic, statuses } = micWith(track);
  await mic.arm();
  mic.release();
  const count = statuses.length;
  track.unplug();
  assert.equal(statuses.length, count);
  assert.equal(mic.status, 'idle');
});

test('mic capture: streams whose tracks cannot report ending (older fakes) still work', async () => {
  const stream = { getTracks: () => [{ stop() {} }] };
  const mic = createMicCapture(new FakeContext(), { mediaDevices: { getUserMedia: async () => stream }, destinationNode: new FakeNode('d') });
  assert.equal(await mic.arm(), 'live');
});
