import { ToolController } from './core/controller.js';
import { createProject, formatPosition } from './core/project.js';
import { downloadBlob } from './core/project-controller.js';
import { encodePatternMidi } from './core/midi-export.js';
import { renderTrackPreview } from './core/engine.js';
import { bindWorkspaceLink, workspaceTarget } from './workspace-navigation.js';
import { safeSession } from './core/session.js';
import { MediaControlsView } from './media-controls.js';
import { bindExactMixerControl } from './exact-mixer-control.js';
import { historyButtonLabel, historyShortcut, restoreHistoryFocus } from './tool-history-controls.js';
import { bindStickyTransport } from './sticky-transport.js';

const kind = document.body.dataset.tool;
const isPiano = kind === 'piano-roll';
const sessionId = safeSession(new URL(location.href).searchParams.get('session') || 'main');
const controller = new ToolController(kind);
const app = document.querySelector('#tool-app');
// Do not accept edits or audio gestures before asynchronous recovery settles.
// Otherwise a late recovery read can overwrite a newly edited project.
app.inert = true;
app.setAttribute('aria-busy', 'true');
const $ = id => document.getElementById(id);
const noteName = pitch => `${['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][pitch % 12]}${Math.floor(pitch / 12) - 1}`;
const decibels = gain => gain > 0 ? `${(20 * Math.log10(gain)).toFixed(1)} dB` : '−∞ dB';
const panText = pan => pan === 0 ? 'Center' : `${Math.round(Math.abs(pan) * 100)}% ${pan < 0 ? 'L' : 'R'}`;
let pianoLow = 48;
let activeStep = -1;
let commandChain = Promise.resolve();
let waveformToken = 0;
let waveformKey = '';
let waveformData = new Map();
let mixerLayout = 'vertical';
const pendingRanges = new Map();
const textDrafts = new Map();
let pendingActions = 0;
let unloadGuardActive = false;
const exactMixerControls = [];

// A checkpoint is not durable until its transaction completes. Pending UI
// commands, throttled sliders and uncommitted text also count as unsaved work.
function needsUnloadWarning() {
  // Connecting still owns unsaved local work until its checkpoint succeeds.
  return ['standalone', 'connecting'].includes(controller.mode) &&
    (controller.dirty || pendingActions > 0 || pendingRanges.size > 0 || textDrafts.size > 0);
}
function warnBeforeUnload(event) {
  if (!needsUnloadWarning()) return;
  event.preventDefault();
  event.returnValue = '';
}
function syncUnloadGuard() {
  const active = needsUnloadWarning();
  if (active === unloadGuardActive) return;
  unloadGuardActive = active;
  if (active) window.addEventListener('beforeunload', warnBeforeUnload);
  else window.removeEventListener('beforeunload', warnBeforeUnload);
}
try { mixerLayout = localStorage.getItem('daewaeb.mixer.layout') === 'horizontal' ? 'horizontal' : 'vertical'; } catch { /* A layout preference is optional. */ }

function soundControls() {
  return `<section class="panel sound-module"><div class="rack-engraving">VOICE UNIT / 01</div><h2>Keys sound</h2><p>The same built-in instrument plays here and in the Bridge.</p>
    <label class="field" for="waveform">Oscillator<select id="waveform"><option value="triangle">Triangle</option><option value="sine">Sine</option><option value="sawtooth">Sawtooth</option><option value="square">Square</option></select></label>
    <label class="field" for="attack"><span>Attack <output class="control-readout mono" id="attack-value"></output></span><input id="attack" type="range" min="0.005" max="1" step="0.005"></label>
    <label class="field" for="release"><span>Release <output class="control-readout mono" id="release-value"></output></span><input id="release" type="range" min="0.05" max="2" step="0.05"></label>
    <label class="field" for="cutoff"><span>Low-pass cutoff <output class="control-readout mono" id="cutoff-value"></output></span><input id="cutoff" type="range" min="200" max="18000" step="100"></label>
    <button class="button" id="audition">Audition C4</button>
  </section>`;
}

function pianoMarkup() {
  return `<section class="panel piano-workspace"><div class="tool-panel-head"><div><div class="rack-engraving">PR–01 / PATTERN WORKSTATION</div><h2>Note editor</h2></div><span class="hardware-label">32 STEP MATRIX</span></div>
    <div class="piano-options">
      <label class="field" for="piano-range">Visible keys<select id="piano-range"><option value="48">C3 to C5</option><option value="60">C4 to C6</option></select></label>
      <label class="field" for="note-duration">New note length<select id="note-duration"><option value="0.25">1/16 note</option><option value="0.5" selected>1/8 note</option><option value="1">1/4 note</option><option value="2">1/2 note</option><option value="4">Whole note</option></select></label>
      <label class="field note-velocity" for="note-velocity"><span>New note velocity <output id="velocity-value" class="control-readout mono">80%</output></span><input id="note-velocity" type="range" min="0.05" max="1" step="0.05" value="0.8"></label>
      <div class="field piano-zoom" role="group" aria-label="Time zoom"><span>Zoom <output id="piano-zoom-value" class="control-readout mono">100%</output></span><div class="piano-zoom-keys"><button class="button" id="piano-zoom-out" aria-label="Zoom out">−</button><button class="button" id="piano-zoom-fit" aria-label="Fit pattern to screen">Fit</button><button class="button" id="piano-zoom-in" aria-label="Zoom in">+</button></div></div>
      <div class="piano-edit-actions" role="group" aria-label="Pattern history"><button class="button" id="piano-undo" disabled>Undo</button><button class="button" id="piano-redo" disabled>Redo</button><button class="button" id="clear-notes">Clear notes</button></div>
    </div>
    <p class="sr-only" id="grid-help">The grid is one Tab stop. Use arrow keys to move between notes, steps and the audition keys at the left. Home and End move to the first and last step; Control plus Home or End moves to a grid corner. Press Space or Enter to add or remove a note, or to audition a key. Press the context menu key, or long-press, for note actions.</p>
    <div class="piano-monitor screen-housing"><div class="screen-header"><p id="pattern-meter">8 beats · 1/16 grid · meter 4/4</p><span class="mono" id="note-count"></span></div><div class="piano-scroll" id="piano-scroll" tabindex="-1"><div class="piano-grid" id="piano-grid" role="grid" aria-label="Eight-beat piano roll" aria-describedby="grid-help"></div></div><div class="screen-footer"><span>NOTE MATRIX</span><span>TOUCH · MOUSE · KEYBOARD</span></div></div>
    <div class="piano-footer"><span>Click or tap to add or remove · long-press or right-click for note actions · pinch or Ctrl+wheel to zoom · arrow keys to navigate, including audition keys · Space or Enter to toggle or audition</span></div><p class="piano-save-state" id="piano-save-state" role="status">Local recovery not yet checked</p>
    <div class="piano-menu" id="piano-note-menu" role="menu" aria-label="Note actions" hidden></div>
  </section>`;
}

