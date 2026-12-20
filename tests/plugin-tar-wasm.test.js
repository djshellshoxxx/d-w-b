// tar.gz bundle reader and wasm import scanner: hostile inputs, caps, and the "no network / no filesystem imports" assertion. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTar, readBundle, safeTarPath, gunzipCapped } from '../src/plugins/tar.js';
import { scanWasm, checkWclapModule, validateWclapBytes, inspectImports, WASI_ALLOWED } from '../src/plugins/wasm-scan.js';
import { makeWasiStubs } from '../src/plugins/wclap/wclap-core.mjs';
import { LIMITS, PluginError } from '../src/plugins/limits.js';
import { tar, tarEntry, gzip, wasm, validWclap, readAsset, rng, rejectsCleanly } from './plugin-fake.js';

const txt = s => new TextEncoder().encode(s);

test('safeTarPath normalises benign names and rejects traversal, absolute, backslash and NUL', () => {
  assert.equal(safeTarPath('./a//b/./c.txt'), 'a/b/c.txt'); assert.equal(safeTarPath('./'), null);
  for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'C:/x', 'a\\b', 'a\0b', 'a/..', 'x'.repeat(201)]) assert.throws(() => safeTarPath(bad), PluginError, JSON.stringify(bad));
});

test('parseTar reads regular files and rejects links, devices, traversal, duplicate names, bad checksums and truncation', () => {
  const ok = parseTar(tar([{ name: 'module.wasm', data: txt('wasm') }, { name: 'dir/', type: '5' }, { name: 'dir/index.html', data: txt('<p>') }]));
  assert.deepEqual([...ok.keys()].sort(), ['dir/index.html', 'module.wasm']);
  assert.equal(new TextDecoder().decode(ok.get('dir/index.html')), '<p>');
  const cases = {
    symlink: [{ name: 'a', type: '2', linkname: '/etc/passwd' }], hardlink: [{ name: 'a', type: '1', linkname: 'b' }], chardev: [{ name: 'a', type: '3' }], blockdev: [{ name: 'a', type: '4' }], fifo: [{ name: 'a', type: '6' }],
    traversal: [{ name: '../evil', data: txt('x') }], absolute: [{ name: '/evil', data: txt('x') }], duplicate: [{ name: 'a', data: txt('1') }, { name: './a', data: txt('2') }],
    checksum: [{ name: 'a', data: txt('x'), badChecksum: true }],
  };
  for (const [name, entries] of Object.entries(cases)) assert.throws(() => parseTar(tar(entries)), error => error instanceof PluginError && error.code === 'bad-bundle', name);
  const good = tar([{ name: 'a', data: new Uint8Array(1000) }]);
  assert.throws(() => parseTar(good.subarray(0, 700)), PluginError, 'truncated inside the data');
  assert.throws(() => parseTar(tar([tarEntry('big', new Uint8Array(10), { size: 1e9 })])), PluginError, 'declared size far past the end');
  assert.throws(() => parseTar(new Uint8Array(512).fill(7)), PluginError, 'garbage header');
  assert.throws(() => parseTar('x'), PluginError);
});

test('parseTar caps: entry count, per-file size and total size', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ name: `f${i}`, data: txt('x') }));
  assert.throws(() => parseTar(tar(many), { maxEntries: 10 }), /more than 10/);
  assert.throws(() => parseTar(tar([{ name: 'a', data: new Uint8Array(5000) }]), { maxFileBytes: 4096 }), PluginError);
  assert.throws(() => parseTar(tar([{ name: 'a', data: new Uint8Array(3000) }, { name: 'b', data: new Uint8Array(3000) }]), { maxTotalBytes: 5000 }), PluginError);
  assert.equal(parseTar(tar([{ name: 'a', data: new Uint8Array(4096) }]), { maxFileBytes: 4096 }).size, 1);
});

test('gunzipCapped refuses a gzip bomb before it inflates, and non-gzip input', async () => {
  const bomb = gzip(new Uint8Array(64 * 1024 * 1024)); // 64 MiB of zeros -> tiny
  assert.ok(bomb.length < 200 * 1024);
  const t0 = Date.now();
  const r = await rejectsCleanly(() => gunzipCapped(bomb, 1 << 20));
  assert.equal(r.error.code, 'too-large'); assert.ok(Date.now() - t0 < 3000);
  assert.equal((await rejectsCleanly(() => gunzipCapped(txt('not gzip at all'), 1 << 20))).error.code, 'bad-bundle');
  const bad = gzip(txt('hello world hello world')); bad[bad.length - 6] ^= 0xff; // corrupt CRC
  assert.equal((await rejectsCleanly(() => gunzipCapped(bad, 1 << 20))).error.code, 'bad-bundle');
  assert.equal((await rejectsCleanly(() => gunzipCapped(gzip(txt('x')).subarray(0, 12), 1 << 20))).error.code, 'bad-bundle', 'truncated gzip');
});

