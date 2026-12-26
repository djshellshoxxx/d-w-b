// Whole-state history for future guarded Bridge adoption. No storage or audio
// side effects here; the owner must apply the staged engine state and commit
// synchronously, then checkpoint/publish. Never send media to connected peers.
import { validateProject } from './project.js';
import { encodeMediaMixHeader, inspectMediaMix, joinBytes, sameBytes, MEDIA_MIX_LIMITS } from './media-mix.js';
import { applyMediaControlCommand, mediaControlsFromMix } from './media-controls.js';

// A package is kept as its header (names, gains, pans, mutes) and one buffer per stem. Entries share the stems, so
// a fader move costs the history a few hundred bytes. None of these buffers is ever changed or handed out, which is
// why `key` can stand for the exact bytes of the package.
const packageOf = (header, assets) => ({ header, assets, key: Object.freeze({}) });
const readPackage = media => media ? joinBytes([media.header, ...media.assets]) : null;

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
  readMedia() { return readPackage(this.#current.media); }
  // For a checkpoint: a store that has saved `key` before needs no copy of the audio.
  captureMedia() {
    const { media } = this.#current;
    return { key: media?.key ?? null, read: () => readPackage(media) };
  }
  get undoDepth() { return this.#past.length; }
  get redoDepth() { return this.#future.length; }
  get canUndo() { return this.undoDepth > 0; }
  get canRedo() { return this.redoDepth > 0; }
  get historyMediaBytes() {
    const buffers = entry => entry.media ? [entry.media.header, ...entry.media.assets] : [];
    const active = new Set(buffers(this.#current));
    const retained = new Set([...this.#past, ...this.#future].flatMap(buffers));
    let total = 0;
    for (const buffer of retained) if (!active.has(buffer)) total += buffer.byteLength;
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
      const mix = inspectMediaMix(mediaBytes);
      // Reuse only private, already validated, exactly identical stems.
      const known = new Set(this.#retained().flatMap(entry => entry.media.assets));
      const assets = mix.tracks.map(({byteOffset, byteLength}) => {
        for (const asset of known) if (sameBytes(asset, mediaBytes, byteOffset, byteLength)) return asset;
        const asset = mediaBytes.slice(byteOffset, byteOffset + byteLength);
        known.add(asset);
        return asset;
      });
      ({media, controls} = this.#share(mediaBytes.slice(0, mix.tracks[0].byteOffset), assets, mediaControlsFromMix(mix)));
    }
    return {project: validated, media, controls};
  }

  #retained() { return [this.#current, ...this.#past, ...this.#future].filter(entry => entry?.media); }

  // An identical package keeps its identity, so putting a control back is not another state of the audio.
  #share(header, assets, controls) {
    const same = this.#retained().find(({media}) => sameBytes(media.header, header) &&
      media.assets.length === assets.length && media.assets.every((asset, i) => asset === assets[i]));
    return same ? {media: same.media, controls: same.controls} : {media: packageOf(header, assets), controls};
  }

  // Returns how many steps were dropped because of the audio they hold, not because of their number.
  #trim() {
    // The active package is charged once outside the history budget. Evict
    // farthest states first, never the active state or a middle undo step.
    const dropped = {undo: 0, redo: 0};
    for (;;) {
      const crowded = this.#past.length + this.#future.length > this.#entryLimit;
      if (!crowded && this.historyMediaBytes <= this.#byteLimit) break;
      const [steps, kind] = this.#past.length ? [this.#past, 'undo'] : [this.#future, 'redo'];
      if (!steps.length) break;
      steps.shift();
      if (!crowded) dropped[kind]++;
    }
    return dropped;
  }

  #stage(next, kind) {
    const revision = this.#revision;
    const changedMedia = next.media !== this.#current.media;
    return Object.freeze({
      project: structuredClone(next.project),
      mediaChanged: changedMedia,
      hasMedia: next.media !== null,
      // Only call for actual media changes; note edits need no binary copy.
      readMedia: () => readPackage(next.media),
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
        return this.#trim();
      }
    });
  }

  prepareReplace(project, mediaBytes = undefined) { return this.#replace(this.#state(project, mediaBytes)); }
  #replace(next) {
    if (next.media === this.#current.media &&
        JSON.stringify(next.project) === JSON.stringify(this.#current.project)) return null;
    return this.#stage(next, 'replace');
  }
  prepareMediaCommand(command) {
    // Validate/no-op against small cached metadata. Only the header of the
    // package changes; no source byte is copied, compared or decoded.
    const controls = applyMediaControlCommand(this.#current.controls, command);
    if (controls === null) return null;
    const {project, media: {assets}} = this.#current;
    const tracks = controls.tracks.map((track, i) => ({...track, byteLength: assets[i].byteLength}));
    return this.#replace({project, ...this.#share(encodeMediaMixHeader({...controls, tracks}), assets, controls)});
  }
  prepareUndo() { return this.canUndo ? this.#stage(this.#past.at(-1), 'undo') : null; }
  prepareRedo() { return this.canRedo ? this.#stage(this.#future.at(-1), 'redo') : null; }
}
