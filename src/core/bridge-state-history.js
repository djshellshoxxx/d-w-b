// Whole-state history for future guarded Bridge adoption. No storage or audio
// side effects here; the owner must apply the staged engine state and commit
// synchronously, then checkpoint/publish. Never send media to connected peers.
import { validateProject } from './project.js';
import { decodeMediaMix, encodeMediaMix, MEDIA_MIX_LIMITS } from './media-mix.js';
import { applyMediaControlCommand, mediaControlsFromMix } from './media-controls.js';

const equalBytes = (a, b) => a.byteLength === b.byteLength &&
  (() => { const right = new Uint8Array(b); return new Uint8Array(a).every((value, i) => value === right[i]); })();

export class BridgeStateHistory {
  #current;
  #past = [];
  #future = [];
  #revision = 0;
  #entryLimit;
  #byteLimit;

  constructor(project, mediaBytes = null, {entryLimit = 50, byteLimit = 32 * 1024 * 1024} = {}) {
    if (!Number.isSafeInteger(entryLimit) || entryLimit < 0 || entryLimit > 50 ||
        !Number.isSafeInteger(byteLimit) || byteLimit < 0 || byteLimit > 32 * 1024 * 1024)
      throw new TypeError('Invalid Bridge history limits.');
    this.#entryLimit = entryLimit;
    this.#byteLimit = byteLimit;
    this.#current = this.#state(project, mediaBytes);
  }

  get project() { return structuredClone(this.#current.project); }
  get hasMedia() { return this.#current.media !== null; }
  get mediaControls() { return structuredClone(this.#current.controls); }
  readMedia() { return this.#current.media?.slice(0) ?? null; }
  get undoDepth() { return this.#past.length; }
  get redoDepth() { return this.#future.length; }
  get canUndo() { return this.undoDepth > 0; }
  get canRedo() { return this.redoDepth > 0; }
  get historyMediaBytes() {
    const seen = new Set([this.#current.media, null]);
    let total = 0;
    for (const entry of [...this.#past, ...this.#future]) {
      if (seen.has(entry.media)) continue;
      seen.add(entry.media);
      total += entry.media.byteLength;
    }
    return total;
  }

  #state(project, mediaBytes) {
    const validated = validateProject(project);
    let media = mediaBytes;
    let controls = null;
    if (mediaBytes === undefined) {
      media = this.#current?.media ?? null;
      controls = this.#current?.controls ?? null;
    }
    else if (mediaBytes !== null) {
      if (!(mediaBytes instanceof ArrayBuffer) || mediaBytes.byteLength > MEDIA_MIX_LIMITS.maxPackageBytes)
        throw new TypeError('Invalid Bridge history media.');
      const copy = mediaBytes.slice(0);
      // Reuse only private, already validated, exactly identical packages.
      const retained = [this.#current, ...this.#past, ...this.#future];
      const matching = retained.find(entry => entry?.media && equalBytes(entry.media, copy));
      media = matching?.media;
      if (matching) controls = matching.controls;
      else {
        controls = mediaControlsFromMix(decodeMediaMix(copy));
        media = copy;
      }
    }
    return {project: validated, media, controls};
  }

  #trim() {
    // The active package is charged once outside the history budget. Evict
    // farthest states first, never the active state or a middle undo step.
    while (this.#past.length + this.#future.length > this.#entryLimit ||
           this.historyMediaBytes > this.#byteLimit) {
      if (this.#past.length) this.#past.shift();
      else if (this.#future.length) this.#future.shift();
      else break;
    }
  }

  #stage(next, kind) {
    const revision = this.#revision;
    const changedMedia = next.media !== this.#current.media;
    return Object.freeze({
      project: structuredClone(next.project),
      mediaChanged: changedMedia,
      hasMedia: next.media !== null,
      // Only call for actual media changes; note edits need no binary copy.
      readMedia: () => next.media?.slice(0) ?? null,
      commit: () => {
        if (this.#revision !== revision) throw new Error('Bridge history changed before commit.');
        if (kind === 'replace') {
          this.#past.push(this.#current);
          this.#future = [];
        } else if (kind === 'undo') {
          this.#past.pop();
          this.#future.push(this.#current);
        } else {
          this.#future.pop();
          this.#past.push(this.#current);
        }
        this.#current = next;
        this.#revision++;
        this.#trim();
      }
    });
  }

  prepareReplace(project, mediaBytes = undefined) {
    const next = this.#state(project, mediaBytes);
    if (next.media === this.#current.media &&
        JSON.stringify(next.project) === JSON.stringify(this.#current.project)) return null;
    return this.#stage(next, 'replace');
  }
  prepareMediaCommand(command) {
    // Validate/no-op against small cached metadata before copying or decoding
    // any source bytes. Package replacement retains the existing history bound.
    const controls = applyMediaControlCommand(this.#current.controls, command);
    if (controls === null) return null;
    const mix = decodeMediaMix(this.#current.media);
    const tracks = mix.tracks.map((track, index) => ({...track, ...controls.tracks[index]}));
    const media = encodeMediaMix({...mix, masterGain:controls.masterGain, tracks});
    return this.prepareReplace(this.#current.project, media);
  }
  prepareUndo() { return this.canUndo ? this.#stage(this.#past.at(-1), 'undo') : null; }
  prepareRedo() { return this.canRedo ? this.#stage(this.#future.at(-1), 'redo') : null; }
}