function channelMarkup(id, name, description, index) {
  const master = id === 'master';
  return `<section class="channel-strip ${master ? 'master-strip' : ''}" data-channel="${id}">
    <div class="channel-heading"><div class="channel-kicker">${master ? 'STEREO OUTPUT' : `CHANNEL / 0${index}`}</div><h3>${name}</h3><p class="channel-description">${description}</p><div class="gain-display"><span class="display-label">Fader level</span><output id="${id}-gain-value" class="channel-gain-value mono"></output></div><div class="channel-exact-controls"><label class="field" for="${id}-gain-exact">Gain %<input id="${id}-gain-exact" type="number" min="0" max="100" step="1" aria-label="${name} gain percent"></label><button class="button" id="${id}-gain-reset" type="button" aria-label="Reset ${name} gain">Reset gain</button>${master ? '' : `<label class="field" for="${id}-pan-exact">Pan % · L − / R +<input id="${id}-pan-exact" type="number" min="-100" max="100" step="1" aria-label="${name} pan percent"></label><button class="button" id="${id}-pan-reset" type="button" aria-label="Reset ${name} pan">Center pan</button>`}</div></div>
    <div class="waveform-area screen-housing"><div class="screen-header"><span>AUDIO SCOPE</span><span>${master ? 'MIX' : 'PRE-FADER'}</span></div><div class="waveform"><canvas id="${id}-waveform" width="1024" height="192" role="img" aria-label="${name} rendered audio waveform"></canvas><div class="waveform-playhead" id="${id}-wavehead"></div><span class="waveform-message" id="${id}-wave-message">Rendering waveform…</span></div><div class="waveform-caption"><span>${master ? 'Rendered mix' : 'Synthesized audio · before fader'}</span><span id="${id}-duration" class="mono"></span></div></div>
    <div class="fader-area"><label class="sr-only" for="${id}-gain">${name} volume</label><input id="${id}-gain" class="channel-gain" type="range" min="0" max="1" step="0.01" aria-orientation="vertical"><div class="meter-display"><div class="channel-meter" role="meter" aria-label="${name} live peak" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" id="${id}-meter"><span class="channel-meter-fill" id="${id}-meter-fill"></span></div><div class="meter-ticks mono" aria-hidden="true"><span>0</span><span>−12</span><span>−24</span><span>−36</span><span>−48</span></div></div></div>
    ${master ? '<p class="channel-master-note">Stereo output<br>All connected tools</p>' : `<label class="field channel-pan" for="${id}-pan"><span>Pan <output id="${id}-pan-value" class="control-readout mono"></output></span><input type="range" id="${id}-pan" min="-1" max="1" step="0.01"></label><div class="channel-buttons"><button class="button" id="${id}-mute" aria-pressed="false" aria-label="Mute ${name}">Mute</button><button class="button" id="${id}-solo" aria-pressed="false" aria-label="Solo ${name}">Solo</button></div>`}
    <div class="channel-meter-readout meter-state mono" id="${id}-meter-state">No audio running</div>
  </section>`;
}

function mixerMarkup() {
  return `<section class="panel mixer-workspace" id="mixer-workspace"><div class="tool-panel-head"><div><div class="rack-engraving">MX–02 / STEREO CONSOLE</div><h2>Channel rack</h2><p>Two built-in tracks · one stereo master</p></div><div class="mixer-edit-actions" role="group" aria-label="Mixer history"><button class="button" id="mixer-undo" disabled>Undo</button><button class="button" id="mixer-redo" disabled>Redo</button></div><div class="mixer-layout-toggle" role="group" aria-label="Mixer layout"><button class="button" id="layout-vertical" aria-pressed="true">Vertical</button><button class="button" id="layout-horizontal" aria-pressed="false">Horizontal</button></div></div>
    <div class="mixer-channels">${channelMarkup('master', 'Master', 'Stereo bus', 0)}${channelMarkup('keys', 'Keys', 'Built-in synthesizer', 1)}${channelMarkup('drums', 'Drums', 'Built-in drum sequence', 2)}</div>
    <div class="mixer-footer">Vertical keeps the classic faders together. Horizontal reveals rendered audio inside each channel. Both layouts control the same mix.</div>
  </section>`;
}

app.innerHTML = `<div class="tool-shell">
  <header class="tool-topbar"><a class="brand" id="brand-link" target="daewaeb-bridge" rel="noopener">dæwæb<span class="brand-sub">DAW WEB</span></a><nav aria-label="Tools"><a id="other-tool-link" target="_blank" rel="noopener">${isPiano ? 'Mixer' : 'Piano Roll'} ↗</a><a id="bridge-link" target="daewaeb-bridge" rel="noopener">Open Bridge ↗</a></nav></header>
  <main class="tool-rack"><div class="tool-heading"><div><div class="rack-engraving">DÆWÆB / MODULAR STUDIO</div><h1>${isPiano ? 'Piano Roll' : 'Mixer'}</h1><p>${isPiano ? 'Write a pattern. Hear it immediately. Bring it into your session.' : 'Shape the levels, place your sound, and hear the whole picture.'}</p></div><div class="tool-connection"><span class="connection-copy"><span class="tool-state-dot" id="connection-dot"></span><span id="connection-state">Starting…</span></span><button class="button primary" id="connect">Connect to Bridge</button><button class="button" id="detach" hidden>Use standalone</button></div></div>
  <section class="panel project-panel" aria-label="Project files"><div class="tool-projectbar"><label class="field project-name" for="project-name">Project<input type="text" maxlength="80" id="project-name" autocomplete="off"></label><button class="button" id="save-project">Save project</button><button class="button" id="load-project">Load project</button><input type="file" id="project-file" accept=".json,.daewaeb,application/json" hidden><button class="button" id="export-wav">Export WAV</button>${isPiano ? '<button class="button" id="export-midi" title="Download the keys and drums as a Standard MIDI File">Export MIDI</button>' : ''}</div></section>
  <section class="panel transport-panel" aria-label="Transport">
    <div class="tool-transport"><div class="transport-buttons"><button class="button primary" id="play">▶ Play</button><button class="button" id="pause">Pause</button><button class="button" id="stop">Stop</button></div><div class="clock-display"><span class="transport-label">Bar · beat · tick</span><span id="position" class="tool-position mono">001.1.00</span></div><label class="field" for="bpm">Tempo · BPM<input id="bpm" type="number" min="40" max="240" step="1"></label><label class="transport-check"><input id="loop" type="checkbox">Loop</label><label class="transport-check"><input id="metronome" type="checkbox">Metronome</label><button class="button" id="panic">All notes off</button></div>
  </section>
  <section class="panel telemetry-panel" aria-label="Audio system monitor"><div class="telemetry-engraving"><span>SYSTEM<br>MONITOR</span><small>ENGINE TELEMETRY</small></div><div class="screen-housing telemetry-housing"><dl class="tool-stats"><div class="tool-stat"><dt>Audio engine</dt><dd id="engine-state" class="mono">Idle</dd></div><div class="tool-stat"><dt>Active voices</dt><dd id="active-voices" class="mono">0</dd></div><div class="tool-stat"><dt>Sample rate</dt><dd id="sample-rate" class="mono">Not started</dd></div><div class="tool-stat"><dt>Project revision</dt><dd id="revision" class="mono">0</dd></div></dl></div></section>
  <div class="tool-notice" id="feedback" role="status" aria-live="polite">Opening your local workspace…</div>
  ${isPiano ? '' : '<section class="panel media-controls" id="media-controls" hidden></section>'}
  <div class="tool-body">${isPiano ? pianoMarkup() : mixerMarkup()}<aside class="tool-sidebar">${soundControls()}<section class="panel"><h2>${isPiano ? 'A pattern of your own' : 'One mix, two views'}</h2><p>${isPiano ? 'Note length and velocity apply to newly placed notes. Click a piano key to audition it. This pattern is eight quarter-note beats long.' : 'Mute silences a track. Solo isolates selected tracks. The master fader controls their combined output. Meters report actual audio peaks.'}</p><p id="mode-description">Standalone mode owns its own audio and project. Connecting saves your local work before switching to the Bridge project.</p>${isPiano ? '<button class="button" id="starter-notes">Load starter notes</button>' : '<p>Attach an imported mix in Bridge to control its stems here. Import WAVs in the separate Imported audio mixer. Insert effects for connected channels are planned.</p>'}</section></aside></div>
  </main><footer class="tool-footer"><span>Local audio · portable projects · optional Bridge connection</span><span>Session <span id="session-name" class="mono"></span></span></footer></div>`;
