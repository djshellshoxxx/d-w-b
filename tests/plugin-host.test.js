// Host-level behaviour in Node: loadPlugin failure model (placeholders), placeholder semantics, and the WAM instance against a fake WAM
// (GUI lifecycle ordering, timestamped events, MIDI, state JSON, trust before import, verified bundled assets). MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadPlugin, createPluginLoader, listPlugins, getHostStats, PlaceholderInstance, clearPluginCaches } from '../src/plugins/index.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { createWamInstance } from '../src/plugins/wam/wam-host.js';
import { decodeBase64, encodeBase64 } from '../src/plugins/placeholder.js';
import { PluginError, LIMITS } from '../src/plugins/limits.js';
import { PLUGINS, readJson, rng, rejectsCleanly } from './plugin-fake.js';

const REAL = await readJson('registry.json');
const BASE = 'https://example.org/d-w-b/src/plugins/index.js';
const registry = () => new PluginRegistry(REAL, BASE);
const gainDesc = (extra = {}) => ({ adapter: 'wclap', pluginId: 'org.rust-audio.clack.gain', version: '0+dfb8220', assetSha256: REAL.plugins.find(p => p.id === 'org.rust-audio.clack.gain').sha256, ...extra });

/** A fetch that serves the registry assets from disk, optionally tampering with one URL suffix. */
const diskFetch = ({ tamper = {}, log = [] } = {}) => async (url, init) => {
  log.push(String(url));
  const u = new URL(String(url));
  if (init?.signal?.aborted) throw init.signal.reason ?? new Error('aborted');
  const rel = u.pathname.replace('/d-w-b/src/plugins/', '');
  const hit = Object.keys(tamper).find(k => rel.endsWith(k));
  if (hit && tamper[hit] === 'hang') return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted'))));
  let bytes; try { bytes = new Uint8Array(await readFile(new URL(rel, PLUGINS))); } catch { return new Response('nope', { status: 404 }); }
  if (hit && typeof tamper[hit] === 'function') bytes = tamper[hit](bytes);
  return new Response(bytes);
};
const fakeGain = () => ({ gain: { value: 1 }, connected: [], connect(n) { this.connected.push(n); }, disconnect() { this.connected.length = 0; this.dropped = true; } });
const fakeContext = (extra = {}) => ({ sampleRate: 48000, currentTime: 0, createGain: () => fakeGain(), ...extra });

