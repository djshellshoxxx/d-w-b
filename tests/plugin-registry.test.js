// Registry: strict validation, prefix-safe URLs, and the shipped registry.json checked against the bytes on disk (sha256, size, licence, ports, ids
// the rack accepts). MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { validateRegistry, resolveAssetUrl, PluginRegistry, getRegistry } from '../src/plugins/registry.js';
import { listPlugins, getPluginInfo } from '../src/plugins/index.js';
import { PLUGINS, readJson, rng } from './plugin-fake.js';
import { validateWclapBytes } from '../src/plugins/wasm-scan.js';
import { readBundle } from '../src/plugins/tar.js';
import { RACK_LIMITS } from '../src/rack/core/rack-state.js';
import { createDefaultRack, setPlugin } from '../src/rack/core/rack-state.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const clone = value => JSON.parse(JSON.stringify(value));
const REAL = await readJson('registry.json');
const entry = (over = {}) => ({ ...clone(REAL.plugins[0]), ...over });

test('the shipped catalogue offers only the two licensed source-built plugins', async () => {
  const data = validateRegistry(REAL);
  assert.equal(data.plugins.length, 16);
  const list = await listPlugins();
  const ok = list.filter(p => p.status === 'ok');
  assert.equal(ok.length, 2);
  assert.equal(ok.filter(p => p.adapter === 'wclap').length, 2);
  assert.equal(ok.filter(p => p.adapter === 'wam').length, 0);
  assert.deepEqual(ok.map(p => p.id).sort(), ['app.daewaeb.gain', 'app.daewaeb.synth']);
  assert.equal(data.plugins.filter(p => p.status === 'dev-only').length, 12);
  assert.deepEqual(list.filter(p => p.status === 'unsupported').map(p => p.id).sort(), ['uk.co.signalsmith-audio.plugins.example-keyboard', 'uk.co.signalsmith-audio.plugins.example-note-plugin']);
  assert.equal(await getPluginInfo('nope'), null);
  assert.equal((await getPluginInfo('app.daewaeb.gain')).kind, 'effect');
});

test('every entry has every documented field, a rack-acceptable id and version, and a known licence evidence level', () => {
  for (const p of REAL.plugins) {
    for (const key of ['id', 'adapter', 'kind', 'name', 'vendor', 'version', 'url', 'sha256', 'bytes', 'license', 'licenseEvidence', 'ports', 'hasGui', 'source', 'status']) assert.ok(Object.hasOwn(p, key), `${p.id} lacks ${key}`);
    assert.match(p.id, /^[A-Za-z0-9._:/@+-]{1,128}$/, 'rack PLUGIN_ID pattern');
    assert.match(p.version, /^[A-Za-z0-9._+-]{1,32}$/, 'rack PLUGIN_VERSION pattern');
    assert.match(p.sha256, /^[0-9a-f]{64}$/);
    assert.ok(['wclap', 'wam'].includes(p.adapter) && ['instrument', 'effect'].includes(p.kind));
    assert.ok(typeof p.ports.audioIn === 'number' && typeof p.ports.audioOut === 'number' && typeof p.ports.midiIn === 'boolean');
    assert.ok(p.kind === 'instrument' ? p.ports.audioIn <= 2 : true);
    if (p.status !== 'ok') assert.ok(p.reason && p.reason.length > 10, `${p.id}: a non-ok entry states why`);
    if (p.licenseEvidence !== 'file') assert.ok(p.note || p.source.note, `${p.id}: licence evidence is ${p.licenseEvidence}, so a note must say what is unverified`);
  }
});

test('every url is relative and prefix-safe; resolution follows the page prefix and cannot escape', () => {
  for (const p of REAL.plugins) {
    assert.doesNotMatch(p.url, /^(?:[a-z][a-z0-9+.-]*:|\/|\.\.)/i, `${p.id}: ${p.url}`);
    assert.ok(!p.url.includes('..') && !p.url.includes('//') && !p.url.includes('\\'));
    for (const base of ['https://example.org/src/plugins/index.js', 'https://example.org/d-w-b/src/plugins/index.js', 'http://localhost:8080/x/y/z/src/plugins/index.js']) {
      const abs = resolveAssetUrl(p.url, base);
      assert.equal(abs, new URL(p.url, new URL('./', base)).href);
      assert.ok(abs.startsWith(new URL('./', base).href));
    }
  }
  for (const bad of ['/etc/passwd', '../x.wasm', 'a/../../x.wasm', 'https://evil.example/x.wasm', 'a//b.wasm', 'a\\b.wasm', 'a/./b.wasm', '', 'x'.repeat(300) + '.wasm', 'a b.wasm', 'file:///x.wasm', '%2e%2e/x.wasm']) {
    assert.throws(() => resolveAssetUrl(bad, 'https://example.org/d-w-b/src/plugins/index.js'), /relative path|escapes|asset/i, JSON.stringify(bad));
  }
});