const unbindStickyTransport = bindStickyTransport(document.querySelector('.transport-panel'));

window.name = workspaceTarget(kind, sessionId);
const mediaView = isPiano ? null : new MediaControlsView($('media-controls'), {
  read: () => ({
    media: controller.mediaControls ?? null,
    attached: controller.hasAttachedMix,
    revision: controller.revision,
    authority: controller.client,
    epoch: controller.client?.epoch,
    editable: controller.mode === 'connected',
    reason: controller.mode === 'connecting' ? 'Connecting to Bridge. Stem controls will be available after the current mix arrives.' :
      'Bridge disconnected. Reconnect to edit the attached stems.',
  }),
  dispatch: async command => {
    flushRanges();
    await commandChain;
    await controller.dispatch(command);
  },
});
for (const id of ['brand-link', 'bridge-link']) bindWorkspaceLink($(id), 'bridge', sessionId, message => feedback(message, true));
bindWorkspaceLink($('other-tool-link'), isPiano ? 'mixer' : 'piano-roll', sessionId, message => feedback(message, true));
$('session-name').textContent = sessionId;

function feedback(message, error = false) {
  $('feedback').textContent = message;
  $('feedback').classList.toggle('error', error);
}

async function run(action, success) {
  try {
    const result = await action();
    if (success) feedback(success);
    return result;
  } catch (error) {
    feedback(error?.message || 'This action could not be completed.', true);
    return undefined;
  }
}

// Bind queued edits to the authority that owned the visible control when
// the edit was entered. Ordinary sequential edits within one authority
// still compose without pinning their project revision.
function editAuthority() {
  return { mode: controller.mode, engine: controller.engine, client: controller.client, epoch: controller.client?.epoch };
}
function sameEditAuthority(a, b) {
  return a.mode === b.mode && a.engine === b.engine && a.client === b.client && a.epoch === b.epoch;
}
function enqueueAction(action, success, authority = editAuthority()) {
  pendingActions++;
  syncUnloadGuard();
  commandChain = commandChain.then(async () => {
    if (!['standalone', 'connected'].includes(authority.mode) || !sameEditAuthority(authority, editAuthority()))
      throw new Error('Project ownership changed or is unavailable. Retry the edit in the current workspace.');
    await action();
    if (success) feedback(success);
  }).catch(error => { feedback(error?.message || 'This edit could not be applied.', true); syncProject(); })
    .finally(() => { pendingActions--; syncUnloadGuard(); });
  return commandChain;
}

function enqueue(commandOrFactory, success, authority = editAuthority()) {
  return enqueueAction(() => controller.dispatch(typeof commandOrFactory === 'function' ? commandOrFactory() : commandOrFactory), success, authority);
}

function setInput(id, value) {
  const input = $(id);
  if (!input || document.activeElement === input) return;
  if (input.type === 'checkbox') input.checked = value;
  else input.value = value;
}

function queueRange(id, buildCommand, readValue) {
  const input = $(id);
  // A range change event can fire for each repeated keydown. Keep the
  // gesture's authority until a new focus or explicit new adjustment begins.
  let gestureAuthority = null;
  let activePointer = null;
  const clearPending = () => {
    const pending = pendingRanges.get(id);
    if (pending) clearTimeout(pending.timer);
    pendingRanges.delete(id);
  };
  const restore = () => {
    const value = readValue();
    input.value = value;
    updateRangeReadout(id, value);
  };
  const beginGesture = () => {
    const live = editAuthority();
    if (gestureAuthority && !sameEditAuthority(gestureAuthority, live)) {
      clearPending();
      restore();
      syncUnloadGuard();
    }
    gestureAuthority = live;
  };
  const rejectStale = () => {
    clearPending();
    restore();
    feedback('Project ownership changed or is unavailable. Retry the edit in the current workspace.', true);
    syncUnloadGuard();
  };
  const valid = authority => ['standalone', 'connected'].includes(authority.mode) && sameEditAuthority(authority, editAuthority());
  const flush = () => {
    const pending = pendingRanges.get(id);
    if (!pending) return;
    if (!valid(pending.authority)) { rejectStale(); return; }
    clearPending();
    enqueue(buildCommand(pending.value), undefined, pending.authority);
  };
  const stalePointer = () => activePointer && !valid(activePointer.authority);
  input.addEventListener('focus', () => {
    if (stalePointer()) { rejectStale(); return; }
    beginGesture();
  });
  input.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.isPrimary === false) return;
    if (activePointer && activePointer.id !== event.pointerId) {
      event.preventDefault();
      return;
    }
    beginGesture();
    activePointer = { id: event.pointerId, authority: gestureAuthority };
  });
  const endPointer = event => {
    if (activePointer?.id === event.pointerId) activePointer = null;
  };
  // Window capture sees releases even when the pointer leaves the range.
  window.addEventListener('pointerup', endPointer, true);
  window.addEventListener('pointercancel', endPointer, true);
  const keyAuthorities = new Map();
  input.addEventListener('blur', () => keyAuthorities.clear());
  input.addEventListener('keyup', event => keyAuthorities.delete(event.key));
  input.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) return;
    if (stalePointer()) { event.preventDefault(); rejectStale(); return; }
    if (!event.repeat) {
      beginGesture();
      keyAuthorities.set(event.key, gestureAuthority);
      return;
    }
    const origin = keyAuthorities.get(event.key);
    if (!origin || !valid(origin)) {
      // A later focus or different adjustment key must not renew this key.
      event.preventDefault();
      if (!gestureAuthority || !valid(gestureAuthority)) rejectStale();
      else feedback('Project ownership changed or is unavailable. Retry the edit in the current workspace.', true);
    }
  });
  input.addEventListener('input', () => {
    if (stalePointer()) { rejectStale(); return; }
    const authority = gestureAuthority ??= editAuthority();
    if (!valid(authority)) { rejectStale(); return; }
    const value = Number(input.value);
    const pending = pendingRanges.get(id);
    if (pending && sameEditAuthority(pending.authority, authority)) pending.value = value;
    else {
      clearPending();
      pendingRanges.set(id, { value, authority, timer: setTimeout(flush, 45), flush });
    }
    updateRangeReadout(id, value);
    syncUnloadGuard();
  });
  input.addEventListener('change', flush);
}

function flushRanges() {
  for (const entry of [...pendingRanges.values()]) entry.flush();
}

function updateRangeReadout(id, value) {
  const output = $(`${id}-value`);
  if (!output) return;
  if (id.endsWith('-gain')) output.textContent = decibels(value);
  else if (id.endsWith('-pan')) output.textContent = panText(value);
  else if (id === 'cutoff') output.textContent = `${(value / 1000).toFixed(1)} kHz`;
  else output.textContent = `${Math.round(value * 1000)} ms`;
}

let exportingWav = false;

