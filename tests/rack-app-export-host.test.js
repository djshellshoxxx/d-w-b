// Tests for the page-side export job runner (src/rack/app/export-host.js): the job lifecycle, cancel and drain, blocked pages,
// errors, media decoding, plug-in catalogue wiring, filename safety, and the real renderer on the fake offline context. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExportHost, exportFilename, FORMAT_LABEL } from '../src/rack/app/export-host.js';
import { createDefaultRack } from '../src/rack/core/rack-state.js';
import { createProject } from '../src/core/project.js';
import { offlineFactory, disconnected } from './rack-audio-offline-fake.js';
import { deviceTelemetry } from '../src/rack/app/live.js';
import { getKind } from '../src/rack/core/device-kinds.js';

const wavBlob = size => new Blob([new Uint8Array(size)], { type: 'audio/wav' });
const fakeResult = (extra = {}) => ({
  blob: wavBlob(2048), sampleRate: 44100, seconds: 1.5, frames: 66150, peak: 0.5, rms: 0.1,
  report: { warnings: [], clippedSamples: 0, plugins: [], tail: { seconds: 1 } }, ...extra
});

function harness(overrides = {}) {
  const log = { downloads: [], notices: [], cleared: [], changes: 0, calls: [] };
  const renderer = overrides.renderer ?? {
    async renderRackWav(options) { log.calls.push(options); options.onProgress?.(0.5); return fakeResult(); },
    describeRackExport: () => ({ source: 'Monitor feed', included: [], excluded: [], plugins: [], notes: [], warnings: [] })
  };
  const host = createExportHost({
    getState: () => createDefaultRack(),
    getSource: () => ({ project: createProject(), mediaBytes: null, name: 'My *Song*: v2' }),
    download: (blob, filename) => log.downloads.push({ blob, filename }),
    notice: (message, severity, code) => log.notices.push([message, severity, code]),
    clearNotices: code => log.cleared.push(code),
    changed: () => { log.changes++; },
    loadRenderer: async () => renderer,
    loadPlugins: async () => ({ createPluginLoader: defaults => { log.calls.push(['loader', defaults]); return async () => null; }, getPluginInfo: async () => null }),
    ...overrides.deps
  });
  return { host, log };
}

test('exportFilename: safe stem plus the -rack-mix suffix, never empty, never path-like', () => {
  assert.equal(exportFilename('My *Song*: v2'), 'My-Song-v2-rack-mix.wav');
  assert.equal(exportFilename(''), 'daewaeb-rack-mix.wav');
  assert.equal(exportFilename('../../etc/passwd'), 'etc-passwd-rack-mix.wav');
  assert.equal(exportFilename(undefined), 'daewaeb-rack-mix.wav');
  assert.ok(exportFilename('x'.repeat(500)).length < 90);
  assert.equal(exportFilename('Ünïcödé 音楽'), 'Ünïcödé-音楽-rack-mix.wav');
});

test('render: idle -> rendering -> done, downloads the file once, reports progress, notices, and the final info', async () => {
  const { host, log } = harness();
  assert.equal(host.info.state, 'idle');
  const result = await host.render();
  assert.deepEqual(result, { ok: true, state: 'done', filename: 'My-Song-v2-rack-mix.wav', bytes: 2048, warnings: [] });
  assert.equal(log.downloads.length, 1);
  assert.equal(log.downloads[0].filename, 'My-Song-v2-rack-mix.wav');
  const info = host.info;
  assert.equal(info.state, 'done');
  assert.equal(info.progress, 1);
  assert.equal(info.bytes, 2048);
  assert.equal(info.format, FORMAT_LABEL);
  assert.equal(info.busy, false);
  assert.equal(info.report.sampleRate, 44100);
  assert.ok(log.changes >= 3, 'the page was told about start, progress and the end');
  assert.match(log.notices[0][0], /Rack mix exported: My-Song-v2-rack-mix\.wav/);
  assert.equal(log.calls.find(c => c[0] === 'loader')[1].confirm.constructor.name, 'AsyncFunction', 'a loader with a refusing confirm: no trust prompt during an export');
});

