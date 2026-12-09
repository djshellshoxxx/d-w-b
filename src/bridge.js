import { BridgeController } from './core/controller.js';
import { formatPosition } from './core/project.js';
import { safeSession } from './core/session.js';
import { BridgeRackView } from './bridge-rack.js';
import { bindWorkspaceLink, workspaceTarget } from './workspace-navigation.js';
import { MediaControlsView } from './media-controls.js';

const $ = id => document.getElementById(id);
const session = safeSession(new URLSearchParams(location.search).get('session') || 'main');
const pending = new Set(), tracks = new Map(), peers = new Map();
const rackView = new BridgeRackView(document.getElementById('connection-rack'));
let controller, timer, ready = false, disposed = false, replacing = false;
let lastStatus = '', frozen = false, midiTotal = 0, midiEntries = [], midiTimes = [];
const text = (id, value) => { $(id).textContent = value; };
const pressed = (element, value) => element.setAttribute('aria-pressed', String(value));
const percent = value => `${Math.round(value * 100)}%`;
const panText = value => Math.abs(value) < 0.005 ? 'Centre' : `${Math.round(Math.abs(value) * 100)}% ${value < 0 ? 'L' : 'R'}`;

const mediaView = new MediaControlsView($('media-controls'), {
  read: () => ({
    media: controller?.mediaControls ?? null,
    attached: Boolean(controller?.hasAttachedMix),
    revision: controller?.revision,
    authority: controller?.host,
    epoch: controller?.host?.epoch,
    editable: Boolean(ready && !disposed && controller?.host?.active && controller?.writable && !controller?.migrating && !replacing),
    reason: 'Stem controls are available on the active Bridge owner after pending recovery or file operations finish.',
  }),
  dispatch: command => controller.dispatch(command),
});

