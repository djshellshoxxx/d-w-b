// Studio dialog: everything the old Bridge page offered that a rack faceplate cannot hold. Project name and files,
// checkpoints and recovery, attached audio mix, WAV exports, session ownership and peers, engine monitor, MIDI log,
// advanced timing settings and the rack's own file/backup tools. It is a native <dialog> opened from the Bridge unit
// (Chkpt key or the unit's screen); the page keeps working behind it. All state comes from the SessionHost, the
// RackModel and real engine statistics. MIT licence.
import { h, setControlDisabled } from '../ui/kit.js';
import { sameReading, setProp, setText } from '../ui/dom.js';
import { formatPosition } from '../../core/project.js';
import { formatMidi } from './session-host.js';
import { MediaControlsView } from '../../media-controls.js';

const FILE_KINDS = Object.freeze({
  project: { id: 'project-file', accept: '.json,.daewaeb,application/json', name: 'open' },
  mix: { id: 'mix-file', accept: '.daewaeb-mix', name: 'attachMix' },
  bundle: { id: 'bundle-file', accept: '.daewaeb-bridge', name: 'openBundle' },
  render: { id: 'render-bundle-file', accept: '.daewaeb-bridge', name: 'renderBundle' },
  rack: { id: 'rack-file', accept: '.daewaeb-rack,application/json,.txt', name: 'rackImport' }
});

const percentOf = value => `${Math.round(value * 100)}%`;
const peerLabels = Object.freeze({ 'piano-roll': 'Piano roll', mixer: 'Mixer' });
const dbfs = peak => (peak > 0.000001 ? `${(20 * Math.log10(peak)).toFixed(1)} dBFS` : '−∞ dBFS');

/**
 * A list with one row per key. A row stays the same element for as long as its key is listed, so a button in it gets the
 * click that began on it and keeps the keyboard focus.
 * @param {HTMLElement} list
 * @param {string} empty text shown when there are no items
 * @param {(item:any)=>any} keyOf
 * @param {(item:any)=>{el:HTMLElement, update?:(item:any)=>void}} build
 * @returns {(items:any[])=>void}
 */
function keyedList(list, empty, keyOf, build) {
  const rows = new Map();
  const none = h('li', { class: 'dwb-dim', text: empty });
  return items => {
    const keys = new Set(items.map(keyOf));
    for (const [key, row] of rows) if (!keys.has(key)) { row.el.remove(); rows.delete(key); }
    let last = null;
    for (const item of items) {
      const key = keyOf(item);
      if (!rows.has(key)) rows.set(key, build(item));
      const row = rows.get(key), place = last ? last.nextSibling : list.firstChild;
      row.update?.(item);
      if (place !== row.el) list.insertBefore(row.el, place);
      last = row.el;
    }
    if (last) none.remove(); else if (none.parentNode !== list) list.append(none);
  };
}

/** Time label of a recovery snapshot. */
function snapshotLabel(item, which) {
  if (!item) return which === 'latest' ? ['No checkpoint yet', 'Make an edit or save a checkpoint.'] : ['No earlier version', 'Kept when a new version saves.'];
  if (item.savedAt == null) return ['Checkpoint · time unavailable', item.project.name];
  const date = new Date(item.savedAt);
  return [date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }), item.project.name];
}

/**
 * The Studio dialog.
 */
export class StudioDialog {
  #opts;
  #dialog;
  #updaters = [];
  #inputs = new Map();
  #peerRows;
  #midiRows;
  #backupRows;
  #mediaView;
  #mediaRead;
  #mediaSeen = null;