test('loadPlugin never throws into the caller for load failures: each becomes a placeholder with a code and a reason', async () => {
  const opts = (fetchImpl, extra = {}) => ({ context: fakeContext(), registry: registry(), fetch: fetchImpl, ...extra });
  const cases = [
    ['bad descriptor (null)', null, opts(diskFetch()), 'bad-descriptor'],
    ['bad descriptor (format)', { adapter: 'vst', pluginId: 'x' }, opts(diskFetch()), 'bad-descriptor'],
    ['bad descriptor (no id)', { adapter: 'wclap' }, opts(diskFetch()), 'bad-descriptor'],
    ['no context', gainDesc(), { registry: registry(), fetch: diskFetch() }, 'unavailable'],
    ['unknown plugin', { adapter: 'wclap', pluginId: 'nobody.nothing' }, opts(diskFetch()), 'not-found'],
    ['saved user URL plugin (the project keeps no address)', { adapter: 'wam', pluginId: 'url:Simple Delay', version: '1.0.0' }, opts(diskFetch()), 'user-plugin'],
    ['saved user file plugin (the project keeps no bytes)', { adapter: 'wclap', pluginId: 'file:my.wasm', version: '1' }, opts(diskFetch()), 'user-plugin'],
    ['format mismatch', { adapter: 'wam', pluginId: 'org.rust-audio.clack.gain' }, opts(diskFetch()), 'bad-descriptor'],
    ['unsupported entry', { adapter: 'wclap', pluginId: 'uk.co.signalsmith-audio.plugins.example-note-plugin' }, opts(diskFetch()), 'unsupported'],
    ['saved with another build', gainDesc({ assetSha256: 'f'.repeat(64) }), opts(diskFetch()), 'hash-mismatch'],
    ['asset 404', gainDesc(), opts(async () => new Response('x', { status: 404 })), 'fetch-failed'],
    ['network down', gainDesc(), opts(async () => { throw new TypeError('offline'); }), 'fetch-failed'],
    ['tampered asset (one byte)', gainDesc(), opts(diskFetch({ tamper: { 'clack_plugin_gain.wasm': b => { b[b.length >> 1] ^= 1; return b; } } })), 'hash-mismatch'],
    ['truncated asset', gainDesc(), opts(diskFetch({ tamper: { 'clack_plugin_gain.wasm': b => b.slice(0, b.length >> 1) } })), 'hash-mismatch'],
    ['empty asset', gainDesc(), opts(diskFetch({ tamper: { 'clack_plugin_gain.wasm': () => new Uint8Array(0) } })), 'hash-mismatch'],
    ['hung asset', gainDesc(), opts(diskFetch({ tamper: { 'clack_plugin_gain.wasm': 'hang' } }), { timeoutMs: 60 }), 'timeout'],
    ['user wasm that is not wasm', { adapter: 'wclap', pluginId: 'x', file: { name: 'a.wasm', bytes: new Uint8Array(64).fill(7) } }, opts(diskFetch()), 'bad-module'],
    ['user wasm with a network import', { adapter: 'wclap', pluginId: 'x', file: { name: 'a.wasm', bytes: (await import('./plugin-fake.js')).validWclap({ imports: [{ module: 'env', name: 'fetch', kind: 'func' }] }) } }, opts(diskFetch()), 'unsupported'],
    ['user wam url without consent', { adapter: 'wam', url: 'https://plugins.example/p.js' }, opts(diskFetch()), 'untrusted'],
  ];
  for (const [name, descriptor, options, code] of cases) {
    const before = getHostStats().live;
    const ph = await loadPlugin(descriptor, options);
    assert.ok(ph instanceof PlaceholderInstance, `${name}: placeholder`);
    assert.equal(ph.status.state, 'placeholder', name);
    assert.equal(ph.status.code, code, `${name}: ${ph.status.reason}`);
    assert.ok(ph.status.reason.length > 8, `${name}: reason explains`);
    assert.equal(ph.retryable, true);
    await ph.dispose();
    assert.equal(getHostStats().live, before, `${name}: nothing leaked`);
  }
});

test('a caller abort rejects with AbortError and creates nothing; an abort during the fetch stops it', async () => {
  const pre = new AbortController(); pre.abort();
  const early = await rejectsCleanly(() => loadPlugin(gainDesc(), { context: fakeContext(), registry: registry(), fetch: diskFetch(), signal: pre.signal }));
  assert.equal(early.error?.name, 'AbortError');
  const ac = new AbortController();
  const p = rejectsCleanly(() => loadPlugin(gainDesc(), { context: fakeContext(), registry: registry(), fetch: diskFetch({ tamper: { 'clack_plugin_gain.wasm': 'hang' } }), signal: ac.signal, timeoutMs: 5000 }));
  setTimeout(() => ac.abort(), 30);
  const t0 = Date.now(); const r = await p;
  assert.equal(r.error?.name, 'AbortError'); assert.ok(Date.now() - t0 < 1500);
});

test('placeholder: effect passes through (gain 1), instrument is silent (gain 0), both expose a real node, params are empty, setters are harmless', async () => {
  const fx = await loadPlugin({ adapter: 'wclap', pluginId: 'nobody', kind: 'effect' }, { context: fakeContext(), registry: registry() });
  const inst = await loadPlugin({ adapter: 'wclap', pluginId: 'nobody', kind: 'instrument' }, { context: fakeContext(), registry: registry() });
  assert.equal(fx.node.gain.value, 1); assert.equal(inst.node.gain.value, 0);
  assert.deepEqual(Object.keys(fx.inputs), ['in']); assert.deepEqual(Object.keys(inst.inputs), []);
  for (const ph of [fx, inst]) {
    assert.deepEqual([...ph.params], []); assert.equal(ph.latencySamples, 0);
    assert.equal(ph.setParam('x', 1), false); assert.ok(Number.isNaN(ph.getParam('x')));
    assert.equal(ph.send([0x90, 60, 100], 0), false); assert.equal(ph.noteOn(60), false); assert.equal(ph.noteOff(60), false); assert.equal(ph.allNotesOff(), false);
    assert.equal(ph.placeholder, true); assert.ok(ph.label.length > 0);
    await ph.sync();
  }
  await fx.dispose(); await inst.dispose(); await fx.dispose();
  assert.equal(fx.node, null); assert.equal(fx.disposed, true);
});