function notice(message, error = false) {
  text('notice', message);
  $('notice').classList.toggle('error', error);
}
function value(id, next) {
  const element = typeof id === 'string' ? $(id) : id;
  if (document.activeElement !== element) element.value = String(next);
}
function availability() {
  const editable = ready && controller?.writable && !controller?.migrating && !replacing;
  document.querySelectorAll('[data-edit]').forEach(element => { element.disabled = !editable || pending.has(element); });
  for (const id of ['save', 'export-wav']) $(id).disabled = !ready || !controller?.writable || pending.has($(id));
  const attached = controller?.hasAttachedMix;
  $('save').disabled ||= Boolean(attached);
  $('attach-mix').disabled ||= controller?.store !== controller?.combinedStore;
  $('detach-mix').disabled ||= !attached;
  $('claim').disabled = !ready || controller?.migrating || pending.has($('claim'));
  $('render-bundle').disabled = !ready || pending.has($('render-bundle'));
  for (const which of ['latest', 'previous']) {
    const button = $(`rescue-${which}`);
    button.hidden = !ready || !controller?.hasRecoveryBackup(which);
    button.disabled = button.hidden || pending.has(button);
  }
  $('rescue-note').hidden = $('rescue-latest').hidden && $('rescue-previous').hidden;
  $('migrate-recovery').disabled = !editable || !controller?.canMigrateRecovery() || pending.has($('migrate-recovery'));
  $('undo').disabled = !editable || !controller?.undoDepth;
  $('redo').disabled = !editable || !controller?.redoDepth;
  $('restore').disabled = !editable || !controller?.snapshots.previous || pending.has($('restore'));
  const canCancel = ready && !disposed && controller?.writable && controller?.host?.active;
  for (const id of ['pause', 'stop', 'panic']) $(id).disabled = !canCancel || pending.has($(id));
  for (const view of peers.values()) view.button.disabled = !editable || view.state === 'disconnected';
  mediaView.render();
}
async function perform(action, button = null, exclusive = false) {
  if (!controller || disposed || (button && pending.has(button)) || (exclusive && replacing)) return;
  if (button) pending.add(button);
  if (exclusive) replacing = true;
  availability();
  try {
    await action();
    if ($('notice').classList.contains('error')) {
      const message = controller.statusText || 'Project updated.';
      notice(message, /failed|unavailable|did not respond|invalid/i.test(message));
    }
  } catch (error) {
    lastStatus = controller.statusText;
    notice(error instanceof Error ? error.message : 'This action could not be completed.', true);
  } finally {
    if (button) pending.delete(button);
    if (exclusive) replacing = false;
    renderProject(); renderStats();
  }
}
function bindButton(id, action, exclusive = false) {
  $(id).addEventListener('click', () => perform(action, $(id), exclusive));
}
function bindValue(id, command, event = 'change') {
  $(id).addEventListener(event, () => perform(async () => {
    if (!$(id).checkValidity()) throw new Error($(id).validationMessage);
    await controller.dispatch(command($(id)));
  }));
  $(id).addEventListener('blur', renderProject);
}
function snapshot(which, item) {
  if (!item) {
    text(`${which}-time`, which === 'latest' ? 'No checkpoint yet' : 'No earlier version');
    text(`${which}-name`, which === 'latest' ? 'Make an edit or save a checkpoint.' : 'Kept when a new version saves.');
    return;
  }
  if (item.savedAt == null) {
    text(`${which}-time`, 'Checkpoint · time unavailable');
    $(`${which}-time`).title = 'This recovery format does not store checkpoint timestamps.';
  } else {
    const date = new Date(item.savedAt);
    text(`${which}-time`, date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    $(`${which}-time`).title = date.toLocaleString();
  }
  text(`${which}-name`, item.project.name);
}
function trackView(track) {
  if (tracks.has(track.id)) return tracks.get(track.id);
  const row = document.createElement('div'); row.className = 'bridge-track';
  const name = document.createElement('strong'); row.append(name);
  const view = { row, name };
  for (const [field, min, max] of [['gain', '0', '1'], ['pan', '-1', '1']]) {
    const label = document.createElement('label'), caption = document.createElement('span'), input = document.createElement('input');
    input.type = 'range'; input.min = min; input.max = max; input.step = '0.01'; input.dataset.edit = '';
    input.addEventListener('input', () => perform(() => controller.dispatch({ type: 'track.set', id: track.id, values: { [field]: input.valueAsNumber } })));
    input.addEventListener('blur', renderProject);
    label.append(caption, input); row.append(label);
    view[field] = input; view[`${field}Text`] = caption;
  }
  for (const field of ['mute', 'solo']) {
    const button = document.createElement('button'); button.type = 'button'; button.dataset.edit = '';
    button.textContent = field === 'mute' ? 'Mute' : 'Solo';
    button.addEventListener('click', () => perform(() => {
      const current = controller.project.tracks.find(item => item.id === track.id);
      return controller.dispatch({ type: 'track.set', id: track.id, values: { [field]: !current[field] } });
    }, button));
    row.append(button); view[field] = button;
  }
  $('bridge-tracks').append(row); tracks.set(track.id, view);
  return view;
}
function renderProject() {
  if (!controller || disposed) return;
  const project = controller.project;
  const fields = {
    'project-name': project.name, bpm: project.transport.bpm, 'beats-per-bar': project.transport.beatsPerBar,
    master: project.master.gain, lookahead: project.settings.lookaheadMs, scheduler: project.settings.schedulerIntervalMs,
    'loop-start': project.transport.loopStart, 'loop-end': project.transport.loopEnd,
    'autosave-ms': project.settings.autosaveMs, heartbeat: project.settings.heartbeatTimeoutMs,
    waveform: project.instrument.waveform, attack: project.instrument.attack, release: project.instrument.release, cutoff: project.instrument.cutoff,
  };
  for (const [id, next] of Object.entries(fields)) value(id, next);
  if (document.activeElement !== $('autosave')) $('autosave').checked = project.settings.autosave;
  pressed($('loop'), project.transport.loop); pressed($('metronome'), project.transport.metronome);
  text('master-value', percent(project.master.gain)); text('save-status', controller.saveStatus);
  text('autosave-label', project.settings.autosave ? 'Autosave on' : 'Autosave off');
  text('mix-status', controller.hasAttachedMix ?
    `Mix attached · ${project.transport.loop ? 'Loop region repeats at original audio speed' : 'Single-pass playback'}. Save bundle includes audio. WAV export plays the complete mix once.` :
    controller.store !== controller.combinedStore ? 'To attach a mixer file, save a checkpoint and choose Migrate recovery.' :
    'Choose a .daewaeb-mix file from the imported-audio mixer.');
  $('export-wav').title = 'Export the complete composition and audio once, including audio outside the loop region.';
  snapshot('latest', controller.snapshots.latest); snapshot('previous', controller.snapshots.previous);
  for (const track of project.tracks) {
    const view = trackView(track); view.name.textContent = track.name;
    view.gainText.textContent = `Gain · ${percent(track.gain)}`; view.panText.textContent = `Pan · ${panText(track.pan)}`;
    for (const field of ['gain', 'pan']) { value(view[field], track[field]); view[field].setAttribute('aria-label', `${track.name} ${field}`); }
    for (const field of ['mute', 'solo']) { pressed(view[field], track[field]); view[field].setAttribute('aria-label', `${field} ${track.name}`); }
  }
  const active = ready && controller.host?.active && controller.writable;
  const ownerTarget = workspaceTarget('bridge', session);
  if (active) window.name = ownerTarget;
  else if (window.name === ownerTarget) window.name = '';
  $('owner-dot').classList.toggle('connected', Boolean(active)); $('owner-dot').classList.toggle('stale', ready && !active);
  text('owner-label', !ready ? 'Starting Bridge' : active ? 'Session owner' : 'Session unavailable');
  text('owner-caption', !ready ? 'Checking session ownership' : active ? `Master clock · ${session}` : 'Claim control when the session is available');
  $('claim').hidden = !ready || Boolean(active);
  $('migrate-recovery').hidden = !ready || controller.store !== controller.legacyStore;
  availability();
}

function renderPeers() {
  if (!controller || disposed) return;
  const entries = controller.host?.active ? [...controller.host.peers.values()] : [];
  const now = performance.now();
  const labels = { 'piano-roll': 'Piano roll', mixer: 'Mixer' };
  const connectedKinds = new Set(entries.filter(peer => peer.state === 'connected').map(peer => peer.kind));
  text('connected-count', `${connectedKinds.size} / 8 TOOLS ONLINE`);
  for (const kind of ['piano-roll', 'mixer']) {
    const matches = entries.filter(peer => peer.kind === kind);
    const connected = matches.filter(peer => peer.state === 'connected');
    const state = connected.length ? 'connected' : matches.some(peer => peer.state === 'connecting') ? 'connecting' : matches.some(peer => peer.state === 'stale') ? 'stale' : matches.length ? 'disconnected' : 'idle';
    const row = $(`module-${kind}`);
    for (const name of ['connected', 'connecting', 'stale', 'disconnected']) row.classList.toggle(name, state === name);
    row.querySelector('.health-label').textContent = { connected: `${connected.length} connected`, connecting: 'Connecting', stale: 'Heartbeat lost', disconnected: 'Disconnected', idle: 'Not connected' }[state];
    const edits = matches.reduce((sum, peer) => sum + peer.commands, 0);
    const auditions = matches.reduce((sum, peer) => sum + peer.midiEvents, 0);
    row.querySelector('.peer-detail').textContent = state === 'connected'
      ? `${controller.project.transport.bpm} BPM · ${edits} edits · ${auditions} auditions`
      : state === 'connecting' ? 'Waiting for ready handshake' : state === 'stale' ? 'Open the tool to reconnect' : 'Works standalone';
  }
  const ids = new Set(entries.map(peer => peer.id));
  for (const [id, view] of peers) if (!ids.has(id)) { view.row.remove(); peers.delete(id); }
  for (const peer of entries) {
    let view = peers.get(peer.id);
    if (!view) {
      const row = document.createElement('div'); row.className = 'peer-item';
      const description = document.createElement('div');
      const identity = document.createElement('div'), detail = document.createElement('div');
      identity.textContent = `${labels[peer.kind]} · ${peer.id}`;
      description.append(identity, detail);
      const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Disconnect';
      button.setAttribute('aria-label', `Disconnect ${labels[peer.kind]} ${peer.id}`);
      button.addEventListener('click', () => perform(() => controller.host.disconnect(peer.id), button));
      row.append(description, button); $('peer-list').append(row);
      view = { row, detail, button, state: peer.state }; peers.set(peer.id, view);
    }
    view.state = peer.state;
    const age = Math.max(0, now - peer.lastSeen) / 1000;
    view.detail.textContent = `${peer.state} · last seen ${age.toFixed(1)} s ago · ${peer.commands} edits · ${peer.midiEvents} auditions`;
    view.button.disabled = !ready || !controller.writable || replacing || peer.state === 'disconnected';
  }
}

const peakNumber = document.createTextNode('−∞ ');
const peakUnit = document.createElement('small'); peakUnit.textContent = 'dBFS';
$('peak-label').replaceChildren(peakNumber, peakUnit);
$('peak-label').title = 'Measured mono monitoring peak';
$('output-latency').title = 'Output latency reported by the browser, not round-trip latency';

function renderStats() {
  if (!controller || disposed) return;
  const stats = controller.getStats();
  text('position', formatPosition(Number.isFinite(stats.beat) ? stats.beat : 0, controller.project.transport.beatsPerBar));
  text('transport-state', stats.playing ? 'Playing · shared clock' : stats.state === 'suspended' ? 'Audio suspended' : stats.beat >= 8 ? 'Sequence complete' : stats.beat > 0 ? 'Paused' : 'Stopped');
  text('engine-state', stats.state ? stats.state[0].toUpperCase() + stats.state.slice(1) : 'Idle');
  const peak = Number.isFinite(stats.peak) ? Math.max(0, stats.peak) : 0;
  peakNumber.nodeValue = `${peak > 0.000001 ? (20 * Math.log10(peak)).toFixed(1) : '−∞'} `;
  $('peak-meter').value = Math.min(1, peak);
  text('sample-rate', Number.isFinite(stats.sampleRate) ? `${Number((stats.sampleRate / 1000).toFixed(2))} kHz` : 'Not started');
  text('output-latency', Number.isFinite(stats.outputLatency) ? `${(stats.outputLatency * 1000).toFixed(1)} ms` : 'Unavailable');
  text('active-voices', stats.activeVoices ?? 0); text('scheduled-events', stats.scheduledEvents ?? 0); text('late-ticks', stats.lateTicks ?? 0);
  const threshold = performance.now() - 1000;
  midiTimes = midiTimes.filter(time => time >= threshold);
  text('midi-rate', midiTimes.length);
  rackView.render({
    entries: controller.host?.active ? [...controller.host.peers.values()] : [],
    ownerOnline: Boolean(ready && controller.host?.active && controller.writable),
    project: controller.project, stats, midiRate: midiTimes.length,
  });
  pressed($('play'), Boolean(stats.playing));
  const playLabel = $('play').querySelector('span');
  const nextPlayLabel = stats.playing ? 'Playing' : 'Play';
  if (playLabel.textContent !== nextPlayLabel) playLabel.textContent = nextPlayLabel;
}

function renderMidi() {
  const log = $('midi-log');
  const items = midiEntries.map(entry => {
    const item = document.createElement('li');
    for (const value of [Number.isFinite(entry.timestamp) ? entry.timestamp.toFixed(3) : '—', entry.data.map(byte => byte.toString(16).padStart(2, '0').toUpperCase()).join(' '), entry.source]) {
      const span = document.createElement('span'); span.textContent = value; item.append(span);
    }
    return item;
  });
  if (!items.length) {
    const empty = document.createElement('li'); empty.className = 'empty-log'; empty.textContent = 'Press Play or audition a note.'; items.push(empty);
  }
  log.replaceChildren(...items);
}
function receiveMidi(event) {
  const detail = event.detail;
  if (!detail || !Array.isArray(detail.data) || !detail.data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) return;
  midiTimes.push(performance.now()); midiTotal++;
  midiEntries.unshift({ data: detail.data, timestamp: detail.timestamp, source: String(detail.source || 'unknown') });
  midiEntries = midiEntries.slice(0, 8);
  text('midi-total', `${midiTotal} ${midiTotal === 1 ? 'event' : 'events'}`);
  if (!frozen) renderMidi();
}

function renderStatus() {
  if (controller.statusText && controller.statusText !== lastStatus) {
    lastStatus = controller.statusText;
    notice(lastStatus, /failed|unavailable|did not respond|invalid/i.test(lastStatus));
  }
  renderProject(); renderStats();
}

text('session-id', session);
for (const link of document.querySelectorAll('[data-launch]')) {
  bindWorkspaceLink(link, link.dataset.launch, session, message => notice(message, true));
}
for (const link of document.querySelectorAll('.brand, .nav-active')) bindWorkspaceLink(link, 'bridge', session, message => notice(message, true));

bindButton('play', () => controller.play());
bindButton('pause', () => controller.pause());
bindButton('stop', () => controller.stop());
bindButton('panic', () => controller.panic());
bindButton('undo', () => controller.undo());
bindButton('redo', () => controller.redo());
bindButton('new', () => controller.newProject(), true);
bindButton('save', () => controller.save());
bindButton('save-bundle', () => controller.saveBundle());
bindButton('checkpoint', () => controller.checkpoint());
bindButton('migrate-recovery', async () => {
  if (!controller.canMigrateRecovery()) throw new Error('Save a checkpoint before migrating recovery.');
  const reviewed = structuredClone(controller.snapshots);
  const describe = item => item ? item.project.name + ' (' + item.savedAt + ')' : 'None';
  if (!window.confirm('Migrate these local project-only checkpoints?\nLatest: ' + describe(reviewed.latest) +
      '\nPrevious: ' + describe(reviewed.previous) + '\nLegacy recovery is retained. Playback stops; audio attachments are not included.')) return;
  await controller.migrateRecovery(reviewed);
}, true);
bindButton('detach-mix', () => controller.detachMix(), true);
$('attach-mix').addEventListener('click', () => $('mix-file').click());
$('mix-file').addEventListener('change', () => {
  const file = $('mix-file').files?.[0];
  $('mix-file').value = '';
  if (file) perform(() => controller.attachMix(file), $('attach-mix'), true);
});
bindButton('restore', () => controller.restore('previous'), true);
for (const which of ['latest', 'previous']) bindButton(`rescue-${which}`, () => controller.downloadRecoveryBackup(which));
bindButton('export-wav', () => controller.exportWav());
bindButton('claim', () => controller.claim(), true);
bindButton('loop', () => controller.dispatch({ type: 'transport.set', values: { loop: !controller.project.transport.loop } }));
bindButton('metronome', () => controller.dispatch({ type: 'transport.set', values: { metronome: !controller.project.transport.metronome } }));
bindValue('project-name', input => ({ type: 'project.rename', name: input.value }));
bindValue('master', input => ({ type: 'master.set', values: { gain: input.valueAsNumber } }), 'input');
for (const [id, field] of [['bpm', 'bpm'], ['beats-per-bar', 'beatsPerBar'], ['loop-start', 'loopStart'], ['loop-end', 'loopEnd']]) {
  bindValue(id, input => ({ type: 'transport.set', values: { [field]: Number(input.value) } }));
}
for (const [id, field] of [['lookahead', 'lookaheadMs'], ['scheduler', 'schedulerIntervalMs'], ['autosave-ms', 'autosaveMs'], ['heartbeat', 'heartbeatTimeoutMs']]) {
  bindValue(id, input => ({ type: 'settings.set', values: { [field]: input.valueAsNumber } }));
}
bindValue('autosave', input => ({ type: 'settings.set', values: { autosave: input.checked } }));
for (const id of ['waveform', 'attack', 'release', 'cutoff']) {
  bindValue(id, input => ({ type: 'instrument.set', values: { [id]: id === 'waveform' ? input.value : input.valueAsNumber } }));
}
$('open').addEventListener('click', () => $('project-file').click());
$('project-file').addEventListener('change', () => {
  const file = $('project-file').files?.[0];
  $('project-file').value = '';
  if (file) perform(() => controller.load(file), $('open'), true);
});
$('open-bundle').addEventListener('click', () => $('bundle-file').click());
$('bundle-file').addEventListener('change', () => {
  const file = $('bundle-file').files?.[0];
  $('bundle-file').value = '';
  if (file) perform(() => controller.loadBundle(file), $('open-bundle'), true);
});
$('render-bundle').addEventListener('click', () => $('render-bundle-file').click());
$('render-bundle-file').addEventListener('change', () => {
  const file = $('render-bundle-file').files?.[0];
  $('render-bundle-file').value = '';
  if (file) perform(() => controller.exportBundleWav(file), $('render-bundle'));
});
$('clear-midi').addEventListener('click', () => {
  midiEntries = []; midiTimes = []; midiTotal = 0;
  text('midi-total', '0 events'); text('midi-rate', '0'); renderMidi();
});
$('freeze-midi').addEventListener('click', () => {
  frozen = !frozen;
  pressed($('freeze-midi'), frozen);
  text('freeze-midi', frozen ? 'Resume log' : 'Freeze log');
  if (!frozen) renderMidi();
});

window.addEventListener('pagehide', () => {
  disposed = true;
  mediaView.close();
  clearInterval(timer);
  rackView.close();
  controller?.close();
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

async function initialize() {
  availability();
  try {
    controller = new BridgeController(session);
    controller.addEventListener('change', () => { renderProject(); renderPeers(); renderStats(); });
    controller.addEventListener('status', renderStatus);
    controller.addEventListener('peers', renderPeers);
    controller.addEventListener('midi', receiveMidi);
    await controller.init();
    if (disposed) { controller.close(); return; }
    ready = true;
    renderStatus(); renderPeers();
    timer = setInterval(renderStats, 100);
  } catch (error) {
    notice(error instanceof Error ? error.message : 'Bridge could not start.', true);
    text('owner-label', 'Bridge unavailable');
    text('owner-caption', 'Standalone tools remain available');
    availability();
  }
}
initialize();
