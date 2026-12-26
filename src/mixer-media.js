import { appendMediaFiles } from './core/media-import.js';
import { readMediaMix, encodeMediaMix } from './core/media-mix.js';
import { mixPcmTracks } from './core/media.js';
import { encodeWav } from './core/synthesis.js';
import { resumePreviewContext } from './core/media-preview.js';
import { MediaEditHistory } from './core/media-edit-history.js';
import { MediaRecoveryStore } from './core/media-recovery.js';
import { isTransientRecoveryError, onFlushRequest } from './core/recovery-retry.js';
import { bindKnobDrag, createDial } from './knob-drag.js';
import { bindImportedExactControl, bindImportedRangeControl } from './imported-mixer-controls.js';

const app = document.getElementById('tool-app');
app.innerHTML = '<div class="tool-shell media-shell"><header class="tool-topbar"><a class="brand" href="../">dæwæb<span class="brand-sub">DAW WEB</span></a><nav aria-label="Tools"><a href="./">Built-in mixer</a><a href="../piano-roll/">Piano Roll</a></nav></header><main class="tool-rack"><div class="tool-heading"><div><div class="rack-engraving">MX–03 / LOCAL MEDIA CONSOLE</div><h1>Imported audio mixer</h1><p>Standalone imported media. Bridge attachment is unavailable in this mode. Audio stays on this device.</p></div></div><section class="panel"><div class="tool-panel-head"><div><h2>Media project</h2><p>PCM16 mono/stereo WAV · common sample rate · up to eight tracks, 60 seconds each, 16 MiB total. Preview restarts from the beginning; edits stop playback.</p></div></div><fieldset id="media-controls" class="media-controls"><legend class="sr-only">Imported audio project controls</legend><div class="media-deck"><label class="field">Project name<input id="media-name" type="text" maxlength="80" value="Imported mix"></label><label class="field">Import WAV files<input id="media-import" type="file" accept=".wav,audio/wav" multiple></label><label class="field">Open portable mix<input id="media-open" type="file" accept=".daewaeb-mix"></label><div class="media-actions"><button class="button" id="media-undo" type="button" disabled>Undo</button><button class="button" id="media-redo" type="button" disabled>Redo</button><button class="button" id="media-save" type="button">Save portable mix</button><button class="button" id="media-export" type="button">Export WAV</button><button class="button primary" id="media-play" type="button">Play preview</button></div></div><div class="media-console"><div class="media-bay"><p class="media-empty">No tracks in the bay. Import WAV files to fill the channel strips.</p><div id="media-tracks" class="media-tracks"></div></div><section class="channel-strip master-strip media-master-strip" aria-label="Master section"><div class="channel-kicker">Stereo output</div><h3>Master</h3><p class="channel-description" id="media-mix-info">No tracks</p><div class="field media-fader" id="media-master-controls"><span class="media-field-label">Master gain</span><input id="media-master" class="mx-fader" aria-label="Master gain" type="range" min="0" max="1" step="0.01" value="1"><span class="media-scale" aria-hidden="true"><i>100</i><i>75</i><i>50</i><i>25</i><i>0</i></span><output id="media-master-value">100%</output></div></section></div></fieldset><div class="media-stop"><button class="button" id="media-stop" type="button">Stop preview</button><span id="media-play-state" role="status">Stopped</span></div></section><div class="tool-notice" id="media-feedback" role="status" aria-live="polite">Select WAV files to start. Download a portable mix for a separate backup.</div><div class="tool-notice" id="media-recovery-state" role="status" aria-live="polite">Checking local media recovery…</div></main></div>';
const $ = id => document.getElementById(id);
let mix = { name: 'Imported mix', masterGain: 1, tracks: [] };
let busy = false;
let dirty = false;
let context = null;
let source = null;
let generation = 0;
const editHistory = new MediaEditHistory();
const recovery = new MediaRecoveryStore();
let recoveryToken = null;
let recoveryReady = false;
let editVersion = 0;
// The version last written to or opened from a portable mix; null when this page knows of none. Undo and redo count as
// changes too: opening another mix drops what redo still holds.
let fileVersion = null;
const inFile = () => fileVersion === editVersion;
let checkpointTimer = null; // Null when no save is scheduled.
let checkpointRun = null;
let exactBindings = [];
const exactDrafts = new Set();
let mediaRenderEpoch = 0;

