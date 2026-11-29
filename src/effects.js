import { bindWorkspaceLink, workspaceTarget } from './workspace-navigation.js';

const STORAGE_KEY = 'daewaeb:effects-layout:v1';
const MAX_DEVICES = 12;
const $ = id => document.getElementById(id);
const clone = value => structuredClone(value);

const TYPES = {
  eq: { name: 'Contour', subtitle: 'Three-band equalizer', screen: 'EQ / CURVE SKETCH', parameters: {
    low: { label: 'Low', min: -12, max: 12, step: 0.5, initial: 2, unit: ' dB' },
    mid: { label: 'Mid', min: -12, max: 12, step: 0.5, initial: -3, unit: ' dB' },
    high: { label: 'High', min: -12, max: 12, step: 0.5, initial: 1.5, unit: ' dB' }
  } },
  compressor: { name: 'Press', subtitle: 'Dynamics controller', screen: 'DYNAMICS / TRANSFER SKETCH', parameters: {
    threshold: { label: 'Threshold', min: -48, max: 0, step: 1, initial: -18, unit: ' dB' },
    ratio: { label: 'Ratio', min: 1, max: 12, step: 0.5, initial: 4, unit: ':1' },
    attack: { label: 'Attack', min: 1, max: 100, step: 1, initial: 10, unit: ' ms' },
    release: { label: 'Release', min: 20, max: 1000, step: 10, initial: 120, unit: ' ms' }
  } },
  delay: { name: 'Drift', subtitle: 'Stereo echo processor', screen: 'ECHO / TAP SKETCH', parameters: {
    time: { label: 'Time', min: 50, max: 1200, step: 10, initial: 420, unit: ' ms' },
    feedback: { label: 'Feedback', min: 0, max: 0.9, step: 0.01, initial: 0.35, unit: '', percent: true },
    width: { label: 'Width', min: 0, max: 1, step: 0.01, initial: 1, unit: '', percent: true },
    mix: { label: 'Mix', min: 0, max: 1, step: 0.01, initial: 0.5, unit: '', percent: true }
  } },
  webclap: { name: 'WebCLAP', subtitle: 'Rack-mounted plugin display', format: 'WebCLAP', host: true },
  wam: { name: 'WAM 2', subtitle: 'Rack-mounted plugin display', format: 'WAM 2', host: true }
};

function makeDevice(kind) {
  return { id: crypto.randomUUID(), kind, bypassed: false, collapsed: false, expanded: false,
    params: Object.fromEntries(Object.entries(TYPES[kind].parameters || {}).map(([key, definition]) => [key, definition.initial])) };
}

function freshLayout() {
  const devices = ['eq', 'compressor', 'delay', 'webclap', 'wam'].map(makeDevice);
  return { version: 1, view: 'front', devices, chain: devices.map(device => device.id) };
}

function validateLayout(input) {
  if (!input || input.version !== 1 || !Array.isArray(input.devices) || input.devices.length > MAX_DEVICES || !Array.isArray(input.chain)) throw new Error('Unsupported saved layout.');
  const ids = new Set();
  const devices = input.devices.map(device => {
    if (!device || !Object.hasOwn(TYPES, device.kind) || typeof device.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(device.id) || ids.has(device.id)) throw new Error('A saved device could not be restored.');
    ids.add(device.id);
    const params = {};
    for (const [key, definition] of Object.entries(TYPES[device.kind].parameters || {})) {
      const value = device.params?.[key];
      if (!Number.isFinite(value) || value < definition.min || value > definition.max) throw new Error('A saved device parameter is invalid.');
      params[key] = value;
    }
    return { id: device.id, kind: device.kind, bypassed: device.bypassed === true, collapsed: device.collapsed === true, expanded: device.expanded === true, params };
  });
  if (input.chain.length !== devices.length || new Set(input.chain).size !== ids.size || input.chain.some(id => !ids.has(id))) throw new Error('Saved routing does not match the rack.');
  return { version: 1, view: input.view === 'connections' ? 'connections' : 'front', devices, chain: [...input.chain] };
}

let state = freshLayout();
let loadMessage = 'Layout ready. Controls below are an interface preview; no audio is processed.';
let storageFailed = false;
const history = [];
try {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved) { state = validateLayout(JSON.parse(saved)); loadMessage = 'Your standalone rack layout has been restored. Audio and plugin hosts remain planned.'; }
} catch {
  storageFailed = true;
  loadMessage = 'The saved layout could not be opened. A fresh preview is shown; local saving may be unavailable.';
}

function notify(message, error = false) {
  $('layout-status').textContent = message;
  $('layout-status').classList.toggle('error', error);
}

