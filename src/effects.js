import { bindWorkspaceLink, workspaceTarget } from './workspace-navigation.js';
import { TYPES, MAX_DEVICES, validateLayout, encodeEffectsPreset, readEffectsPreset } from './core/effects-layout.js';
import { downloadBlob } from './core/project-controller.js';
import { renderEffectsWav } from './core/effects-render.js';
import { bindKnobDrag } from './knob-drag.js';

const STORAGE_KEY = 'daewaeb:effects-layout:v1';
const $ = id => document.getElementById(id);
const clone = value => structuredClone(value);


function makeDevice(kind) {
  return { id: crypto.randomUUID(), kind, bypassed: false, collapsed: false, expanded: false,
    params: Object.fromEntries(Object.entries(TYPES[kind].parameters || {}).map(([key, definition]) => [key, definition.initial])) };
}

function freshLayout() {
  const devices = ['eq', 'compressor', 'delay', 'webclap', 'wam'].map(makeDevice);
  return { version: 1, view: 'front', devices, chain: devices.map(device => device.id) };
}


let state = freshLayout();
let loadMessage = 'Layout ready. Load a WAV and render the built-in effect chain.';
let storageFailed = false;
const history = [];
let layoutGeneration = 0;
// Rack link (close-up / session pages only, see "rack link" at the end of this file). While `active`, the layout shown
// is the rack's own effect devices: edits become rack commands, nothing is read from or written to local storage.
const rack = { active: false, client: null, layoutFromRack: null, pending: new Map(), timers: new Map(), asked: new Map(), host: null, dragging: null };
const RACK_DEBOUNCE_MS = 160;
const RACK_HOLD_MS = 4000;
try {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved) { state = validateLayout(JSON.parse(saved)); loadMessage = 'Your standalone rack layout has been restored. Plugin hosts remain planned.'; }
} catch {
  storageFailed = true;
  loadMessage = 'The saved layout could not be opened. A fresh layout is shown; local saving may be unavailable.';
}

function notify(message, error = false) {
  $('layout-status').textContent = message;
  $('layout-status').classList.toggle('error', error);
}

function save() {
  if (rack.active) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    storageFailed = false;
    $('save-indicator').textContent = 'Layout saved on this device';
  } catch {
    storageFailed = true;
    $('save-indicator').textContent = 'Layout not saved';
    notify('Local layout could not be saved. Your changes remain in this open page.', true);
  }
}

function commit(change, message, focusId, focusAction) {
  if (rack.active) { notify('The rack owns placement and routing. Change them in the rack; this close-up edits settings and bypass.'); return; }
  layoutGeneration++;
  history.push(clone(state));
  if (history.length > 30) history.shift();
  change();
  invalidateAudio();
  render(focusId, focusAction);
  notify(message);
  save();
}

function deviceName(id) {
  const device = state.devices.find(item => item.id === id);
  if (!device) return 'Output';
  const sameKind = state.devices.filter(item => item.kind === device.kind);
  return TYPES[device.kind].name + (sameKind.length > 1 ? ` ${sameKind.indexOf(device) + 1}` : '');
}

function valueLabel(value, definition) {
  return definition.percent ? `${Math.round(value * 100)}%` : `${Number(value.toFixed(2))}${definition.unit}`;
}

function gridMarkup() {
  return '<path class="plot-grid" d="M0 15H300 M0 30H300 M0 45H300 M50 0V60 M100 0V60 M150 0V60 M200 0V60 M250 0V60"/>';
}

function plotMarkup(device) {
  const p = device.params;
  if (device.kind === 'eq') {
    const path = [];
    for (let x = 0; x <= 300; x += 6) {
      const low = p.low / (1 + Math.exp((x - 72) / 18));
      const mid = p.mid * Math.exp(-Math.pow((x - 150) / 48, 2));
      const high = p.high / (1 + Math.exp((228 - x) / 18));
      path.push(`${x ? 'L' : 'M'}${x} ${Math.max(2, Math.min(58, 30 - (low + mid + high) * 1.8)).toFixed(2)}`);
    }
    return gridMarkup() + `<path class="plot-path" d="${path.join(' ')}"/>`;
  }
  if (device.kind === 'compressor') {
    const path = [];
    for (let x = 0; x <= 300; x += 6) {
      const input = x / 300 * 60 - 60;
      const output = input > p.threshold ? p.threshold + (input - p.threshold) / p.ratio : input;
      path.push(`${x ? 'L' : 'M'}${x} ${(60 - (output + 60)).toFixed(2)}`);
    }
    return gridMarkup() + '<path class="plot-secondary" d="M0 60L300 0"/>' + `<path class="plot-path" d="${path.join(' ')}"/>`;
  }
  const gap = 20 + p.time / 1200 * 35;
  const path = [];
  for (let i = 0; i < 7; i++) {
    const x = Math.min(295, 8 + gap * i);
    const amplitude = i === 0 ? 48 : 48 * Math.pow(p.feedback, i) * p.mix;
    path.push(`M${x.toFixed(1)} 55V${(55 - amplitude).toFixed(1)}`);
  }
  return gridMarkup() + `<path class="plot-path" d="${path.join(' ')}"/>`;
}