  /**
   * @param {object} options
   * @param {HTMLElement} options.root where the dialog is mounted
   * @param {import('./session-host.js').SessionHost} options.session
   * @param {()=>object|null} options.getStats engine statistics (null before the engine exists)
   * @param {object} options.rack rack tools `{writable:()=>boolean, exportFile():void, importFile(file):Promise, reset():void, backups():Promise<object[]>, downloadBackup(slot):Promise, status():string, syncStats():object}`
   * @param {(kind:string, file:File)=>void} [options.onFile] test hook, called after a file was chosen
   */
  constructor(options) {
    this.#opts = options;
    this.#dialog = h('dialog', { class: 'dwb-dialog dwb-studio', id: 'studio', 'aria-labelledby': 'studio-title' });
    this.#build();
    options.root.append(this.#dialog);
    // Escape and the way back of the focus are the browser's. The close event comes too late for that: the user may have
    // moved on, and the next key would go to the wrong button.
  }

  /** True while the dialog is open. */
  get isOpen() { return this.#dialog.open; }

  /**
   * Open the dialog and (optionally) scroll a section into view.
   * @param {string} [section] `project|checkpoints|session|monitor|advanced|rack`
   */
  open(section) {
    if (!this.#dialog.open) this.#dialog.showModal();
    this.render();
    this.refreshBackups();
    const target = section ? this.#dialog.querySelector(`[data-section="${section}"]`) : null;
    if (target) { target.scrollIntoView({ block: 'start' }); target.querySelector('button, input')?.focus({ preventScroll: true }); }
    else this.#dialog.querySelector('#studio-close')?.focus({ preventScroll: true });
  }

  /** Close the dialog. */
  close() { if (this.#dialog.open) this.#dialog.close(); }

  /** Remove the dialog. */
  destroy() { this.close(); this.#mediaView?.close(); this.#dialog.remove(); }

  /**
   * Choose a file for an operation: opens the browser's file chooser.
   * @param {'project'|'mix'|'bundle'|'render'|'rack'} kind
   */
  pickFile(kind) {
    this.#inputs.get(kind)?.click();
  }

  // ---------------------------------------------------------------- building blocks

  #section(id, title, ...kids) {
    return h('section', { 'data-section': id, 'aria-labelledby': `studio-${id}-h` }, h('h3', { id: `studio-${id}-h`, text: title }), ...kids);
  }

  #button(id, label, run, { name = '', exclusive = false, can = null, danger = false } = {}) {
    const button = h('button', { type: 'button', id, text: label, ...(danger ? { 'data-danger': '' } : {}) });
    button.addEventListener('click', () => this.#opts.session.perform(run, { name: name || id, exclusive }));
    if (can) this.#updaters.push(() => setProp(button, 'disabled', !this.#opts.session.can()[can]));
    return button;
  }

  #text(id, initial = '') {
    const node = h('span', { id, text: initial });
    return node;
  }

  #hiddenInput(kind, handler) {
    const spec = FILE_KINDS[kind];
    const input = h('input', { type: 'file', id: spec.id, accept: spec.accept, hidden: '', tabindex: '-1', 'aria-hidden': 'true' });
    // `perform` drops an action while one of the same name runs. That is right for a button pressed twice, but a file
    // chosen while the one before it is still being saved waits for its turn.
    let turn = Promise.resolve();
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      input.value = '';
      if (!file) return;
      this.#opts.onFile?.(kind, file);
      turn = turn.then(() => handler(file)).catch(() => {});
    });
    this.#inputs.set(kind, input);
    return input;
  }

  #number(id, label, field, { min, max, step = 1, value, set, scale = 1 }) {
    const input = h('input', { type: 'number', id, min: String(min), max: String(max), step: String(step), inputmode: 'decimal' });
    input.addEventListener('change', () => {
      if (!input.checkValidity()) { this.#opts.session.perform(() => { throw new Error(input.validationMessage); }); return; }
      set(input.valueAsNumber * scale);
    });
    this.#updaters.push(() => {
      if (document.activeElement !== input) setProp(input, 'value', String(value(this.#opts.session.project)));
      setProp(input, 'disabled', !this.#opts.session.can().edit);
    });
    return h('label', { class: 'dwb-field' }, h('span', { text: label }), input);
  }

  #build() {
    const { session, rack } = this.#opts;
    const controller = () => session.controller;
    const edit = (command) => session.edit(command);

    // ------------------------------------------------------------ project
    const name = h('input', { type: 'text', id: 'project-name', maxlength: '80', 'aria-label': 'Project name', autocomplete: 'off' });
    name.addEventListener('change', () => {
      if (!name.checkValidity()) return;
      session.perform(() => controller().dispatch({ type: 'project.rename', name: name.value }), { name: 'rename' });
    });
    this.#updaters.push(() => { if (document.activeElement !== name) setProp(name, 'value', session.project.name); setProp(name, 'disabled', !session.can().edit); });
    const saveStatus = this.#text('save-status');
    this.#updaters.push(() => setText(saveStatus, controller().saveStatus));

    const project = this.#section('project', 'Project',
      h('label', { class: 'dwb-field' }, h('span', { text: 'Name' }), name),
      h('p', { class: 'dwb-note' }, saveStatus),
      h('div', { class: 'dwb-actions' },
        this.#button('new', 'New', () => controller().newProject(), { exclusive: true, can: 'new' }),
        this.#button('open', 'Open project', () => this.pickFile('project'), { can: 'open' }),
        this.#button('save', 'Save project', () => controller().save(), { can: 'save' }),
        this.#button('open-bundle', 'Open bundle', () => this.pickFile('bundle'), { can: 'openBundle' }),
        this.#button('save-bundle', 'Save bundle', () => controller().saveBundle(), { can: 'saveBundle' }),
        this.#button('checkpoint', 'Save checkpoint', () => controller().checkpoint(), { can: 'checkpoint' })),
      h('p', { class: 'dwb-note', text: 'Undo applies to the focused domain: focus on the rack structure (cabling, dock, menus, rear panels) undoes rack edits; otherwise it undoes the last thing you changed, project or rack. Rack undo and project undo are separate histories.' }));

    // ------------------------------------------------------------ recovery
    const latest = [this.#text('latest-time'), this.#text('latest-name')];
    const previous = [this.#text('previous-time'), this.#text('previous-name')];
    const rescueNote = h('p', { id: 'rescue-note', class: 'dwb-note', hidden: '' });
    const rescue = ['latest', 'previous'].map(which => {
      const button = this.#button(`rescue-${which}`, `Download ${which} recovery`, () => controller().downloadRecoveryBackup(which), { can: `rescue-${which}` });
      button.hidden = true;
      return button;
    });
    const migrate = this.#button('migrate-recovery', 'Migrate recovery', async () => {
      const c = controller();
      if (!c.canMigrateRecovery()) throw new Error('Save a checkpoint before migrating recovery.');
      const reviewed = structuredClone(c.snapshots);
      const describe = item => (item ? `${item.project.name} (${item.savedAt})` : 'None');
      if (!window.confirm(`Migrate these local project-only checkpoints?\nLatest: ${describe(reviewed.latest)}\nPrevious: ${describe(reviewed.previous)}\nLegacy recovery is retained. Playback stops; audio attachments are not included.`)) return;
      await c.migrateRecovery(reviewed);
    }, { exclusive: true, can: 'migrate' });
    const restore = this.#button('restore', 'Restore previous', () => controller().restore('previous'), { exclusive: true, can: 'restore' });
    this.#updaters.push(() => {
      const c = controller();
      const [lt, ln] = snapshotLabel(c.snapshots?.latest, 'latest');
      const damaged = c.snapshots?.damagedPrevious;
      const [pt, pn] = damaged ? ['Audio mix cannot be read', damaged.project.name] : snapshotLabel(c.snapshots?.previous, 'previous');
      setText(latest[0], lt); setText(latest[1], ln); setText(previous[0], pt); setText(previous[1], pn);
      setProp(migrate, 'hidden', !session.ready || c.store !== c.legacyStore);
      const can = session.can();
      rescue.forEach((button, i) => setProp(button, 'hidden', !can[`rescue-${['latest', 'previous'][i]}`]));
      setProp(rescueNote, 'hidden', rescue.every(button => button.hidden));
      setText(rescueNote, damaged && c.writable ? 'The previous project itself is intact. The next save replaces it: download it without its mix first if you need it.'
        : 'A recovery bundle was inspected but not opened. Download it before claiming control.');
    });
    const recovery = this.#section('checkpoints', 'Checkpoints and recovery',
      h('dl', { class: 'dwb-pairs' }, h('dt', { text: 'Latest' }), h('dd', {}, latest[0], ' · ', latest[1]), h('dt', { text: 'Previous' }), h('dd', {}, previous[0], ' · ', previous[1])),
      h('div', { class: 'dwb-actions' }, restore, migrate, ...rescue), rescueNote);