test('placeholder keeps the saved state byte for byte: from the descriptor, across loadState, and across dispose', async () => {
  const rand = rng(77);
  for (const size of [0, 1, 2, 3, 255, 4096, 100000, LIMITS.maxStateBytes]) {
    const bytes = Uint8Array.from({ length: size }, () => rand.int(256));
    const state = size ? encodeBase64(bytes) : undefined;
    const ph = await loadPlugin({ adapter: 'wclap', pluginId: 'nobody', state }, { context: fakeContext(), registry: registry() });
    assert.deepEqual(ph.saveState(), bytes, `descriptor state of ${size} bytes`);
    ph.saveState()[0] = 99; // a copy: mutation does not reach the stored original
    assert.deepEqual(ph.saveState(), bytes);
    const other = Uint8Array.from({ length: 9 }, () => rand.int(256));
    await ph.loadState(other);
    assert.deepEqual(ph.saveState(), other, 'loadState keeps what the host hands it');
    await ph.dispose();
    assert.deepEqual(ph.saveState(), other, 'still available after dispose');
  }
  assert.deepEqual(decodeBase64('AAEC'), new Uint8Array([0, 1, 2]));
  for (const bad of ['!!!', 'AAE', 'A', 5, null, 'a'.repeat(2 * 1024 * 1024)]) assert.equal(decodeBase64(bad), null, String(bad).slice(0, 10));
  const ph = await loadPlugin({ adapter: 'wclap', pluginId: 'nobody', state: '%%%not base64' }, { context: fakeContext(), registry: registry() });
  assert.equal(ph.saveState().length, 0, 'undecodable saved state degrades to empty, never throws');
  assert.equal((await rejectsCleanly(() => ph.loadState(new Uint8Array(LIMITS.maxStateBytes + 1)))).error.code, 'bad-state');
  assert.equal((await rejectsCleanly(() => ph.loadState('x'))).error.code, 'bad-state');
});

test('retry() runs the load again and resolves a fresh instance (here it fails again with the same honest reason); it does not retry after dispose', async () => {
  let calls = 0;
  const flaky = async (url, init) => { calls++; return calls === 1 ? new Response('x', { status: 503 }) : diskFetch({ tamper: { 'clack_plugin_gain.wasm': b => b.slice(0, 10) } })(url, init); };
  const ph = await loadPlugin(gainDesc(), { context: fakeContext(), registry: registry(), fetch: flaky });
  assert.equal(ph.status.code, 'fetch-failed');
  const again = await ph.retry();
  assert.notEqual(again, ph); assert.equal(again.status.code, 'hash-mismatch'); assert.ok(calls >= 2);
  await again.dispose(); await ph.dispose();
  assert.equal((await rejectsCleanly(() => ph.retry())).error.code, 'unsupported');
});

test('createPluginLoader binds defaults and has the (descriptor, {context,midi,deviceId}) shape the rack runtime calls', async () => {
  const loader = createPluginLoader({ registry: registry(), fetch: diskFetch() });
  const ph = await loader({ adapter: 'wclap', pluginId: 'nobody' }, { context: fakeContext(), midi: null, deviceId: 'wclap' });
  assert.equal(ph.status.code, 'not-found');
  assert.equal((await listPlugins({ adapter: 'wam' })).length, 2);
});

test('placeholder editor: createGui shows the reason and the kept state size, destroyGui removes it', async () => {
  const created = [];
  const doc = { createElement: tag => { const el = { tag, children: [], style: {}, setAttribute() {}, append(...c) { this.children.push(...c); }, remove() { this.removed = true; } }; created.push(el); return el; } };
  const container = { ownerDocument: doc, appendChild(el) { this.child = el; } };
  const ph = await loadPlugin({ adapter: 'wclap', pluginId: 'nobody', state: encodeBase64(new Uint8Array(40)) }, { context: fakeContext(), registry: registry() });
  const handle = await ph.createGui(container);
  assert.equal(handle.kind, 'placeholder');
  assert.ok(created.some(el => /not running/.test(el.textContent ?? '')) && created.some(el => /40 bytes/.test(el.textContent ?? '')));
  handle.destroy(); assert.equal(container.child.removed, true);
  assert.equal(await ph.createGui(null), null);
});

