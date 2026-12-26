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
import { RackStore, downloadRackFile, rackBackupDownload } from './store.js';
import { RackView } from './ui/chassis.js';
import { CloseupManager } from './ui/closeup.js';
import { h } from './ui/kit.js';
import { setProp, setText } from './ui/dom.js';
import { renderFront, preloadFronts } from './devices/index.js';
import { RackModel, chooseDomain, focusDomain, RACK_HELD_MESSAGE } from './app/rack-model.js';
import { SessionHost } from './app/session-host.js';
import { AudioHost } from './app/audio-host.js';
import { TrayModel, StatusTray } from './app/status-tray.js';
import { StudioDialog } from './app/panels.js';
import { createActions, toolOfKind, collectActionNames } from './app/actions.js';
import { RackSyncHost } from './app/rack-sync.js';
import { createOverlayCache, routeCommand, isTransientCommand, freshState } from './app/mappings.js';
import { buildLive } from './app/live.js';
import { getKind } from './core/device-kinds.js';

const POLL_MS = 100;
const SEQUENCE_STEP_MS = 140;
const INFO_MS = 8000;
const RACK_WAIT_NOTICE_MS = 1500;
const RACK_RETRY_MS = 2000;
const BLOCKED_MESSAGE = 'This page is read-only because the saved project of its session was not opened. Claim control to try again.';
const MODIFIERS = ['shiftKey', 'metaKey', 'ctrlKey', 'altKey'];

/** localStorage when the browser allows it (it can throw), else null. */
function safeLocalStorage(win) {
  try { return win.localStorage ?? null; } catch { return null; }
}

