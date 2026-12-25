// Recorder take -> Bridge project, pure parts. A finished rack take joins the project as one more track of its media
// mix (the same `.daewaeb-mix` model the imported-audio Mixer and Bridge "Attach mix" use: PCM16 WAV bytes with gain, pan,
// mute and solo, at most eight tracks, 16 MiB of audio, one sample rate), through the controller's own `attachMix`, which
// makes it ONE whole-state edit in the project history (Undo detaches it, Redo attaches it again).
// This is plain capture: the take starts at the beginning of the mix timeline and nothing measures or compensates input
// or output latency, so it is NOT an aligned overdub (ROADMAP DW-050 stays Planned). MIT licence.
import { appendMediaFiles } from '../../core/media-import.js';
import { decodeMediaMix, encodeMediaMix } from '../../core/media-mix.js';

/** Name of the mix the rack creates when the project has none. */
export const RACK_MIX_NAME = 'Rack takes';

/**
 * Why a take cannot be attached right now, or null when it can. Reads the controller's own gates (the same ones the
 * Studio dialog's Attach mix key uses), so the answer cannot drift from what `attachMix` will refuse.
 * @param {{writable:boolean, controller:object|null, can:()=>Record<string,boolean>}} session SessionHost (or a fake)
 * @returns {string|null}
 */
export function whyCannotAttach(session) {
  const c = session?.controller;
  if (!c || !session.writable) return 'This page is not the session owner, so it cannot edit the project.';
  if (c.migrating) return 'Recovery migration is running.';
  if (c.store !== c.combinedStore) return 'Attached audio needs combined recovery: open Studio, save a checkpoint and choose Migrate recovery once.';
  if (c.project?.transport?.loop) return 'Loop is on; attached audio plays one pass. Turn Loop off first.';
  if (!session.can().attachMix) return 'The project is busy with another action.';
  return null;
}

/**
 * The mix package that holds the project's current mix plus the take. All-or-nothing: any cap (eight tracks, 16 MiB
 * combined, one sample rate, valid PCM16) rejects with the same message the Mixer shows for an imported file.
 * @param {ArrayBuffer|null} currentMixBytes the attached mix package, or null when the project has none
 * @param {ArrayBuffer} wavBytes the take as a PCM16 WAV
 * @param {string} name track name
 * @returns {Promise<{bytes: ArrayBuffer, trackName: string, trackCount: number}>}
 */
export async function buildMixWithTake(currentMixBytes, wavBytes, name) {
  if (!(wavBytes instanceof ArrayBuffer) || wavBytes.byteLength < 44) throw new TypeError('The take is not a WAV.');
  const base = currentMixBytes ? decodeMediaMix(currentMixBytes) : { name: RACK_MIX_NAME, masterGain: 1, tracks: [] };
  const copy = wavBytes.slice(0);
  const merged = await appendMediaFiles(base, [{ name, size: copy.byteLength, arrayBuffer: async () => copy.slice(0) }]);
  const added = merged.tracks[merged.tracks.length - 1];
  return { bytes: encodeMediaMix(merged), trackName: added.name, trackCount: merged.tracks.length };
}

/**
 * Track label for the nth take of a session.
 * @param {number} count tracks already in the mix
 * @returns {string}
 */
export const takeName = count => `Rack take ${Math.max(1, Math.floor(count) + 1)}`;
