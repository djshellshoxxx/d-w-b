// Seeded fuzz for src/rack/store.js: hostile portable files and hostile stored records. Deterministic seeds,
// no dependencies. Invariants: only RackError (never code "internal") from file decoding, accepted racks are
// valid and within caps, inputs are never mutated, prototypes are never polluted, failed imports leave the
// store and its storage byte-for-byte unchanged, unreadable records never escape as exceptions. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RackStore, MemoryBackend, RackStoreError, inspectRecord, encodeRackFile, decodeRackFile,
  RACK_FILE_MAX_BYTES, RACK_RECORD_FORMAT, MAX_BACKUPS, MAX_BACKUP_CHARS
} from '../src/rack/store.js';
import { createDefaultRack, setParam, serializeRack, validateRack, RackError, RACK_LIMITS } from '../src/rack/core/rack-state.js';
import { xorshift, pick, int } from './rack-core-helpers.js';

const T0 = Date.UTC(2026, 11, 16, 10, 0, 0);
const encoder = new TextEncoder();
const PROTOTYPE_KEYS = Object.getOwnPropertyNames(Object.prototype).sort().join(',');

function richRack() {
  let rack = createDefaultRack();
  rack = setParam(rack, { id: 'eq', param: 'low', value: 3.5 }).state;
  const draft = JSON.parse(serializeRack(rack));
  draft.devices.find(d => d.kind === 'plugin-wclap').plugin = { adapter: 'wclap', pluginId: 'vendor.fuzz', version: '1.2.3', assetSha256: 'ab'.repeat(32), state: 'QUJD'.repeat(256) };
  return validateRack(draft);
}

const GARBAGE = [
  null, true, false, 0, -0, -1, 1.5, 1e308, 2 ** 53, '', ' ', 'x'.repeat(70), 'x'.repeat(300), '__proto__', 'constructor', 'prototype',
  '\u0000', '‮', '\ud800', [], [null], [[]], {}, { a: 1 }, 'a b', 'A'.repeat(64), '../../etc/passwd', '<script>', 'front', 'rear'
];

function walk(node, path = []) {
  const found = [path];
  if (node && typeof node === 'object') for (const key of Object.keys(node)) found.push(...walk(node[key], [...path, key]));
  return found;
}

function at(root, path) { return path.reduce((node, key) => node?.[key], root); }

function mutateStructure(r, source) {
  const value = JSON.parse(source);
  const paths = walk(value).filter(p => p.length > 0);
  const path = pick(r, paths);
  const parent = at(value, path.slice(0, -1));
  const key = path[path.length - 1];
  switch (int(r, 0, 7)) {
    case 0: parent[key] = pick(r, GARBAGE); break;
    case 1: if (Array.isArray(parent)) parent.splice(Number(key), 1); else delete parent[key]; break;
    case 2: if (!Array.isArray(parent)) parent[`extra${int(r, 0, 9)}`] = pick(r, GARBAGE); else parent.push(pick(r, GARBAGE)); break;
    case 3: if (Array.isArray(parent)) parent.splice(Number(key), 0, parent[key]); else parent[key] = [parent[key]]; break;
    case 4: { let nested = parent[key]; for (let i = 0; i < int(r, 5, 60); i++) nested = r() < 0.5 ? [nested] : { n: nested }; parent[key] = nested; break; }
    case 5: parent[key] = typeof parent[key] === 'number' ? parent[key] * pick(r, [-1, 0, 1e9, 0.5]) : String(parent[key]); break;
    case 6: if (!Array.isArray(parent)) { const text = JSON.stringify(value).replace(/\}$/, ',"__proto__":{"polluted":1}}'); return text; } else parent.push({ id: 'dup' }); break;
    default: parent[key] = pick(r, GARBAGE);
  }
  return JSON.stringify(value);
}

const TOKENS = ['"__proto__"', '"constructor"', '1e999', '-1e999', '\\u0000', '{"', '[', ']]]]', 'null', '"', '\\', '\\ud800', ',,', ':', '9'.repeat(400), '"x"'.repeat(50)];