// Knob visuals are pure CSS driven by custom properties: pointer angle (-135..135 deg) and the lit LED arc.
// Bipolar controls (EQ gain) light the arc outward from the centre detent, others from the minimum.
function knobVars(value, definition) {
  const pos = Math.max(0, Math.min(1, (value - definition.min) / (definition.max - definition.min)));
  const bipolar = definition.min < 0 && definition.max > 0;
  const from = bipolar ? Math.min(pos, 0.5) : 0;
  const to = bipolar ? Math.max(pos, 0.5) : pos;
  return { angle: -135 + pos * 270, pos, lo: from * 270, hi: to * 270 };
}

function setKnobVars(knob, value, definition) {
  const v = knobVars(value, definition);
  knob.style.setProperty('--knob-angle', `${v.angle}deg`);
  knob.style.setProperty('--knob-pos', String(v.pos));
  knob.style.setProperty('--knob-lo', `${v.lo}deg`);
  knob.style.setProperty('--knob-hi', `${v.hi}deg`);
}

function parameterMarkup(device) {
  return Object.entries(TYPES[device.kind].parameters).map(([key, definition]) => {
    const id = `parameter-${device.id}-${key}`;
    const value = device.params[key];
    const v = knobVars(value, definition);
    return `<label class="parameter" for="${id}"><span class="parameter-label">${definition.label}</span><span class="knob-wrap"><span class="knob" aria-hidden="true" style="--knob-angle:${v.angle}deg;--knob-pos:${v.pos};--knob-lo:${v.lo}deg;--knob-hi:${v.hi}deg"><i class="knob-ring"></i><i class="knob-skirt"></i><i class="knob-cap"></i><i class="knob-ptr"></i></span><input id="${id}" data-parameter="${key}" type="range" min="${definition.min}" max="${definition.max}" step="${definition.step}" value="${value}" aria-label="${deviceName(device.id)} ${definition.label}"></span><output class="parameter-value" for="${id}">${valueLabel(value, definition)}</output></label>`;
  }).join('');
}

// Compressor gain-reduction ladder: a static readout of the reduction the current threshold and ratio apply to a
// 0 dBFS input (same law as the transfer sketch). It is not a live meter and is labelled as such on the panel.
const LADDER_SEGMENTS = 12;
const LADDER_DB_PER_SEGMENT = 2;
function ladderMarkup(device) {
  if (device.kind !== 'compressor') return '';
  const { threshold, ratio } = device.params;
  const lit = Math.min(LADDER_SEGMENTS, Math.ceil((-threshold * (1 - 1 / ratio)) / LADDER_DB_PER_SEGMENT));
  const segments = Array.from({ length: LADDER_SEGMENTS }, (_, index) => `<i${index >= LADDER_SEGMENTS - lit ? ' class="on"' : ''}></i>`).join('');
  return `<div class="fx-ladder" aria-hidden="true"><span class="fx-ladder-caption">GR</span><span class="fx-ladder-bar">${segments}</span><span class="fx-ladder-caption">AT 0 dB</span></div>`;
}

function updateLadder(row, device) {
  const bar = row.querySelector('.fx-ladder-bar');
  if (!bar) return;
  const { threshold, ratio } = device.params;
  const lit = Math.min(LADDER_SEGMENTS, Math.ceil((-threshold * (1 - 1 / ratio)) / LADDER_DB_PER_SEGMENT));
  [...bar.children].forEach((segment, index) => segment.classList.toggle('on', index >= LADDER_SEGMENTS - lit));
}