/** Offer text as a download. */
function downloadText(doc, { text, filename, type }) {
  const url = URL.createObjectURL(new Blob([text], { type }));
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
  let saving = false;
  store.addEventListener('status', event => {
    const { state } = event.detail;
    if (saving && (state === 'ready' || state === 'dirty')) for (const code of ['save-failed', 'rack-unsaved']) tray.clear(code); // a save went through
    saving = state === 'saving';
  });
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
  // Rack write access follows session ownership. Without Web Locks there is nothing to follow.
  const locks = Boolean(win.navigator?.locks);
  let taking = null;
  let slowTake = false;
  let releasing = false;
  let handingBack = false;
  let retryTimer = 0;
  let unreadTimer = 0;
  let popOutKey = false;
  let noticeTimer = 0;
  const standing = { viewer: false };

  // ------------------------------------------------------------------ shell
  const undoButton = h('button', { type: 'button', id: 'rack-undo', text: 'Undo', title: 'Undo applies to the focused domain: rack structure when focus is on cabling, dock, menus or rear panels; otherwise the last edit you made.' });
  const redoButton = h('button', { type: 'button', id: 'rack-redo', text: 'Redo' });
  const studioButton = h('button', { type: 'button', id: 'studio-open', text: 'Studio', 'aria-haspopup': 'dialog' });
  const ownerBadge = h('span', { id: 'owner-badge', class: 'dwb-bar__owner', role: 'status', text: 'Starting' });
  const bar = h('header', { class: 'dwb-bar' },
    h('a', { class: 'cdl-home dwb-bar__cdl', href: 'https://djshellshoxxx.github.io/circuitdriftlabs/', rel: 'noreferrer', 'aria-label': 'Circuit Drift Labs', title: 'Circuit Drift Labs' }, h('img', { src: new URL('../cdl-mark.svg', import.meta.url).href, alt: '', width: '24', height: '24' })),
    h('span', { class: 'dwb-bar__brand', text: 'dæwæb' }), undoButton, redoButton, studioButton, ownerBadge);
  const trayHost = h('div', { class: 'dwb-tray-host' });
  const rackEl = h('main', { id: 'rack', tabindex: '-1' });
  const shell = h('div', { class: 'dwb-shell' }, bar, trayHost, rackEl);
  mount.append(shell);
  const trayView = new StatusTray(trayHost, tray, { onAction: id => { if (id === 'claim') claim(); } });

  // ------------------------------------------------------------------ helpers
  const owner = () => session.owner;
  const shown = () => overlay(model.state, owner() ? session.project : null);
  const rackWritable = () => model.writable;
  const post = (message, severity = 'info', code = 'notice') => {
    tray.post({ code, slot: code === 'notice' ? 'notice' : undefined, severity, message });
    if (code === 'notice') win.clearTimeout(noticeTimer); // it ran for the message that this one replaces
    if (code === 'notice' && severity === 'info') {
      noticeTimer = win.setTimeout(() => tray.clear('notice'), INFO_MS);
    }
  };
  const announce = text => view?.announce(text);

  function collectLive(state) {
    const c = session.controller;
    const running = owner();
    const context = audio.context ? { state: audio.context.state, sampleRate: audio.context.sampleRate, baseLatency: audio.context.baseLatency } : null;
    return buildLive({
      state,
      project: running ? session.project : null,
      stats: running ? session.stats() : null,
      meters: audio.readMeters(),
      context,
      session: {
        ownerOnline: running, can: session.can(), entries: session.peers(), save: { text: c.saveStatus, dirty: Boolean(c.dirty) },
        canUndo: undoState('undo') !== null, canRedo: undoState('redo') !== null, attachedMix: Boolean(c.hasAttachedMix), midiPerSec: session.midiRate()
      },
      ui: { nightMode: uiState.nightMode, powerSequence: uiState.sequenceStep, sequencer: uiState.sequencer },
      mic: audio.micStatus(),
      exportState: exportInfo.state,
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
    setProp(undoButton, 'disabled', undoState('undo') === null);
    setProp(redoButton, 'disabled', undoState('redo') === null);
    // An owner is not ready until its rack is, except when the wait is long enough to be reported.
    setText(ownerBadge, !session.ready || (owner() && taking && !slowTake) ? 'Starting' : owner() ? 'Session owner' : 'Viewer (read-only)');
    setProp(mount.dataset, 'owner', owner() ? '1' : '0');
    setProp(mount.dataset, 'readonly', session.ready && !(owner() && rackWritable()) ? '1' : '0');
    setProp(mount.dataset, 'night', uiState.nightMode ? '1' : '0');
    const target = workspaceTarget('bridge', sessionId);
    if (owner()) setProp(win, 'name', target); else if (win.name === target) win.name = '';
    const viewer = session.ready && !owner() && (session.controller.recoveryBlocked ? 'blocked' : 'viewer');
    if (viewer !== standing.viewer) {
      standing.viewer = viewer;
      tray.clear('read-only');
      if (viewer) tray.post({ code: 'read-only', severity: 'warning', message: `${viewer === 'blocked' ? `The saved project of session "${sessionId}" was not opened.` : `Another Bridge page owns session "${sessionId}".`} This page is read-only.`, action: { id: 'claim', label: 'Claim control' } });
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
    if (plugins?.unsaved) await plugins.persistAll({ includeOpen: true }); // an edit still on its way into the rack is the newest one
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
    // While starting, the values shown for the project are not the project's yet, so changes to those controls have to wait.
    const route = routeCommand(command, model.state, owner() || model.starting ? session.project : null);
    try {
      if (route.project.length) {
        if (!owner()) {
          const error = new Error(session.ready ? 'This page is read-only: another Bridge page owns this session. Claim control to edit.' : 'The session is still starting, so this control cannot be changed yet. Try again in a moment.');
          error.code = 'read-only';
          throw error;
        }
        for (const part of route.project) session.edit(part.command, part.key);
        lastDomain = 'project';
      }
      if (route.rack) {
        const applied = model.apply(route.rack, meta);
        if (applied.changed && !applied.transient) lastDomain = 'rack';
      }
    } catch (error) {
      if (error?.code === 'read-only' && session.controller.recoveryBlocked) error.message = BLOCKED_MESSAGE; // no other page is the reason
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
    plugins?.setRuntime?.(audio.phase === 'ready' ? audio.runtime : null);
    schedulePaint({ poll: true });
  });
  audio.addEventListener('error', event => post(`Audio could not start: ${event.detail?.message ?? 'unknown error'}`, 'error', 'audio-failed'));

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
    popOutRequested: () => popOutKey
  });

  /** Report an import or reset, and the backup only when there is one. */
  function replaced(done, { saved, backup }) {
    if (saved) post(backup ? `${done} The previous rack was kept as a backup.` : done, 'info');
    else post(`${done} It is not saved yet and there is no backup of the previous rack. Undo brings that rack back.`, 'warning', 'rack-unsaved');
  }

  const rackTools = {
    writable: rackWritable,
    // Plugins keep their settings to themselves until asked: bring the rack up to date before it is written out or replaced.
    exportFile: async () => {
      await plugins?.persistAll({ includeOpen: true });
      downloadRackFile(model.state);
      if (plugins?.unsaved) post('Rack file downloaded without the latest plug-in changes: audio is suspended, or the plug-in state is too large to store.', 'warning');
      else post('Rack file downloaded.', 'info');
    },
    importFile: async file => {
      await plugins?.persistAll({ includeOpen: true });
      const result = await model.importFile(file);
      replaced(result.migrated ? 'Rack imported and migrated.' : 'Rack imported.', result);
    },
    reset: async () => {
      if (!win.confirm('Reset the rack to the default layout? The current rack is kept as a backup and Undo brings it back.')) return;
      await plugins?.persistAll({ includeOpen: true });
      replaced('Rack reset to the default layout.', await model.resetToDefault());
    },
    backups: () => store.listBackups(),
    downloadBackup: async slot => {
      const backup = await store.readBackup(slot);
      if (!backup) throw new Error('That backup is no longer available.');
      downloadText(doc, rackBackupDownload(slot, backup.text));
    },
    status: () => (model.starting ? 'starting' : `${store.status.state}${rackWritable() ? '' : ' (read-only)'}`),
    syncStats: () => ({ running: Boolean(sync?.running), ...(sync?.stats ?? { peers: 0, commands: 0 }) })
  };

  // ------------------------------------------------------------------ session ownership
  async function claim() {
    await session.perform(() => session.controller.claim(), { name: 'claim', exclusive: true });
    await afterOwnership();
  }

  async function afterOwnership() {
    if (!owner()) { handRackBack(); return; }
    if (!rackWritable()) await takeRack();
    if (owner() && rackWritable()) for (const code of ['read-only-edit', 'rack-release']) tray.clear(code); // no longer true
    readAgain();
    if (win.navigator?.userActivation?.hasBeenActive) gesture();
    paint({ poll: true });
  }

  /** Wait for the rack lock and load what its previous holder saved. Concurrent callers share one wait. */
  function takeRack() {
    if (taking) return taking;
    releasing = false; // taking over supersedes a handover that is still saving
    const notice = win.setTimeout(() => {
      slowTake = true;
      post(RACK_HELD_MESSAGE, 'warning', 'rack-wait');
      schedulePaint();
    }, RACK_WAIT_NOTICE_MS);
    const attempt = taking = model.takeOver()
      .catch(error => { if (!destroyed) post(error?.message ?? 'The rack could not be reloaded.', 'error', 'rack-reload'); })
      .finally(() => {
        win.clearTimeout(notice);
        tray.clear('rack-wait');
        slowTake = false;
        if (taking === attempt) taking = null;
      });
    return attempt;
  }

  /**
   * A page that does not own the session must not keep the rack lock: the owner is waiting for it. A page that has just
   * started as a viewer never had it, and only stops taking edits.
   */
  function handRackBack() {
    if (!locks || !session.ready || destroyed || releasing || !(store.writer || taking || model.starting)) return;
    releasing = true;
    taking = null;
    // The last thing each plugin reported goes into the rack while this page can still write it.
    handingBack = true;
    try { plugins?.persistNow(); } finally { handingBack = false; }
    model.release()
      .then(() => { tray.clear('rack-release'); }, error => {
        if (owner()) return; // taken back meanwhile: nothing is being handed over
        if (error?.code === 'conflict') {
          tray.clear('rack-release');
          post('Another page saved a newer rack, so the last rack changes of this page are not saved. Export the rack file here to keep them; Claim control replaces them with the newer rack.', 'error', 'rack-release');
          return;
        }
        post(`${error?.message ?? 'The rack could not be saved.'} The rack has not been handed over.`, 'error', 'rack-release');
        win.clearTimeout(retryTimer);
        retryTimer = win.setTimeout(() => { if (!owner()) handRackBack(); }, RACK_RETRY_MS);
      })
      .finally(() => { releasing = false; });
  }

  // ------------------------------------------------------------------ boot sequence
  const ready = (async () => {
    // Read only: the lock is taken after the session lock is won, so two pages cannot split the two.
    await Promise.all([model.load({ write: !locks }), preloadFronts().catch(() => {})]);
    try {
      const host = await import('./devices/plugin-controller.js');
      plugins = new host.PluginController({
        // While the rack is handed back nothing may paint: that ends the audio, and with it what the next plugin still holds.
        runtime: null, getState: () => model.state, dispatch: (command, meta) => (handingBack ? model.apply(command, meta) : dispatch(command, meta)),
        services: { confirm: async message => win.confirm(String(message)), canStore: () => (owner() || handingBack) && rackWritable(), applyRack: () => paint(), onStored: () => { model.flush().catch(() => {}); } }
      });
      plugins.on?.('status', () => schedulePaint({ poll: true }));
    } catch {
      plugins = null;
      post('Plug-in hosting is not available in this build.', 'info', 'plugins-missing');
    }
    closeup = new CloseupManager({ root: mount, background: shell, session: sessionId,
      onBlocked: title => post(`The browser blocked the pop-out window of ${title}. Open it from the rack and choose Pop out again.`, 'warning') });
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
        return dispatch(command, { label: 'Remote edit' });
      }
    });
    sync.start();
    paint({ poll: true });
    studio.render();
    await session.start();
    tray.clear('read-only-edit'); // until here it said that the session is still starting
    await afterOwnership();
    paint({ poll: true });
  })();

  // ------------------------------------------------------------------ wiring
  model.addEventListener('change', event => {
    // The rack on screen is the stored one again, or is being saved: none of these is true any more.
    if (event.detail.reason === 'load' && !model.unread) {
      for (const code of ['storage-unavailable', 'save-failed', 'rack-unsaved']) tray.clear(code);
      // While there was none to read, the old Effects layout may have taken its place.
      for (const code of ['legacy-migrated', 'legacy-invalid', 'legacy-unreadable']) if (!model.loaded.warnings.some(item => item.code === code)) tray.clear(code);
    }
    readAgain();
    schedulePaint();
  });
  /**
   * While the stored rack cannot be read, edits stay in this page only: keep trying, so that they get saved. Also before
   * the first one, because the rack on screen may not be the stored one.
   */
  function readAgain() {
    if (unreadTimer || destroyed || !model.unread || !rackWritable()) return;
    unreadTimer = win.setTimeout(() => {
      unreadTimer = 0;
      if (rackWritable() && !destroyed) model.takeOver().catch(() => {}).finally(readAgain);
    }, RACK_RETRY_MS);
  }
  model.addEventListener('save-error', event => post(event.detail?.message ?? 'The rack could not be saved.', 'error', 'save-failed'));
  model.addEventListener('discarded', event => post(event.detail, 'warning', 'rack-discarded'));
  // The rack first: a page that lost the session stores what its plugins hold, and ending the audio drops that.
  session.addEventListener('change', () => { afterOwnership().catch(() => {}); audio.checkOwnership(); schedulePaint({ poll: true }); });
  session.addEventListener('peers', () => schedulePaint({ poll: true }));
  session.addEventListener('midi', () => studio?.render());
  session.addEventListener('busy', () => schedulePaint());
  session.addEventListener('notice', event => post(event.detail.message, event.detail.severity));
  session.addEventListener('settled', event => {
    if (event.detail.name === 'exportWav') exportInfo.state = event.detail.ok ? 'done' : 'error';
  });
  session.addEventListener('busy', () => { if (session.isPending('exportWav')) exportInfo.state = 'rendering'; });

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
    if (doc.visibilityState !== 'hidden') { startPolling(); paint({ poll: true }); return; }
    win.clearInterval(timer);
    timer = 0;
    // The last moment a mobile page is sure to get: store what the plugins last reported at once, then what they answer now.
    plugins?.persistNow();
    model.flush().catch(() => {});
    plugins?.persistAll({ includeOpen: true }).catch(() => {});
  };
  doc.addEventListener('visibilitychange', onVisibility);
  if (doc.visibilityState !== 'hidden') startPolling();

  win.addEventListener('beforeunload', event => {
    plugins?.persistNow();
    // A write that has started is not safe yet: leaving now would abort it, although nothing is pending any more.
    if (session.hasUnsavedWork() || model.dirty || store.status.state === 'saving' || plugins?.unsaved) { event.preventDefault(); event.returnValue = ''; }
  });
  win.addEventListener('pagehide', () => {
    destroyed = true;
    win.clearInterval(timer);
    win.clearInterval(sequenceTimer);
    win.clearTimeout(retryTimer);
    win.clearTimeout(unreadTimer);
    sync?.stop();
    closeup?.destroy();
    plugins?.dispose(); // stores the plugin settings, so before the audio, the session and the rack store go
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
    flush: () => model.flush(),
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