function feedback(message, error = false) {
  $('media-feedback').textContent = message;
  $('media-feedback').classList.toggle('error', error);
}
function stopPreview() {
  generation++;
  const old = source;
  source = null;
  if (old) {
    old.onended = null;
    try { old.stop(); } catch { /* Already ended. */ }
    old.disconnect();
  }
  $('media-play-state').textContent = 'Stopped';
}
function refreshButtons() {
  $('media-undo').disabled = !editHistory.canUndo;
  $('media-redo').disabled = !editHistory.canRedo;
  for (const id of ['media-save', 'media-export', 'media-play']) $(id).disabled = !mix.tracks.length;
}
function recoveryStatus(message, error = false) {
  $('media-recovery-state').textContent = message;
  $('media-recovery-state').classList.toggle('error', error);
}
function scheduleCheckpoint() {
  clearTimeout(checkpointTimer); checkpointTimer = null;
  if (!recoveryReady || checkpointRun || !dirty) return;
  checkpointTimer = setTimeout(checkpoint, 180);
}
function checkpoint() {
  clearTimeout(checkpointTimer); checkpointTimer = null;
  if (!checkpointRun && recoveryReady && dirty) checkpointRun = saveCheckpoint();
  return checkpointRun;
}
async function saveCheckpoint() {
  const version = editVersion;
  let failed = false;
  recoveryStatus('Saving local media recovery…');
  try {
    recoveryToken = await recovery.save(mix, recoveryToken);
    if (version === editVersion) {
      dirty = false;
      recoveryStatus('Local media recovery saved.');
    }
  } catch (error) {
    failed = true;
    recoveryReady = isTransientRecoveryError(error);
    recoveryStatus(recoveryReady ? 'Local media recovery not saved: ' + error.message + ' The next edit will try again. Download a portable mix to preserve work.' :
      'Local media recovery unavailable: ' + error.message + ' Download a portable mix to preserve work.', true);
  } finally {
    checkpointRun = null;
    // After a failure only an edit made meanwhile starts another attempt; a full disk is not retried in a loop.
    if (!failed || version !== editVersion) scheduleCheckpoint();
  }
}
async function flushRecovery() {
  // A save already under way may hold an older version: wait for it, then save what is left.
  if (checkpointRun) await checkpointRun;
  await checkpoint();
}
function markDirty() {
  dirty = true;
  editVersion++;
  if (recoveryReady) recoveryStatus('Local media recovery pending…');
  scheduleCheckpoint();
}
async function restoreRecovery() {
  // Prevent a late storage read from replacing any user edits.
  busy = true;
  $('media-controls').disabled = true;
  try {
    const restored = await recovery.read();
    recoveryToken = restored.token;
    if (restored.mix) { mix = restored.mix; render(); }
    recoveryReady = true;
    recoveryStatus(restored.recoveredPrevious ? 'Recovered previous local media snapshot. Download a portable backup.' :
      restored.mix ? 'Local media recovery restored.' : 'Local media recovery ready.');
  } catch (error) {
    recoveryStatus('Local media recovery unavailable: ' + error.message + ' Use portable mix backups.', true);
  } finally {
    busy = false;
    $('media-controls').disabled = false;
    refreshButtons();
  }
}
function changed() {
  stopPreview();
  markDirty();
  feedback('Media mix updated. Download a portable mix for a separate backup.');
  refreshButtons();
}
function commit(next) {
  editHistory.record({mix}, {mix: next});
  mix = next;
  changed();
}
function setTrackField(index, field, value) {
  if (mix.tracks[index][field] === value) return;
  const tracks = [...mix.tracks];
  tracks[index] = {...tracks[index], [field]: value};
  commit({...mix, tracks});
}
function mediaControlContext(trackId, field) {
  const read = () => trackId === null ? mix.masterGain : mix.tracks.find(track => track.id === trackId)?.[field];
  const capture = () => ({mix, version:editVersion, trackId, track:trackId === null ? null : mix.tracks.find(track => track.id === trackId)});
  const isCurrent = origin => !busy && origin.mix === mix && origin.version === editVersion && origin.trackId === trackId &&
    (trackId === null || origin.track === mix.tracks.find(track => track.id === trackId));
  const update = value => {
    if (trackId === null) { if (value !== mix.masterGain) commit({...mix, masterGain:value}); }
    else { const index = mix.tracks.findIndex(track => track.id === trackId);if(index >= 0) setTrackField(index, field, value); }
  };
  return {read,capture,isCurrent,update};
}
function exactControls(parent, slider, output, {trackId = null, field = 'gain'} = {}) {
  const controls = document.createElement('div');
  controls.className = 'media-exact-controls';
  const label = document.createElement('label');
  label.className = 'field';
  label.append(field === 'pan' ? 'Pan % · L − / R +' : 'Gain %');
  const input = document.createElement('input');
  input.type = 'number'; input.min = field === 'pan' ? '-100' : '0'; input.max = '100'; input.step = '1';
  input.dataset.mediaExact = field;
  const trackName = () => mix.tracks.find(track => track.id === trackId)?.name || 'Master';
  input.setAttribute('aria-label', `${trackId === null ? 'Master' : trackName()} ${field} percent`);
  label.append(input);
  const reset = document.createElement('button');
  reset.className = 'button'; reset.type = 'button'; reset.textContent = field === 'pan' ? 'Center pan' : 'Reset gain';
  reset.dataset.mediaReset = field;
  reset.setAttribute('aria-label', `Reset ${trackId === null ? 'Master' : trackName()} ${field}`);
  controls.append(label, reset);parent.append(controls);
  const {read,capture,isCurrent,update} = mediaControlContext(trackId,field);
  const sync = () => {
    const value = read();
    if (!Number.isFinite(value)) return;
    slider.value = value;
    output.textContent = Math.round(value * 100) + '%';
  };
  const binding = bindImportedExactControl({input, reset, read, capture, isCurrent, defaultValue:field === 'pan' ? 0 : 1,
    commit:(value, origin) => {
      if (!input.isConnected || !isCurrent(origin)) return;
      update(value);
      sync();
    },
    report:message=>feedback(message,true),
    draftChanged:dirty=>{if(dirty)exactDrafts.add(input);else exactDrafts.delete(input);},
  });
  exactBindings.push(binding);
  slider.addEventListener('change', () => binding.sync());
  return binding;
}
const SCALE_MARKS = ['100', '75', '50', '25', '0'];
// kind "fader": vertical gain fader with a percent scale. kind "knob": pan knob (decorative graphic under the real input).
function range(label, value, min, max, kind = 'fader', trackId = null, field = 'gain') {
  const wrap = document.createElement('div');
  wrap.className = kind === 'knob' ? 'field media-pan' : 'field media-fader';
  const input = document.createElement('input');
  input.type = 'range'; input.min = min; input.max = max; input.step = '0.01'; input.value = value;
  input.className = kind === 'knob' ? 'mx-pan-input' : 'mx-fader';
  input.setAttribute('aria-label', label);
  const output = document.createElement('output');
  output.textContent = String(Math.round(value * 100)) + '%';
  // The visible label keeps its literal text; a parenthetical becomes a smaller caption.
  const text = document.createElement('span');
  text.className = 'media-field-label';
  const [main, ...rest] = label.split(' (');
  text.append(main);
  if (rest.length) {
    const caption = document.createElement('small');
    caption.textContent = '(' + rest.join(' (');
    text.append(' ', caption);
  }
  if (kind === 'knob') {
    wrap.append(text, createDial(input, { ends: true }).dial, output);
  } else {
    const scale = document.createElement('span');
    scale.className = 'media-scale';
    scale.setAttribute('aria-hidden', 'true');
    for (const mark of SCALE_MARKS) scale.append(Object.assign(document.createElement('i'), { textContent: mark }));
    wrap.append(text, input, scale, output);
  }
  const lifetime = mediaControlContext(trackId,field);
  exactBindings.push(bindImportedRangeControl({input, ...lifetime, commit:lifetime.update,
    preview:(value,stop)=>{if(stop)stopPreview();output.textContent=Math.round(value*100)+'%';},
    report:message=>feedback(message,true),
  }));
  exactControls(wrap, input, output, {trackId, field});
  return wrap;
}