function syncStatus() {
  const mode = controller.mode;
  $('connection-dot').className = `tool-state-dot ${mode}`;
  $('connection-state').textContent = { standalone: 'Standalone', connecting: 'Connecting…', connected: 'Bridge connected', disconnected: 'Bridge disconnected' }[mode] || mode;
  const connect = $('connect');
  const connectHidden = mode === 'connected';
  const connectDisabled = mode === 'connecting';
  const connectLabel = mode === 'disconnected' ? 'Reconnect' : 'Connect to Bridge';
  // Blur schedules syncProject during a native pointer gesture. Preserve the
  // button's existing text node and attributes when its state is unchanged.
  if (connect.hidden !== connectHidden) connect.hidden = connectHidden;
  if (connect.disabled !== connectDisabled) connect.disabled = connectDisabled;
  if (connect.textContent !== connectLabel) connect.textContent = connectLabel;
  $('detach').hidden = mode === 'standalone';
  const partial = controller.hasAttachedMix;
  $('detach').disabled = mode === 'connecting' || partial;
  $('save-project').disabled = mode === 'connecting' || partial;
  $('export-wav').disabled = exportingWav || mode === 'connecting' || partial;
  $('loop').disabled = mode === 'connecting' || mode === 'disconnected';
  const historyFocus = document.activeElement;
  for (const action of ['undo', 'redo']) {
    const button = $(`${isPiano ? 'piano' : 'mixer'}-${action}`);
    const target = (action === 'undo' ? controller.history : controller.future).at(-1);
    const disabled = mode !== 'standalone' || !target;
    if (button.disabled !== disabled) button.disabled = disabled;
    const label = mode === 'standalone' ? historyButtonLabel(action, controller.project, target) : `${action === 'undo' ? 'Undo' : 'Redo'} in Bridge`;
    if (button.textContent !== label) button.textContent = label;
    const title = mode === 'standalone' ? `${label} · Control/Command+${action === 'undo' ? 'Z' : 'Shift+Z or Control+Y'}` : 'Connected project history is managed from Bridge.';
    if (button.title !== title) button.title = title;
  }
  restoreHistoryFocus(historyFocus, $(`${isPiano ? 'piano' : 'mixer'}-undo`), $(`${isPiano ? 'piano' : 'mixer'}-redo`));
  if (isPiano) {
    const saveState = mode === 'standalone' ? controller.saveStatus : 'Local history and recovery are managed from Bridge while attached.';
    if ($('piano-save-state').textContent !== saveState) $('piano-save-state').textContent = saveState;
  }
  $('load-project').disabled = mode !== 'standalone';
  $('load-project').title = mode === 'standalone' ? '' : 'Load the connected project from the Bridge, or use standalone mode.';
  $('mode-description').textContent = partial
    ? 'Audio follows the Bridge loop and transport. Save the complete bundle or export the complete mix once in Bridge. Detach the mix in Bridge to take a standalone copy.'
    : mode === 'connected'
    ? 'The Bridge owns audio, timing, and saving. Edits here update its project. Use standalone to take a stopped local copy with you.'
    : mode === 'disconnected'
      ? 'The Bridge stopped responding. Your last received project is kept here. Reconnect or use standalone to continue with a stopped local copy.'
      : controller.untouchedCopy
        ? 'This is an unsaved copy of the last project. Connecting to Bridge again does not save it. Use Save project to keep it.'
        : 'Standalone mode owns its own audio and project. Connecting saves your local work before switching to the Bridge project.';
  mediaView?.render();
}

function syncProject() {
  const p = controller.project;
  if (!p) return;
  setInput('project-name', p.name);
  setInput('bpm', p.transport.bpm);
  setInput('loop', p.transport.loop);
  setInput('metronome', p.transport.metronome);
  setInput('waveform', p.instrument.waveform);
  for (const key of ['attack', 'release', 'cutoff']) {
    setInput(key, p.instrument[key]);
    if (document.activeElement !== $(key)) updateRangeReadout(key, p.instrument[key]);
  }
  $('revision').textContent = String(controller.revision ?? 0);
  if (isPiano) {
    $('pattern-meter').textContent = `8 beats · 1/16 grid · meter ${p.transport.beatsPerBar}/4`;
    syncNotes();
  }
  else {
    for (const track of p.tracks) {
      document.querySelector(`[data-channel="${track.id}"] h3`).textContent = track.name;
      document.querySelector(`label[for="${track.id}-gain"]`).textContent = `${track.name} volume`;
      $(`${track.id}-mute`).setAttribute('aria-label', `Mute ${track.name}`);
      $(`${track.id}-solo`).setAttribute('aria-label', `Solo ${track.name}`);
      for (const field of ['gain', 'pan']) {
        $(`${track.id}-${field}-exact`).setAttribute('aria-label', `${track.name} ${field} percent`);
        $(`${track.id}-${field}-reset`).setAttribute('aria-label', `Reset ${track.name} ${field}`);
      }
      $(`${track.id}-waveform`).setAttribute('aria-label', `${track.name} rendered audio waveform`);
      setInput(`${track.id}-gain`, track.gain);
      setInput(`${track.id}-pan`, track.pan);
      if (document.activeElement !== $(`${track.id}-gain`)) updateRangeReadout(`${track.id}-gain`, track.gain);
      if (document.activeElement !== $(`${track.id}-pan`)) updateRangeReadout(`${track.id}-pan`, track.pan);
      $(`${track.id}-mute`).setAttribute('aria-pressed', String(track.mute));
      $(`${track.id}-solo`).setAttribute('aria-pressed', String(track.solo));
    }
    setInput('master-gain', p.master.gain);
    if (document.activeElement !== $('master-gain')) updateRangeReadout('master-gain', p.master.gain);
    for (const control of exactMixerControls) control.sync();
    if (mixerLayout === 'horizontal') updateWaveforms();
  }
  syncStatus();
}

function pianoPosition(step) {
  return formatPosition(Number(step) / 4, controller.project.transport.beatsPerBar);
}
function syncPianoRuler() {
  for (const cell of $('piano-grid').querySelectorAll('.piano-ruler [data-ruler-step]')) {
    const position = pianoPosition(cell.dataset.rulerStep);
    const [bar, beat] = position.split('.');
    cell.textContent = `${Number(bar)}.${beat}`;
    cell.title = position;
  }
}

function buildPianoGrid() {
  const grid = $('piano-grid');
  // Keep the roving target across a rebuild: same pitch (clamped to the new range) and step.
  const previous = grid.querySelector('[tabindex="0"]');
  const restoreFocus = grid.contains(document.activeElement);
  const targetPitch = Math.max(pianoLow, Math.min(pianoLow + 24, Number(previous?.dataset.audition ?? previous?.dataset.pitch ?? 60)));
  const targetStep = previous?.hasAttribute('data-audition') ? -1 : Number(previous?.dataset.step ?? 0);
  grid.replaceChildren();
  const ruler = document.createElement('div');
  ruler.className = 'piano-ruler';
  ruler.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.textContent = 'Bar.beat';
  ruler.append(label);
  for (let step = 0; step < 32; step += 4) {
    const cell = document.createElement('span');
    cell.dataset.rulerStep = String(step);
    cell.className = 'beat-start';
    cell.style.gridColumn = 'span 4';
    ruler.append(cell);
  }
  grid.append(ruler);
  for (let pitch = pianoLow + 24; pitch >= pianoLow; pitch--) {
    const row = document.createElement('div');
    const black = [1, 3, 6, 8, 10].includes(pitch % 12);
    row.className = `piano-row ${black ? 'black-row' : ''}`;
    row.setAttribute('role', 'row');
    const header = document.createElement('div');
    header.className = 'piano-key-header';
    header.setAttribute('role', 'rowheader');
    header.setAttribute('aria-label', noteName(pitch));
    const key = document.createElement('button');
    key.type = 'button';
    key.tabIndex = -1;
    key.className = `piano-key ${black ? 'black-key' : ''}`;
    key.textContent = noteName(pitch);
    key.setAttribute('aria-label', `Audition ${noteName(pitch)}`);
    key.dataset.audition = String(pitch);
    header.append(key);
    row.append(header);
    for (let step = 0; step < 32; step++) {
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = `note-cell ${step % 4 === 0 ? 'beat-start' : ''} ${Math.floor(step / 4) % 2 ? 'beat-alt' : ''}`;
      cell.dataset.pitch = String(pitch);
      cell.dataset.step = String(step);
      cell.tabIndex = -1;
      cell.setAttribute('role', 'gridcell');
      cell.setAttribute('aria-selected', 'false');
      cell.setAttribute('aria-label', `${noteName(pitch)}, position ${pianoPosition(step)}, empty`);
      row.append(cell);
    }
    grid.append(row);
  }
  const target = pianoGridTarget(targetPitch, targetStep);
  setPianoGridTarget(target);
  activeStep = -1;
  syncNotes();
  centerPianoRows();
  if (restoreFocus) focusPianoTarget(target);
}