function bodyMarkup(device) {
  const definition = TYPES[device.kind];
  if (definition.host) {
    return `<div class="crt-frame"><div class="crt-screen"><span class="screen-heading">PLUGIN DISPLAY / ${definition.format}</span><span class="host-format">${definition.format}</span><strong>No plugin loaded</strong><p>Host integration planned</p><span class="screen-footer">LIVE PLUGIN INTERFACE WILL APPEAR HERE</span><span class="bypass-overlay">DISPLAY OFF</span></div></div><div class="host-controls"><span class="host-label">HOST FORMAT</span><span class="host-badge">${definition.format}</span><button disabled title="Plugin host integration is planned">Load plugin</button><button data-action="expand" aria-pressed="${device.expanded}">${device.expanded ? 'Restore display' : 'Expand display'}</button><p>Original plugin controls remain inside the screen.</p></div>`;
  }
  return `<div class="display-housing"><div class="display-screen"><span class="screen-heading">${definition.screen}</span><div class="screen-plot-row"><svg class="screen-plot" viewBox="0 0 300 60" role="img" aria-label="${definition.name} illustrative control sketch; not a measured response">${plotMarkup(device)}</svg>${ladderMarkup(device)}</div><div class="screen-footer"><span>CONTROL PREVIEW</span><span>OFFLINE RENDER</span></div><span class="bypass-overlay">BYPASSED</span></div></div><div class="device-parameters parameter-count-${Object.keys(definition.parameters).length}">${parameterMarkup(device)}</div>`;
}

function bypassLabel(device) { return device.bypassed ? 'Bypassed' : TYPES[device.kind].host ? 'Display on' : 'On'; }

function deviceMarkup(device, index) {
  const definition = TYPES[device.kind];
  const routeIndex = state.chain.indexOf(device.id);
  const destination = routeIndex === state.chain.length - 1 ? 'Output' : deviceName(state.chain[routeIndex + 1]);
  return `<article class="rack-device ${definition.host ? 'plugin-device' : ''} ${device.bypassed ? 'is-bypassed' : ''} ${device.collapsed ? 'is-collapsed' : ''} ${device.expanded ? 'is-expanded' : ''}" data-id="${device.id}" data-kind="${device.kind}" aria-label="${deviceName(device.id)} rack device"><header class="device-header"><span class="rack-grip" draggable="true" title="Drag to move in rack; routing stays attached" aria-hidden="true">⠿</span><div class="device-title"><h2>${deviceName(device.id)}</h2><p>${definition.subtitle}</p></div><div class="device-actions"><button data-action="bypass" aria-label="${deviceName(device.id)} bypass" aria-pressed="${device.bypassed}"><span class="device-power" aria-hidden="true"></span>${bypassLabel(device)}</button><button data-action="up" aria-label="Move ${deviceName(device.id)} up" ${index === 0 ? 'disabled' : ''}>↑</button><button data-action="down" aria-label="Move ${deviceName(device.id)} down" ${index === state.devices.length - 1 ? 'disabled' : ''}>↓</button><button data-action="collapse" aria-label="${device.collapsed ? 'Expand' : 'Collapse'} ${deviceName(device.id)}" aria-expanded="${!device.collapsed}">${device.collapsed ? '+' : '−'}</button><button data-action="remove" aria-label="Remove ${deviceName(device.id)}">Remove</button></div></header><div class="device-body">${bodyMarkup(device)}</div><div class="device-footnote"><span class="route-chip">OUT → ${destination}</span><span>${definition.host ? 'HOST PLANNED' : 'BUILT-IN DSP'}</span><button data-action="route">Route</button></div></article>`;
}

function renderConnections() {
  $('connection-list').innerHTML = state.chain.map((id, index) => {
    const device = state.devices.find(item => item.id === id);
    const before = index ? state.chain[index - 1] : 'source';
    const options = '<option value="source">Input / Source</option>' + state.chain.filter(candidate => candidate !== id).map(candidate => `<option value="${candidate}" ${candidate === before ? 'selected' : ''}>${deviceName(candidate)}</option>`).join('');
    return `<li class="connection-row ${device.bypassed ? 'bypassed' : ''}" data-route-id="${id}"><span class="jack" aria-hidden="true"></span><div><span class="route-order">${String(index + 1).padStart(2, '0')} / </span><span class="route-name">${deviceName(id)}</span><p class="route-format">${device.bypassed ? 'Bypassed · pass through' : TYPES[device.kind].host ? 'Plugin host planned' : 'Built-in processor'}</p></div><label>Place after<select data-route-after aria-label="Place ${deviceName(id)} after">${options}</select></label></li>`;
  }).join('');
}

