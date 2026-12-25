// sha256 verification before execution, fetch size caps and abort, and the trust-policy matrix (bundled / user URL / user file x WCLAP / WAM). MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sha256Hex, fetchBytes, fetchVerified, verifyBytes, raceAbort, deadline } from '../src/plugins/hash.js';
import { decideTrust, enforceTrust, checkUserUrl, wamWarning, ORIGINS } from '../src/plugins/trust.js';
import { createWamInstance } from '../src/plugins/wam/wam-host.js';
import { PluginRegistry } from '../src/plugins/registry.js';
import { LIMITS, PluginError } from '../src/plugins/limits.js';
import { readJson, rejectsCleanly } from './plugin-fake.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = new TextEncoder().encode('hello plugin');
const okFetch = (body, { status = 200, onCall } = {}) => async (url, init) => { onCall?.(url, init); return new Response(body, { status }); };

test('sha256Hex matches node:crypto for empty, small and 1 MiB inputs', async () => {
  for (const input of [new Uint8Array(0), bytes, new Uint8Array(1 << 20).map((_, i) => i * 31)]) assert.equal(await sha256Hex(input), sha(input));
  assert.equal(await sha256Hex(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length)), sha(bytes), 'ArrayBuffer input');
});

test('verifyBytes: good hash passes, a flipped bit is a hash-mismatch that names the asset and says it was not run', async () => {
  assert.equal(await verifyBytes(bytes, sha(bytes), 'x.wasm'), sha(bytes));
  const bad = bytes.slice(); bad[3] ^= 1;
  const { error } = await rejectsCleanly(() => verifyBytes(bad, sha(bytes), 'x.wasm'));
  assert.ok(error instanceof PluginError && error.code === 'hash-mismatch' && /x\.wasm/.test(error.message) && /not run/.test(error.message));
});

test('fetchVerified returns the bytes only when the hash matches; the response is never exposed on mismatch', async () => {
  assert.deepEqual(await fetchVerified('https://x/a', sha(bytes), { fetch: okFetch(bytes) }), bytes);
  const { error } = await rejectsCleanly(() => fetchVerified('https://x/a', sha(bytes), { fetch: okFetch(new Uint8Array([1, 2, 3])) }));
  assert.equal(error.code, 'hash-mismatch');
  for (const badHash of ['', 'abc', 'A'.repeat(64), sha(bytes) + '0', null, undefined, 5]) {
    const r = await rejectsCleanly(() => fetchVerified('https://x/a', badHash, { fetch: okFetch(bytes) }));
    assert.equal(r.error?.code, 'bad-descriptor', `hash ${JSON.stringify(badHash)} is refused up front`);
  }
});

test('fetchBytes: HTTP errors, oversize bodies (declared and streamed), and network failures are PluginErrors', async () => {
  assert.equal((await rejectsCleanly(() => fetchBytes('https://x/a', { fetch: okFetch('no', { status: 404 }) }))).error.code, 'fetch-failed');
  assert.equal((await rejectsCleanly(() => fetchBytes('https://x/a', { fetch: async () => { throw new TypeError('network down'); } }))).error.code, 'fetch-failed');
  const big = new Uint8Array(5000);
  assert.equal((await rejectsCleanly(() => fetchBytes('https://x/a', { maxBytes: 4096, fetch: okFetch(big) }))).error.code, 'too-large');
  const declared = async () => new Response(new Uint8Array(10), { headers: { 'content-length': '999999999' } });
  assert.equal((await rejectsCleanly(() => fetchBytes('https://x/a', { maxBytes: 4096, fetch: declared }))).error.code, 'too-large');
  const endless = async () => new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(65536)); } }));
  assert.equal((await rejectsCleanly(() => fetchBytes('https://x/a', { maxBytes: 1 << 20, fetch: endless }))).error.code, 'too-large', 'an endless body is cut at the cap');
});

test('fetchBytes honours AbortSignal and the load timeout (a hung server cannot hang the host)', async () => {
  const hang = (url, init) => new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted'))));
  const ac = new AbortController(); const p = rejectsCleanly(() => fetchBytes('https://x/a', { fetch: hang, signal: ac.signal })); ac.abort();
  assert.equal((await p).error.name, 'AbortError');
  const t0 = Date.now();
  const r = await rejectsCleanly(() => fetchBytes('https://x/a', { fetch: hang, timeoutMs: 80 }));
  assert.equal(r.error.code, 'timeout'); assert.ok(Date.now() - t0 < 1500);
});

test('raceAbort / deadline: abort wins, timeout is reported, cleanup is idempotent', async () => {
  const never = new Promise(() => {});
  const ac = new AbortController(); const p = rejectsCleanly(() => raceAbort(never, ac.signal)); ac.abort();
  assert.equal((await p).error.code, 'aborted');
  const guard = deadline(undefined, 40);
  const r = await rejectsCleanly(() => raceAbort(never, guard.signal));
  assert.equal(r.error.code, 'timeout'); assert.equal(guard.timedOut(), true); guard.cleanup(); guard.cleanup();
});

