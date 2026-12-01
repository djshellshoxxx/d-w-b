import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeInstrumentPreset, readInstrumentPreset } from '../src/core/instrument-preset.js';
const sound = { waveform:'square', attack:0.02, release:0.4, cutoff:3200 };
test('standalone instrument preset roundtrip uses canonical instrument limits', async () => {
  const encoded = encodeInstrumentPreset(sound);
  assert.deepEqual(await readInstrumentPreset(new Blob([encoded])), sound);
  assert.throws(() => encodeInstrumentPreset({...sound, cutoff:99999}), /cutoff/i);
  assert.throws(() => encodeInstrumentPreset({...sound, extra:true}), /unsupported|properties/i);
});
test('preset rejects unsupported, malformed, oversized and incomplete files', async () => {
  for (const invalid of ['null','{','{"format":"daewaeb.instrument","version":2,"instrument":{}}',
    JSON.stringify({format:'daewaeb.instrument',version:1,instrument:{...sound,attack:0}})]) {
    await assert.rejects(readInstrumentPreset(new Blob([invalid])));
  }
  await assert.rejects(readInstrumentPreset({size:4097,arrayBuffer(){assert.fail('read oversized preset');}}), /size/);
  await assert.rejects(readInstrumentPreset({size:5,async arrayBuffer(){return new ArrayBuffer(4);}}), /Incomplete/);
});