// Real-data scope: a min/max envelope of the imported channel, cached per decoded audio object (pre-fader, like the built-in mixer).
const scopeCache = new WeakMap();
function scopeEnvelope(audio, columns) {
  let envelope = scopeCache.get(audio);
  if (envelope?.length === columns * 2) return envelope;
  const data = audio.channels[0];
  envelope = new Float32Array(columns * 2);
  const per = data.length / columns;
  const stride = Math.max(1, Math.floor(per / 48));
  for (let column = 0; column < columns; column++) {
    let low = 0, high = 0;
    const end = Math.min(data.length, Math.floor((column + 1) * per));
    for (let i = Math.floor(column * per); i < end; i += stride) {
      const sample = data[i];
      if (sample < low) low = sample; else if (sample > high) high = sample;
    }
    envelope[column * 2] = low;
    envelope[column * 2 + 1] = high;
  }
  scopeCache.set(audio, envelope);
  return envelope;
}
function scope(audio) {
  const frame = document.createElement('div');
  frame.className = 'media-scope';
  frame.setAttribute('aria-hidden', 'true');
  const canvas = document.createElement('canvas');
  canvas.width = 256; canvas.height = 64;
  frame.append(canvas);
  const context2d = canvas.getContext('2d');
  if (context2d) {
    const envelope = scopeEnvelope(audio, canvas.width);
    context2d.fillStyle = '#b9f18f';
    const mid = canvas.height / 2;
    for (let x = 0; x < canvas.width; x++) {
      const top = mid - Math.min(1, envelope[x * 2 + 1]) * (mid - 2);
      const bottom = mid - Math.max(-1, envelope[x * 2]) * (mid - 2);
      context2d.fillRect(x, top, 1, Math.max(1, bottom - top));
    }
  }
  return frame;
}
function render() {
  const created = ++mediaRenderEpoch;
  for (const binding of exactBindings) binding.cancel();
  exactBindings = masterExact ? [masterExact, masterRange] : [];
  $('media-name').value = mix.name;
  $('media-master').value = mix.masterGain;
  $('media-master-value').textContent = Math.round(mix.masterGain * 100) + '%';
  $('media-tracks').replaceChildren();
  document.querySelector('.media-empty').hidden = mix.tracks.length > 0;
  const longest = Math.max(0, ...mix.tracks.map(track => track.audio.channels[0].length / track.audio.sampleRate));
  $('media-mix-info').textContent = mix.tracks.length ? `${mix.tracks.length} track${mix.tracks.length === 1 ? '' : 's'} · ${longest.toFixed(2)} s` : 'No tracks';
  for (const [index, track] of mix.tracks.entries()) {
    const strip = document.createElement('section');
    strip.className = 'channel-strip media-strip';
    strip.dataset.trackId = track.id;
    strip.setAttribute('role', 'group');
    strip.setAttribute('aria-label', `Track ${index + 1}: ${track.name}`);
    const kicker = document.createElement('div');
    kicker.className = 'channel-kicker';
    kicker.textContent = `Track ${String(index + 1).padStart(2, '0')}`;
    const heading = document.createElement('h3');
    heading.textContent = track.name;
    const details = document.createElement('p');
    details.className = 'channel-description';
    details.textContent = (track.audio.channels[0].length / track.audio.sampleRate).toFixed(2) + ' s · ' +
      track.audio.sampleRate + ' Hz · ' + (track.audio.channels.length === 1 ? 'Mono' : 'Stereo');
    strip.append(kicker, heading, details, scope(track.audio), range('Gain', track.gain, 0, 1, 'fader', track.id, 'gain'),
      range('Pan (left −100%, right 100%)', track.pan, -1, 1, 'knob', track.id, 'pan'));
    const keys = document.createElement('div');
    keys.className = 'media-keys';
    for (const field of ['mute', 'solo']) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = track[field];
      input.addEventListener('change', () => {
        if (created !== mediaRenderEpoch || input.isConnected === false || busy) return;
        const target = mix.tracks.findIndex(current => current.id === track.id);
        if (target >= 0) setTrackField(target, field, input.checked);
      });
      const caption = document.createElement('span');
      caption.textContent = field === 'mute' ? 'Mute' : 'Solo';
      label.append(input, caption);
      label.className = 'media-check';
      label.dataset.field = field;
      keys.append(label);
    }
    strip.append(keys);
    const remove = document.createElement('button');
    remove.className = 'button';
    remove.type = 'button';
    remove.dataset.mediaRemove = '';
    remove.textContent = 'Remove track';
    remove.setAttribute('aria-label', 'Remove ' + track.name);
    remove.addEventListener('click', () => {
      if (created !== mediaRenderEpoch || remove.isConnected === false || busy) return;
      const target = mix.tracks.findIndex(current => current.id === track.id);
      if (target < 0) return;
      commit({...mix, tracks: mix.tracks.filter(current => current.id !== track.id)});
      render();
      // Rendering replaces the strips; restore a useful keyboard focus position.
      const strips = $('media-tracks').children;
      const next = strips[Math.min(target, strips.length - 1)];
      (next?.querySelector('button[data-media-remove]') || $('media-import')).focus();
    });
    strip.append(remove);
    $('media-tracks').append(strip);
  }
  refreshButtons();
}
async function runFile(input, action) {
  const files = Array.from(input.files || []);
  input.value = '';
  if (!files.length || busy) return;
  busy = true;
  $('media-controls').disabled = true;
  stopPreview();
  try { await action(files); }
  catch (error) { feedback(error.message + ' Existing mix retained.', true); }
  finally { busy = false; $('media-controls').disabled = false; refreshButtons(); }
}
function download(blob, extension) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  try {
    link.href = url;
    link.download = (mix.name.replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 80) || 'imported-mix') + extension;
    link.hidden = true;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