// ---- piano roll roving focus: the grid is one Tab stop. Step -1 is the audition key of a row.
const PIANO_TARGET = '[data-audition], .note-cell';

// Where a navigation key leads from (pitch, step), or null if the key does not navigate.
function pianoGridMove(key, ctrl, pitch, step, low) {
  const high = low + 24;
  if (key === 'Home') return ctrl ? [high, -1] : [pitch, 0];
  if (key === 'End') return ctrl ? [low, 31] : [pitch, 31];
  if (ctrl) return null;
  if (key === 'ArrowLeft') return [pitch, Math.max(-1, step - 1)];
  if (key === 'ArrowRight') return [pitch, Math.min(31, step + 1)];
  if (key === 'ArrowUp') return [Math.min(high, pitch + 1), step];
  if (key === 'ArrowDown') return [Math.max(low, pitch - 1), step];
  return null;
}

function pianoGridTarget(pitch, step) {
  return $('piano-grid').querySelector(step === -1 ? `[data-audition="${pitch}"]` : `[data-pitch="${pitch}"][data-step="${step}"]`);
}

function setPianoGridTarget(target) {
  if (!target) return;
  for (const old of $('piano-grid').querySelectorAll('[tabindex="0"]')) if (old !== target) old.tabIndex = -1;
  target.tabIndex = 0;
}

// Show the whole focused control: clear of the sticky ruler and key column, then of the window edges.
function revealPianoTarget(target) {
  const scroller = $('piano-scroll');
  const audition = target.hasAttribute('data-audition');
  const bounds = scroller.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  const left = bounds.left + scroller.clientLeft + (audition ? 0 : keyColumnWidth());
  const top = bounds.top + scroller.clientTop + scroller.querySelector('.piano-ruler').getBoundingClientRect().height;
  const right = bounds.left + scroller.clientLeft + scroller.clientWidth;
  const bottom = bounds.top + scroller.clientTop + scroller.clientHeight;
  if (!audition) {
    if (rect.left < left) scroller.scrollLeft += rect.left - left;
    else if (rect.right > right) scroller.scrollLeft += rect.right - right;
  }
  if (rect.top < top) scroller.scrollTop += rect.top - top;
  else if (rect.bottom > bottom) scroller.scrollTop += rect.bottom - bottom;
  target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function focusPianoTarget(target) {
  if (!target) return;
  target.focus({ preventScroll: true });
  revealPianoTarget(target);
}

// Start with the middle of the visible range in view (the grid is taller than a phone screen).
function centerPianoRows() {
  const scroller = $('piano-scroll');
  const row = $('piano-grid').querySelector(`[data-pitch="${pianoLow + 12}"]`)?.parentElement;
  if (!scroller || !row) return;
  const top = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  scroller.scrollTop = Math.max(0, top - (scroller.clientHeight - row.offsetHeight) / 2);
}

function syncNotes() {
  if (!controller.project) return;
  syncPianoRuler();
  const notes = controller.project.notes;
  $('note-count').textContent = `${notes.length} notes`;
  for (const cell of $('piano-grid').querySelectorAll('.note-cell')) {
    const pitch = Number(cell.dataset.pitch);
    const beat = Number(cell.dataset.step) / 4;
    const onset = notes.find(note => note.pitch === pitch && note.beat === beat);
    const sustain = !onset && notes.some(note => note.pitch === pitch && note.beat < beat && note.beat + note.duration > beat);
    cell.classList.toggle('note-on', Boolean(onset));
    cell.classList.toggle('sustain', sustain);
    if (onset) cell.style.setProperty('--vel', String(onset.velocity));
    cell.setAttribute('aria-selected', String(Boolean(onset)));
    cell.setAttribute('aria-label', `${noteName(pitch)}, position ${pianoPosition(cell.dataset.step)}, ${onset ? `${onset.duration} beat note, velocity ${Math.round(onset.velocity * 100)} percent` : sustain ? 'sustaining note' : 'empty'}`);
  }
  const menu = $('piano-note-menu');
  if (menuCell && !menu.hidden) {
    const title = menu.querySelector('.piano-menu-title');
    if (title) {
      title.textContent = `${noteName(Number(menuCell.dataset.pitch))} · ${pianoPosition(menuCell.dataset.step)}`;
      menu.setAttribute('aria-label', `Note actions, ${title.textContent}`);
    }
  }
}

function toggleNote(pitch, step) {
  const velocity = Number($('note-velocity').value);
  const duration = Math.min(Number($('note-duration').value), 8 - step / 4);
  enqueue(() => {
    const notes = controller.project.notes;
    const existing = notes.find(note => note.pitch === pitch && note.beat === step / 4);
    return { type: 'notes.set', notes: existing
      ? notes.filter(note => note.id !== existing.id)
      : [...notes, { id: crypto.randomUUID(), pitch, beat: step / 4, velocity, duration }] };
  });
}

// ---- piano roll touch layer: zoom (buttons, pinch, Ctrl+wheel), long-press / context menu for note actions
const ZOOM_MAX_CELL = 160;
let suppressClickUntil = 0;
let pressTimer = 0;
let menuCell = null;

function keyColumnWidth() { return $('piano-grid').querySelector('.piano-key')?.getBoundingClientRect().width || 68; }
function cellWidth() { return $('piano-grid').querySelector('.note-cell')?.getBoundingClientRect().width || 24; }
function updateZoomReadout() {
  const grid = $('piano-grid');
  const base = parseFloat(getComputedStyle(grid).getPropertyValue('--cell-base')) || 24;
  $('piano-zoom-value').textContent = grid.dataset.zoom === 'fit' ? 'FIT' : `${Math.round(cellWidth() / base * 100)}%`;
}
// Set the minimum column width (px). Anything at or below the width that exactly fits the screen becomes "fit".
function setCellWidth(width, anchorX) {
  const scroller = $('piano-scroll'), grid = $('piano-grid');
  const keys = keyColumnWidth(), before = cellWidth();
  const anchor = anchorX ?? (scroller.clientWidth + keys) / 2;
  const cellsLeft = (scroller.scrollLeft + anchor - keys) / before;
  const fit = Math.max(4, (scroller.clientWidth - keys) / 32);
  if (width <= fit * 1.02) { grid.style.setProperty('--cell-w', '0px'); grid.dataset.zoom = 'fit'; }
  else { grid.style.setProperty('--cell-w', `${Math.min(ZOOM_MAX_CELL, width).toFixed(1)}px`); grid.dataset.zoom = 'manual'; }
  scroller.scrollLeft = Math.max(0, cellsLeft * cellWidth() + keys - anchor);
  updateZoomReadout();
}
function bindPianoZoom() {
  const scroller = $('piano-scroll');
  $('piano-zoom-in').addEventListener('click', () => setCellWidth(cellWidth() * 1.25));
  $('piano-zoom-out').addEventListener('click', () => setCellWidth(cellWidth() / 1.25));
  $('piano-zoom-fit').addEventListener('click', () => setCellWidth(0));
  scroller.addEventListener('wheel', event => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    setCellWidth(cellWidth() * Math.exp(-event.deltaY / 300), event.clientX - scroller.getBoundingClientRect().left);
  }, { passive: false });
  let pinch = null;
  const spread = touches => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
  scroller.addEventListener('touchstart', event => {
    if (event.touches.length !== 2) return;
    event.preventDefault();
    clearTimeout(pressTimer);
    pinch = { spread: spread(event.touches) || 1, width: cellWidth() };
    suppressClickUntil = Infinity;
  }, { passive: false });
  scroller.addEventListener('touchmove', event => {
    if (!pinch || event.touches.length < 2) return;
    event.preventDefault();
    const mid = (event.touches[0].clientX + event.touches[1].clientX) / 2 - scroller.getBoundingClientRect().left;
    setCellWidth(pinch.width * spread(event.touches) / pinch.spread, mid);
  }, { passive: false });
  const endPinch = event => {
    if (!pinch || event.touches.length >= 2) return;
    pinch = null;
    suppressClickUntil = performance.now() + 450;
  };
  scroller.addEventListener('touchend', endPinch);
  scroller.addEventListener('touchcancel', endPinch);
  if (typeof ResizeObserver === 'function') new ResizeObserver(updateZoomReadout).observe(scroller);
  updateZoomReadout();
}