// ------------------------------------------------------------------------------------------------ WAM with a fake plugin
function fakeWam({ info, state = { gain: 0.5 }, delay = 0.001, guiElement = () => ({ removed: false, remove() { this.removed = true; } }) } = {}) {
  const log = [];
  const node = {
    numberOfInputs: 1, numberOfOutputs: 1, scheduled: [], destroyed: 0,
    async getParameterInfo() { return info ?? { gain: { id: 'gain', label: 'Gain', type: 'float', defaultValue: 0.5, minValue: 0, maxValue: 1 }, mode: { id: 'mode', label: 'Mode', type: 'choice', defaultValue: 0, minValue: 0, maxValue: 2, choices: ['a', 'b', 'c'] } }; },
    async getParameterValues() { return { gain: { id: 'gain', value: this.liveGain ?? 0.5, normalized: false } }; },
    async getState() { return state; }, async setState(s) { state = s; log.push(['setState', s]); },
    async getCompensationDelay() { return delay; },
    scheduleEvents(...events) { this.scheduled.push(...events); }, connect() {}, disconnect() {}, destroy() { this.destroyed++; log.push(['node.destroy']); },
  };
  class Wam {
    static async createInstance() { const w = new Wam(); w.audioNode = node; w.descriptor = { name: 'Fake', vendor: 'V', version: '1', isInstrument: false }; return w; }
    async createGui() { log.push(['wam.createGui']); const el = guiElement(); this.last = el; return el; }
    destroyGui(el) { log.push(['wam.destroyGui', el]); }
  }
  return { Wam, node, log, get state() { return state; } };
}
const diskAssets = async () => { const log = []; return { fetch: diskFetch({ log }), log }; };
async function makeWam(opts = {}, ctxExtra = {}) {
  const fake = fakeWam(opts);
  const ctx = fakeContext({ ...ctxExtra });
  const importer = async url => (/sdk\/index\.js$/.test(url) ? { initializeWamHost: async () => ['group', 'key'] } : { default: fake.Wam });
  const { fetch } = await diskAssets();
  const inst = await createWamInstance({ context: ctx, entry: registry().get('com.sequencerParty.simpleDelay'), registry: registry(), source: { origin: 'bundled' }, fetch, importer });
  return { inst, fake, ctx };
}

test('WAM bundled: the script, its siblings and the SDK are fetched and verified against the registry before import; params, latency, state are read once', async () => {
  const log = []; const fake = fakeWam();
  const imports = [];
  const importer = async url => { imports.push(url); return /sdk\/index\.js$/.test(url) ? { initializeWamHost: async () => ['g', 'k'] } : { default: fake.Wam }; };
  const inst = await createWamInstance({ context: fakeContext(), entry: registry().get('com.sequencerParty.simpleDelay'), registry: registry(), source: { origin: 'bundled' }, fetch: diskFetch({ log }), importer });
  assert.ok(log.length >= 3, 'index.js, descriptor.json and the SDK were fetched');
  assert.ok(log.some(u => u.endsWith('/burns-delay/index.js')) && log.some(u => u.endsWith('/burns-delay/descriptor.json')) && log.some(u => u.endsWith('/wam/sdk/index.js')));
  assert.equal(imports.length, 2); assert.ok(imports.every(u => u.startsWith('https://example.org/d-w-b/src/plugins/assets/')));
  assert.deepEqual(inst.params.map(p => p.id), ['gain', 'mode']);
  assert.equal(inst.latencySamples, 48, '1 ms hint at 48 kHz');
  assert.equal(new TextDecoder().decode(inst.saveState()), '{"gain":0.5}');
  assert.equal(inst.hasNativeGui, true); assert.equal(inst.status.state, 'ready');
  assert.deepEqual((await inst.parameterPanel()).controls.map(c => c.type), ['continuous', 'choice']);
  await inst.dispose();
  await assert.rejects(createWamInstance({ context: fakeContext(), entry: registry().get('com.sequencerParty.simpleDelay'), registry: registry(), source: { origin: 'bundled' },
    fetch: diskFetch({ tamper: { 'burns-delay/descriptor.json': b => { b[5] ^= 1; return b; } } }), importer }), error => error.code === 'hash-mismatch', 'a tampered SIBLING file is also refused');
});