function render(focusId, focusAction) {
  $('device-rack').innerHTML = state.devices.length ? state.devices.map(deviceMarkup).join('') : '<div class="empty-rack"><h2>Your rack is empty</h2><p>Choose a device above to begin a layout.</p></div>';
  $('device-rack').hidden = state.view !== 'front';
  $('connection-panel').hidden = state.view !== 'connections';
  $('front-view').setAttribute('aria-pressed', state.view === 'front');
  $('connections-view').setAttribute('aria-pressed', state.view === 'connections');
  $('undo').disabled = !history.length || rack.active;
  $('add-device').disabled = state.devices.length >= MAX_DEVICES || rack.active;
  renderConnections();
  decorateRack();
  // Edits that the rack has not shown yet are not in `state`.
  for (const { id, key } of rack.pending.values()) {
    const device = state.devices.find(item => item.id === id);
    const edits = [...rack.pending.values()].filter(entry => entry.id === id).map(entry => [entry.key, entry.value]);
    if (device) paintParam({ ...device, params: { ...device.params, ...Object.fromEntries(edits) } }, key);
  }
  if (focusId) {
    const row = [...$('device-rack').children].find(element => element.dataset.id === focusId);
    const button = row?.querySelector(`[data-action="${focusAction || 'bypass'}"]:not(:disabled)`);
    button?.focus({ preventScroll: true });
  }
}

function setView(view) {
  layoutGeneration++;
  state.view = view;
  render();
  save();
}

function moveDevice(id, newIndex) {
  const oldIndex = state.devices.findIndex(device => device.id === id);
  if (oldIndex < 0 || newIndex < 0 || newIndex >= state.devices.length || oldIndex === newIndex) return;
  const name = deviceName(id);
  commit(() => {
    const [device] = state.devices.splice(oldIndex, 1);
    state.devices.splice(newIndex, 0, device);
  }, `${name} moved. Its signal connections are unchanged.`, id, newIndex > oldIndex ? 'up' : 'down');
}

$('rack-save').onclick = () => {
  try {
    downloadBlob(new Blob([encodeEffectsPreset(state)], { type: 'application/json' }), 'rack.daewaeb-fx');
    notify('Rack preset downloaded.');
  } catch (error) { notify(error.message, true); }
};
$('rack-open').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  const token = ++layoutGeneration;
  try {
    const layout = await readEffectsPreset(file);
    if (token !== layoutGeneration) return;
    commit(() => { state = layout; }, 'Rack preset opened. Undo restores the previous rack.');
  } catch (error) {
    if (token === layoutGeneration) notify('Preset rejected: ' + error.message, true);
  }
});

$('front-view').onclick = () => setView('front');
$('connections-view').onclick = () => setView('connections');
$('add-device').onclick = () => {
  const kind = $('device-type').value;
  if (!Object.hasOwn(TYPES, kind) || state.devices.length >= MAX_DEVICES) return;
  const device = makeDevice(kind);
  commit(() => { state.devices.push(device); state.chain.push(device.id); state.view = 'front'; }, `${TYPES[kind].name} added at the end of the render chain.`, device.id, 'bypass');
};
$('undo').onclick = () => {
  if (!history.length) return;
  layoutGeneration++;
  state = history.pop(); invalidateAudio(); render(); notify('Previous layout and control state restored.'); save();
};

$('device-rack').addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  const row = button?.closest('[data-id]');
  if (!row) return;
  const device = state.devices.find(item => item.id === row.dataset.id);
  if (!device) return;
  const action = button.dataset.action;
  const index = state.devices.indexOf(device);
  const name = deviceName(device.id);
  if (action === 'up' || action === 'down') moveDevice(device.id, index + (action === 'up' ? -1 : 1));
  else if (action === 'remove') {
    const focusId = state.devices[index + 1]?.id || state.devices[index - 1]?.id;
    commit(() => {
      state.devices = state.devices.filter(item => item.id !== device.id);
      state.chain = state.chain.filter(id => id !== device.id);
    }, `${name} removed. The simple render chain closes around it; Undo restores it.`, focusId, 'bypass');
    if (!focusId) $('add-device').focus();
  }
  else if (action === 'bypass') {
    if (rack.active) rackBypass(device, name);
    else commit(() => { device.bypassed = !device.bypassed; }, `${name} ${device.bypassed ? 'enabled' : 'bypassed'} in the render chain.`, device.id, 'bypass');
  }
  else if (action === 'collapse') {
    if (rack.active) rackLocalView(device, 'collapsed', 'collapse', `${name} panel ${device.collapsed ? 'expanded' : 'collapsed'} here.`);
    else commit(() => { device.collapsed = !device.collapsed; }, `${name} panel ${device.collapsed ? 'expanded' : 'collapsed'}.`, device.id, 'collapse');
  }
  else if (action === 'expand') {
    if (rack.active) rackLocalView(device, 'expanded', 'expand', `${name} display size changed here.`);
    else commit(() => { device.expanded = !device.expanded; }, `${name} display size changed.`, device.id, 'expand');
  }
  else if (action === 'route') {
    setView('connections');
    const routeRow = [...$('connection-list').children].find(element => element.dataset.routeId === device.id);
    routeRow?.querySelector('select')?.focus();
  }
});