test('warnings of the render become tray notices and part of the info; the file is still delivered', async () => {
  const warnings = [{ code: 'plugin-offline-unsupported', device: 'wam', message: 'Burns Synth-101 cannot render offline, so it is silent in the file although it is in the live sound.' }];
  const { host, log } = harness({ renderer: { async renderRackWav() { return fakeResult({ report: { warnings, plugins: [], tail: { seconds: 0 }, clippedSamples: 0 } }); } } });
  const result = await host.render();
  assert.equal(result.ok, true);
  assert.deepEqual(host.info.warnings, warnings);
  assert.ok(log.notices.some(([text, severity, code]) => severity === 'warning' && code === 'export-warning' && /cannot render offline/.test(text)), 'each warning has its own tray code so it is not replaced by the next notice');
  assert.deepEqual(log.cleared, ['export-warning'], 'the warnings of the previous export are cleared when a render starts');
  assert.equal(log.downloads.length, 1);
});

test('blocked page (a viewer): no render, a warning, state error with the reason, nothing downloaded', async () => {
  const { host, log } = harness({ deps: { blocked: () => 'This page is a viewer; it cannot export.' } });
  const result = await host.render();
  assert.equal(result.ok, false);
  assert.equal(result.state, 'error');
  assert.equal(host.info.error, 'This page is a viewer; it cannot export.');
  assert.deepEqual(log.notices.at(-1), ['This page is a viewer; it cannot export.', 'warning', undefined]);
  assert.equal(log.downloads.length, 0);
});

test('a renderer error is a state and a message, not a rejection; the next render works', async () => {
  let fail = true;
  const { host, log } = harness({ renderer: { async renderRackWav() { if (fail) throw Object.assign(new Error('the rack is powered off\u0007'), { code: 'power-off' }); return fakeResult(); } } });
  const bad = await host.render();
  assert.equal(bad.state, 'error');
  assert.match(host.info.error, /^The rack export failed: the rack is powered off/);
  assert.ok(!/[\u0000-\u001f]/.test(host.info.error), 'control characters are stripped');
  assert.equal(log.notices.at(-1)[1], 'error');
  fail = false;
  assert.equal((await host.render()).ok, true);
  assert.equal(host.info.error, null);
});

test('a source that cannot be read (project changed outside history) is reported', async () => {
  const { host } = harness({ deps: { getSource: () => { throw new Error('Bridge project state changed outside history; export was not started.'); } } });
  const result = await host.render();
  assert.equal(result.state, 'error');
  assert.match(host.info.error, /changed outside history/);
});

test('cancel: CANCELLED at once, the render drains, no file is downloaded, and the next render waits for the drain', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let seen = 0;
  const { host, log } = harness({
    renderer: {
      async renderRackWav(options) {
        seen++;
        if (seen === 1) {
          await gate;
          if (options.signal.aborted) throw new DOMException('aborted', 'AbortError');
        }
        return fakeResult();
      }
    }
  });
  const first = host.render();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(host.info.state, 'rendering');
  assert.equal(host.cancel(), true);
  assert.equal(host.info.state, 'cancelled', 'the unit shows CANCELLED immediately');
  assert.equal(host.busy, true, 'the render is still draining');
  const second = host.render();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(seen, 1, 'the second render waits for the first context to run out');
  release();
  assert.deepEqual(await first, { ok: false, state: 'cancelled' });
  assert.equal((await second).ok, true);
  assert.equal(seen, 2);
  assert.equal(log.downloads.length, 1, 'only the second render produced a file');
  assert.equal(host.cancel(), false, 'nothing to cancel any more');
});

test('a render that finishes after cancel is discarded (no download, no done state)', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { host, log } = harness({ renderer: { async renderRackWav() { await gate; return fakeResult(); } } });
  const run = host.render();
  await new Promise(resolve => setTimeout(resolve, 5));
  host.cancel();
  release();
  assert.equal((await run).state, 'cancelled');
  assert.equal(log.downloads.length, 0);
  assert.equal(host.info.state, 'cancelled');
});

test('a second RENDER press while one runs is refused with a notice; dispose aborts the job and refuses new ones', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let aborted = false;
  const { host, log } = harness({ renderer: { async renderRackWav(options) { options.signal.addEventListener('abort', () => { aborted = true; }); await gate; if (options.signal.aborted) throw new DOMException('aborted', 'AbortError'); return fakeResult(); } } });
  const run = host.render();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(await host.render(), { ok: false, state: 'rendering', error: 'busy' });
  assert.ok(log.notices.some(([text]) => /already running/.test(text)));
  host.dispose();
  assert.equal(aborted, true);
  release();
  await run;
  assert.equal(log.downloads.length, 0);
  assert.deepEqual(await host.render(), { ok: false, state: host.info.state, error: 'disposed' });
});