test('every registered asset exists on disk with exactly the recorded sha256 and size (including WAM siblings and the SDK)', async () => {
  const assets = [];
  for (const p of REAL.plugins) {
    assets.push([p.id, p.url, p.sha256, p.bytes]);
    for (const f of p.files ?? []) assets.push([`${p.id}/${f.path}`, posix.join(posix.dirname(p.url), f.path), f.sha256, f.bytes]);
  }
  assets.push(['wam sdk', REAL.runtime.wamSdk.url, REAL.runtime.wamSdk.sha256, REAL.runtime.wamSdk.bytes]);
  for (const [name, rel, hash, size] of assets) {
    const bytes = new Uint8Array(await readFile(new URL(rel, PLUGINS)));
    assert.equal(sha(bytes), hash, `${name}: sha256`);
    assert.equal(bytes.length, size, `${name}: size`);
  }
});

test('every WCLAP binary passes the host import audit: only env.memory and the no-I/O WASI subset, within the 16 MiB / page caps', async () => {
  const seen = new Set();
  for (const p of REAL.plugins.filter(x => x.adapter === 'wclap')) {
    if (seen.has(p.url)) continue; seen.add(p.url);
    const raw = new Uint8Array(await readFile(new URL(p.url, PLUGINS)));
    const wasm = p.url.endsWith('.tar.gz') ? (await readBundle(raw)).wasm : raw;
    assert.ok(wasm.length <= 16 * 1024 * 1024, `${p.url} within the 16 MiB cap`);
    const info = validateWclapBytes(wasm);
    for (const name of info.imports) assert.match(name, /^(env\.memory|wasi_snapshot_preview1\.[a-z_]+)$/, `${p.url} imports ${name}`);
    assert.doesNotMatch(info.imports.join(' '), /sock|path_open|fd_readdir|proc_raise|http|fetch|network/i, `${p.url}: no network or filesystem-open imports`);
  }
});

test('the 16 entries survive a rack setPlugin command (the descriptor shape the runtime stores)', () => {
  for (const p of REAL.plugins.filter(x => x.status === 'ok')) {
    const device = p.adapter === 'wam' ? 'wam' : 'wclap';
    const state = setPlugin(createDefaultRack(), { id: device, plugin: { adapter: p.adapter, pluginId: p.id, version: p.version, assetSha256: p.sha256 } }).state;
    assert.equal(state.devices.find(d => d.id === device).plugin.pluginId, p.id);
  }
  assert.ok(RACK_LIMITS.maxPluginState > 0);
});

test('hostile registries are rejected with an Error and never partially accepted', () => {
  const bad = [
    null, 5, 'x', [], {}, { version: 2, plugins: [] }, { version: 1 }, { version: 1, plugins: 'x' }, { version: 1, plugins: [], extra: 1 },
    { version: 1, plugins: [entry({ extra: true })], runtime: REAL.runtime },
    { version: 1, plugins: [entry({ url: '../escape.wasm' })], runtime: REAL.runtime },
    { version: 1, plugins: [entry({ url: 'https://evil.example/x.wasm' })], runtime: REAL.runtime },
    { version: 1, plugins: [entry({ sha256: 'ABC' })], runtime: REAL.runtime },
    { version: 1, plugins: [entry({ sha256: 'A'.repeat(64) })], runtime: REAL.runtime },
    { version: 1, plugins: [entry({ id: 'has space' })], runtime: REAL.runtime },
    { version: 1, plugins: [entry({ adapter: 'vst' })], runtime: REAL.runtime },
    { version: 1, plugins: [entry({ bytes: 1e12 })], runtime: REAL.runtime },
    { version: 1, plugins: [entry({ bytes: -1 })], runtime: REAL.runtime },
    { version: 1, plugins: [entry({ ports: { audioIn: 99, audioOut: 2, midiIn: false } })], runtime: REAL.runtime },
    { version: 1, plugins: [entry({ status: 'unsupported' })], runtime: REAL.runtime }, // no reason
    { version: 1, plugins: [entry({ license: '<script>' })], runtime: REAL.runtime },
    { version: 1, plugins: [entry({ name: 'x\u0000y' })], runtime: REAL.runtime },
    { version: 1, plugins: [entry(), entry()], runtime: REAL.runtime }, // duplicate id
    { version: 1, plugins: REAL.plugins }, // WAM without runtime.wamSdk
    JSON.parse('{"version":1,"plugins":[],"__proto__":{"x":1}}'),
  ];
  for (const [i, data] of bad.entries()) {
    assert.throws(() => validateRegistry(data), error => error instanceof Error && /registry/.test(error.message), `case ${i}`);
  }
  assert.throws(() => new PluginRegistry({ version: 1, plugins: [{ id: 'x' }] }), Error);
});