// A press on the current thumb may not emit input until the pointer moves.
// Protect that gesture from a pending preset before its first value change.
$('device-rack').addEventListener('pointerdown', event => {
  if (event.target.closest('input[data-parameter]')) layoutGeneration++;
});

// Which knob is under the pointer, so a rack update never moves it mid-gesture (rack link only reads this).
$('device-rack').addEventListener('pointerdown', event => { rack.dragging = event.target.closest('input[data-parameter]'); });
for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => { rack.dragging = null; });

// Hardware gesture on the overlay slider: vertical drag, Shift = fine, double-click = factory value.
bindKnobDrag($('device-rack'), 'input[data-parameter]', {
  resetValue(input) {
    const device = state.devices.find(item => item.id === input.closest('[data-id]')?.dataset.id);
    return TYPES[device?.kind]?.parameters?.[input.dataset.parameter]?.initial;
  }
});

$('device-rack').addEventListener('input', event => {
  const input = event.target.closest('input[data-parameter]');
  if (!input) return;
  const row = input.closest('[data-id]');
  const device = state.devices.find(item => item.id === row.dataset.id);
  const definition = TYPES[device.kind].parameters[input.dataset.parameter];
  const next = Number(input.value);
  // A live knob gesture supersedes an older asynchronous preset read, even
  // before the browser emits change at pointer release.
  layoutGeneration++;
  input.closest('.parameter').querySelector('output').textContent = valueLabel(next, definition);
  setKnobVars(input.closest('.parameter').querySelector('.knob'), next, definition);
  invalidateAudio();
  const preview = { ...device, params: { ...device.params, [input.dataset.parameter]: next } };
  row.querySelector('.screen-plot').innerHTML = plotMarkup(preview);
  updateLadder(row, preview);
});

$('device-rack').addEventListener('change', event => {
  const input = event.target.closest('input[data-parameter]');
  if (!input) return;
  const device = state.devices.find(item => item.id === input.closest('[data-id]').dataset.id);
  const key = input.dataset.parameter;
  const next = Number(input.value);
  const definition = TYPES[device.kind].parameters[key];
  if (rack.active) {
    if (Number.isFinite(next) && next >= definition.min && next <= definition.max) rackSchedule(device, key, next);
    return;
  }
  if (!Number.isFinite(next) || next < definition.min || next > definition.max || next === device.params[key]) return;
  const inputId = input.id;
  commit(() => { device.params[key] = next; }, `${deviceName(device.id)} ${definition.label}: ${valueLabel(next, definition)}. Render again to hear changes.`);
  $(inputId)?.focus({ preventScroll: true });
});

$('connection-list').addEventListener('change', event => {
  const select = event.target.closest('select[data-route-after]');
  if (!select) return;
  const id = select.closest('[data-route-id]').dataset.routeId;
  const after = select.value;
  if (!state.chain.includes(id) || (after !== 'source' && !state.chain.includes(after)) || after === id) return;
  commit(() => {
    state.chain = state.chain.filter(candidate => candidate !== id);
    const index = after === 'source' ? 0 : state.chain.indexOf(after) + 1;
    state.chain.splice(index, 0, id);
  }, `${deviceName(id)} rerouted after ${after === 'source' ? 'Input' : deviceName(after)} in the render chain.`);
  [...$('connection-list').children].find(row => row.dataset.routeId === id)?.querySelector('select')?.focus();
});

let draggingId = null;
$('device-rack').addEventListener('dragstart', event => {
  const grip = event.target.closest('.rack-grip');
  if (!grip || rack.active) { event.preventDefault(); return; }
  const row = grip.closest('[data-id]'); draggingId = row.dataset.id;
  event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', draggingId);
  row.classList.add('is-dragging');
});
$('device-rack').addEventListener('dragover', event => {
  const row = event.target.closest('[data-id]');
  if (!draggingId || !row || row.dataset.id === draggingId) return;
  event.preventDefault(); event.dataTransfer.dropEffect = 'move';
  for (const sibling of $('device-rack').children) sibling.classList.toggle('is-drop-target', sibling === row);
});
$('device-rack').addEventListener('drop', event => {
  const row = event.target.closest('[data-id]');
  if (!draggingId || !row) return;
  event.preventDefault();
  const destination = state.devices.findIndex(device => device.id === row.dataset.id);
  moveDevice(draggingId, destination); draggingId = null;
});
$('device-rack').addEventListener('dragend', () => {
  draggingId = null;
  for (const row of $('device-rack').children) row.classList.remove('is-dragging', 'is-drop-target');
});