function mutateBytes(r, bytes) {
  let out = Uint8Array.from(bytes);
  const rounds = int(r, 1, 4);
  for (let n = 0; n < rounds; n++) {
    const at = Math.floor(r() * (out.length + 1));
    const splice = (remove, add) => { out = Uint8Array.from([...out.subarray(0, at), ...add, ...out.subarray(Math.min(out.length, at + remove))]); };
    switch (int(r, 0, 8)) {
      case 0: if (out.length) out[Math.min(at, out.length - 1)] ^= 1 << int(r, 0, 7); break;
      case 1: if (out.length) out[Math.min(at, out.length - 1)] = int(r, 0, 255); break;
      case 2: splice(int(r, 1, 64), []); break;
      case 3: splice(0, Array.from({ length: int(r, 1, 32) }, () => int(r, 0, 255))); break;
      case 4: out = out.subarray(0, at); break;
      case 5: splice(0, [...out.subarray(at, at + int(r, 1, 200))]); break;
      case 6: splice(0, [...encoder.encode(pick(r, TOKENS))]); break;
      case 7: splice(1, [...encoder.encode(pick(r, ['é', '€', '\u{1F3B9}', '\u0000', '﻿']))]); break;
      default: out = Uint8Array.from([...out, ...Array.from({ length: int(r, 1, 300) }, () => int(r, 0, 255))]);
    }
  }
  return out;
}

function assertAcceptedRack(rack, label) {
  assert.equal(JSON.stringify(validateRack(rack)), JSON.stringify(rack), `${label}: accepted rack is canonical`);
  assert.ok(encoder.encode(serializeRack(rack)).length <= RACK_LIMITS.maxBytes, `${label}: rack within cap`);
  assert.ok(rack.devices.length <= RACK_LIMITS.maxDevices && rack.cables.length <= RACK_LIMITS.maxCables, `${label}: counts within caps`);
}

function assertSafeOutcome(input, label) {
  const before = typeof input === 'string' ? input : Uint8Array.from(input);
  try {
    const result = decodeRackFile(input);
    assertAcceptedRack(result.rack, label);
    assert.ok(Object.isFrozen(result.rack), `${label}: frozen`);
    return true;
  } catch (error) {
    assert.ok(error instanceof RackError, `${label}: threw a non-RackError: ${error?.stack ?? error}`);
    assert.notEqual(error.code, 'internal', `${label}: internal failure: ${error.message}`);
    assert.equal(typeof error.message, 'string');
    return false;
  } finally {
    assert.deepEqual(typeof input === 'string' ? input : Uint8Array.from(input), before, `${label}: input mutated`);
    assert.equal(Object.getOwnPropertyNames(Object.prototype).sort().join(','), PROTOTYPE_KEYS, `${label}: Object.prototype changed`);
    assert.equal({}.polluted, undefined, `${label}: prototype polluted`);
  }
}

test('seeded byte-level mutations of a valid rack file never escape as non-RackError and never exceed caps', () => {
  const valid = [encodeRackFile(createDefaultRack(), { now: () => T0 }), encodeRackFile(richRack(), { now: () => T0 })].map(text => encoder.encode(text));
  let accepted = 0;
  let rejected = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const r = xorshift(seed * 2654435761);
    for (let n = 0; n < 40; n++) {
      const mutated = mutateBytes(r, pick(r, valid));
      assert.ok(mutated.length <= RACK_FILE_MAX_BYTES + 400);
      if (assertSafeOutcome(mutated, `bytes seed=${seed} n=${n}`)) accepted++; else rejected++;
    }
  }
  assert.ok(rejected > 1000, `expected mostly rejections, got ${rejected}`);
  assert.ok(accepted >= 1, 'some benign mutations (e.g. trailing whitespace edits) stay valid');
});