function setNoteLength(pitch, step, duration) {
  enqueue(() => {
    const notes = controller.project.notes;
    const existing = notes.find(note => note.pitch === pitch && note.beat === step / 4);
    return { type: 'notes.set', notes: existing ? notes.map(note => note.id === existing.id ? { ...note, duration: Math.min(duration, 8 - note.beat) } : note) : notes };
  }, 'Note length changed.');
}
const lengthNames = [[0.25, '1/16 note'], [0.5, '1/8 note'], [1, '1/4 note'], [2, '1/2 note'], [4, 'Whole note']];

function closeNoteMenu(restoreFocus = true) {
  const menu = $('piano-note-menu');
  if (menu.hidden) return;
  menu.hidden = true;
  menu.replaceChildren();
  const cell = menuCell;
  menuCell = null;
  if (restoreFocus && cell?.isConnected) cell.focus({ preventScroll: true });
}
function openNoteMenu(cell) {
  const menu = $('piano-note-menu');
  closeNoteMenu(false);
  const pitch = Number(cell.dataset.pitch), step = Number(cell.dataset.step);
  const note = controller.project?.notes.find(item => item.pitch === pitch && item.beat === step / 4);
  const item = (label, act, extra = {}) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button';
    button.setAttribute('role', extra.checked === undefined ? 'menuitem' : 'menuitemradio');
    if (extra.checked !== undefined) button.setAttribute('aria-checked', String(extra.checked));
    button.dataset.act = act;
    if (extra.duration) button.dataset.duration = String(extra.duration);
    button.textContent = label;
    return button;
  };
  const title = document.createElement('div');
  title.className = 'piano-menu-title';
  title.setAttribute('role', 'presentation');
  title.textContent = `${noteName(pitch)} · ${pianoPosition(step)}`;
  menu.setAttribute('aria-label', `Note actions, ${title.textContent}`);
  menu.append(title, item('Audition', 'audition'), item(note ? 'Remove note' : 'Add note', 'toggle'));
  if (note) for (const [duration, label] of lengthNames) menu.append(item(`Length ${label}`, 'length', { checked: note.duration === duration, duration }));
  menuCell = cell;
  menu.hidden = false;
  const anchor = cell.getBoundingClientRect(), box = menu.getBoundingClientRect();
  const left = Math.min(Math.max(8, anchor.left + anchor.width / 2 - box.width / 2), innerWidth - box.width - 8);
  const top = anchor.bottom + box.height + 8 <= innerHeight ? anchor.bottom + 4 : Math.max(8, anchor.top - box.height - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.querySelector('button')?.focus({ preventScroll: true });
}
function bindNoteMenu() {
  const grid = $('piano-grid'), menu = $('piano-note-menu');
  let press = null;
  const cancelPress = () => { clearTimeout(pressTimer); press = null; };
  grid.addEventListener('pointerdown', event => {
    suppressClickUntil = 0;
    cancelPress();
    const cell = event.target.closest?.('.note-cell');
    if (!cell || event.pointerType === 'mouse' || !event.isPrimary) return;
    press = { x: event.clientX, y: event.clientY };
    pressTimer = setTimeout(() => {
      press = null;
      suppressClickUntil = performance.now() + 700;
      navigator.vibrate?.(12);
      openNoteMenu(cell);
    }, 520);
  });
  grid.addEventListener('pointermove', event => { if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) cancelPress(); });
  for (const type of ['pointerup', 'pointercancel']) grid.addEventListener(type, cancelPress);
  grid.addEventListener('contextmenu', event => {
    const cell = event.target.closest?.('.note-cell');
    if (!cell) return;
    event.preventDefault();
    cancelPress();
    suppressClickUntil = performance.now() + 700;
    openNoteMenu(cell);
  });
  menu.addEventListener('click', event => {
    const button = event.target.closest('button');
    const cell = menuCell;
    if (!button || !cell) return;
    const pitch = Number(cell.dataset.pitch), step = Number(cell.dataset.step);
    closeNoteMenu(true);
    if (button.dataset.act === 'audition') run(() => controller.preview(pitch));
    else if (button.dataset.act === 'toggle') toggleNote(pitch, step);
    else if (button.dataset.act === 'length') setNoteLength(pitch, step, Number(button.dataset.duration));
  });
  menu.addEventListener('keydown', event => {
    const buttons = [...menu.querySelectorAll('button')];
    const index = buttons.indexOf(document.activeElement);
    const move = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: buttons.length - 1 }[event.key];
    if (event.key === 'Escape') { event.preventDefault(); closeNoteMenu(true); }
    else if (event.key === 'Tab') closeNoteMenu(false);
    else if (move !== undefined) { event.preventDefault(); buttons[(move + buttons.length) % buttons.length]?.focus(); }
  });
  document.addEventListener('pointerdown', event => { if (!menu.hidden && !menu.contains(event.target)) closeNoteMenu(false); }, true);
  $('piano-scroll').addEventListener('scroll', () => closeNoteMenu(false), { passive: true });
  window.addEventListener('resize', () => closeNoteMenu(false));
}