// Render one immutable rack snapshot at a time. Never autoplay a source or result.
const fxFile = $('fx-file'), fxRender = $('fx-render'), fxCancel = $('fx-cancel'), fxAudio = $('fx-audio');
const fxOriginal = $('fx-original'), fxProcessed = $('fx-processed'), fxDownload = $('fx-download');
let fxGeneration = 0, fxBusy = false, originalUrl = null, processedUrl = null;
let fxAbort = null; // AbortController of the running render
let fxCancelled = -1; // generation the user cancelled into; any later change replaces the message
function refreshAudio() {
  fxRender.disabled = fxBusy || !fxFile.files?.length;
  fxCancel.disabled = !fxBusy || fxAbort.signal.aborted;
  fxOriginal.disabled = !originalUrl;
  fxProcessed.disabled = !processedUrl;
}
// Fence and abort the running render. It stays busy until its last native stage has drained.
function invalidateAudio() {
  fxGeneration++;
  fxAbort?.abort();
  fxAudio.pause();
  fxAudio.removeAttribute('src');
  fxAudio.load();
  for (const url of [originalUrl, processedUrl]) if (url) URL.revokeObjectURL(url);
  originalUrl = processedUrl = null;
  fxDownload.removeAttribute('href');
  fxDownload.hidden = true;
  $('fx-status').textContent = fxFile.files?.length ? 'Render the selected WAV with the current rack.' : 'Select a PCM16 WAV.';
  refreshAudio();
}
fxFile.addEventListener('change', invalidateAudio);
fxRender.addEventListener('click', async () => {
  const file = fxFile.files?.[0];
  if (!file || fxBusy) return;
  invalidateAudio();
  const token = fxGeneration, layout = clone(state);
  fxBusy = true;
  fxAbort = new AbortController();
  refreshAudio();
  $('fx-status').textContent = 'Rendering locally…';
  try {
    const result = await renderEffectsWav(file, layout, { signal: fxAbort.signal });
    if (token !== fxGeneration) return;
    originalUrl = URL.createObjectURL(result.original);
    processedUrl = URL.createObjectURL(result.processed);
    fxAudio.src = processedUrl;
    fxDownload.href = processedUrl;
    fxDownload.hidden = false;
    $('fx-status').textContent = result.count
      ? 'Rendered ' + result.count + ' built-in effect(s). Use Play to audition.'
      : 'No active built-in effects. Original WAV preserved exactly.';
  } catch (error) {
    if (token === fxGeneration) $('fx-status').textContent = 'Render failed: ' + error.message;
  } finally {
    fxBusy = false;
    fxAbort = null;
    refreshAudio();
    if (fxCancelled === fxGeneration) $('fx-status').textContent = 'Render cancelled.';
  }
});
fxCancel.addEventListener('click', () => {
  if (!fxBusy || fxAbort.signal.aborted) return;
  invalidateAudio();
  fxCancelled = fxGeneration;
  $('fx-status').textContent = 'Cancelling the render…';
});
fxOriginal.addEventListener('click', () => { if (originalUrl) { fxAudio.pause(); fxAudio.src = originalUrl; $('fx-status').textContent = 'Original audio selected.'; } });
fxProcessed.addEventListener('click', () => { if (processedUrl) { fxAudio.pause(); fxAudio.src = processedUrl; $('fx-status').textContent = 'Processed audio selected.'; } });
window.addEventListener('pagehide', () => { layoutGeneration++; invalidateAudio(); });
refreshAudio();

const querySession = new URLSearchParams(location.search).get('session') || 'main';
const session = /^[a-zA-Z0-9_-]{1,64}$/.test(querySession) ? querySession : 'main';
window.name = workspaceTarget('effects', session);
for (const id of ['bridge-link', 'bridge-nav']) bindWorkspaceLink($(id), 'bridge', session, message => notify(message, true));
bindWorkspaceLink($('mixer-link'), 'mixer', session, message => notify(message, true));
bindWorkspaceLink($('effects-link'), 'effects', session, message => notify(message, true));
render();
notify(loadMessage, storageFailed);
$('save-indicator').textContent = storageFailed ? 'Local layout unavailable' : 'Standalone local layout';

// ---------------------------------------------------------------- rack link
// A page opened with an explicit ?session= (the rack's close-up is ?embed=1&session=...) says hello on the session's
// rack channel (src/rack/sync-client.js). While the owner page answers, the devices shown are the rack's own Contour,
// Press and Drift units in the rack's signal order: knob and bypass edits are rack commands that the owner runs through
// its dispatcher (one rack history: undo them in the rack), and the rack's changes (knobs, undo, other pages) show here.
// Placement, order, routing, presets and the local layout belong to the rack or to standalone mode and are left alone.
// Nothing answering means nothing below runs and this is the standalone page, unchanged. The sync client is imported
// lazily so a standalone page loads no rack code.
function rackDeviceRow(id) { return [...$('device-rack').children].find(element => element.dataset.id === id); }