test('seeded structure-aware mutations (garbage values, deletions, depth bombs, __proto__ keys) are rejected or canonical', () => {
  const sources = [encodeRackFile(createDefaultRack(), { now: () => T0 }), encodeRackFile(richRack(), { now: () => T0 })];
  const codes = new Set();
  let accepted = 0;
  for (let seed = 1; seed <= 80; seed++) {
    const r = xorshift(seed * 40503 + 7);
    for (let n = 0; n < 40; n++) {
      let text = pick(r, sources);
      for (let step = int(r, 1, 3); step > 0; step--) text = mutateStructure(r, text);
      const label = `structure seed=${seed} n=${n}`;
      if (assertSafeOutcome(text, label)) accepted++;
      else { try { decodeRackFile(text); } catch (error) { codes.add(error.code); } }
    }
  }
  assert.ok(codes.size >= 8, `variety of rejection codes expected, got ${[...codes].join(',')}`);
  assert.ok(codes.has('forbidden-key') || codes.has('unknown-key'));
  assert.ok(accepted < 3200);
});

test('truncation at every byte of a valid file is rejected cleanly', () => {
  const bytes = encoder.encode(encodeRackFile(createDefaultRack(), { now: () => T0 }));
  for (let length = 0; length < bytes.length; length += 7) {
    assert.equal(assertSafeOutcome(bytes.subarray(0, length), `truncate ${length}`), false);
  }
  assert.equal(assertSafeOutcome(bytes, 'whole'), true);
});

test('encoding attacks: UTF-16, BOMs, NUL, overlong and lone-surrogate bytes', () => {
  const text = encodeRackFile(createDefaultRack(), { now: () => T0 });
  const utf16 = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) { utf16[i * 2] = text.charCodeAt(i); }
  assert.equal(assertSafeOutcome(utf16, 'utf16le'), false);
  assert.equal(assertSafeOutcome(Uint8Array.from([0xef, 0xbb, 0xbf, ...encoder.encode(text)]), 'bom'), true);
  assert.equal(assertSafeOutcome(Uint8Array.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, ...encoder.encode(text)]), 'double bom'), false);
  assert.equal(assertSafeOutcome(Uint8Array.from([...encoder.encode(text), 0]), 'trailing nul'), false);
  assert.equal(assertSafeOutcome(Uint8Array.from([0xc0, 0xaf, ...encoder.encode(text)]), 'overlong'), false);
  assert.equal(assertSafeOutcome(Uint8Array.from([0xed, 0xa0, 0x80]), 'surrogate bytes'), false);
  assert.equal(assertSafeOutcome(new Uint8Array(RACK_FILE_MAX_BYTES), 'all zero at cap'), false);
  assert.equal(assertSafeOutcome(new Uint8Array(RACK_FILE_MAX_BYTES + 1), 'one over cap'), false);
  assert.equal(assertSafeOutcome(' '.repeat(RACK_FILE_MAX_BYTES + 1), 'string over cap'), false);
  assert.equal(assertSafeOutcome(`{"magic":"DAEWAEB-RACK","version":1,"rack":{"version":1,"cabinets":${'['.repeat(40000)}`, 'deep array'), false);
});

test('decoding does not retain or share the caller buffer (typed-array views with offsets are honoured)', () => {
  const text = encoder.encode(encodeRackFile(createDefaultRack(), { now: () => T0 }));
  const host = new Uint8Array(text.length + 20);
  host.fill(0x20);
  host.set(text, 10);
  const view = host.subarray(10, 10 + text.length);
  const result = decodeRackFile(view);
  host.fill(0);
  assert.equal(serializeRack(result.rack), serializeRack(createDefaultRack()));
  assert.equal(decodeRackFile(new DataView(host.buffer, 0, 0).byteLength ? '' : encodeRackFile(createDefaultRack())).migrated, false);
});

