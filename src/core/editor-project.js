// Versioned, local-only trim project: fixed magic, bounded UTF-8 metadata, original WAV bytes.
import { TrimEditor } from './trim-editor.js';
import { MEDIA_LIMITS } from './media.js';
const MAGIC_V1 = 'DWAEDIT1', MAGIC_V2 = 'DWAEDIT2';
const HEADER = 12;
const MAX_META_V1 = 16384, MAX_META = 131072;
export const MAX_EDITOR_PROJECT_BYTES = HEADER + MAX_META + MEDIA_LIMITS.maxFileBytes;
function requireProject(ok, message) { if (!ok) throw new TypeError(message); }
/** Whether a name can be stored unchanged in portable editor projects and recovery. */
export function validEditorProjectName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(name);
}
export function encodeEditorProject(editor, name) {
  requireProject(editor instanceof TrimEditor && validEditorProjectName(name), 'Invalid editor project name or state.');
  const wav = editor.originalBytes();
  const state=editor.snapshot();
  const advanced=[state.range,...state.undo,...state.redo].some(r=>r.effects?.length);
  const meta = new TextEncoder().encode(JSON.stringify({ name, state, wavBytes: wav.byteLength }));
  requireProject(meta.length > 0 && meta.length <= MAX_META, 'Editor metadata exceeds limits.');
  const bytes = new ArrayBuffer(HEADER + meta.length + wav.byteLength);
  const out = new Uint8Array(bytes);
  out.set(new TextEncoder().encode(advanced?MAGIC_V2:MAGIC_V1));
  new DataView(bytes).setUint32(8, meta.length, true);
  out.set(meta, HEADER);
  out.set(new Uint8Array(wav), HEADER + meta.length);
  return bytes;
}
export function decodeEditorProject(bytes) {
  requireProject(bytes instanceof ArrayBuffer && bytes.byteLength >= HEADER + 44 &&
    bytes.byteLength <= MAX_EDITOR_PROJECT_BYTES, 'Editor project size is outside supported limits.');
  const raw = new Uint8Array(bytes);
  const version = [MAGIC_V1,MAGIC_V2].find(m=>[...m].every((c,i)=>raw[i]===c.charCodeAt(0)));
  requireProject(version, 'Unsupported editor project version or header.');
  const length = new DataView(bytes).getUint32(8,true);
  requireProject(length > 0 && length <= (version===MAGIC_V1?MAX_META_V1:MAX_META) && HEADER + length + 44 <= bytes.byteLength, 'Invalid editor metadata length.');
  let meta;
  try { meta = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(raw.subarray(HEADER,HEADER+length))); }
  catch { throw new TypeError('Invalid editor metadata.'); }
  requireProject(meta && validEditorProjectName(meta.name) && Number.isSafeInteger(meta.wavBytes) &&
    meta.wavBytes === bytes.byteLength - HEADER - length && meta.wavBytes <= MEDIA_LIMITS.maxFileBytes, 'Invalid editor name or media length.');
  if(version===MAGIC_V1 && meta.state && Array.isArray(meta.state.undo) && Array.isArray(meta.state.redo))
    requireProject(![meta.state.range,...meta.state.undo,...meta.state.redo].some(r=>r && Object.hasOwn(r,'effects')), 'V1 editor project cannot contain effects.');
  return { name: meta.name, editor: TrimEditor.restore(bytes.slice(HEADER+length),meta.state) };
}