function rackKeyHeld(device, key) {
  return rack.pending.has(`${device.id}:${key}`) || rack.dragging === rackDeviceRow(device.id)?.querySelector(`input[data-parameter="${key}"]`);
}

// Draw one parameter of one device from `state` without touching the rest of the row (focus and drags survive).
function paintParam(device, key) {
  const row = rackDeviceRow(device.id);
  const input = row?.querySelector(`input[data-parameter="${key}"]`);
  const definition = TYPES[device.kind]?.parameters?.[key];
  if (!input || !definition) return;
  const value = device.params[key];
  const wrap = input.closest('.parameter');
  input.value = String(value);
  wrap.querySelector('output').textContent = valueLabel(value, definition);
  setKnobVars(wrap.querySelector('.knob'), value, definition);
  row.querySelector('.screen-plot').innerHTML = plotMarkup(device);
  updateLadder(row, device);
}

// The same for the bypass, so that a press or a drag under way keeps its control.
function paintBypass(device) {
  const row = rackDeviceRow(device.id);
  const button = row?.querySelector('[data-action="bypass"]');
  if (!button) return;
  row.classList.toggle('is-bypassed', device.bypassed);
  button.setAttribute('aria-pressed', String(device.bypassed));
  button.lastChild.data = bypassLabel(device);
}

function decorateRack() {
  if (!rack.active) return;
  const live = rack.client?.status === 'connected';
  for (const button of $('device-rack').querySelectorAll('[data-action="up"],[data-action="down"],[data-action="remove"]')) button.disabled = true;
  for (const grip of $('device-rack').querySelectorAll('.rack-grip')) grip.draggable = false;
  for (const control of $('device-rack').querySelectorAll('input[data-parameter],[data-action="bypass"]')) control.disabled = !live;
  for (const select of $('connection-list').querySelectorAll('select')) select.disabled = true;
  for (const label of $('device-rack').querySelectorAll('.device-footnote > span:nth-child(2)')) label.textContent = 'RACK DEVICE';
}

function updateRackLink() {
  if (!rack.active) return;
  const live = rack.client?.status === 'connected';
  document.body.dataset.rackLink = live ? 'connected' : 'lost';
  $('mode-text').textContent = live ? 'Linked to the rack · live settings' : 'Rack not answering';
  $('link-state').textContent = live ? 'ATTACHED' : 'NOT ANSWERING';
  $('link-detail').textContent = live ? `Rack session ${session} · revision ${rack.client.revision}` : 'Showing the last known settings';
  $('link-note').textContent = live
    ? 'Knobs and bypass here change the rack\'s own Contour, Press and Drift units and can be undone in the rack. Placement and routing are edited in the rack.'
    : 'Editing is paused until the rack answers again.';
  $('save-indicator').textContent = 'Linked to the rack · nothing is saved on this page';
  $('rack-open').disabled = true;
  decorateRack();
}

const rackStructure = layout => JSON.stringify([layout.chain, layout.devices.map(device => [device.id, device.kind])]);
const rackSignature = layout => JSON.stringify([layout.chain, layout.devices.map(device => [device.id, device.kind, device.bypassed, device.params])]);

function applyRackState() {
  if (!rack.client?.state) return;
  const layout = rack.layoutFromRack(rack.client.state);
  const first = !rack.active;
  const previous = state;
  const structureChanged = first || rackStructure(layout) !== rackStructure(previous);
  const changed = first || rackSignature(layout) !== rackSignature(previous);
  for (const device of layout.devices) {
    const old = first ? null : previous.devices.find(item => item.id === device.id);
    if (old) { device.collapsed = old.collapsed; device.expanded = old.expanded; }
  }
  layout.view = first ? 'front' : previous.view;
  // A value the user sent is held until the rack shows it (or four seconds pass): the echo of an older step must not jerk the knob back.
  const now = performance.now();
  for (const [key, entry] of rack.pending) {
    const device = layout.devices.find(item => item.id === entry.id);
    if (!device || device.params[entry.key] === entry.value || (entry.sent && now > entry.until)) rack.pending.delete(key);
  }
  if (rack.host !== rack.client.hostId) rack.asked.clear(); // another page owns the rack now and counts from one
  rack.host = rack.client.hostId;
  forgetShownBypass();
  layoutGeneration++;
  if (first) history.length = 0;
  rack.active = true;
  state = layout;
  if (changed) invalidateAudio();
  if (structureChanged) {
    const active = document.activeElement;
    const row = active?.closest?.('#device-rack [data-id]');
    const action = active?.dataset?.action;
    render(row && action ? row.dataset.id : undefined, action);
    if (active?.id && !(row && action)) document.getElementById(active.id)?.focus({ preventScroll: true });
  } else {
    for (const device of state.devices) {
      if (previous.devices.find(item => item.id === device.id).bypassed !== device.bypassed) { paintBypass(device); renderConnections(); }
      for (const key of Object.keys(TYPES[device.kind].parameters)) {
        const input = rackDeviceRow(device.id)?.querySelector(`input[data-parameter="${key}"]`);
        if (input && Number(input.value) !== device.params[key] && !rackKeyHeld(device, key)) paintParam(device, key);
      }
    }
  }
  updateRackLink();
  if (first) notify(`Linked to the rack (session ${session}): showing its ${state.devices.length} effect device(s). Settings and bypass you change here are rack edits; undo them in the rack.`);
}

