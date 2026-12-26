import test from 'node:test';
import assert from 'node:assert/strict';
import { exportProjectFile, exportFilename, exportFileType, EXPORT_ACCEPT } from '../src/core/export-project.js';
import { readFileSync } from 'node:fs';
import { createProject } from '../src/core/project.js';
import { encodeWav } from '../src/core/synthesis.js';
import { encodeMediaMix } from '../src/core/media-mix.js';
import { encodeArrangement } from '../src/core/arrangement.js';
import { encodeEditorProject } from '../src/core/editor-project.js';
import { TrimEditor } from '../src/core/trim-editor.js';
import { decodePcm16Wav } from '../src/core/media.js';

async function fixture() {
  const channel = new Float32Array([0.25, -0.5, 0.125, 0]);
  const bytes = await encodeWav({numberOfChannels:1,sampleRate:8000,length:4,getChannelData:()=>channel}).arrayBuffer();
  return bytes;
}
test('standalone export validates and preserves exact WAV bytes; invalid formats do not read data', async () => {
  const bytes = await fixture();
  const result = await exportProjectFile(new File([bytes], 'source.WAV'));
  assert.equal(result.kind, 'PCM16 WAV copy');
  assert.deepEqual(await result.blob.arrayBuffer(), bytes);
  await assert.rejects(exportProjectFile(new File(['bad'], 'source.wav')), /WAV|size/);
  await assert.rejects(exportProjectFile({name:'huge.wav',size:99e6,arrayBuffer(){assert.fail('read oversized file');}}), /size/);
  await assert.rejects(exportProjectFile({name:'foreign.flp',arrayBuffer(){assert.fail('read unsupported file');}}), /Unsupported/);
  assert.equal(exportFilename('../'), 'daewaeb-export.wav');
});
test('standalone export renders saved mixer gain and arrangement timeline at source rate', async () => {
  const bytes = await fixture();
  const mix = { name:'Fixture', masterGain:0.5, tracks:[{id:'one',name:'one',gain:0.5,pan:-1,mute:false,solo:false,bytes,audio:decodePcm16Wav(bytes)}] };
  const mixResult = await exportProjectFile(new File([encodeMediaMix(mix)], 'source.daewaeb-mix'));
  const mixed = decodePcm16Wav(await mixResult.blob.arrayBuffer());
  assert.equal(mixed.sampleRate,8000);
  assert.equal(mixed.channels.length,2);
  // The existing PCM16 encoder truncates positive samples against 32767.
  assert.equal(mixed.channels[0][0],2047/32768);
  assert.equal(mixed.channels[1][0],0);
  const arrangement = await exportProjectFile(new File([encodeArrangement(mix,[3])], 'source.daewaeb-arrangement'));
  const placed = decodePcm16Wav(await arrangement.blob.arrayBuffer());
  assert.deepEqual([...placed.channels[0].slice(0,4)],[0,0,0,2047/32768]);
  assert.equal(placed.channels[0].length,7);
});
test('standalone export renders saved editor state without mutating original bytes', async () => {
  const bytes = await fixture();
  const editor = new TrimEditor(bytes);
  editor.trim(1,3);
  editor.gain(0,2,0.5);
  const result = await exportProjectFile(new File([encodeEditorProject(editor,'Edited')], 'source.daewaeb-edit'));
  assert.deepEqual(await result.blob.arrayBuffer(),editor.exportWav());
  assert.deepEqual(editor.originalBytes(),bytes);
});

test('export channel choices retain original WAV or exact source PCM codes at the rendered rate', async () => {
  const { selectExportChannels } = await import('../src/core/export-project.js');
  const source = [[1, -1, 0.25], [0, 0.5, -0.25]];
  const original = encodeWav({ length: 3, sampleRate: 44100, numberOfChannels: 2, getChannelData: i => source[i] });
  assert.equal(await selectExportChannels(original, 'original'), original);
  const expected = { left: [32767, -32768, 8191], right: [0, 16383, -8192], mono: [16384, -8192, 0] };
  for (const [mode, codes] of Object.entries(expected)) {
    const output = await selectExportChannels(original, mode);
    const { channels, sampleRate } = decodePcm16Wav(await output.arrayBuffer());
    assert.equal(sampleRate, 44100);
    assert.equal(channels.length, 1);
    assert.deepEqual(Array.from(channels[0], sample => sample * 32768), codes);
    assert.equal(await selectExportChannels(output, mode), output);
  }
  await assert.rejects(selectExportChannels(original, 'unknown'), /Unsupported/);
});

test('a composition the browser numbered on download is still a composition', async () => {
  const text = JSON.stringify(createProject());
  for (const name of ['First-light.daewaeb (1).json', 'First-light.daewaeb.json', 'renamed.JSON']) {
    assert.equal(exportFileType(name)?.kind, 'Composition', name);
    // Past the type check and project validation; Node has no offline audio renderer.
    await assert.rejects(exportProjectFile(new File([text], name)), /Offline audio rendering is unavailable/, name);
  }
  await assert.rejects(exportProjectFile(new File(['{"a":1}'], 'other.json')), error => !/Unsupported input format|Offline audio/.test(error.message));
});

test('the page offers exactly the file types the exporter dispatches on', () => {
  const kinds = { 'a.daewaeb-bridge': 'Bridge bundle', 'a.daewaeb.json': 'Composition', 'a.daewaeb-mix': 'Media mix',
    'a.daewaeb-arrangement': 'Arrangement', 'a.daewaeb-edit': 'Edited audio', 'a.WAV': 'PCM16 WAV' };
  for (const [name, kind] of Object.entries(kinds)) assert.equal(exportFileType(name)?.kind, kind, name);
  for (const name of ['a.flp', 'a.json.txt', 'a.daewaeb', 'json']) assert.equal(exportFileType(name), null, name);
  const html = readFileSync(new URL('../export/index.html', import.meta.url), 'utf8');
  assert.equal(/id="export-file"[^>]*accept="([^"]*)"/.exec(html)[1], EXPORT_ACCEPT);
});