test('readBundle: module.wasm (or the only top-level .wasm) is found; a bundle without one is rejected; the vendored bundles open', async () => {
  const w = validWclap();
  assert.deepEqual((await readBundle(gzip(tar([{ name: 'module.wasm', data: w }, { name: 'x/index.html', data: txt('hi') }])))).wasm, w);
  assert.deepEqual((await readBundle(gzip(tar([{ name: 'plugin.wasm', data: w }])))).wasm, w);
  assert.equal((await rejectsCleanly(() => readBundle(gzip(tar([{ name: 'readme.txt', data: txt('x') }]))))).error.code, 'bad-bundle');
  assert.equal((await rejectsCleanly(() => readBundle(gzip(tar([{ name: 'a.wasm', data: w }, { name: 'b.wasm', data: w }]))))).error.code, 'bad-bundle', 'ambiguous');
  for (const rel of ['assets/wclap/signalsmith-basics/basics.wclap.tar.gz', 'assets/wclap/signalsmith-clap-cpp/example-plugins.wclap.tar.gz']) {
    const { wasm: bytes, files } = await readBundle(await readAsset(rel));
    assert.ok(bytes.length > 100000 && files.size >= 2, rel);
    assert.ok(validateWclapBytes(bytes).imports.length > 0);
  }
  const abort = new AbortController(); abort.abort();
  assert.equal((await rejectsCleanly(() => readBundle(gzip(tar([{ name: 'module.wasm', data: w }])), { signal: abort.signal }))).error.code, 'aborted');
});

test('scanWasm / checkWclapModule: accepts a well-formed WCLAP skeleton and every vendored binary', async () => {
  const info = validateWclapBytes(validWclap());
  assert.equal(info.unboundedMemory, true, 'a defined memory without a maximum is flagged for monitoring');
  assert.deepEqual(info.imports, []);
  const imported = validateWclapBytes(validWclap({ imports: [{ module: 'env', name: 'memory', kind: 'memory', initial: 2, maximum: 32768 }, { module: 'wasi_snapshot_preview1', name: 'fd_write', kind: 'func' }], memory: null }));
  assert.equal(imported.wasi, true); assert.equal(imported.memory.initial, 2); assert.equal(imported.unboundedMemory, false);
  for (const rel of ['assets/wclap/clack/clack_plugin_gain.wasm', 'assets/wclap/clack/clack_plugin_polysynth.wasm', 'assets/wclap/daewaeb-basics/basics.wclap.wasm']) assert.ok(validateWclapBytes(await readAsset(rel)).scan.exports.some(e => e.name === 'clap_entry'), rel);
});

test('NO network or filesystem imports: anything beyond env.memory and the no-I/O WASI subset is refused before instantiation', () => {
  const dangerous = [['env', 'fetch', 'func'], ['env', 'XMLHttpRequest', 'func'], ['env', 'emscripten_run_script', 'func'], ['env', 'abort', 'func'], ['env', 'table', 'table'],
    ['wasi_snapshot_preview1', 'sock_open', 'func'], ['wasi_snapshot_preview1', 'sock_send', 'func'], ['wasi_snapshot_preview1', 'sock_accept', 'func'], ['wasi_snapshot_preview1', 'path_open', 'func'],
    ['wasi_snapshot_preview1', 'path_unlink_file', 'func'], ['wasi_snapshot_preview1', 'path_create_directory', 'func'], ['wasi_snapshot_preview1', 'fd_readdir', 'func'], ['wasi_snapshot_preview1', 'fd_pwrite', 'func'],
    ['wasi_snapshot_preview1', 'poll_oneoff', 'func'], ['wasi_snapshot_preview1', 'proc_raise', 'func'], ['wasi_unstable', 'fd_write', 'func'], ['wasi:sockets/tcp', 'connect', 'func'], ['js', 'eval', 'func'], ['GOT.mem', 'x', 'global']];
  for (const [module, name, kind] of dangerous) {
    const bytes = validWclap({ imports: [{ module, name, kind }] });
    const r = (() => { try { validateWclapBytes(bytes); return null; } catch (e) { return e; } })();
    assert.ok(r instanceof PluginError && r.code === 'unsupported', `${module}.${name} (${kind}) -> ${r?.code ?? 'ACCEPTED'}`);
  }
  for (const name of WASI_ALLOWED) assert.doesNotMatch(name, /^(sock_|path_|fd_readdir|fd_pwrite|fd_pread|poll_|proc_raise|fd_renumber|fd_allocate|fd_filestat_set)/, `${name} must not be allowed`);
  assert.ok(WASI_ALLOWED.size <= 16);
});

test('WASI_ALLOWED is exactly the set of functions the host provides (no import is allowed that the host cannot satisfy, none provided silently)', () => {
  const provided = Object.keys(makeWasiStubs(() => null)).sort();
  assert.deepEqual([...WASI_ALLOWED].sort(), provided);
});