test('trust matrix: bundled loads silently; user WCLAP loads (sandbox); user WAM URL and file need explicit consent', async () => {
  const cases = [
    ['wclap', 'bundled', { allow: true, needsConfirm: false }], ['wam', 'bundled', { allow: true, needsConfirm: false }],
    ['wclap', 'user-url', { allow: true, needsConfirm: false }], ['wclap', 'user-file', { allow: true, needsConfirm: false }],
    ['wam', 'user-url', { allow: true, needsConfirm: true }], ['wam', 'user-file', { allow: true, needsConfirm: true }],
    ['vst', 'bundled', { allow: false, needsConfirm: false }], ['wam', 'sideload', { allow: false, needsConfirm: false }], [undefined, undefined, { allow: false, needsConfirm: false }],
  ];
  for (const [adapter, origin, want] of cases) { const got = decideTrust({ adapter, origin }); assert.equal(got.allow, want.allow, `${adapter}/${origin}`); assert.equal(got.needsConfirm, want.needsConfirm, `${adapter}/${origin}`); assert.ok(got.reason.length > 3); }
  assert.deepEqual([...ORIGINS], ['bundled', 'user-url', 'user-file']);
});

test('enforceTrust: only a callback returning exactly true is consent; the warning says it is JavaScript with page privileges and names the source', async () => {
  const src = { adapter: 'wam', origin: 'user-url', url: 'https://plugins.example/p/index.js' };
  let message = '';
  assert.equal((await enforceTrust(src, m => { message = m; return true; })).allow, true);
  assert.match(message, /JavaScript/); assert.match(message, /privileges/); assert.ok(message.includes(src.url));
  assert.match(wamWarning({ origin: 'user-file', name: 'my-synth.js', sha256: 'ab'.repeat(32) }), /my-synth\.js[\s\S]*SHA-256: (ab){32}/);
  for (const answer of [false, undefined, null, 0, 1, 'true', 'yes', {}, [], Promise.resolve(false)]) {
    const r = await rejectsCleanly(() => enforceTrust(src, () => answer));
    assert.equal(r.error?.code, 'untrusted', `answer ${String(answer)} is not consent`);
  }
  assert.equal((await rejectsCleanly(() => enforceTrust(src, undefined))).error.code, 'untrusted', 'no callback = no consent');
  assert.equal((await rejectsCleanly(() => enforceTrust(src, () => { throw new Error('dialog crashed'); }))).error.code, 'untrusted');
  assert.equal((await rejectsCleanly(() => enforceTrust(src, async () => { throw 'string'; }))).error.code, 'untrusted');
  assert.equal((await enforceTrust(src, async () => true)).allow, true, 'async consent works');
  assert.equal((await enforceTrust({ adapter: 'wclap', origin: 'user-file' }, undefined)).allow, true, 'WCLAP needs no callback');
});

test('checkUserUrl: https, loopback http and blob only', () => {
  for (const ok of ['https://a.example/x.js', 'http://localhost:8080/x.js', 'http://127.0.0.1/x.js', 'blob:https://a.example/uuid']) assert.ok(checkUserUrl(ok));
  for (const bad of ['http://a.example/x.js', 'javascript:alert(1)', 'data:text/javascript,1', 'file:///etc/passwd', 'ftp://a/x', 'not a url', '', 'https://']) assert.throws(() => checkUserUrl(bad), error => error instanceof PluginError, bad);
});

test('WAM loading: a user URL/file never reaches importer() without consent; bundled assets are verified before import, tampered ones never imported', async () => {
  const reg = new PluginRegistry(await readJson('registry.json'), 'https://example.org/d-w-b/src/plugins/index.js');
  const imports = [];
  const importer = async url => { imports.push(url); throw new Error('stop after import'); };
  const ctx = { sampleRate: 48000, currentTime: 0 };
  const noConsent = await rejectsCleanly(() => createWamInstance({ context: ctx, entry: null, registry: reg, source: { origin: 'user-url', url: 'https://plugins.example/p.js' }, importer }));
  assert.equal(noConsent.error.code, 'untrusted'); assert.deepEqual(imports, []);
  const fileNo = await rejectsCleanly(() => createWamInstance({ context: ctx, entry: null, registry: reg, source: { origin: 'user-file', file: { name: 'a.js', bytes: new Uint8Array([1]) } }, importer, confirm: () => false }));
  assert.equal(fileNo.error.code, 'untrusted'); assert.deepEqual(imports, []);
  const entry = reg.get('com.sequencerParty.simpleDelay');
  const tampered = async url => new Response(new Uint8Array([1, 2, 3]));
  const mismatch = await rejectsCleanly(() => createWamInstance({ context: ctx, entry, registry: reg, source: { origin: 'bundled' }, fetch: tampered, importer }));
  assert.equal(mismatch.error.code, 'hash-mismatch'); assert.deepEqual(imports, [], 'a hash mismatch never reaches import()');
});

test('limits are the documented ones', () => {
  assert.equal(LIMITS.maxWasmBytes, 16 * 1024 * 1024); assert.equal(LIMITS.maxStateBytes, 1024 * 1024); assert.equal(LIMITS.maxParams, 512);
  assert.ok(LIMITS.maxMemoryPages >= 256 && LIMITS.maxEventQueue >= 1024 && LIMITS.loadTimeoutMs > 0);
  assert.throws(() => { LIMITS.maxParams = 1; }, TypeError);
});