function bindPiano() {
  buildPianoGrid();
  $('piano-range').addEventListener('change', event => { pianoLow = Number(event.target.value); buildPianoGrid(); });
  $('note-velocity').addEventListener('input', event => { $('velocity-value').textContent = `${Math.round(Number(event.target.value) * 100)}%`; });
  const grid = $('piano-grid');
  grid.addEventListener('focusin', event => {
    const target = event.target.closest(PIANO_TARGET);
    if (!target) return;
    setPianoGridTarget(target);
    // Keyboard focus only: a pointer press must not move the matrix from under the pointer.
    if (target.matches(':focus-visible')) revealPianoTarget(target);
  });
  grid.addEventListener('click', event => {
    const target = event.target.closest(PIANO_TARGET);
    if (!target) return;
    setPianoGridTarget(target);
    if (target.hasAttribute('data-audition')) return run(() => controller.preview(Number(target.dataset.audition)));
    if (performance.now() < suppressClickUntil) return;
    toggleNote(Number(target.dataset.pitch), Number(target.dataset.step));
  });
  bindPianoZoom();
  bindNoteMenu();
  grid.addEventListener('keydown', event => {
    const target = event.target.closest(PIANO_TARGET);
    if (!target || event.altKey || event.metaKey || event.shiftKey) return;
    const pitch = Number(target.dataset.audition ?? target.dataset.pitch);
    const step = target.hasAttribute('data-audition') ? -1 : Number(target.dataset.step);
    const move = pianoGridMove(event.key, event.ctrlKey, pitch, step, pianoLow);
    if (!move) return;
    event.preventDefault();
    focusPianoTarget(pianoGridTarget(...move));
  });
  $('clear-notes').addEventListener('click', () => enqueue({ type: 'notes.set', notes: [] }, 'Notes cleared. The drum pattern is unchanged.'));
  $('starter-notes').addEventListener('click', () => enqueue({ type: 'notes.set', notes: createProject().notes }, 'Starter notes loaded.'));
}

function setMixerLayout(layout) {
  mixerLayout = layout;
  $('mixer-workspace').classList.toggle('horizontal', layout === 'horizontal');
  $('layout-vertical').setAttribute('aria-pressed', String(layout === 'vertical'));
  $('layout-horizontal').setAttribute('aria-pressed', String(layout === 'horizontal'));
  for (const id of ['master', 'keys', 'drums']) $(`${id}-gain`).setAttribute('aria-orientation', layout === 'vertical' ? 'vertical' : 'horizontal');
  try { localStorage.setItem('daewaeb.mixer.layout', layout); } catch { /* Layout remains functional without storage. */ }
  if (layout === 'horizontal' && controller.project) updateWaveforms();
}

function drawWaveform(id, data) {
  const canvas = $(`${id}-waveform`);
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.strokeStyle = '#2c3b26';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 8; i++) {
    ctx.beginPath(); ctx.moveTo(i / 8 * width, 0); ctx.lineTo(i / 8 * width, height); ctx.stroke();
  }
  ctx.fillStyle = id === 'master' ? '#d2eca7' : '#91c96b';
  const scale = Math.max(...data.peaks, 1);
  data.peaks.forEach((peak, index) => {
    const amplitude = Math.min(1, peak / scale) * (height - 14);
    ctx.fillRect(index / data.peaks.length * width, (height - amplitude) / 2, Math.max(1, width / data.peaks.length), Math.max(1, amplitude));
  });
  $(`${id}-wave-message`).hidden = true;
  $(`${id}-duration`).textContent = `${data.duration.toFixed(2)} s`;
}

let waveformTimer;
const previewCache = new Map();
function updateWaveforms() {
  clearTimeout(waveformTimer);
  waveformTimer = setTimeout(renderWaveforms, 180);
}

async function renderWaveforms() {
  const p = controller.project;
  const key = JSON.stringify({ bpm: p.transport.bpm, notes: p.notes, drums: p.drums, instrument: p.instrument, tracks: p.tracks, master: p.master });
  if (key === waveformKey) return;
  waveformKey = key;
  const token = ++waveformToken;
  const ids = ['master', 'keys', 'drums'];
  const keys = {
    master: key,
    keys: JSON.stringify([p.transport.bpm, p.notes, p.instrument]),
    drums: JSON.stringify([p.transport.bpm, p.drums])
  };
  for (const id of ids) {
    if (previewCache.get(id)?.key === keys[id]) continue;
    $(`${id}-wave-message`).hidden = false;
    $(`${id}-wave-message`).textContent = 'Rendering waveform…';
  }
  const results = await Promise.allSettled(ids.map(id => previewCache.get(id)?.key === keys[id] ? Promise.resolve(previewCache.get(id).data) : renderTrackPreview(p, id)));
  if (token !== waveformToken) return;
  results.forEach((result, index) => {
    const id = ids[index];
    if (result.status === 'fulfilled') {
      waveformData.set(id, result.value);
      previewCache.set(id, { key: keys[id], data: result.value });
      drawWaveform(id, result.value);
    } else {
      waveformData.delete(id);
      $(`${id}-wave-message`).textContent = 'Waveform unavailable';
    }
  });
}

function bindHistory() {
  const perform = action => {
    if (controller.mode !== 'standalone') {
      feedback('Use the Bridge to undo or redo connected edits.', true);
      return;
    }
    flushRanges();
    enqueueAction(() => controller[action]());
  };
  for (const action of ['undo', 'redo']) $(`${isPiano ? 'piano' : 'mixer'}-${action}`).addEventListener('click', () => perform(action));
  // Scope commands to this workspace: another tool, dialog or text editor
  // retains its own history. A held key never repeats project history.
  app.addEventListener('keydown', event => {
    const action = historyShortcut(event);
    if (!action) return;
    event.preventDefault();
    perform(action);
  });
}

function bindMixer() {
  for (const id of ['keys', 'drums']) {
    queueRange(`${id}-gain`, gain => ({ type: 'track.set', id, values: { gain } }), () => controller.project.tracks.find(track => track.id === id).gain);
    queueRange(`${id}-pan`, pan => ({ type: 'track.set', id, values: { pan } }), () => controller.project.tracks.find(track => track.id === id).pan);
    for (const field of ['mute', 'solo']) $(`${id}-${field}`).addEventListener('click', () => enqueue(() => ({ type: 'track.set', id, values: { [field]: !controller.project.tracks.find(track => track.id === id)[field] } })));
  }
  queueRange('master-gain', gain => ({ type: 'master.set', values: { gain } }), () => controller.project.master.gain);
  const defaults = createProject();
  for (const id of ['master', 'keys', 'drums']) {
    for (const field of id === 'master' ? ['gain'] : ['gain', 'pan']) {
      const read = () => (id === 'master' ? controller.project.master : controller.project.tracks.find(track => track.id === id))[field];
      const draftId = `${id}-${field}-exact`;
      exactMixerControls.push(bindExactMixerControl({
        input: $(draftId), reset: $(`${id}-${field}-reset`), read,
        defaultValue: (id === 'master' ? defaults.master : defaults.tracks.find(track => track.id === id))[field],
        authority: editAuthority, sameAuthority: sameEditAuthority,
        submit: (value, origin) => { flushRanges(); return enqueue({ type: id === 'master' ? 'master.set' : 'track.set', ...(id === 'master' ? {} : {id}), values: {[field]: value} }, undefined, origin); },
        report: message => feedback(message, true),
        draftChanged: (dirty, origin) => { if (dirty) textDrafts.set(draftId, origin); else textDrafts.delete(draftId); syncUnloadGuard(); },
      }));
    }
  }
  $('layout-vertical').addEventListener('click', () => setMixerLayout('vertical'));
  $('layout-horizontal').addEventListener('click', () => setMixerLayout('horizontal'));
  setMixerLayout(mixerLayout);
}