function save() {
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
  history.push(clone(state));
  if (history.length > 30) history.shift();
  change();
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

function parameterMarkup(device) {
  return Object.entries(TYPES[device.kind].parameters).map(([key, definition]) => {
    const id = `parameter-${device.id}-${key}`;
    const value = device.params[key];
    const angle = -135 + (value - definition.min) / (definition.max - definition.min) * 270;
    return `<label class="parameter" for="${id}"><span class="parameter-label">${definition.label}</span><span class="knob" aria-hidden="true" style="--knob-angle:${angle}deg"></span><input id="${id}" data-parameter="${key}" type="range" min="${definition.min}" max="${definition.max}" step="${definition.step}" value="${value}" aria-label="${deviceName(device.id)} ${definition.label}"><output class="parameter-value" for="${id}">${valueLabel(value, definition)}</output></label>`;
  }).join('');
}

function bodyMarkup(device) {
  const definition = TYPES[device.kind];
  if (definition.host) {
    return `<div class="crt-frame"><div class="crt-screen"><span class="screen-heading">PLUGIN DISPLAY / ${definition.format}</span><span class="host-format">${definition.format}</span><strong>No plugin loaded</strong><p>Host integration planned</p><span class="screen-footer">LIVE PLUGIN INTERFACE WILL APPEAR HERE</span><span class="bypass-overlay">DISPLAY OFF</span></div></div><div class="host-controls"><span class="host-label">HOST FORMAT</span><span class="host-badge">${definition.format}</span><button disabled title="Plugin host integration is planned">Load plugin</button><button data-action="expand" aria-pressed="${device.expanded}">${device.expanded ? 'Restore display' : 'Expand display'}</button><p>Original plugin controls remain inside the screen.</p></div>`;
  }
  return `<div class="display-housing"><div class="display-screen"><span class="screen-heading">${definition.screen}</span><svg class="screen-plot" viewBox="0 0 300 60" role="img" aria-label="${definition.name} illustrative control sketch; no audio processing">${plotMarkup(device)}</svg><div class="screen-footer"><span>CONTROL PREVIEW</span><span>AUDIO NOT CONNECTED</span></div><span class="bypass-overlay">BYPASSED</span></div></div><div class="device-parameters parameter-count-${Object.keys(definition.parameters).length}">${parameterMarkup(device)}</div>`;
}

function deviceMarkup(device, index) {
  const definition = TYPES[device.kind];
  const routeIndex = state.chain.indexOf(device.id);
  const destination = routeIndex === state.chain.length - 1 ? 'Output' : deviceName(state.chain[routeIndex + 1]);
  return `<article class="rack-device ${definition.host ? 'plugin-device' : ''} ${device.bypassed ? 'is-bypassed' : ''} ${device.collapsed ? 'is-collapsed' : ''} ${device.expanded ? 'is-expanded' : ''}" data-id="${device.id}" data-kind="${device.kind}" aria-label="${deviceName(device.id)} rack device"><header class="device-header"><span class="rack-grip" draggable="true" title="Drag to move in rack; routing stays attached" aria-hidden="true">⠿</span><div class="device-title"><h2>${deviceName(device.id)}</h2><p>${definition.subtitle}</p></div><div class="device-actions"><button data-action="bypass" aria-label="${deviceName(device.id)} bypass" aria-pressed="${device.bypassed}"><span class="device-power" aria-hidden="true"></span>${device.bypassed ? 'Bypassed' : definition.host ? 'Display on' : 'On'}</button><button data-action="up" aria-label="Move ${deviceName(device.id)} up" ${index === 0 ? 'disabled' : ''}>↑</button><button data-action="down" aria-label="Move ${deviceName(device.id)} down" ${index === state.devices.length - 1 ? 'disabled' : ''}>↓</button><button data-action="collapse" aria-label="${device.collapsed ? 'Expand' : 'Collapse'} ${deviceName(device.id)}" aria-expanded="${!device.collapsed}">${device.collapsed ? '+' : '−'}</button><button data-action="remove" aria-label="Remove ${deviceName(device.id)}">Remove</button></div></header><div class="device-body">${bodyMarkup(device)}</div><div class="device-footnote"><span class="route-chip">OUT → ${destination}</span><span>${definition.host ? 'HOST PLANNED' : 'DESIGN PREVIEW'}</span><button data-action="route">Route</button></div></article>`;
}

function renderConnections() {
  $('connection-list').innerHTML = state.chain.map((id, index) => {
    const device = state.devices.find(item => item.id === id);
    const before = index ? state.chain[index - 1] : 'source';
    const options = '<option value="source">Input / Source</option>' + state.chain.filter(candidate => candidate !== id).map(candidate => `<option value="${candidate}" ${candidate === before ? 'selected' : ''}>${deviceName(candidate)}</option>`).join('');
    return `<li class="connection-row ${device.bypassed ? 'bypassed' : ''}" data-route-id="${id}"><span class="jack" aria-hidden="true"></span><div><span class="route-order">${String(index + 1).padStart(2, '0')} / </span><span class="route-name">${deviceName(id)}</span><p class="route-format">${device.bypassed ? 'Bypassed · pass through in design' : TYPES[device.kind].host ? 'Plugin host planned' : 'Interface preview'}</p></div><label>Place after<select data-route-after aria-label="Place ${deviceName(id)} after">${options}</select></label></li>`;
  }).join('');
}

function render(focusId, focusAction) {
  $('device-rack').innerHTML = state.devices.length ? state.devices.map(deviceMarkup).join('') : '<div class="empty-rack"><h2>Your rack is empty</h2><p>Choose a device above to begin a layout.</p></div>';
  $('device-rack').hidden = state.view !== 'front';
  $('connection-panel').hidden = state.view !== 'connections';
  $('front-view').setAttribute('aria-pressed', state.view === 'front');
  $('connections-view').setAttribute('aria-pressed', state.view === 'connections');
  $('undo').disabled = !history.length;
  $('add-device').disabled = state.devices.length >= MAX_DEVICES;
  renderConnections();
  if (focusId) {
    const row = [...$('device-rack').children].find(element => element.dataset.id === focusId);
    const button = row?.querySelector(`[data-action="${focusAction || 'bypass'}"]:not(:disabled)`);
    button?.focus({ preventScroll: true });
  }
}

function setView(view) {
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

$('front-view').onclick = () => setView('front');
$('connections-view').onclick = () => setView('connections');
$('add-device').onclick = () => {
  const kind = $('device-type').value;
  if (!Object.hasOwn(TYPES, kind) || state.devices.length >= MAX_DEVICES) return;
  const device = makeDevice(kind);
  commit(() => { state.devices.push(device); state.chain.push(device.id); state.view = 'front'; }, `${TYPES[kind].name} added at the end of the preview chain.`, device.id, 'bypass');
};
$('undo').onclick = () => {
  if (!history.length) return;
  state = history.pop(); render(); notify('Previous layout and control state restored.'); save();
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
    }, `${name} removed. The simple preview chain closes around it; Undo restores it.`, focusId, 'bypass');
    if (!focusId) $('add-device').focus();
  }
  else if (action === 'bypass') commit(() => { device.bypassed = !device.bypassed; }, `${name} ${device.bypassed ? 'enabled' : 'bypassed'} in the layout preview.`, device.id, 'bypass');
  else if (action === 'collapse') commit(() => { device.collapsed = !device.collapsed; }, `${name} panel ${device.collapsed ? 'expanded' : 'collapsed'}.`, device.id, 'collapse');
  else if (action === 'expand') commit(() => { device.expanded = !device.expanded; }, `${name} display size changed.`, device.id, 'expand');
  else if (action === 'route') {
    setView('connections');
    const routeRow = [...$('connection-list').children].find(element => element.dataset.routeId === device.id);
    routeRow?.querySelector('select')?.focus();
  }
});