test('attached mix: the bytes are decoded to mixed PCM and handed to the renderer; persist runs before the rack is read', async () => {
  const order = [];
  const bytes = new ArrayBuffer(16);
  const mix = { length: 10, sampleRate: 44100, getChannelData: () => new Float32Array(10) };
  const { host, log } = harness({
    deps: {
      getSource: () => ({ project: createProject(), mediaBytes: bytes, name: 'with mix' }),
      decodeMedia: input => { order.push('decode'); assert.equal(input, bytes); return mix; },
      persist: async () => { order.push('persist'); },
      getState: () => { order.push('state'); return createDefaultRack(); },
      sampleRate: () => 48000
    }
  });
  await host.render();
  assert.deepEqual(order, ['persist', 'state', 'decode']);
  const options = log.calls.find(c => c.media);
  assert.equal(options.media, mix);
  assert.equal(options.sampleRate, 48000, 'the live context rate is passed so file and speakers agree');
});

test('scope(): the renderer scope for the current rack, null when the renderer cannot be loaded', async () => {
  const { host } = harness();
  const scope = await host.scope();
  assert.equal(scope.source, 'Monitor feed');
  const broken = createExportHost({ getState: () => createDefaultRack(), getSource: () => ({ project: createProject() }), download() {}, loadRenderer: async () => { throw new Error('offline'); } });
  assert.equal(await broken.scope(), null);
});

test('constructor refuses missing dependencies', () => {
  assert.throws(() => createExportHost({}), TypeError);
  assert.throws(() => createExportHost({ getState() {}, getSource() {} }), TypeError);
});

test('end to end with the real renderer on the fake offline context: a WAV is downloaded, the context is closed', async () => {
  const make = offlineFactory({ fill: () => 0.2 });
  const log = { downloads: [] };
  const host = createExportHost({
    getState: () => createDefaultRack(), getSource: () => ({ project: createProject(), name: 'real' }), download: (blob, filename) => log.downloads.push({ blob, filename }),
    createContext: make, loadPlugins: async () => ({ createPluginLoader: () => async () => null, getPluginInfo: async () => null })
  });
  const result = await host.render();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(log.downloads[0].filename, 'real-rack-mix.wav');
  assert.ok(log.downloads[0].blob.size > 1e6);
  assert.equal(make.made[0].state, 'closed');
  assert.deepEqual(disconnected(make.made[0]), []);
  const scope = await host.scope();
  assert.ok(scope.included.length > 5);
});

test('end to end cancel with the real renderer: the context runs out silent and closed; nothing is downloaded', async () => {
  const log = { downloads: [] };
  let host;
  const make = offlineFactory({ onStop: ({ frame }) => { if (frame > 0) host.cancel(); } });
  host = createExportHost({
    getState: () => createDefaultRack(), getSource: () => ({ project: createProject(), name: 'real' }), download: (blob, filename) => log.downloads.push({ blob, filename }),
    createContext: make, loadPlugins: async () => ({ createPluginLoader: () => async () => null, getPluginInfo: async () => null })
  });
  const result = await host.render();
  assert.equal(result.state, 'cancelled');
  assert.equal(log.downloads.length, 0);
  assert.equal(make.made[0].state, 'closed');
  assert.deepEqual(disconnected(make.made[0]), []);
  assert.equal(host.busy, false);
});

test('the Export unit telemetry carries the host detail (state, progress, file name, size, format)', () => {
  const rack = createDefaultRack();
  const device = rack.devices.find(d => d.kind === 'export');
  const t = deviceTelemetry(device, {
    state: rack, session: { ownerOnline: true, entries: [] }, exportState: 'done',
    exportDetail: { state: 'done', progress: 1, filename: 'a-rack-mix.wav', bytes: 1234, format: FORMAT_LABEL }
  });
  assert.deepEqual(t, { state: 'done', progress: 1, filename: 'a-rack-mix.wav', bytes: 1234, format: FORMAT_LABEL });
  const none = deviceTelemetry(device, { state: rack, session: { ownerOnline: true, entries: [] }, exportState: 'idle' });
  assert.deepEqual(none, { state: 'idle' });
  const hostile = deviceTelemetry(device, {
    state: rack, session: { ownerOnline: true, entries: [] }, exportState: 'rendering',
    exportDetail: { progress: 9, filename: 'x\u0007'.repeat(200), bytes: -4, format: 7 }
  });
  assert.equal(hostile.progress, 1);
  assert.ok(hostile.filename.length <= 80 && !/[\u0000-\u001f]/.test(hostile.filename));
  assert.equal(hostile.bytes, 0, 'a negative size is clamped to zero');
  assert.equal(hostile.format, undefined);
  assert.ok(getKind('export'));
});