test('WAM GUI lifecycle: destroyGui only on editor close, node.destroy only on dispose; re-create works; overlapping creates leave one editor', async () => {
  const { inst, fake } = await makeWam();
  const box = { children: [], appendChild(el) { this.children.push(el); } };
  const h1 = await inst.createGui(box);
  assert.equal(h1.kind, 'wam'); assert.equal(box.children.length, 1);
  inst.destroyGui();
  assert.deepEqual(fake.log.filter(l => l[0] === 'wam.destroyGui').length, 1);
  assert.equal(fake.node.destroyed, 0, 'closing the editor does not destroy the processor');
  assert.equal(inst.status.state, 'ready'); assert.equal(box.children[0].removed, true);
  const h2 = await inst.createGui(box); assert.notEqual(h2.element, h1.element); inst.destroyGui(); inst.destroyGui();
  assert.equal(fake.log.filter(l => l[0] === 'wam.destroyGui').length, 2, 'idempotent: no second destroyGui for the same element');
  const a = { children: [], appendChild(el) { this.children.push(el); } }, b = { children: [], appendChild(el) { this.children.push(el); } };
  const [r1, r2] = await Promise.all([inst.createGui(a), inst.createGui(b)]);
  assert.equal(r1, null, 'the superseded call resolves null'); assert.ok(r2); assert.equal(a.children.length + b.children.length, 1);
  assert.equal(fake.node.destroyed, 0);
  await inst.dispose();
  assert.equal(fake.node.destroyed, 1, 'node.destroy runs exactly once, on dispose'); await inst.dispose(); assert.equal(fake.node.destroyed, 1);
  const order = fake.log.map(l => l[0]); assert.ok(order.lastIndexOf('wam.destroyGui') < order.indexOf('node.destroy'), 'editor torn down before the processor');
});

test('WAM without a native editor (or a failing one) gets the generic parameter panel instead of nothing', async () => {
  const { inst } = await makeWam({ guiElement: () => null });
  const els = []; const doc = { createElement: tag => { const el = { tag, children: [], style: {}, setAttribute() {}, addEventListener() {}, append(...c) { this.children.push(...c); }, appendChild(c) { this.children.push(c); }, remove() {} }; els.push(el); return el; } };
  const box = { ownerDocument: doc, appendChild() {} };
  const prev = globalThis.document; globalThis.document = doc;
  try { const h = await inst.createGui(box); assert.equal(h.kind, 'parameters'); } finally { globalThis.document = prev; }
  await inst.dispose();
});

test('WAM parameters: sample-accurate stamped automation (step anchor), clamping, stepped rounding, refusal of junk, event-count cap', async () => {
  const { inst, fake, ctx } = await makeWam();
  ctx.currentTime = 1;
  assert.equal(inst.setParam('gain', 0.8, 3), true);
  const [anchor, target] = fake.node.scheduled.splice(0);
  assert.deepEqual(target, { type: 'wam-automation', data: { id: 'gain', value: 0.8, normalized: false }, time: 3 });
  assert.equal(anchor.data.value, 0.5, 'the anchor holds the previous value'); assert.ok(Math.abs(anchor.time - (3 - 1 / 48000)) < 1e-12);
  assert.equal(inst.setParam('gain', 1, 3.5, { ramp: true }), true); assert.equal(fake.node.scheduled.splice(0).length, 1, 'ramp: a single event, interpolated by the plugin');
  inst.setParam('gain', 7); inst.setParam('gain', -3);
  assert.deepEqual(fake.node.scheduled.splice(0).map(e => e.data.value), [1, 0], 'clamped to the parameter range');
  assert.deepEqual(fake.node.scheduled.splice(0), []); inst.setParam('mode', 1.6); assert.equal(fake.node.scheduled.splice(0)[0].data.value, 2, 'stepped values round');
  assert.equal(fake.node.scheduled.every?.(() => true), true);
  const now = fake.node.scheduled.length; inst.setParam('gain', 0.2); assert.equal(fake.node.scheduled.at(-1).time, 1, 'no stamp = now (never in the past)'); void now;
  for (const junk of [NaN, Infinity, '1', null, undefined, {}]) assert.equal(inst.setParam('gain', junk), false);
  assert.equal(inst.setParam('nope', 1), false); assert.equal(inst.setParam('__proto__', 1), false);
  assert.ok(Number.isNaN(inst.getParam('nope')));
  fake.node.scheduled.length = 0; let accepted = 0;
  for (let i = 0; i < 6000; i++) if (inst.setParam('gain', 0.5, 100 + i)) accepted++;
  assert.ok(accepted <= 4096 && accepted >= 4000, `future events capped: ${accepted}`);
  await inst.dispose();
  assert.equal(inst.setParam('gain', 0.1), false, 'setters are refused after dispose');
});