$('device-rack').addEventListener('input', event => {
  const input = event.target.closest('input[data-parameter]');
  if (!input) return;
  const row = input.closest('[data-id]');
  const device = state.devices.find(item => item.id === row.dataset.id);
  const definition = TYPES[device.kind].parameters[input.dataset.parameter];
  const next = Number(input.value);
  input.closest('.parameter').querySelector('output').textContent = valueLabel(next, definition);
  input.closest('.parameter').querySelector('.knob').style.setProperty('--knob-angle', `${-135 + (next - definition.min) / (definition.max - definition.min) * 270}deg`);
  const preview = { ...device, params: { ...device.params, [input.dataset.parameter]: next } };
  row.querySelector('.screen-plot').innerHTML = plotMarkup(preview);
});

$('device-rack').addEventListener('change', event => {
  const input = event.target.closest('input[data-parameter]');
  if (!input) return;
  const device = state.devices.find(item => item.id === input.closest('[data-id]').dataset.id);
  const key = input.dataset.parameter;
  const next = Number(input.value);
  const definition = TYPES[device.kind].parameters[key];
  if (!Number.isFinite(next) || next < definition.min || next > definition.max || next === device.params[key]) return;
  const inputId = input.id;
  commit(() => { device.params[key] = next; }, `${deviceName(device.id)} ${definition.label}: ${valueLabel(next, definition)}. Layout preview only.`);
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
  }, `${deviceName(id)} rerouted after ${after === 'source' ? 'Input' : deviceName(after)} in the layout preview.`);
  [...$('connection-list').children].find(row => row.dataset.routeId === id)?.querySelector('select')?.focus();
});

let draggingId = null;
$('device-rack').addEventListener('dragstart', event => {
  const grip = event.target.closest('.rack-grip');
  if (!grip) { event.preventDefault(); return; }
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

const querySession = new URLSearchParams(location.search).get('session') || 'main';
const session = /^[a-zA-Z0-9_-]{1,64}$/.test(querySession) ? querySession : 'main';
window.name = workspaceTarget('effects', session);
for (const id of ['bridge-link', 'bridge-nav']) bindWorkspaceLink($(id), 'bridge', session, message => notify(message, true));
bindWorkspaceLink($('mixer-link'), 'mixer', session, message => notify(message, true));
bindWorkspaceLink($('effects-link'), 'effects', session, message => notify(message, true));
render();
notify(loadMessage, storageFailed);
$('save-indicator').textContent = storageFailed ? 'Local layout unavailable' : 'Standalone local layout';
