// Seeded fuzz of the whole load path: random descriptors, mutated registry entries, and mutated real wasm / bundles handed in as user files.
// Every outcome must be a PlaceholderInstance (or an AbortError when the caller aborts): no hang, no throw, no non-Error, nothing left alive. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPlugin, PlaceholderInstance, getHostStats } from '../src/plugins/index.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { readAsset, readJson, rng, gzip, tar } from './plugin-fake.js';

const REAL = await readJson('registry.json');
const ctx = () => ({ sampleRate: 48000, currentTime: 0, createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }) });
const withTimeout = (promise, ms, label) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`HANG: ${label}`)), ms);
  promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
});
const JUNK = [null, undefined, 0, -1, 1.5, NaN, Infinity, '', 'x', 'a'.repeat(300), '../../etc/passwd', '__proto__', 'constructor', true, false, [], [1, 2], {}, { a: 1 }, new Uint8Array(3), () => 1, Symbol.iterator];

test('fuzz: random descriptors always resolve to a placeholder, never throw, never leak', async () => {
  const rand = rng(0xfeed);
  const before = getHostStats().live;
  let n = 0;
  for (let i = 0; i < 1500; i++) {
    const d = {};
    for (const key of ['adapter', 'pluginId', 'version', 'assetSha256', 'state', 'url', 'file', 'kind', '__proto__', 'constructor']) if (rand() < 0.6) d[key] = rand() < 0.45 ? rand.pick(JUNK) : rand.pick(['wclap', 'wam', 'org.rust-audio.clack.gain', 'com.sequencerParty.simpleDelay', 'https://x/y.js', 'AAEC', 'instrument']);
    const input = rand() < 0.05 ? rand.pick(JUNK) : d;
    const instance = await withTimeout(loadPlugin(input, { context: rand() < 0.9 ? ctx() : rand.pick(JUNK), registry: new PluginRegistry(REAL, 'https://example.org/d-w-b/src/plugins/index.js'), fetch: async () => new Response('nope', { status: 404 }), timeoutMs: 2000 }), 6000, JSON.stringify(Object.keys(d)));
    assert.ok(instance instanceof PlaceholderInstance, `iteration ${i}: ${instance?.constructor?.name}`);
    assert.equal(instance.status.state, 'placeholder'); assert.ok(typeof instance.status.code === 'string' && instance.status.code.length > 0);
    await instance.dispose(); n++;
  }
  assert.equal(n, 1500); assert.equal(getHostStats().live, before, 'every placeholder was disposed');
});

test('fuzz: mutated real WCLAP binaries and bundles as user files are refused cleanly (placeholder) within a bounded time', async () => {
  const rand = rng(0x5eed);
  const gain = await readAsset('assets/wclap/clack/clack_plugin_gain.wasm');
  const bundle = await readAsset('assets/wclap/signalsmith-basics/basics.wclap.tar.gz');
  let placeholders = 0; const t0 = Date.now();
  for (let i = 0; i < 160; i++) {
    let bytes;
    if (i % 4 === 3) bytes = bundle.slice(); else if (i % 4 === 2) bytes = gzip(tar([{ name: 'module.wasm', data: gain.slice(0, rand.int(gain.length)) }])); else bytes = gain.slice();
    const kind = rand.int(5);
    if (kind === 0) bytes[rand.int(8)] = rand.int(256);
    else if (kind === 1) for (let k = 0; k < 6; k++) bytes[rand.int(Math.min(bytes.length, 400))] = rand.int(256);
    else if (kind === 2) for (let k = 0; k < 20; k++) bytes[rand.int(bytes.length)] ^= 1 << rand.int(8);
    else if (kind === 3) bytes = bytes.slice(0, rand.int(bytes.length));
    else bytes = new Uint8Array(rand.int(64)).map(() => rand.int(256));
    const instance = await withTimeout(loadPlugin({ adapter: 'wclap', pluginId: i % 3 ? 'org.rust-audio.clack.gain' : undefined, file: { name: 'fuzz.wasm', bytes } }, { context: ctx(), registry: new PluginRegistry(REAL, 'https://example.org/src/plugins/index.js'), timeoutMs: 8000 }), 15000, `case ${i}`);
    // In Node there is no AudioWorkletNode, so even a still-valid mutation ends as a placeholder; what matters is that nothing throws or hangs.
    assert.ok(instance instanceof PlaceholderInstance, `case ${i}: ${instance?.constructor?.name}`);
    placeholders++; await instance.dispose();
  }
  assert.equal(placeholders, 160);
  assert.ok(Date.now() - t0 < 120000, `completed in ${Date.now() - t0} ms`);
});

test('fuzz: seeded random caller aborts and tiny deadlines never produce anything but AbortError or a placeholder', async () => {
  const rand = rng(0xab0a7);
  const slow = async (url, init) => new Promise((resolve, reject) => { const t = setTimeout(() => resolve(new Response('x', { status: 404 })), rand.int(40)); init?.signal?.addEventListener('abort', () => { clearTimeout(t); reject(init.signal.reason ?? new Error('aborted')); }); });
  for (let i = 0; i < 200; i++) {
    const ac = new AbortController();
    if (rand() < 0.3) setTimeout(() => ac.abort(), rand.int(30)); else if (rand() < 0.1) ac.abort();
    let outcome;
    try { outcome = await withTimeout(loadPlugin({ adapter: 'wclap', pluginId: 'org.rust-audio.clack.gain' }, { context: ctx(), registry: new PluginRegistry(REAL, 'https://example.org/src/plugins/index.js'), fetch: slow, signal: ac.signal, timeoutMs: 1 + rand.int(60) }), 5000, `abort ${i}`); }
    catch (error) { assert.ok(error instanceof Error && error.name === 'AbortError', `iteration ${i}: ${error?.name} ${error?.message}`); continue; }
    assert.ok(outcome instanceof PlaceholderInstance); await outcome.dispose();
  }
});