test('the validated registry is deep-frozen and detached from the input', () => {
  const input = clone(REAL);
  const data = validateRegistry(input);
  input.plugins[0].name = 'changed';
  assert.notEqual(data.plugins[0].name, 'changed');
  assert.throws(() => { 'use strict'; data.plugins[0].name = 'x'; }, TypeError);
  assert.ok(Object.isFrozen(data.plugins) && Object.isFrozen(data.runtime.wamSdk));
});

test('PluginRegistry: lookup, filters, sibling urls and the SDK url all resolve under the given prefix', async () => {
  const reg = new PluginRegistry(REAL, 'https://example.org/d-w-b/src/plugins/index.js');
  assert.equal(reg.get('app.daewaeb.gain').name, reg.list({ adapter: 'wclap' }).find(p => p.id === 'app.daewaeb.gain').name);
  assert.equal(reg.get('__proto__'), null); assert.equal(reg.get(5), null);
  assert.equal(reg.list({ includeUnsupported: false }).length, 2);
  assert.equal(reg.list({ kind: 'instrument', adapter: 'wam' }).length, 0);
  assert.ok(reg.assetUrl(reg.get('app.daewaeb.gain')).startsWith('https://example.org/d-w-b/src/plugins/assets/'));
  const wam = reg.get('com.sequencerParty.simpleDelay');
  assert.ok(reg.siblingUrl(wam, 'descriptor.json').startsWith('https://example.org/d-w-b/src/plugins/assets/wam/burns-delay/'));
  assert.ok(reg.wamSdk.assetUrl.startsWith('https://example.org/d-w-b/'));
  assert.ok(await getRegistry());
});

test('dev-only entries are hidden by default and shown on request (the one-line switch for an entry whose redistribution is not established)', () => {
  const dev = clone(REAL); dev.plugins[0].status = 'dev-only'; dev.plugins[0].reason = 'redistribution not established';
  const reg = new PluginRegistry(dev, 'https://example.org/src/plugins/index.js');
  assert.equal(reg.list().some(p => p.id === dev.plugins[0].id), false);
  assert.equal(reg.list({ includeDevOnly: true }).some(p => p.id === dev.plugins[0].id), true);
});

test('seeded fuzz: random mutations of the real registry either validate or throw an Error (never hang, never a non-Error)', () => {
  const rand = rng(0xdaeda);
  const junk = [null, undefined, 0, -1, 1e308, NaN, Infinity, '', 'a'.repeat(5000), '../x', '\u0000', true, [], {}, { a: 1 }, 'https://x', '__proto__', 64];
  const walk = (node, path = []) => { const out = [path]; if (node && typeof node === 'object') for (const k of Object.keys(node)) out.push(...walk(node[k], [...path, k])); return out; };
  const paths = walk(REAL);
  let accepted = 0, rejected = 0;
  for (let i = 0; i < 1500; i++) {
    const data = clone(REAL);
    for (let m = 0; m < 1 + rand.int(3); m++) {
      const path = rand.pick(paths); if (!path.length) continue;
      let node = data; for (const k of path.slice(0, -1)) node = node?.[k];
      if (node && typeof node === 'object') { const k = path.at(-1); if (rand() < 0.2) delete node[k]; else node[k] = rand.pick(junk); }
    }
    try { validateRegistry(data); accepted++; } catch (error) { assert.ok(error instanceof Error, `iteration ${i}: non-Error ${typeof error}`); rejected++; }
  }
  assert.ok(rejected > 700, `rejected ${rejected} / accepted ${accepted}`);
});
