// Versioned, local-only trim project: fixed magic, bounded UTF-8 metadata, original WAV bytes.
import { TrimEditor } from './trim-editor.js';
import { MEDIA_LIMITS } from './media.js';
const MAGIC = 'DWAEDIT1';
const HEADER = 12;
const MAX_META = 16384;
export const MAX_EDITOR_PROJECT_BYTES = HEADER + MAX_META + MEDIA_LIMITS.maxFileBytes;
function requireProject(ok, message) { if (!ok) throw new TypeError(message); }
function validName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(name);
}
export function encodeEditorProject(editor, name) {
  requireProject(editor instanceof TrimEditor && validName(name), 'Invalid editor project name or state.');
  const wav = editor.originalBytes();
  const meta = new TextEncoder().encode(JSON.stringify({ name, state: editor.snapshot(), wavBytes: wav.byteLength }));
  requireProject(meta.length > 0 && meta.length <= MAX_META, 'Editor metadata exceeds limits.');
  const bytes = new ArrayBuffer(HEADER + meta.length + wav.byteLength);
  const out = new Uint8Array(bytes);
  out.set(new TextEncoder().encode(MAGIC));
  new DataView(bytes).setUint32(8, meta.length, true);
  out.set(meta, HEADER);
  out.set(new Uint8Array(wav), HEADER + meta.length);
  return bytes;
}
export function decodeEditorProject(bytes) {
  requireProject(bytes instanceof ArrayBuffer && bytes.byteLength >= HEADER + 44 &&
    bytes.byteLength <= MAX_EDITOR_PROJECT_BYTES, 'Editor project size is outside supported limits.');
  const raw = new Uint8Array(bytes);
  requireProject([...MAGIC].every((c,i) => raw[i] === c.charCodeAt(0)), 'Unsupported editor project version or header.');
  const length = new DataView(bytes).getUint32(8,true);
  requireProject(length > 0 && length <= MAX_META && HEADER + length + 44 <= bytes.byteLength, 'Invalid editor metadata length.');
  let meta;
  try { meta = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(raw.subarray(HEADER,HEADER+length))); }
  catch { throw new TypeError('Invalid editor metadata.'); }
  requireProject(meta && validName(meta.name) && Number.isSafeInteger(meta.wavBytes) &&
    meta.wavBytes === bytes.byteLength - HEADER - length && meta.wavBytes <= MEDIA_LIMITS.maxFileBytes, 'Invalid editor name or media length.');
  return { name: meta.name, editor: TrimEditor.restore(bytes.slice(HEADER+length),meta.state) };
}
