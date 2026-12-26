// Read-only dispatcher for the existing local project formats. Never adopts a session.
import { renderWav, renderBridgeBundleWav } from './engine.js';
import { readProjectFile } from './persistence.js';
import { readMediaMix } from './media-mix.js';
import { readArrangement, renderArrangement } from './arrangement.js';
import { decodeEditorProject, MAX_EDITOR_PROJECT_BYTES } from './editor-project.js';
import { decodePcm16Wav, mixPcmTracks, MEDIA_LIMITS } from './media.js';
import { encodeWav } from './synthesis.js';

async function boundedBytes(file, limit) {
  if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > limit)
    throw new Error('Input file is outside supported size limits.');
  const bytes = await file.arrayBuffer();
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== file.size)
    throw new Error('Input file could not be read completely.');
  return bytes;
}

export function exportFilename(name) {
  const safe = name.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'daewaeb';
  return safe + '-export.wav';
}

// One list of the file types, for the dispatch below, the page's readout, its choice of renderer and its file picker.
// Any .json is a composition (the reader validates it): browsers number repeat downloads as "name.daewaeb (1).json".
const FILE_TYPES = [
  { id: 'bridge', kind: 'Bridge bundle', pattern: /\.daewaeb-bridge$/i, accept: '.daewaeb-bridge' },
  { id: 'composition', kind: 'Composition', pattern: /\.json$/i, accept: '.json,application/json' },
  { id: 'mix', kind: 'Media mix', pattern: /\.daewaeb-mix$/i, accept: '.daewaeb-mix' },
  { id: 'arrangement', kind: 'Arrangement', pattern: /\.daewaeb-arrangement$/i, accept: '.daewaeb-arrangement' },
  { id: 'edit', kind: 'Edited audio', pattern: /\.daewaeb-edit$/i, accept: '.daewaeb-edit' },
  { id: 'wav', kind: 'PCM16 WAV', pattern: /\.wav$/i, accept: '.wav,audio/wav' }
];
export const EXPORT_ACCEPT = FILE_TYPES.map(type => type.accept).join(',');
export const exportFileType = name => FILE_TYPES.find(type => type.pattern.test(name)) ?? null;

export async function exportProjectFile(file) {
  if (!file || typeof file.name !== 'string' || typeof file.arrayBuffer !== 'function')
    throw new TypeError('Select a supported audio or project file.');
  const type = exportFileType(file.name)?.id;
  if (type === 'bridge') {
    const { name, blob } = await renderBridgeBundleWav(file);
    return { name, blob, kind: 'Bridge bundle' };
  }
  if (type === 'composition') {
    const project = await readProjectFile(file);
    return { name: project.name, blob: await renderWav(project), kind: 'Composition' };
  }
  if (type === 'mix') {
    const mix = await readMediaMix(file);
    return { name: mix.name, blob: encodeWav(mixPcmTracks(mix.tracks, mix.masterGain)), kind: 'Media mix' };
  }
  if (type === 'arrangement') {
    const { mix, starts } = await readArrangement(file);
    return { name: mix.name, blob: encodeWav(renderArrangement(mix, starts)), kind: 'Arrangement' };
  }
  if (type === 'edit') {
    const { name, editor } = decodeEditorProject(await boundedBytes(file, MAX_EDITOR_PROJECT_BYTES));
    return { name, blob: new Blob([editor.exportWav()], { type: 'audio/wav' }), kind: 'Edited audio' };
  }
  if (type === 'wav') {
    const bytes = await boundedBytes(file, MEDIA_LIMITS.maxFileBytes);
    decodePcm16Wav(bytes); // Preserve the validated source byte-for-byte, including RIFF metadata.
    return { name: file.name.slice(0, -4), blob: new Blob([bytes], { type: 'audio/wav' }), kind: 'PCM16 WAV copy' };
  }
  throw new Error('Unsupported input format. Select a dæwæb project or mono/stereo PCM16 WAV.');
}

// Operate on the rendered output so trims, effect envelopes and timeline edits
// are applied before channel selection. An unchanged layout keeps the exact RIFF bytes.
export async function selectExportChannels(blob, mode) {
  if (mode === 'original') return blob;
  if (!['mono', 'left', 'right'].includes(mode)) throw new Error('Unsupported output channel selection.');
  const { sampleRate, channels } = decodePcm16Wav(await blob.arrayBuffer());
  if (channels.length === 1) return blob;
  const [left, right] = channels;
  let samples = mode === 'right' ? right : left;
  if (mode === 'mono') samples = left.map((sample, i) => (sample + right[i]) / 2);
  return encodeWav({ sampleRate, numberOfChannels: 1, length: samples.length, getChannelData: () => samples },
    { pcm16Input: true });
}