test('memory and size caps: oversize initial memory, > 16 MiB, bad magic/version, missing exports, two memories', () => {
  const code = fn => { try { fn(); return null; } catch (e) { assert.ok(e instanceof PluginError, 'PluginError'); return e.code; } };
  assert.equal(code(() => validateWclapBytes(validWclap({ memory: { initial: LIMITS.maxMemoryPages + 1 } }))), 'too-large');
  assert.equal(code(() => validateWclapBytes(validWclap({ memory: { initial: 4, maximum: 2 } }))), 'bad-module');
  assert.equal(code(() => scanWasm(new Uint8Array(LIMITS.maxWasmBytes + 1))), 'too-large');
  assert.equal(code(() => scanWasm(new Uint8Array([1, 2, 3, 4, 1, 0, 0, 0]))), 'bad-module');
  assert.equal(code(() => scanWasm(new Uint8Array([0, 0x61, 0x73, 0x6d, 2, 0, 0, 0]))), 'bad-module');
  assert.equal(code(() => scanWasm(new Uint8Array(3))), 'bad-module');
  assert.equal(code(() => scanWasm('nope')), 'bad-module');
  assert.equal(code(() => validateWclapBytes(wasm({ memory: { initial: 1 }, exports: [{ name: 'memory', kind: 'memory' }] }))), 'bad-module', 'no clap_entry');
  assert.equal(code(() => validateWclapBytes(validWclap({ tables: 2 }))), null, 'two tables defined but one exported is fine');
  assert.equal(code(() => validateWclapBytes(wasm({ memory: { initial: 1 }, exports: [{ name: 'clap_entry', kind: 'global' }, { name: 'malloc', kind: 'func' }] }))), 'bad-module', 'no exported table / memory');
  assert.equal(code(() => validateWclapBytes(validWclap({ imports: [{ module: 'env', name: 'memory', kind: 'memory', initial: 1 }] }))), 'bad-module', 'two memories');
  assert.equal(code(() => validateWclapBytes(validWclap(), { maxMemoryPages: 1 })), 'too-large', 'caller-lowered page cap applies');
  assert.equal(inspectImports(validWclap()).memory, null);
});

test('seeded fuzz: mutated wasm headers and sections reject cleanly (Error only), fast, and the scanner never reads out of bounds', async () => {
  const rand = rng(0xc1a9);
  const seeds = [validWclap(), validWclap({ imports: [{ module: 'wasi_snapshot_preview1', name: 'fd_write', kind: 'func' }, { module: 'env', name: 'memory', kind: 'memory', initial: 2, maximum: 100 }], memory: null }),
    await readAsset('assets/wclap/clack/clack_plugin_gain.wasm')];
  let accepted = 0, rejected = 0; const t0 = Date.now();
  for (let i = 0; i < 3000; i++) {
    const base = seeds[i % seeds.length];
    const bytes = base.slice(0, Math.min(base.length, i % 3 === 2 ? 4096 : base.length));
    const kind = rand.int(6);
    if (kind === 0) bytes[rand.int(Math.min(8, bytes.length))] = rand.int(256);              // header
    else if (kind === 1) for (let k = 0; k < 1 + rand.int(4); k++) bytes[rand.int(Math.min(bytes.length, 200))] = rand.int(256); // early sections
    else if (kind === 2) for (let k = 0; k < 8; k++) bytes[rand.int(bytes.length)] = rand.pick([0, 0xff, 0x80, 0x7f]);   // LEB-ish bytes
    else if (kind === 3) { const cut = rand.int(bytes.length); try { scanWasm(bytes.subarray(0, cut)); accepted++; } catch (e) { assert.ok(e instanceof Error); rejected++; } continue; } // truncation
    else if (kind === 4) bytes.set([0xff, 0xff, 0xff, 0xff, 0x0f], 8 + rand.int(Math.max(1, Math.min(40, bytes.length - 13)))); // huge LEB sizes/counts
    else bytes.set(new Uint8Array(rand.int(16)).map(() => rand.int(256)), 8 + rand.int(Math.max(1, Math.min(60, bytes.length - 20))));
    try { validateWclapBytes(bytes); accepted++; } catch (e) { assert.ok(e instanceof Error, `iteration ${i}: non-Error ${typeof e}`); rejected++; }
  }
  assert.ok(Date.now() - t0 < 20000, 'fuzz completes quickly (no hang)');
  assert.ok(rejected > 1000, `rejected ${rejected}, accepted ${accepted}`);
});

test('seeded fuzz: mutated tar archives reject cleanly or parse, never hang or throw non-Errors', () => {
  const rand = rng(0x7a12);
  const base = tar([{ name: 'module.wasm', data: validWclap() }, { name: 'ui/index.html', data: txt('<html></html>') }, { name: 'ui/a.js', data: txt('1') }]);
  let rejected = 0;
  for (let i = 0; i < 2000; i++) {
    const bytes = base.slice(0, rand() < 0.3 ? rand.int(base.length) : base.length);
    for (let k = 0; k < rand.int(5); k++) bytes[rand.int(bytes.length || 1)] = rand.int(256);
    try { parseTar(bytes); } catch (e) { assert.ok(e instanceof Error, `iteration ${i}`); rejected++; }
  }
  assert.ok(rejected > 500, `rejected ${rejected}`);
});