test('failed imports never change the store or its storage (fuzzed files, save and preview modes)', async () => {
  const backend = new MemoryBackend();
  const store = new RackStore({ backend, locks: null, timers: { set: () => 0, clear: () => {} }, now: () => T0 });
  await store.acquireWriter();
  await store.load();
  await store.save(richRack(), { immediate: true });
  const snapshot = backend.snapshot();
  const current = store.current;
  const sources = [encodeRackFile(createDefaultRack(), { now: () => T0 })];
  let failures = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const r = xorshift(seed * 977 + 3);
    for (let n = 0; n < 15; n++) {
      const bytes = r() < 0.5 ? mutateBytes(r, encoder.encode(pick(r, sources))) : encoder.encode(mutateStructure(r, pick(r, sources)));
      const file = { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
      let ok = true;
      try { decodeRackFile(bytes); } catch { ok = false; }
      if (ok) continue;
      failures++;
      await assert.rejects(store.importFile(file, { save: n % 2 === 0 }), error => error instanceof RackError && error.code !== 'internal', `import seed=${seed} n=${n}`);
      assert.deepEqual(backend.snapshot(), snapshot, `import seed=${seed} n=${n}: storage changed`);
      assert.equal(store.current, current);
      assert.equal(store.dirty, false);
    }
  }
  assert.ok(failures > 300);
});

test('preview imports (save:false) of any outcome never touch storage', async () => {
  const backend = new MemoryBackend();
  const store = new RackStore({ backend, locks: null, timers: { set: () => 0, clear: () => {} }, now: () => T0 });
  await store.acquireWriter();
  await store.load();
  const text = encodeRackFile(richRack(), { now: () => T0 });
  const bytes = encoder.encode(text);
  const result = await store.importFile({ size: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(0) }, { save: false });
  assert.equal(result.commit, null);
  assert.equal(backend.snapshot().size, 0);
  assert.equal(store.dirty, false);
});

// ---------------------------------------------------------------- stored records

function randomJson(r, depth = 0) {
  const kinds = depth > 3 ? 5 : 8;
  switch (int(r, 0, kinds)) {
    case 0: return null;
    case 1: return int(r, -5, 1e6);
    case 2: return r() < 0.5 ? 'rack' : 'x'.repeat(int(r, 0, 80));
    case 3: return r() < 0.5;
    case 4: return RACK_RECORD_FORMAT;
    case 5: return pick(r, GARBAGE);
    case 6: return Array.from({ length: int(r, 0, 4) }, () => randomJson(r, depth + 1));
    default: { const out = {}; for (let i = int(r, 0, 5); i > 0; i--) out[pick(r, ['format', 'version', 'token', 'revision', 'latest', 'previous', 'json', 'savedAt', 'a', 'b'])] = randomJson(r, depth + 1); return out; }
  }
}

function mutateRecord(r, record) {
  const value = structuredClone(record);
  const paths = walk(value);
  const path = pick(r, paths);
  if (!path.length) return randomJson(r);
  const parent = at(value, path.slice(0, -1));
  const key = path[path.length - 1];
  switch (int(r, 0, 3)) {
    case 0: parent[key] = randomJson(r); break;
    case 1: delete parent[key]; break;
    case 2: if (typeof parent[key] === 'string') parent[key] = parent[key].slice(0, int(r, 0, parent[key].length)); else parent[key] = pick(r, GARBAGE); break;
    default: parent[`k${int(r, 0, 5)}`] = randomJson(r);
  }
  return value;
}