    // ------------------------------------------------------------ audio mix
    const mixStatus = this.#text('mix-status');
    this.#updaters.push(() => {
      const c = controller();
      setText(mixStatus, c.hasAttachedMix ? `Mix attached · ${c.project.transport.loop ? 'Loop region repeats at original audio speed' : 'Single-pass playback'}. Save bundle includes audio. WAV export plays the complete mix once.`
        : c.store !== c.combinedStore ? 'To attach a mixer file, save a checkpoint and choose Migrate recovery.'
          : 'Choose a .daewaeb-mix file from the imported-audio mixer.');
    });
    const stems = h('section', { id: 'media-controls', class: 'media-controls panel', hidden: '' });
    this.#mediaRead = () => ({
      media: controller().mediaControls ?? null,
      attached: Boolean(controller().hasAttachedMix),
      revision: controller().revision,
      authority: controller().host,
      epoch: controller().host?.epoch,
      editable: Boolean(session.owner && session.can().edit && !session.disposed),
      reason: 'Stem controls are available on the active Bridge owner after pending recovery or file operations finish.',
    });
    this.#mediaView = new MediaControlsView(stems, { read: this.#mediaRead, dispatch: command => controller().dispatch(command) });
    // A gesture that begins clears the last message without showing it; the next render does.
    for (const type of ['pointerdown', 'keydown', 'input', 'click']) stems.addEventListener(type, () => { this.#mediaSeen = null; });
    const exportWav = this.#button('export-wav', 'Export WAV', () => controller().exportWav(), { name: 'exportWav', can: 'exportWav' });
    exportWav.title = 'Export the complete composition and audio once, including audio outside the loop region.';
    const mix = this.#section('mix', 'Audio mix and export',
      h('p', { class: 'dwb-note' }, mixStatus),
      h('div', { class: 'dwb-actions' },
        this.#button('attach-mix', 'Attach mix', () => this.pickFile('mix'), { can: 'attachMix' }),
        this.#button('detach-mix', 'Detach mix', () => controller().detachMix(), { exclusive: true, can: 'detachMix' }),
        this.#button('render-bundle', 'Render bundle WAV', () => this.pickFile('render'), { can: 'renderBundle' }),
        exportWav),
      stems);

    // ------------------------------------------------------------ session
    const ownerLabel = this.#text('owner-label');
    const ownerCaption = this.#text('owner-caption');
    const claim = this.#button('claim', 'Claim control', () => controller().claim(), { exclusive: true, can: 'claim' });
    const peerList = h('ul', { id: 'peer-list', class: 'dwb-list', 'aria-label': 'Connected tools' });
    this.#peerRows = keyedList(peerList, 'No tool is connected. Tools work standalone.', peer => `${peer.id} ${peer.kind}`, peer => this.#peerRow(peer));
    const online = this.#text('connected-count');
    this.#updaters.push(() => {
      const owner = session.owner;
      setText(ownerLabel, !session.ready ? 'Starting Bridge' : owner ? 'Session owner' : 'Session unavailable');
      setText(ownerCaption, !session.ready ? 'Checking session ownership' : owner ? `Master clock · ${session.session}` : 'Claim control when the session is available');
      setProp(claim, 'hidden', !session.ready || owner);
      const entries = session.peers();
      setText(online, `${new Set(entries.filter(p => p.state === 'connected').map(p => p.kind)).size} / 2 tools connected`);
      this.#peerRows(entries);
    });
    const sessionSection = this.#section('session', 'Session',
      h('p', {}, h('strong', {}, ownerLabel), ' · ', ownerCaption, ' · session ', h('code', { id: 'session-id', text: session.session })),
      h('div', { class: 'dwb-actions' }, claim), h('p', { class: 'dwb-note' }, online), peerList);

    // ------------------------------------------------------------ monitor
    const cells = {};
    const rows = [['position', 'Position'], ['transport-state', 'Transport'], ['engine-state', 'Engine'], ['peak-label', 'Peak'], ['sample-rate', 'Sample rate'], ['output-latency', 'Output latency'],
      ['active-voices', 'Voices'], ['scheduled-events', 'Scheduled'], ['late-ticks', 'Late ticks'], ['midi-rate', 'MIDI per second'], ['midi-total', 'MIDI total']];
    const list = h('dl', { class: 'dwb-pairs dwb-stats' });
    for (const [id, label] of rows) { cells[id] = h('dd', { id, text: '—' }); list.append(h('dt', { text: label }), cells[id]); }
    cells['peak-label'].title = 'Measured mono monitoring peak';
    cells['output-latency'].title = 'Output latency reported by the browser, not round-trip latency';
    this.#updaters.push(() => this.#renderStats(cells));
    const midiList = h('ol', { id: 'midi-log', class: 'dwb-list', 'aria-label': 'MIDI log' });
    this.#midiRows = keyedList(midiList, 'Press Play or audition a note.', entry => entry, entry => {
      const line = formatMidi(entry);
      return { el: h('li', {}, h('span', { text: line.time }), ' ', h('span', { text: line.bytes }), ' ', h('span', { text: line.source })) };
    });
    const freeze = h('button', { type: 'button', id: 'freeze-midi', text: 'Freeze log', 'aria-pressed': 'false' });
    freeze.addEventListener('click', () => {
      const frozen = session.freezeMidi();
      freeze.setAttribute('aria-pressed', String(frozen));
      freeze.textContent = frozen ? 'Resume log' : 'Freeze log';
    });
    const clear = h('button', { type: 'button', id: 'clear-midi', text: 'Clear log' });
    clear.addEventListener('click', () => session.clearMidi());
    const monitor = this.#section('monitor', 'Engine monitor', list, h('div', { class: 'dwb-actions' }, freeze, clear), midiList);

    // ------------------------------------------------------------ advanced
    const autosave = h('input', { type: 'checkbox', id: 'autosave' });
    autosave.addEventListener('change', () => edit({ type: 'settings.set', values: { autosave: autosave.checked } }));
    this.#updaters.push(() => { if (document.activeElement !== autosave) setProp(autosave, 'checked', session.project.settings.autosave); setProp(autosave, 'disabled', !session.can().edit); });
    const t = (id, label, field, limits, valueOf, scope = 'settings') => this.#number(id, label, field, { ...limits, value: valueOf, set: v => edit({ type: `${scope}.set`, values: { [field]: v } }) });
    const advanced = this.#section('advanced', 'Advanced timing',
      h('div', { class: 'dwb-grid' },
        t('beats-per-bar', 'Beats per bar', 'beatsPerBar', { min: 3, max: 7 }, p => p.transport.beatsPerBar, 'transport'),
        t('loop-start', 'Loop start (beats)', 'loopStart', { min: 0, max: 8, step: 0.25 }, p => p.transport.loopStart, 'transport'),
        t('loop-end', 'Loop end (beats)', 'loopEnd', { min: 0, max: 8, step: 0.25 }, p => p.transport.loopEnd, 'transport'),
        t('lookahead', 'Lookahead (ms)', 'lookaheadMs', { min: 50, max: 250 }, p => p.settings.lookaheadMs),
        t('scheduler', 'Scheduler interval (ms)', 'schedulerIntervalMs', { min: 10, max: 50 }, p => p.settings.schedulerIntervalMs),
        t('autosave-ms', 'Autosave delay (ms)', 'autosaveMs', { min: 500, max: 5000 }, p => p.settings.autosaveMs),
        t('heartbeat', 'Heartbeat timeout (ms)', 'heartbeatTimeoutMs', { min: 4000, max: 20000 }, p => p.settings.heartbeatTimeoutMs),
        h('label', { class: 'dwb-field dwb-check' }, autosave, h('span', { text: 'Autosave' }))));

    // ------------------------------------------------------------ rack
    const backupList = h('ul', { id: 'rack-backups', class: 'dwb-list', 'aria-label': 'Rack backups' });
    this.#backupRows = keyedList(backupList, 'No rack backups yet. A backup is kept when an import or a recovery replaces the saved rack.', meta => meta.slot, ({ slot }) => {
      const text = h('span'), button = h('button', { type: 'button', text: 'Download', 'aria-label': `Download rack backup ${slot + 1}` });
      button.addEventListener('click', () => session.perform(() => rack.downloadBackup(slot), { name: `backup-${slot}` }));
      return { el: h('li', {}, text, ' ', button), update: meta => setText(text, `${meta.label ?? 'Backup'} · ${meta.reason ?? ''} · ${meta.savedAt ?? ''}`) };
    });
    const rackStatus = this.#text('rack-status');
    this.#updaters.push(() => {
      const sync = rack.syncStats();
      setText(rackStatus, `${rack.status()} · sync: ${sync.running ? `${sync.peers} peers, ${sync.commands} commands` : 'off'}`);
    });
    const rackButton = (id, label, run, danger = false) => {
      const button = h('button', { type: 'button', id, text: label, ...(danger ? { 'data-danger': '' } : {}) });
      button.addEventListener('click', () => session.perform(run, { name: id }));
      return button;
    };
    const rackSection = this.#section('rack', 'Rack',
      h('p', { class: 'dwb-note' }, rackStatus),
      h('div', { class: 'dwb-actions' }, rackButton('rack-export', 'Export rack file', () => rack.exportFile()),
        rackButton('rack-import', 'Import rack file', () => this.pickFile('rack')),
        rackButton('rack-reset', 'Reset rack', () => rack.reset(), true)),
      backupList);
    this.#updaters.push(() => {
      for (const id of ['rack-import', 'rack-reset']) { const b = this.#dialog.querySelector(`#${id}`); if (b) setProp(b, 'disabled', !rack.writable()); }
    });

    const close = h('button', { type: 'button', id: 'studio-close', text: 'Close', 'data-primary': '' });
    close.addEventListener('click', () => this.close());
    this.#dialog.append(
      h('header', {}, h('h2', { id: 'studio-title', text: 'Studio' })),
      project, recovery, mix, sessionSection, monitor, advanced, rackSection,
      h('footer', { class: 'row' }, close),
      this.#hiddenInput('project', file => session.perform(() => controller().load(file), { name: 'open', exclusive: true })),
      this.#hiddenInput('mix', file => session.perform(() => controller().attachMix(file), { name: 'attachMix', exclusive: true })),
      this.#hiddenInput('bundle', file => session.perform(() => controller().loadBundle(file), { name: 'openBundle', exclusive: true })),
      this.#hiddenInput('render', file => session.perform(() => controller().exportBundleWav(file), { name: 'renderBundle' })),
      this.#hiddenInput('rack', file => session.perform(() => rack.importFile(file), { name: 'rackImport' })));
  }

  // ---------------------------------------------------------------- rendering

  /** Row of one connected tool. */
  #peerRow({ id, kind }) {
    const { session } = this.#opts;
    const title = peerLabels[kind] ?? kind;
    const status = h('span', { class: 'dwb-dim' });
    const control = h('button', { type: 'button', text: 'Disconnect', 'aria-label': `Disconnect ${title} ${id}` });
    control.addEventListener('click', () => session.perform(() => session.controller.host.disconnect(id), { name: `disconnect-${id}` }));
    const el = h('li', { class: 'peer-item' }, h('span', { text: `${title} · ${id}` }), status, control);
    return {
      el,
      update(peer) {
        const age = Math.max(0, performance.now() - peer.lastSeen) / 1000;
        setProp(el.dataset, 'state', peer.state);
        setText(status, ` ${peer.state} · last seen ${age.toFixed(1)} s ago · ${peer.commands} edits · ${peer.midiEvents} auditions`);
        // A native disabled button would drop the focus while an action runs, and after its own.
        setControlDisabled({ control }, !session.writable || session.busy || peer.state === 'disconnected');
      }
    };
  }

  #renderStats(cells) {
    const { session } = this.#opts;
    const stats = this.#opts.getStats();
    const text = (id, value) => setText(cells[id], value);
    const beatsPerBar = session.project.transport.beatsPerBar;
    if (!stats) {
      for (const id of Object.keys(cells)) text(id, '—');
    } else {
      text('position', formatPosition(Number.isFinite(stats.beat) ? stats.beat : 0, beatsPerBar));
      text('transport-state', stats.playing ? 'Playing · shared clock' : stats.state === 'suspended' ? 'Audio suspended' : stats.beat >= 8 ? 'Sequence complete' : stats.beat > 0 ? 'Paused' : 'Stopped');
      text('engine-state', stats.state ? stats.state[0].toUpperCase() + stats.state.slice(1) : 'Idle');
      text('peak-label', Number.isFinite(stats.peak) && stats.state === 'running' ? dbfs(Math.max(0, stats.peak)) : '—');
      text('sample-rate', Number.isFinite(stats.sampleRate) ? `${Number((stats.sampleRate / 1000).toFixed(2))} kHz` : 'Not started');
      text('output-latency', Number.isFinite(stats.outputLatency) ? `${(stats.outputLatency * 1000).toFixed(1)} ms` : 'Unavailable');
      text('active-voices', String(stats.activeVoices ?? 0));
      text('scheduled-events', String(stats.scheduledEvents ?? 0));
      text('late-ticks', String(stats.lateTicks ?? 0));
    }
    text('midi-rate', String(session.midiRate()));
    text('midi-total', `${session.midiTotal} ${session.midiTotal === 1 ? 'event' : 'events'}`);
    if (!session.midiFrozen) this.#midiRows(session.midiLog);
  }

  /** Re-render every field from live state. Cheap; skipped while the dialog is closed. */
  render() {
    // Keep revision/epoch gesture fences current even while the dialog is closed.
    const { authority, ...media } = this.#mediaRead();
    if (!this.#mediaSeen || this.#mediaSeen.authority !== authority || !sameReading(this.#mediaSeen.media, media)) {
      this.#mediaSeen = { authority, media };
      this.#mediaView.render();
    }
    if (!this.#dialog.open) return;
    for (const update of this.#updaters) update();
  }

  /** Reload the labelled rack backup list. */
  async refreshBackups() {
    let backups = [];
    try { backups = await this.#opts.rack.backups(); } catch { backups = []; }
    this.#backupRows(backups);
  }
}

export { percentOf };