test('WAM MIDI: timestamped wam-midi events on the audio clock, tracked notes, panic releases them, junk refused', async () => {
  const { inst, fake, ctx } = await makeWam();
  ctx.currentTime = 2;
  assert.equal(inst.send([0x90, 60, 100], 2.5), true);
  assert.deepEqual(fake.node.scheduled.splice(0), [{ type: 'wam-midi', data: { bytes: [0x90, 60, 100] }, time: 2.5 }]);
  inst.noteOn({ key: 64, velocity: 0.5, channel: 1 }, 3);
  inst.send([0x90, 67, 100], 3);
  fake.node.scheduled.length = 0;
  inst.allNotesOff(4);
  const events = fake.node.scheduled.splice(0);
  const offs = events.filter(e => e.data.bytes[0] >> 4 === 8).map(e => [e.data.bytes[0] & 15, e.data.bytes[1]]).sort();
  assert.deepEqual(offs, [[0, 60], [0, 67], [1, 64]].sort(), 'every sounding note gets its note-off');
  assert.ok(events.every(e => e.time === 4) && events.at(-1).data.bytes[1] === 123);
  inst.send([0x80, 60, 0], 1); assert.equal(fake.node.scheduled.at(-1).time, 2, 'a stamp in the past is clamped to now');
  for (const junk of [null, undefined, 'x', [1], [0x90, 300, 1], {}, NaN]) assert.equal(inst.send(junk), false, JSON.stringify(junk));
  await inst.dispose(); assert.equal(inst.send([0x90, 60, 100]), false);
});

test('WAM state: saveState is the UTF-8 JSON of getState(); loadState parses and applies it; garbage and oversize are Errors', async () => {
  const { inst, fake } = await makeWam({ state: { gain: 0.25, extra: [1, 2, 3] } });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(inst.saveState())), { gain: 0.25, extra: [1, 2, 3] });
  await inst.loadState(new TextEncoder().encode('{"gain":0.9}'));
  assert.deepEqual(fake.state, { gain: 0.9 });
  for (const bad of [new TextEncoder().encode('not json'), new Uint8Array([0xff, 0xfe, 0x00]), new TextEncoder().encode('{"a":')]) assert.equal((await rejectsCleanly(() => inst.loadState(bad))).error.code, 'bad-state');
  assert.equal((await rejectsCleanly(() => inst.loadState(new Uint8Array(LIMITS.maxStateBytes + 1)))).error.code, 'bad-state');
  assert.equal(await inst.loadState(new Uint8Array(0)), false, 'empty state is a no-op');
  assert.deepEqual(fake.state, { gain: 0.9 });
  await inst.dispose();
});

test('WAM loadState: the parameter values are read again once the processor has applied the restored state (a faceplate must not show the default)', async () => {
  const { inst, fake } = await makeWam({ state: { gain: 0.5 } });
  const events = [];
  inst.on('params', () => events.push(inst.getParam('gain')));
  fake.node.liveGain = 0.5;
  const pending = inst.loadState(new TextEncoder().encode('{"gain":0.9}'));
  setTimeout(() => { fake.node.liveGain = 0.9; }, 20); // the audio thread catches up a little after setState resolved
  await pending;
  assert.equal(inst.getParam('gain'), 0.5, 'immediately after loadState the processor still reports the old value');
  await new Promise(res => setTimeout(res, 450));
  assert.equal(inst.getParam('gain'), 0.9, 'the later read picked up the restored value');
  assert.ok(events.includes(0.9), 'and announced it with a params event');
  await inst.dispose();
});