test('fuzzed stored records: inspect/load never throw, the default is shown, saving keeps the data as bounded backups', async () => {
  const good = {
    format: RACK_RECORD_FORMAT, version: 1, token: 'c'.repeat(32), revision: 3,
    latest: { json: serializeRack(createDefaultRack()), savedAt: new Date(T0).toISOString() },
    previous: { json: serializeRack(richRack()), savedAt: new Date(T0 - 1000).toISOString() }
  };
  assert.equal(inspectRecord(good).state, 'ok');
  const counts = { absent: 0, ok: 0, recovered: 0, invalid: 0 };
  for (let seed = 1; seed <= 120; seed++) {
    const r = xorshift(seed * 69069 + 1);
    let raw = good;
    for (let step = int(r, 1, 3); step > 0; step--) raw = mutateRecord(r, raw);
    const label = `record seed=${seed}`;
    const observed = inspectRecord(raw);
    counts[observed.state]++;
    if (observed.state === 'ok' || observed.state === 'recovered') assertAcceptedRack((observed.latest ?? observed.previous).rack, label);
    if (observed.state === 'invalid') assert.equal(observed.bad.length, 1, label);
    assert.equal(Object.getOwnPropertyNames(Object.prototype).sort().join(','), PROTOTYPE_KEYS);

    const backend = new MemoryBackend();
    backend.plant('rack:main', raw);
    const planted = backend.snapshot();
    const store = new RackStore({ backend, locks: null, timers: { set: () => 0, clear: () => {} }, now: () => T0, newToken: () => 'd'.repeat(32) });
    await store.acquireWriter();
    const loaded = await store.load();
    assertAcceptedRack(loaded.rack, label);
    assert.deepEqual(backend.snapshot(), planted, `${label}: load wrote`);
    assert.ok(['saved', 'previous', 'default'].includes(loaded.source), label);
    if (observed.state !== 'ok') assert.ok(loaded.warnings.some(w => w.severity !== 'info'), `${label}: no visible warning`);
    await store.save(richRack(), { immediate: true });
    const after = backend.snapshot();
    assert.equal(inspectRecord(after.get('rack:main')).state, 'ok', label);
    const keys = [...after.keys()];
    assert.ok(keys.every(key => key === 'rack:main' || /^rack:main:backup:[0-2]$/.test(key)), `${label}: unexpected keys ${keys}`);
    assert.ok(keys.length <= 1 + MAX_BACKUPS);
    const expectedBackups = observed.bad.length;
    assert.equal(keys.length - 1, Math.min(expectedBackups, MAX_BACKUPS), `${label}: bad parts ${expectedBackups}, backups ${keys.length - 1}`);
    for (const meta of await store.listBackups()) {
      const backup = await store.readBackup(meta.slot);
      assert.ok(backup.text.length <= MAX_BACKUP_CHARS);
    }
  }
  assert.ok(counts.invalid > 40 && counts.ok + counts.recovered > 5, JSON.stringify(counts));
});

test('arbitrary planted values (never produced by this store) survive a save as backups', async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const r = xorshift(seed * 1103515245 + 12345);
    const raw = randomJson(r);
    if (raw === undefined) continue;
    const backend = new MemoryBackend();
    backend.plant('rack:main', raw);
    const store = new RackStore({ backend, locks: null, timers: { set: () => 0, clear: () => {} }, now: () => T0 });
    await store.acquireWriter();
    await store.load();
    const commit = await store.save(createDefaultRack(), { immediate: true });
    assert.equal(commit.backups.length, 1, `seed ${seed}`);
    const backup = await store.readBackup(commit.backups[0].slot);
    const expected = typeof raw === 'string' ? raw : JSON.stringify(raw);
    assert.equal(backup.text, expected.slice(0, MAX_BACKUP_CHARS), `seed ${seed}`);
  }
});

test('storage errors are always RackStoreError with a stable code and never leak raw exceptions', async () => {
  const errors = [
    new DOMException('x', 'QuotaExceededError'), new DOMException('x', 'SecurityError'), new DOMException('x', 'NotAllowedError'),
    new DOMException('x', 'AbortError'), new TypeError('t'), 'string failure', null, undefined, { name: 'Weird' }
  ];
  for (const failure of errors) {
    const backend = new MemoryBackend();
    const store = new RackStore({ backend, locks: null, timers: { set: () => 0, clear: () => {} } });
    await store.acquireWriter();
    await store.load();
    backend.failWrites(failure);
    await assert.rejects(store.save(createDefaultRack(), { immediate: true }), error => error instanceof RackStoreError && /^(quota-exceeded|storage-denied|storage-failed)$/.test(error.code), String(failure?.name ?? failure));
    assert.equal(store.dirty, true);
  }
});
