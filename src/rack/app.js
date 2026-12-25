// THE RACK page. Boots the studio rack as the Bridge page: the project session (BridgeController: ownership
// election, transport, recovery, files, peers), the rack state (RackModel over RackStore, RackHistory undo), the audio
// runtime (owner page only, after a user gesture), the plug-in controller, close-ups, the status tray, the Studio
// dialog and the rack sync host. Everything the chassis shows comes from real state: project values overlaid on the
// rack (mappings.js), real engine statistics and analyser peaks (live.js). No side effects at import; call
// `bootRack()`. MIT licence.
import { BridgeController } from '../core/controller.js';
import { safeSession } from '../core/session.js';
import { openWorkspace, workspaceTarget } from '../workspace-navigation.js';
import { scheduleDrum, voiceBus } from '../core/synthesis.js';
import { RackStore, downloadRackFile } from './store.js';
import { RackView } from './ui/chassis.js';
import { CloseupManager } from './ui/closeup.js';
import { h } from './ui/kit.js';
import { renderFront, preloadFronts } from './devices/index.js';
import { RackModel, chooseDomain, focusDomain } from './app/rack-model.js';
import { SessionHost } from './app/session-host.js';
import { AudioHost } from './app/audio-host.js';
import { TrayModel, StatusTray } from './app/status-tray.js';
import { StudioDialog } from './app/panels.js';
import { createActions, toolOfKind, collectActionNames } from './app/actions.js';
import { RackSyncHost } from './app/rack-sync.js';
import { createPluginPersistence, PERSIST_INTERVAL_MS } from './app/persist.js';
import { createExportHost } from './app/export-host.js';
import { downloadBlob } from '../core/project-controller.js';
import { RecorderHost } from './app/recorder-host.js';
import { createOverlayCache, routeCommand, isTransientCommand, freshState } from './app/mappings.js';
import { buildLive } from './app/live.js';
import { getKind } from './core/device-kinds.js';

const POLL_MS = 100;
const SEQUENCE_STEP_MS = 140;
const INFO_MS = 8000;
const WRITER_RETRY_MS = 150;
const WRITER_WAIT_MS = 8000;
const MODIFIERS = ['shiftKey', 'metaKey', 'ctrlKey', 'altKey'];

/** localStorage when the browser allows it (it can throw), else null. */
function safeLocalStorage(win) {
  try { return win.localStorage ?? null; } catch { return null; }
}

/** Offer text as a download. */
function downloadText(doc, text, filename) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const link = h('a', { href: url, download: filename, hidden: '' });
  doc.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Boot the rack page.
 * @param {object} [options] test seams
 * @param {Document} [options.document]
 * @param {Window} [options.window]
 * @param {HTMLElement} [options.root] mount element (default `#rack-app`)
 * @returns {Promise<object>} the `window.__dawRack` test API
 */