test('releasePluginNodes stops sources and disconnects every node a plugin object holds, without touching a context or recursing into nodes', async () => {
  const { releasePluginNodes } = await import('../src/plugins/wam/wam-host.js');
  const mk = (src = false) => { const n = { stopped: 0, cut: 0, started: false, connect() {}, disconnect() { this.cut++; } }; if (src) { n.start = () => { n.started = true; }; n.stop = () => { n.stopped++; }; } return n; };
  const osc = mk(true), noise = mk(true), gain = mk(), filters = [mk(), mk()], nested = { lfo: mk(true) }, context = { destroyed: false, disconnect() { this.destroyed = true; } };
  const inner = mk(); inner.child = mk(); // a node's own fields are not walked
  const node = { osc, noise, gain, filters, nested, context, inner, label: 'x', gone: null, boom: null };
  Object.defineProperty(node, 'hostile', { enumerable: true, get() { throw new Error('getter'); } });
  osc.start(); noise.start(); nested.lfo.start();
  const n = releasePluginNodes(node);
  assert.equal(n, 7, 'osc, noise, gain, two filters, the nested lfo and the inner node');
  for (const s of [osc, noise, nested.lfo]) assert.equal(s.stopped, 1, 'started sources are stopped');
  for (const x of [osc, noise, gain, ...filters, nested.lfo, inner]) assert.equal(x.cut, 1, 'every node is disconnected once');
  assert.equal(inner.child.cut, 0, 'no walking into a node');
  assert.equal(context.destroyed, false, 'a context (not a plain object, not a node) is left alone');
  assert.equal(releasePluginNodes(null), 0);
  assert.equal(releasePluginNodes({}), 0);
});

test('WAM compensation delay is only a hint: seconds up to 1 s are converted, implausible values are ignored with a warning', async () => {
  const sane = await makeWam({ delay: 0.01 }); assert.equal(sane.inst.latencySamples, 480); await sane.inst.dispose();
  const huge = await makeWam({ delay: 128 }); assert.equal(huge.inst.latencySamples, 0); assert.ok(huge.inst.status.warnings.some(w => /implausible/.test(w))); await huge.inst.dispose();
  for (const delay of [NaN, -1, 0, null, 'x']) { const odd = await makeWam({ delay }); assert.equal(odd.inst.latencySamples, 0); await odd.inst.dispose(); }
});

test('WAM user URL loads only after confirm() === true, imported directly (no blob); a user file is hashed, confirmed, then imported via a blob URL', async () => {
  const fake = fakeWam(); const imports = []; const messages = [];
  const importer = async url => { imports.push(url); return /sdk\/index\.js$/.test(url) ? { initializeWamHost: async () => ['g', 'k'] } : { default: fake.Wam }; };
  const { fetch } = await diskAssets();
  const inst = await createWamInstance({ context: fakeContext(), entry: null, registry: registry(), source: { origin: 'user-url', url: 'https://plugins.example/x/index.js' }, fetch, importer, confirm: m => { messages.push(m); return true; } });
  assert.equal(messages.length, 1); assert.match(messages[0], /plugins\.example/); assert.ok(imports.includes('https://plugins.example/x/index.js'));
  assert.equal(inst.kind, 'effect'); await inst.dispose();
  const created = []; const realCreate = URL.createObjectURL, realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = blob => { created.push(blob); return 'blob:test/1'; }; URL.revokeObjectURL = () => {};
  try {
    const file = await createWamInstance({ context: fakeContext(), entry: null, registry: registry(), source: { origin: 'user-file', file: { name: 'p.js', bytes: new TextEncoder().encode('export default 1') } }, fetch, importer, confirm: m => { messages.push(m); return true; }, hint: { kind: 'instrument' } });
    assert.match(messages.at(-1), /p\.js/); assert.match(messages.at(-1), /SHA-256: [0-9a-f]{64}/); assert.equal(created.length, 1); assert.ok(imports.includes('blob:test/1')); await file.dispose();
  } finally { URL.createObjectURL = realCreate; URL.revokeObjectURL = realRevoke; }
});

test('hostStats: created/disposed/live are consistent after all of the above', () => {
  const s = getHostStats();
  assert.equal(s.live, s.created - s.disposed);
  clearPluginCaches();
});