$('media-import').addEventListener('change', event => runFile(event.target, async files => {
  const imported = await appendMediaFiles(mix, files);
  // Keep old assets shared with history. Only appended files own new buffers.
  commit({...mix, tracks: [...mix.tracks, ...imported.tracks.slice(mix.tracks.length)]});
  render();
}));
$('media-open').addEventListener('change', event => runFile(event.target, async ([file]) => {
  const candidate = await readMediaMix(file);
  // Saved local recovery is no reason to skip the question: it holds the current mix only. An empty mix still has work
  // to lose while redo holds some; undo survives the opening.
  if ((mix.tracks.length || editHistory.canRedo) && !inFile() && !window.confirm('Replace the current media mix? Save a portable mix first to keep it.')) {
    feedback('Open cancelled. Existing mix retained.');
    return;
  }
  commit(candidate);
  fileVersion = editVersion;
  render();
  feedback('Portable mix opened. Original media and controls restored.');
}));
$('media-name').addEventListener('change', event => {
  const name = event.target.value.trim();
  if (!name || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) {
    event.target.value = mix.name;
    feedback('Enter a valid project name.', true);
    return;
  }
  if (name !== mix.name) commit({...mix, name});
});
const masterExact = exactControls($('media-master-controls'), $('media-master'), $('media-master-value'));
const masterLifetime = mediaControlContext(null,'gain');
const masterRange = bindImportedRangeControl({input:$('media-master'), ...masterLifetime, commit:value=>{masterLifetime.update(value);masterExact.sync();},
  preview:(value,stop)=>{if(stop)stopPreview();$('media-master-value').textContent=Math.round(value*100)+'%';},
  report:message=>feedback(message,true),
});
for (const direction of ['undo', 'redo']) {
  const button = $('media-' + direction);
  button.addEventListener('click', () => {
    if (busy) return;
    const next = editHistory[direction]({mix});
    if (!next) return;
    mix = next.mix;
    changed();
    render();
    if (button.disabled) $(direction === 'undo' ? 'media-redo' : 'media-undo').focus();
    feedback(direction === 'undo' ? 'Mix edit undone.' : 'Mix edit redone.');
  });
}
$('media-save').addEventListener('click', () => {
  try {
    download(new Blob([encodeMediaMix(mix)], { type: 'application/octet-stream' }), '.daewaeb-mix');
    fileVersion = editVersion;
    feedback('Portable mix download requested. Verify the downloaded file; this does not confirm a recovery checkpoint.');
  } catch (error) { feedback(error.message, true); }
});
$('media-export').addEventListener('click', () => {
  try { download(encodeWav(mixPcmTracks(mix.tracks, mix.masterGain)), '.wav'); feedback('Stereo WAV download requested.'); }
  catch (error) { feedback(error.message, true); }
});
$('media-play').addEventListener('click', async () => {
  stopPreview();
  const token = generation;
  $('media-play-state').textContent = 'Starting preview';
  try {
    const AudioContext = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioContext) throw new Error('Audio preview is unavailable in this browser.');
    if (!context) {
      const created = new AudioContext({ latencyHint: 'interactive' });
      context = created;
      created.addEventListener('statechange', () => {
        if (context === created && source && created.state !== 'running') stopPreview();
      });
    }
    await resumePreviewContext(context);
    if (token !== generation) return;
    const mixed = mixPcmTracks(mix.tracks, mix.masterGain);
    const buffer = context.createBuffer(2, mixed.length, mixed.sampleRate);
    for (let channel = 0; channel < 2; channel++) {
      const dst = buffer.getChannelData(channel);
      const src = mixed.getChannelData(channel);
      // Match export's clipping policy; device resampling and PCM quantization can differ.
      for (let i = 0; i < dst.length; i++) dst[i] = Math.max(-1, Math.min(1, src[i]));
    }
    const node = context.createBufferSource();
    source = node;
    node.buffer = buffer;
    node.connect(context.destination);
    node.onended = () => { if (source === node) stopPreview(); };
    node.start();
    $('media-play-state').textContent = 'Playing preview';
  } catch (error) {
    if (token === generation) {
      stopPreview();
      const failed = context;
      context = null;
      if (failed) failed.close().catch(() => {});
      feedback(error.message, true);
    }
  }
});
$('media-stop').addEventListener('click', stopPreview);
bindKnobDrag($('media-tracks'), 'input.mx-pan-input', { resetValue: () => 0 });
let flushed = false; // The rack has requested a save and not asked again yet.
onFlushRequest(window, () => {
  if (!recoveryReady || !dirty) return null;
  flushed = true;
  return flushRecovery();
});
// Leaving loses only what is in neither local recovery nor a portable mix. A scheduled or running save counts as
// unsaved, so that the rack waits for it.
const unsaved = () => exactDrafts.size > 0 || dirty && (checkpointTimer !== null || checkpointRun !== null || !inFile());
// To close a close-up the rack asks with a scripted event, requests a save on yes and asks again. Its first question also
// counts a mix in a file whose last recovery save failed: without the save, recovery would keep an older one. The second
// counts only work in no file, also while a slow save still runs. The browser's own question saves nothing.
function guarded(byRack) {
  if (exactDrafts.size) return true;
  if (!byRack) return unsaved();
  const again = flushed;
  flushed = false;
  return dirty && (again ? !inFile() : recoveryReady || unsaved());
}
window.addEventListener('beforeunload', event => {
  if (guarded(!event.isTrusted)) { event.preventDefault(); event.returnValue = ''; }
});
window.addEventListener('pagehide', () => { stopPreview(); if (context) { context.close().catch(() => {}); context = null; } });
render();
restoreRecovery();