export async function bootRack(options = {}) {
  const win = options.window ?? window;
  const doc = options.document ?? win.document;
  const mount = options.root ?? doc.getElementById('rack-app') ?? doc.body;
  const sessionId = safeSession(new URLSearchParams(win.location.search).get('session') || 'main');
  mount.replaceChildren();
  mount.classList.add('dwb-app');

  // ------------------------------------------------------------------ models
  const tray = new TrayModel();
  const store = new RackStore({ session: sessionId, legacyStorage: safeLocalStorage(win) });
  store.addEventListener('warning', event => tray.post({ code: event.detail.code, severity: event.detail.severity, message: event.detail.message }));
  const model = new RackModel({ store });
  const session = new SessionHost({ session: sessionId, create: id => new BridgeController(id) });
  const overlay = createOverlayCache();
  const uiState = { nightMode: false, sequenceStep: 0, sequencer: {} };
  const exportInfo = { state: 'idle' };
  let view = null;
  let studio = null;
  let closeup = null;
  let plugins = null;
  let sync = null;
  let current = null;
  let lastLive = null;
  let lastApplied = null;
  let lastDomain = 'project';
  let rackFocus = null;
  let destroyed = false;
  let queued = false;
  let timer = 0;
  let sequenceTimer = 0;
  let persistTimer = 0;
  let reloading = false;
  let releasing = false;
  let popOutKey = false;
  let noticeTimer = 0;
  const standing = { viewer: false };

  // ------------------------------------------------------------------ shell
  const undoButton = h('button', { type: 'button', id: 'rack-undo', text: 'Undo', title: 'Undo applies to the focused domain: rack structure when focus is on cabling, dock, menus or rear panels; otherwise the last edit you made.' });
  const redoButton = h('button', { type: 'button', id: 'rack-redo', text: 'Redo' });
  const studioButton = h('button', { type: 'button', id: 'studio-open', text: 'Studio', 'aria-haspopup': 'dialog' });
  const ownerBadge = h('span', { id: 'owner-badge', class: 'dwb-bar__owner', role: 'status', text: 'Starting' });
  // Every page of the site links home to Circuit Drift Labs with its local mark (pages-smoke check_hub_link).
  const hubLink = h('a', { class: 'dwb-bar__hub', href: 'https://djshellshoxxx.github.io/circuitdriftlabs/', rel: 'noreferrer' },
    h('img', { src: new URL('../cdl-mark.svg', import.meta.url).href, alt: '', width: '28', height: '28' }),
    h('span', { text: 'Circuit Drift Labs' }));
  const bar = h('header', { class: 'dwb-bar' },
    h('span', { class: 'dwb-bar__brand', text: 'dæwæb' }), undoButton, redoButton, studioButton, ownerBadge, hubLink);
  const trayHost = h('div', { class: 'dwb-tray-host' });
  const rackEl = h('main', { id: 'rack', tabindex: '-1' });
  const shell = h('div', { class: 'dwb-shell' }, bar, trayHost, rackEl);
  mount.append(shell);
  const trayView = new StatusTray(trayHost, tray, { onAction: id => { if (id === 'claim') claim(); else recorder.action(id); } });

  // ------------------------------------------------------------------ helpers
  const owner = () => session.owner;
  const shown = () => overlay(model.state, owner() ? session.project : null);
  const rackWritable = () => model.writable;
  const post = (message, severity = 'info', code = 'notice') => {
    tray.post({ code, slot: code === 'notice' ? 'notice' : undefined, severity, message });
    if (code === 'notice' && severity === 'info') {
      win.clearTimeout(noticeTimer);
      noticeTimer = win.setTimeout(() => tray.clear('notice'), INFO_MS);
    }
  };
  const announce = text => view?.announce(text);

  /** What the Export unit shows: the Studio's project export while it runs, else the rack export host's job (app/export-host.js). */
  function exportTelemetry() {
    if (exportInfo.state === 'rendering' || exportInfo.shown === 'studio') return { state: exportInfo.state };
    const job = exportHost.info;
    return job.state === 'idle' ? { state: exportInfo.state } : { state: job.state, detail: job };
  }

  function collectLive(state) {
    const c = session.controller;
    const running = owner();
    const shownExport = exportTelemetry();
    const context = audio.context ? { state: audio.context.state, sampleRate: audio.context.sampleRate, baseLatency: audio.context.baseLatency } : null;
    return buildLive({
      state,
      project: running ? session.project : null,
      stats: running ? session.stats() : null,
      meters: audio.readMeters(),
      context,
      session: {
        ownerOnline: running, entries: session.peers(), save: { text: c.saveStatus, dirty: Boolean(c.dirty) },
        canUndo: undoState('undo') !== null, canRedo: undoState('redo') !== null, attachedMix: Boolean(c.hasAttachedMix), midiPerSec: session.midiRate()
      },
      ui: { nightMode: uiState.nightMode, powerSequence: uiState.sequenceStep, sequencer: uiState.sequencer },
      mic: audio.micStatus(),
      recorders: recorder.snapshots(),
      exportState: shownExport.state,
      exportDetail: shownExport.detail,
      pluginStatus: plugins?.getAllStatus?.() ?? undefined
    });
  }

  /** Push the shown rack (and, when polling, fresh telemetry) to the chassis, the audio runtime and the sync host. */
  function paint({ poll = false, force = false } = {}) {
    if (!view || destroyed) return;
    const state = force ? freshState(shown()) : shown();
    current = state;
    if (poll || !lastLive) lastLive = collectLive(state);
    view.update(state, lastLive);
    if (state !== lastApplied) {
      lastApplied = state;
      audio.apply(state);
      plugins?.sync?.(state);
      sync?.publish(state);
      recorder.sync(state);
    }
    chrome();
  }

  function schedulePaint(options = {}) {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; paint(options); });
  }

  function chrome() {
    const can = session.can();
    undoButton.disabled = undoState('undo') === null;
    redoButton.disabled = undoState('redo') === null;
    studioButton.disabled = false;
    const label = !session.ready ? 'Starting' : owner() ? 'Session owner' : 'Viewer (read-only)';
    if (ownerBadge.textContent !== label) ownerBadge.textContent = label;
    mount.dataset.owner = owner() ? '1' : '0';
    mount.dataset.readonly = session.ready && !(owner() && rackWritable()) ? '1' : '0';
    mount.dataset.night = uiState.nightMode ? '1' : '0';
    const target = workspaceTarget('bridge', sessionId);
    if (owner()) win.name = target; else if (win.name === target) win.name = '';
    const viewer = session.ready && !owner();
    if (viewer !== standing.viewer) {
      standing.viewer = viewer;
      if (viewer) tray.post({ code: 'read-only', severity: 'warning', message: `Another Bridge page owns session "${sessionId}". This page is read-only.`, action: { id: 'claim', label: 'Claim control' } });
      else tray.clear('read-only');
    }
    studio?.render();
    return can;
  }

  // ------------------------------------------------------------------ undo: one affordance, two domains
  function undoState(which) {
    const rackCan = which === 'undo' ? model.canUndo : model.canRedo;
    const projectCan = Boolean(owner() && session.can()[which]);
    return chooseDomain({ focus: focusNow(), last: lastDomain, canRack: rackCan, canProject: projectCan });
  }

  function focusNow() {
    const active = doc.activeElement;
    if (active && rackEl.contains(active)) {
      const rear = active.closest?.('.dwb-unit')?.dataset.side === 'rear' || current?.view === 'rear';
      return focusDomain(active, rear);
    }
    if (active && bar.contains(active)) return rackFocus;
    return rackFocus;
  }

  async function undoRedo(which) {
    const domain = undoState(which);
    const verb = which === 'undo' ? 'Undid' : 'Redid';
    if (!domain) { announce(`Nothing to ${which}.`); return false; }
    if (domain === 'rack') {
      const result = model[which]();
      announce(result ? `${verb} rack edit: ${result.label}.` : `Nothing to ${which}.`);
      lastDomain = 'rack';
      paint();
      return Boolean(result);
    }
    lastDomain = 'project';
    const ok = await session.perform(() => session.controller[which](), { name: which });
    announce(ok ? `${verb} project edit.` : `Could not ${which}.`);
    return ok;
  }

  // ------------------------------------------------------------------ dispatch (the chassis, plug-ins and remote pages all use it)
  function dispatch(command, meta = {}) {
    if (!view && !model.state) throw new Error('The rack is not ready yet.');
    const transient = isTransientCommand(command);
    const route = routeCommand(command, model.state, owner() ? session.project : null);
    try {
      // A page that lost the election never edits, whatever it holds: two tabs opened together can briefly leave the rack's
      // write lock on the page that did NOT win the session (see afterOwnership), and that page must still be a viewer.
      if (!transient && session.ready && !owner()) {
        const error = new Error('This page is read-only: another Bridge page owns this session. Claim control to edit.');
        error.code = 'read-only';
        throw error;
      }
      let rackEdited = false;
      // The rack part goes first: it is validated as a whole and throws before anything has changed, so a batch that mixes a
      // project-owned knob with an invalid rack edit is refused as a whole. The project edits are clamped and cannot fail here
      // (a controller error becomes a tray notice, see SessionHost.perform).
      if (route.rack) {
        const applied = model.apply(route.rack, meta);
        // Housekeeping (a plugin's stored state) is not something the user did: it must not move the undo domain.
        rackEdited = applied.changed && !applied.transient && meta?.silent !== true;
      }
      if (route.project.length) {
        for (const part of route.project) session.edit(part.command, part.key);
        lastDomain = 'project';
      }
      if (rackEdited) lastDomain = 'rack';
    } catch (error) {
      if (error?.code === 'read-only') post(error.message, 'warning', 'read-only-edit');
      paint({ force: true });
      throw error;
    }
    paint();
    return { ok: true, transient };
  }

  // ------------------------------------------------------------------ audio
  const audio = new AudioHost({
    getEngine: () => session.controller.engine,
    getState: () => current ?? shown(),
    isOwner: () => owner(),
    services: () => ({
      setTrack: (id, values) => projectEdit(() => session.project.tracks.find(t => t.id === id), values, { type: 'track.set', id }),
      setMaster: gain => projectEdit(() => session.project.master, { gain }, { type: 'master.set' }),
      setInstrument: values => projectEdit(() => session.project.instrument, values, { type: 'instrument.set' }),
      loadPlugin: (descriptor, loadOptions) => {
        if (!plugins) return Promise.reject(new Error('The plug-in host is not available.'));
        return plugins.loadPlugin(descriptor, loadOptions);
      }
    })
  });
  audio.addEventListener('change', () => {
    if (audio.phase === 'ready' && plugins?.setRuntime) plugins.setRuntime(audio.runtime);
    schedulePaint({ poll: true });
  });
  audio.addEventListener('error', event => post(`Audio could not start: ${event.detail?.message ?? 'unknown error'}`, 'error', 'audio-failed'));

  // The Recorder unit's real recording path (Rec arms, Rec records, Stop commits the take; see app/recorder-host.js).
  const recorder = new RecorderHost({
    audio, session, getState: () => current ?? shown(),
    notify: (message, severity, options) => (options?.sticky
      ? tray.post({ code: 'recorder', severity, message, action: options.action })
      : post(message, severity)),
    onProjectEdit: () => { lastDomain = 'project'; }
  });

  // Plugin blobs are asynchronous in the plugin and synchronous in the rack state: refresh them before the rack is exported,
  // flushed, replaced or the page goes hidden (persist), and store the cached ones when waiting is impossible (persistSync).
  const persistence = createPluginPersistence({
    getRuntime: () => audio.runtime,
    getPlugins: () => plugins,
    getState: () => model.state,
    dispatch: (command, meta) => dispatch(command, meta),
    canWrite: () => !destroyed && owner() && rackWritable(),
    notify: ({ message }) => post(message, 'warning', 'plugin-state-large')
  });

  // The Export unit renders the RACK (the project played through the cables, effect units and plug-in hosts) to a WAV, offline.
  const exportHost = createExportHost({
    getState: () => shown(),
    getSource: () => {
      const c = session.controller;
      if (c.hasAttachedMix) return { ...c.captureCheckpoint(c.combinedStore), name: c.project.name };
      const project = c.captureExportProject();
      return { project, mediaBytes: null, name: project.name };
    },
    blocked: () => (owner() ? null : 'Another page owns this session. Export from that page.'),
    persist: () => persistence.persist(),
    notice: (message, severity, code) => post(message, severity, code ?? 'notice'),
    clearNotices: code => tray.clear(code),
    changed: () => { exportInfo.shown = 'rack'; schedulePaint({ poll: true }); },
    download: downloadBlob,
    sampleRate: () => audio.context?.sampleRate,
    getKind
  });

  /** Forward an adapter's parameter change to the project, ignoring echoes of values the project already has. */
  function projectEdit(read, values, base) {
    const target = read();
    if (!target) return;
    const changed = Object.entries(values).filter(([key, value]) => (typeof value === 'number' ? !(Math.abs(target[key] - value) < 1e-9) : target[key] !== value));
    if (!changed.length || !owner()) return;
    session.edit({ ...base, values: Object.fromEntries(changed) }, `adapter:${base.type}:${base.id ?? ''}:${changed.map(([key]) => key).join(',')}`);
  }

  function gesture() {
    if (!owner() || audio.phase === 'failed' || audio.phase === 'unavailable') return;
    audio.ensure().then(() => schedulePaint({ poll: true }), () => {});
  }

  function triggerDrum(voice, velocity) {
    const engine = session.controller.engine;
    if (!audio.context || audio.context.state !== 'running' || !engine.graph) return false;
    scheduleDrum(audio.context, voiceBus(engine.graph, 'drums'), { voice, velocity }, audio.context.currentTime);
    return true;
  }

  // ------------------------------------------------------------------ close-ups, studio, files
  function openTool(device, { popOut = false } = {}) {
    const tool = toolOfKind(device.kind);
    if (!tool) return;
    if (tool === 'bridge') { studio.open(); return; }
    const url = new URL(`../${tool}/`, win.location.href);
    url.searchParams.set('session', sessionId);
    if (popOut) {
      if (openWorkspace(url.href, workspaceTarget(tool, sessionId), win)) return;
      post('The pop-out window was blocked. Opening the close-up here instead.', 'info');
    }
    const title = getKind(device.kind)?.name ?? tool;
    if (!closeup.open({ tool, url: url.pathname, title })) post(`The ${title} close-up could not be opened.`, 'error', 'closeup-failed');
  }

  const ui = {
    get: name => uiState[name] ?? {},
    patch(name, values) { uiState[name] = { ...uiState[name], ...values }; schedulePaint({ poll: true }); return true; },
    toggleNight(next) { uiState.nightMode = next ?? !uiState.nightMode; schedulePaint({ poll: true }); return true; },
    powerSequence(on) {
      win.clearInterval(sequenceTimer);
      if (!on) {
        const complete = uiState.sequenceStep >= 8;
        uiState.sequenceStep = 0;
        if (complete) for (const d of model.state.devices.filter(x => x.kind === 'power' && x.params.on < 0.5)) {
          try { dispatch({ type: 'setParam', id: d.id, param: 'on', value: 1 }); } catch { /* Read-only page. */ }
        }
        schedulePaint({ poll: true });
        return true;
      }
      uiState.sequenceStep = 0;
      sequenceTimer = win.setInterval(() => {
        uiState.sequenceStep = Math.min(8, uiState.sequenceStep + 1);
        if (uiState.sequenceStep >= 8) win.clearInterval(sequenceTimer);
        schedulePaint({ poll: true });
      }, SEQUENCE_STEP_MS);
      return true;
    }
  };

  const actions = createActions({
    session, audio, ui, notice: (message, severity) => post(message, severity), plugins: () => plugins,
    openTool, openStudio: section => studio.open(section), pickFile: kind => studio.pickFile(kind), undoRedo, triggerDrum,
    popOutRequested: () => popOutKey, recorder, exportHost
  });

  const rackTools = {
    writable: rackWritable,
    exportFile: async () => {
      await persistence.persist();
      downloadRackFile(model.state);
      post('Rack file downloaded.', 'info');
    },
    importFile: async file => {
      await persistence.persist(); // the pre-import backup then holds the current plugin states
      const { migrated } = await model.importFile(file);
      post(migrated ? 'Rack imported and migrated. The previous rack was kept as a backup.' : 'Rack imported. The previous rack was kept as a backup.', 'info');
    },
    reset: async () => {
      if (!win.confirm('Reset the rack to the default layout? The current rack is kept as a backup and Undo brings it back.')) return;
      await persistence.persist();
      model.resetToDefault();
      post('Rack reset to the default layout.', 'info');
    },
    backups: () => store.listBackups(),
    downloadBackup: async slot => {
      const backup = await store.readBackup(slot);
      if (!backup) throw new Error('That backup is no longer available.');
      downloadText(doc, backup.text, `daewaeb-rack-backup-${slot + 1}.txt`);
    },
    status: () => `${store.status.state}${rackWritable() ? '' : ' (read-only)'}`,
    syncStats: () => ({ running: Boolean(sync?.running), ...(sync?.stats ?? { peers: 0, commands: 0 }) })
  };

  // ------------------------------------------------------------------ session ownership
  async function claim() {
    await session.perform(() => session.controller.claim(), { name: 'claim', exclusive: true });
    await afterOwnership();
  }

  /**
   * Wait for the rack's write lock. The Bridge session lock and the rack store lock are two different Web Locks, and a page
   * takes the store lock while it boots, before the election result is known. Two tabs opened together therefore often end
   * with the lock on the page that LOST the election; that page lets go as soon as it knows (afterOwnership) and the winner
   * retries here until it has it. The wait is bounded: a page that really holds the lock for good (a hung old tab) leaves
   * the owner read-only, with a visible reason.
   */
  async function claimRackWriter() {
    const until = performance.now() + WRITER_WAIT_MS;
    for (;;) {
      if (destroyed || !owner()) return false;
      if (await model.takeWriter()) return true;
      if (performance.now() >= until) return false;
      await new Promise(resolve => win.setTimeout(resolve, WRITER_RETRY_MS));
    }
  }

  async function afterOwnership() {
    if (destroyed || !session.ready) return;
    if (!owner()) {
      // The lock follows the session: a viewer holds no write lock, so the owner can always take it.
      if (model.writable && !releasing) {
        releasing = true;
        try { await model.releaseWriter(); } finally { releasing = false; }
        paint({ force: true });
      }
      return;
    }
    if (!rackWritable() && !reloading) {
      reloading = true;
      try {
        if (await claimRackWriter()) { await model.reload(); tray.clear('rack-locked'); }
        else if (owner() && !destroyed) post('Another page still holds this rack\'s write lock, so the rack is read-only here. Close the other Bridge pages of this session, then press Claim control.', 'warning', 'rack-locked');
      } catch (error) { post(error?.message ?? 'The rack could not be reloaded.', 'error', 'rack-reload'); } finally { reloading = false; }
    }
    if (win.navigator?.userActivation?.hasBeenActive) gesture();
    paint({ poll: true });
  }

  // ------------------------------------------------------------------ boot sequence
  const ready = (async () => {
    await Promise.all([model.load(), preloadFronts().catch(() => {})]);
    try {
      const host = await import('./devices/plugin-controller.js');
      plugins = new host.PluginController({
        runtime: null, getState: () => model.state, dispatch: (command, meta) => dispatch(command, meta),
        services: { confirm: async message => win.confirm(String(message)) }
      });
      plugins.on?.('status', () => schedulePaint({ poll: true }));
    } catch {
      plugins = null;
      post('Plug-in hosting is not available in this build.', 'info', 'plugins-missing');
    }
    closeup = new CloseupManager({ root: mount, background: shell, session: sessionId });
    studio = new StudioDialog({ root: mount, session, getStats: () => (owner() ? session.stats() : null), rack: rackTools });
    view = new RackView(rackEl, {
      getState: () => current ?? shown(),
      dispatch,
      renderFront: (device, ctx) => renderFront(device, { ...ctx, action: (name, payload) => { actions.run(device, name, payload); } }),
      onAction: (device, name, value) => { actions.run(device, name, { value }); },
      onOpen: device => openTool(device, { popOut: popOutKey }),
      theme: { contrast: win.matchMedia?.('(prefers-contrast: more)').matches ? 'high' : 'normal', motion: 'auto' }
    });
    sync = new RackSyncHost({
      session: sessionId, getState: () => current, isOwner: () => owner() && rackWritable(),
      apply: command => {
        if (isTransientCommand(command)) throw new Error('View commands stay on each page.');
        // A remote knob moves like a local one: consecutive moves of one parameter are one undo step, so a client that sends
        // many of them cannot push the user's own history out of the 100-step stack.
        const knob = command.type === 'setParam' && typeof command.id === 'string' && typeof command.param === 'string';
        return dispatch(command, { label: 'Remote edit', ...(knob ? { coalesce: `param:${command.id.slice(0, 64)}:${command.param.slice(0, 64)}` } : {}) });
      }
    });
    sync.start();
    paint({ poll: true });
    studio.render();
    await session.start();
    await afterOwnership();
    paint({ poll: true });
  })();

  // ------------------------------------------------------------------ wiring
  model.addEventListener('change', () => schedulePaint());
  model.addEventListener('save-error', event => post(event.detail?.message ?? 'The rack could not be saved.', 'error', 'save-failed'));
  session.addEventListener('change', () => { schedulePaint({ poll: true }); afterOwnership().catch(() => {}); });
  session.addEventListener('peers', () => schedulePaint({ poll: true }));
  session.addEventListener('midi', () => studio?.render());
  session.addEventListener('busy', () => schedulePaint());
  session.addEventListener('notice', event => post(event.detail.message, event.detail.severity));
  session.addEventListener('settled', event => {
    if (event.detail.name === 'exportWav') { exportInfo.state = event.detail.ok ? 'done' : 'error'; exportInfo.shown = 'studio'; }
  });
  session.addEventListener('busy', () => { if (session.isPending('exportWav')) { exportInfo.state = 'rendering'; exportInfo.shown = 'studio'; } });

  undoButton.addEventListener('click', () => { undoRedo('undo'); });
  redoButton.addEventListener('click', () => { undoRedo('redo'); });
  studioButton.addEventListener('click', () => studio.open());
  rackEl.addEventListener('focusin', event => { rackFocus = focusDomain(event.target, event.target.closest?.('.dwb-unit')?.dataset.side === 'rear'); });
  doc.addEventListener('keydown', event => {
    const key = event.key.toLowerCase();
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || !['z', 'y'].includes(key)) return;
    if (event.target?.closest?.('input, textarea, select, [contenteditable]') || doc.querySelector('dialog[open], .dwb-closeup')) return;
    event.preventDefault();
    undoRedo(key === 'y' || event.shiftKey ? 'redo' : 'undo');
  });
  const remember = event => { popOutKey = MODIFIERS.some(name => event[name]); };
  doc.addEventListener('pointerdown', remember, true);
  doc.addEventListener('keydown', remember, true);
  doc.addEventListener('click', event => { popOutKey = MODIFIERS.some(name => event[name]); win.setTimeout(() => { popOutKey = false; }, 0); }, true);
  for (const type of ['pointerdown', 'keydown', 'touchend']) doc.addEventListener(type, gesture, { capture: true, passive: true });

  const startPolling = () => { win.clearInterval(timer); timer = win.setInterval(() => { paint({ poll: true }); }, POLL_MS); };
  const onVisibility = () => {
    if (doc.visibilityState === 'hidden') {
      win.clearInterval(timer);
      timer = 0;
      // The page may be frozen or closed next: write what is cached now, then refresh the plugins and write again.
      persistence.persistSync();
      model.flush().catch(() => {});
      persistence.persist().then(() => model.flush()).catch(() => {});
    } else { startPolling(); paint({ poll: true }); }
  };
  doc.addEventListener('visibilitychange', onVisibility);
  if (doc.visibilityState !== 'hidden') startPolling();
  // A running plugin can change its own state at any time (its editor, automation): keep the stored blobs from going stale,
  // so a page that is closed abruptly loses at most one interval of plugin edits.
  persistTimer = win.setInterval(() => { if (doc.visibilityState !== 'hidden') persistence.persist().catch(() => {}); }, PERSIST_INTERVAL_MS);

  win.addEventListener('beforeunload', event => {
    if (session.hasUnsavedWork() || model.dirty) { event.preventDefault(); event.returnValue = ''; }
    // Cannot wait for the plugins here: store the cached blobs (decided after the prompt, so it never causes one).
    if (persistence.persistSync()) model.flush().catch(() => {});
  });
  win.addEventListener('pagehide', event => {
    persistence.persistSync(); // before the audio runtime (and with it the plugin adapters) is disposed
    recorder.dispose({ persisted: event.persisted }); // a take in progress is kept (suspended page) or released (closing page)
    exportHost.dispose(); // an offline render in progress is abandoned
    destroyed = true;
    win.clearInterval(timer);
    win.clearInterval(sequenceTimer);
    win.clearInterval(persistTimer);
    sync?.stop();
    closeup?.destroy();
    audio.dispose();
    session.dispose();
    model.close();
  });
  win.addEventListener('pageshow', event => { if (event.persisted) win.location.reload(); });

  // ------------------------------------------------------------------ test API
  const api = Object.freeze({
    version: 1,
    session: sessionId,
    ready,
    get state() { return model.state; },
    get shown() { return current; },
    get project() { return session.project; },
    get owner() { return owner(); },
    get writable() { return rackWritable(); },
    get live() { return lastLive; },
    get audio() { return { phase: audio.phase, context: audio.contextState, error: audio.error?.message ?? null, report: audio.report() }; },
    get tray() { return tray.entries.map(({ code, severity, message }) => ({ code, severity, message })); },
    get sync() { return rackTools.syncStats(); },
    get undoDepth() { return { rack: model.undoDepth, project: session.controller.undoDepth }; },
    get recorder() { return recorder.report(); },
    export: Object.freeze({
      get info() { return exportHost.info; },
      scope: () => exportHost.scope(),
      render: () => exportHost.render(),
      cancel: () => exportHost.cancel()
    }),
    get closeup() { return { open: Boolean(closeup?.isOpen), src: closeup?.iframe?.getAttribute('src') ?? null }; },
    get studioOpen() { return Boolean(studio?.isOpen); },
    stats: () => session.stats(),
    /** Test seam: a project command as another tool page would send it (goes through the controller). */
    editProject: (command, key = '') => session.edit(command, key),
    actions: Object.freeze({
      names: () => actions.names(),
      collected: () => collectActionNames(),
      run: (deviceId, name, payload) => {
        const device = model.state.devices.find(d => d.id === deviceId);
        return device ? actions.run(device, name, payload) : Promise.resolve(false);
      }
    }),
    dispatch: (command, meta) => { try { return dispatch(command, meta); } catch (error) { return { ok: false, error: String(error?.message ?? error) }; } },
    undo: () => undoRedo('undo'),
    redo: () => undoRedo('redo'),
    claim,
    flush: async () => { await persistence.persist(); return model.flush(); },
    openStudio: section => studio.open(section),
    openTool: (deviceId, popOut = false) => { const device = model.state.devices.find(d => d.id === deviceId); if (device) openTool(device, { popOut }); return Boolean(device); },
    closeCloseup: () => closeup?.close()
  });
  win.__dawRack = api;
  ready.catch(error => {
    mount.replaceChildren(h('p', { class: 'dwb-fatal', role: 'alert', text: `The rack could not start: ${error?.message ?? error}. Reload the page; your saved rack and project are untouched.` }));
  });
  await ready.catch(() => {});
  return api;
}
