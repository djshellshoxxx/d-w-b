// Portable Bridge snapshot, not a live attachment or transport command.
import { PROJECT_LIMITS, validateProject } from './project.js';
import { decodeMediaMix, inspectMediaMix, joinBytes, MEDIA_MIX_LIMITS } from './media-mix.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const MAGIC = encoder.encode('DWBRG001');
const HEADER_BYTES = 16;
export const BRIDGE_BUNDLE_LIMITS = Object.freeze({
  maxProjectBytes: PROJECT_LIMITS.maxJsonBytes,
  maxMediaBytes: MEDIA_MIX_LIMITS.maxPackageBytes,
  maxBundleBytes: HEADER_BYTES + PROJECT_LIMITS.maxJsonBytes + MEDIA_MIX_LIMITS.maxPackageBytes,
});
function requireBundle(ok, message) {
  if (!ok) throw new TypeError(message);
}

// One v1 project plus optional byte-exact DWMIX001. No session/owner tokens,
// external paths or browser recovery state are portable.
export function encodeBridgeBundle(project, mediaBytes) {
  const metadata = encoder.encode(JSON.stringify(validateProject(project)));
  requireBundle(metadata.byteLength <= BRIDGE_BUNDLE_LIMITS.maxProjectBytes, 'Bridge project is too large.');
  requireBundle(mediaBytes === null || (mediaBytes instanceof ArrayBuffer &&
    mediaBytes.byteLength <= BRIDGE_BUNDLE_LIMITS.maxMediaBytes), 'Invalid Bridge bundle media.');
  if (mediaBytes !== null) inspectMediaMix(mediaBytes);
  const bytes = new ArrayBuffer(HEADER_BYTES + metadata.byteLength);
  const output = new Uint8Array(bytes);
  output.set(MAGIC);
  new DataView(bytes).setUint32(8, metadata.byteLength, true);
  output.set(metadata, HEADER_BYTES);
  return mediaBytes === null ? bytes : addBundleMedia(bytes, mediaBytes);
}

// Recovery keeps a project and its mix apart. Both functions move validated bytes verbatim, so taking the media out
// and adding it again gives the identical bundle.
export function addBundleMedia(projectBundle, mediaBytes) {
  const bytes = joinBytes([projectBundle, mediaBytes]);
  new DataView(bytes).setUint32(12, mediaBytes.byteLength, true);
  return bytes;
}
export function removeBundleMedia(bytes) {
  const projectBundle = bytes.slice(0, HEADER_BYTES + new DataView(bytes).getUint32(8, true));
  new DataView(projectBundle).setUint32(12, 0, true);
  return projectBundle;
}

// `audio: false` keeps every check but returns the mix as inspectMediaMix gives it. Recovery and adoption only move
// the package, so they must not decode its samples.
export function decodeBridgeBundle(bytes, { audio = true } = {}) {
  requireBundle(bytes instanceof ArrayBuffer && bytes.byteLength >= HEADER_BYTES &&
    bytes.byteLength <= BRIDGE_BUNDLE_LIMITS.maxBundleBytes, 'Invalid Bridge bundle size.');
  const data = new Uint8Array(bytes);
  const view = new DataView(bytes);
  requireBundle(MAGIC.every((byte, index) => data[index] === byte), 'Unsupported Bridge bundle header.');
  const projectLength = view.getUint32(8, true);
  const mediaLength = view.getUint32(12, true);
  requireBundle(projectLength > 0 && projectLength <= BRIDGE_BUNDLE_LIMITS.maxProjectBytes &&
    mediaLength <= BRIDGE_BUNDLE_LIMITS.maxMediaBytes &&
    HEADER_BYTES + projectLength + mediaLength === bytes.byteLength, 'Invalid Bridge bundle lengths.');
  let parsed;
  try {
    parsed = JSON.parse(decoder.decode(data.subarray(HEADER_BYTES, HEADER_BYTES + projectLength)));
  } catch {
    throw new TypeError('Invalid Bridge bundle project JSON or UTF-8.');
  }
  const project = validateProject(parsed);
  const mediaBytes = mediaLength === 0 ? null : bytes.slice(HEADER_BYTES + projectLength);
  const mix = mediaBytes === null ? null : (audio ? decodeMediaMix : inspectMediaMix)(mediaBytes);
  return { project, mediaBytes, mix };
}

export async function readBridgeBundle(file, options) {
  requireBundle(file && typeof file.arrayBuffer === 'function' && Number.isSafeInteger(file.size) &&
    file.size >= HEADER_BYTES && file.size <= BRIDGE_BUNDLE_LIMITS.maxBundleBytes,
    'Bridge bundle file is outside supported limits.');
  const size = file.size;
  const bytes = await file.arrayBuffer();
  requireBundle(bytes instanceof ArrayBuffer && bytes.byteLength === size, 'Bridge bundle could not be read completely.');
  return decodeBridgeBundle(bytes, options);
}