function updateMeters(stats) {
  for (const id of ['master', 'keys', 'drums']) {
    const peak = id === 'master' ? stats.peak : stats.trackPeaks?.[id];
    const available = typeof peak === 'number' && Number.isFinite(peak);
    const level = available && peak > 0 ? Math.max(0, Math.min(100, (20 * Math.log10(peak) + 48) / 48 * 100)) : 0;
    $(`${id}-meter-fill`).style.height = `${level}%`;
    $(`${id}-meter-fill`).classList.toggle('clipping', available && peak >= 1);
    $(`${id}-meter`).setAttribute('aria-valuenow', String(Math.round(level)));
    $(`${id}-meter`).setAttribute('aria-valuetext', available ? decibels(peak) : 'Meter unavailable');
    $(`${id}-meter-state`).textContent = available ? `${decibels(peak)} peak` : 'Meter unavailable';
    const data = waveformData.get(id);
    const head = $(`${id}-wavehead`);
    head.style.display = stats.playing && data ? 'block' : 'none';
    if (data) head.style.left = `${Math.min(100, (((stats.beat || 0) % 8) * 60 / controller.project.transport.bpm / data.duration) * 100)}%`;
  }
}

function updateStats() {
  if (!controller.project) return;
  const stats = controller.getStats() || {};
  $('engine-state').textContent = stats.playing ? 'Playing' : stats.state || 'Idle';
  $('active-voices').textContent = stats.activeVoices == null ? 'Unavailable' : String(stats.activeVoices);
  $('sample-rate').textContent = stats.sampleRate ? `${(stats.sampleRate / 1000).toFixed(1)} kHz` : 'Not started';
  $('position').textContent = formatPosition(stats.beat || 0, controller.project.transport.beatsPerBar);
  $('play').setAttribute('aria-pressed', String(Boolean(stats.playing)));
  if (isPiano) {
    const step = stats.playing ? Math.floor(((stats.beat || 0) % 8) * 4) : -1;
    if (step !== activeStep) {
      for (const cell of $('piano-grid').querySelectorAll('.playhead')) cell.classList.remove('playhead');
      if (step >= 0) for (const cell of $('piano-grid').querySelectorAll(`[data-step="${step}"]`)) cell.classList.add('playhead');
      activeStep = step;
    }
  } else updateMeters(stats);
}

$('connect').addEventListener('click', () => run(async () => { flushRanges(); await commandChain; await controller.connect(sessionId); }));
$('detach').addEventListener('click', () => run(async () => { flushRanges(); await commandChain; await controller.detach(); }));
for (const [id, current, command] of [
  ['project-name', () => controller.project.name, value => ({ type: 'project.rename', name: value })],
  ['bpm', () => String(controller.project.transport.bpm), value => ({ type: 'transport.set', values: { bpm: Number(value) } })],
]) {
  let focusedAuthority = null;
  $(id).addEventListener('focus', () => { focusedAuthority = editAuthority(); });
  $(id).addEventListener('input', () => {
    const live = editAuthority();
    const authority = focusedAuthority ?? live;
    const draft = textDrafts.get(id);
    // Keep the original authority for the lifetime of a draft, including
    // further typing after the visible project has changed.
    if (draft && !sameEditAuthority(draft, live)) { syncUnloadGuard(); return; }
    if ($(id).value === current() && sameEditAuthority(authority, live)) textDrafts.delete(id);
    else if (!draft) textDrafts.set(id, authority);
    syncUnloadGuard();
  });
  $(id).addEventListener('change', event => {
    const authority = textDrafts.get(id) ?? focusedAuthority ?? editAuthority();
    const value = event.target.value;
    textDrafts.delete(id);
    if (!['standalone', 'connected'].includes(authority.mode) || !sameEditAuthority(authority, editAuthority())) {
      event.target.value = current();
      if (focusedAuthority) focusedAuthority = editAuthority();
      feedback('Project ownership changed or is unavailable. Retry the edit in the current workspace.', true);
      syncUnloadGuard();
      return;
    }
    enqueue(command(value), undefined, authority);
    syncUnloadGuard();
  });
  $(id).addEventListener('blur', () => {
    focusedAuthority = null;
    textDrafts.delete(id);
    syncUnloadGuard();
  });
}
for (const field of ['loop', 'metronome']) $(field).addEventListener('change', event => enqueue({ type: 'transport.set', values: { [field]: event.target.checked } }));
for (const action of ['play', 'pause', 'stop', 'panic']) $(action).addEventListener('click', () => run(() => controller[action]()));
$('waveform').addEventListener('change', event => enqueue({ type: 'instrument.set', values: { waveform: event.target.value } }));
for (const field of ['attack', 'release', 'cutoff']) queueRange(field, value => ({ type: 'instrument.set', values: { [field]: value } }), () => controller.project.instrument[field]);
$('audition').addEventListener('click', () => run(() => controller.preview(60)));
$('save-project').addEventListener('click', () => run(async () => { flushRanges(); await commandChain; await controller.save(); }, 'Project downloaded.'));
$('load-project').addEventListener('click', () => $('project-file').click());
$('project-file').addEventListener('change', event => {
  const file = event.target.files?.[0];
  if (file) run(async () => { flushRanges(); await commandChain; await controller.load(file); });
  event.target.value = '';
});
if (isPiano) $('export-midi').addEventListener('click', () => run(async () => {
  flushRanges();
  await commandChain;
  const project = controller.captureExportProject();
  const stem = project.name.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'daewaeb';
  downloadBlob(new Blob([encodePatternMidi(project)], { type: 'audio/midi' }), `${stem}.mid`);
}, 'MIDI pattern downloaded.'));

$('export-wav').addEventListener('click', async () => {
  exportingWav = true;
  syncStatus();
  feedback('Rendering one eight-beat pass with its release tail…');
  await run(async () => { flushRanges(); await commandChain; await controller.exportWav(); }, 'WAV rendered and downloaded.');
  exportingWav = false;
  syncStatus();
});

bindHistory();
if (isPiano) bindPiano(); else {
  bindMixer();
  const mediaLink = document.createElement('a');
  mediaLink.className = 'button';
  mediaLink.href = './?media=1';
  mediaLink.textContent = 'Imported audio mixer';
  mediaLink.title = 'Open the separate standalone imported-media workspace';
  document.querySelector('#mixer-workspace .tool-panel-head').append(mediaLink);
}
for (const field of document.querySelectorAll('input, select')) field.addEventListener('blur', () => setTimeout(syncProject, 0));
controller.addEventListener('change', () => { syncProject(); syncUnloadGuard(); });
controller.addEventListener('status', () => {
  syncStatus();
  syncUnloadGuard();
  if (controller.statusText) feedback(controller.statusText, controller.mode === 'disconnected' || /recovery unavailable|recovery checkpoint unavailable|save failed/i.test(controller.statusText));
});
const initialized = await run(async () => {
  await controller.init();
  syncProject();
  updateStats();
  feedback(controller.statusText || 'Ready in standalone mode. Press Play to enable audio.');
  return true;
});
if (!initialized) {
  // Unexpected initialization errors leave navigation and feedback accessible,
  // but cannot expose an uninitialized project to editing.
  for (const control of app.querySelectorAll('button, input, select')) control.disabled = true;
}
app.inert = false;
app.removeAttribute('aria-busy');
const statsTimer = initialized ? setInterval(updateStats, 100) : null;
// The rack asks before it closes this page as a close-up. With autosave off nothing is
// saved here; the unload guard stays armed and the rack asks the user instead.
window.addEventListener('dwb-flush', event => {
  if (!controller.project.settings.autosave) return;
  event.detail.waitUntil(run(async () => { flushRanges(); await commandChain; await controller.flushAutosave(); }));
});
window.addEventListener('pagehide', () => { unbindStickyTransport(); clearInterval(statsTimer); clearTimeout(waveformTimer); mediaView?.close(); controller.close(); });
// pagehide closed the controller for good; a page restored from the back/forward cache starts again.
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