function onRackStatus() {
  if (!rack.active) return;
  updateRackLink();
  if (rack.client.status === 'lost') notify('The rack stopped answering. Showing its last known settings; editing is paused until it answers again.', true);
  else if (rack.client.status === 'connected') notify('The rack is answering again.');
}

function rackSchedule(device, key, value) {
  const id = `${device.id}:${key}`;
  rack.pending.set(id, { id: device.id, key, value, sent: false, until: 0 });
  clearTimeout(rack.timers.get(id));
  rack.timers.set(id, setTimeout(() => rackFlush(id), RACK_DEBOUNCE_MS));
}

// One command per gesture: a drag changes once on release; key repeat and fast steps merge into the last value, so the
// rack records one undo step instead of one per step (the owner does not coalesce remote commands).
async function rackFlush(id) {
  clearTimeout(rack.timers.get(id));
  rack.timers.delete(id);
  const entry = rack.pending.get(id);
  if (!entry) return;
  const device = state.devices.find(item => item.id === entry.id);
  if (!device || device.params[entry.key] === entry.value) { rack.pending.delete(id); return; }
  entry.sent = true;
  entry.until = performance.now() + RACK_HOLD_MS;
  const definition = TYPES[device.kind].parameters[entry.key];
  const result = await rack.client.setParam(entry.id, entry.key, entry.value);
  if (rack.pending.get(id) !== entry) return;
  if (result.ok) { notify(`${deviceName(device.id)} ${definition.label}: ${valueLabel(entry.value, definition)}. Applied to the rack; undo it there.`); return; }
  rack.pending.delete(id);
  notify(`${deviceName(device.id)} ${definition.label} was not changed: ${result.error}`, true);
  const current = state.devices.find(item => item.id === entry.id);
  if (current) paintParam(current, entry.key);
}

function forgetShownBypass() {
  for (const [id, asked] of rack.asked) if (rack.client.revision >= asked.revision) rack.asked.delete(id);
}

async function rackBypass(device, name) {
  // The rack shows a press up to a tenth of a second later. Until then the next one starts from the last one asked for.
  const last = rack.asked.get(device.id);
  const next = !(last && performance.now() < last.until ? last.value : device.bypassed);
  const asked = { value: next, revision: Infinity, until: performance.now() + RACK_HOLD_MS };
  rack.asked.set(device.id, asked);
  const result = await rack.client.bypass(device.id, next);
  if (result.ok) asked.revision = result.revision ?? 0;
  else if (rack.asked.get(device.id) === asked) { if (last) rack.asked.set(device.id, last); else rack.asked.delete(device.id); }
  forgetShownBypass();
  notify(result.ok ? `${name} ${next ? 'bypassed' : 'enabled'} in the rack. Undo it there.` : `${name} was not changed: ${result.error}`, !result.ok);
}

function rackLocalView(device, field, action, message) {
  device[field] = !device[field];
  render(device.id, action);
  notify(message);
}

function flushRackPending() {
  for (const id of [...rack.timers.keys()]) rackFlush(id);
}

async function linkRack() {
  let module;
  try { module = await import('./rack/sync-client.js'); } catch { return; }
  const client = new module.RackSyncClient({ session, kind: 'effects' });
  rack.client = client;
  rack.layoutFromRack = module.layoutFromRack;
  client.addEventListener('state', applyRackState);
  client.addEventListener('status', onRackStatus);
  if (!client.start()) return;
  window.addEventListener('pagehide', () => { flushRackPending(); client.stop(); });
}

if (new URLSearchParams(location.search).has('session') && session === querySession && typeof BroadcastChannel === 'function') linkRack();
