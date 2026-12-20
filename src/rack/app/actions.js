// Action registry: what a device button does. A unit front emits `(name, payload)`; the page maps it to a real
// behaviour (transport, project files, close-ups, microphone, plug-in host) through injected dependencies, so the map
// is testable in node. Nothing here pretends: an action the page cannot honour says so through `notice`.
// `collectActionNames` reads the names the loaded fronts can emit, so a new device action that has no handler is
// caught by a test instead of being dropped silently. MIT licence.

/** Plug-in host actions (handled by the PluginController). */
export const PLUGIN_ACTION = /^(plugin-[a-z-]+|resume-audio)$/;

const TOOL_OF_KIND = Object.freeze({
  bridge: 'bridge', sequencer: 'piano-roll', synth: 'instruments', drums: 'instruments', mixer: 'mixer', 'contour-eq': 'effects',
  'press-compressor': 'effects', 'drift-delay': 'effects', recorder: 'recorder', 'audio-editor': 'audio-editor', arranger: 'arranger', export: 'export'
});

const SNAP_STEPS = 6;
const BEATS_PER_BAR = Object.freeze({ min: 3, max: 7 });
const preview = Object.freeze({ pitch: 60, velocity: 0.8, duration: 0.5 });

/**
 * The tool page (directory name) a unit opens, or null when it has no close-up.
 * @param {string} kind device kind
 * @returns {string|null}
 */
export const toolOfKind = kind => TOOL_OF_KIND[kind] ?? null;

/**
 * Every action name the loaded device fronts can emit. Loads the lazy fronts first so the answer is complete.
 * @returns {Promise<string[]>} sorted, unique
 */
export async function collectActionNames() {
  const devices = await import('../devices/index.js');
  await devices.preloadFronts();
  const names = new Set(devices.allActions());
  try {
    const host = await import('../devices/plugin-host-front.js');
    for (const name of host.HOST_ACTIONS ?? []) names.add(name);
  } catch { /* Plug-in host fronts are optional. */ }
  return [...names].sort();
}

const isNum = value => typeof value === 'number' && Number.isFinite(value);
const pressed = payload => payload?.value === undefined || payload.value >= 0.5;

/**
 * Build the action table.
 * @param {object} deps
 * @param {object} deps.session SessionHost (`controller`, `perform`, `edit`)
 * @param {object} deps.audio AudioHost (`ensure`, `armInput`, `releaseInput`, `runtime`, `context`)
 * @param {()=>object|null} deps.plugins PluginController getter
 * @param {(device:object, options:{popOut:boolean})=>void} deps.openTool open a unit's close-up
 * @param {(section?:string)=>void} deps.openStudio open the Studio dialog
 * @param {(kind:'project'|'mix'|'bundle'|'render')=>void} deps.pickFile open the file chooser for an operation
 * @param {(which:'undo'|'redo')=>void} deps.undoRedo the one undo/redo affordance (domain rule)
 * @param {{get:Function, patch:Function, toggleNight:Function, powerSequence:Function}} deps.ui page-only unit settings
 * @param {(message:string, severity?:string)=>void} deps.notice
 * @param {()=>boolean} [deps.popOutRequested] true when the modifier key of the click that fired the action is down
 * @param {(voice:string, velocity:number)=>boolean} deps.triggerDrum play one drum voice on the drums bus
 * @returns {{run:(device:object, name:string, payload?:object)=>Promise<boolean>, names:()=>string[], has:(name:string, kind?:string)=>boolean}}
 */
export function createActions(deps) {
  const { session, audio, ui, notice } = deps;
  const controller = () => session.controller;

  const transport = (name, fn) => session.perform(fn, { name });
  // Capture user intent before the audio/module await, not afterwards. The
  // existing owner transport generation also fences peer and file replacement
  // cancellations while readiness is pending.
  const audioReady = async () => {
    const c = controller();
    const host = c.host;
    const epoch = host?.epoch;
    const generation = host?.transportGeneration;
    const project = c.project;
    const revision = c.revision;
    const ready = await audio.ensure();
    if (!ready) throw new Error('Rack audio is unavailable. Retry explicitly after audio is ready.');
    if (!session.writable || controller() !== c || c.project !== project || c.revision !== revision ||
        c.host !== host || (host && (!host.active || host.epoch !== epoch || host.transportGeneration !== generation))) {
      throw new Error('Playback intent superseded. Retry explicitly.');
    }
    return c;
  };
  const play = async () => { await (await audioReady()).play(); };
  // Toggle keys report 1 (on) or 0 (off); follow the key when it says so, else flip the project value.
  const toggleTransport = field => (device, payload) => session.edit({
    type: 'transport.set', values: { [field]: isNum(payload?.value) ? payload.value >= 0.5 : !controller().project.transport[field] }
  });
  const open = (device) => { deps.openTool(device, { popOut: Boolean(deps.popOutRequested?.()) }); return true; };

  const bridge = {
    play: () => transport('play', play),
    pause: () => transport('pause', () => controller().pause()),
    stop: () => transport('stop', () => controller().stop()),
    loop: toggleTransport('loop'),
    click: toggleTransport('metronome'),
    panic: () => transport('panic', () => controller().panic()),
    'time-sig-down': () => session.edit({ type: 'transport.set', values: { beatsPerBar: Math.max(BEATS_PER_BAR.min, controller().project.transport.beatsPerBar - 1) } }),
    'time-sig-up': () => session.edit({ type: 'transport.set', values: { beatsPerBar: Math.min(BEATS_PER_BAR.max, controller().project.transport.beatsPerBar + 1) } }),
    new: () => session.perform(() => controller().newProject(), { name: 'new', exclusive: true }),
    'open-project': () => deps.pickFile('project'),
    save: () => session.perform(() => controller().save(), { name: 'save' }),
    undo: () => deps.undoRedo('undo'),
    redo: () => deps.undoRedo('redo'),
    checkpoints: () => deps.openStudio('checkpoints'),
    'attach-mix': () => deps.pickFile('mix'),
    export: () => session.perform(() => controller().exportWav(), { name: 'exportWav' })
  };

  const sequencer = {
    'tool-select': (device, payload) => pressed(payload) && ui.patch('sequencer', { tool: 'select' }),
    'tool-draw': (device, payload) => pressed(payload) && ui.patch('sequencer', { tool: 'draw' }),
    'tool-erase': (device, payload) => pressed(payload) && ui.patch('sequencer', { tool: 'erase' }),
    snap: (device, payload) => {
      const next = isNum(payload?.snap) ? payload.snap : isNum(payload?.index) ? payload.index : ((ui.get('sequencer').snap ?? 0) + 1) % SNAP_STEPS;
      ui.patch('sequencer', { snap: Math.min(SNAP_STEPS - 1, Math.max(0, Math.round(next))) });
    },
    velocity: (device, payload) => {
      const next = isNum(payload?.velocity) ? payload.velocity : isNum(payload?.index) ? payload.index : null;
      if (next !== null) ui.patch('sequencer', { velocity: Math.min(127, Math.max(1, Math.round(next))) });
    },
    play: bridge.play,
    stop: bridge.stop,
    undo: () => session.perform(() => controller().undo(), { name: 'undo' }),
    redo: () => session.perform(() => controller().redo(), { name: 'redo' })
  };

  const byKind = {
    bridge,
    sequencer,
    synth: {
      audition: (device, payload) => {
        if (!pressed(payload)) return false;
        return session.perform(async () => {
          const c = await audioReady();
          await c.preview(preview.pitch, preview.velocity, preview.duration);
        }, { name: 'audition' });
      }
    },
    drums: {
      trigger: async (device, payload) => {
        if (!pressed(payload)) return false;
        const voice = ['kick', 'snare', 'hat'].includes(payload?.voice) ? payload.voice : null;
        if (!voice) { notice('That drum pad has no voice.', 'warning'); return false; }
        if (!session.writable) { notice('This page is a viewer; it cannot play the drums.', 'warning'); return false; }
        await audioReady();
        if (!deps.triggerDrum(voice, 0.9)) notice('Audio is not running yet. Press a key again once audio has started.', 'warning');
        return true;
      }
    },
    recorder: {
      rec: async device => {
        if (!session.writable) { notice('This page is a viewer; it cannot use the microphone.', 'warning'); return false; }
        const status = await audio.armInput(device.id);
        if (status === 'denied') notice('Microphone access was denied. Allow it in the browser to record.', 'warning');
        else if (status === 'unsupported') notice('This browser cannot capture the microphone here.', 'warning');
        else open(device);
        return true;
      },
      stop: device => { audio.releaseInput(device.id); return true; },
      play: open
    },
    power: {
      'night-mode': (device, payload) => ui.toggleNight(isNum(payload?.value) ? payload.value >= 0.5 : undefined),
      sequence: (device, payload) => ui.powerSequence(isNum(payload?.value) ? payload.value >= 0.5 : true)
    },
    export: {
      render: () => session.perform(() => controller().exportWav(), { name: 'exportWav' }),
      cancel: () => { notice('A render cannot be cancelled once it has started; it finishes within a few seconds.', 'info'); return false; }
    }
  };

  /** `open` exists on every unit that has a close-up; the Bridge's own `open` shows the Studio dialog. */
  const OPEN = (device, payload) => (pressed(payload) ? (device.kind === 'bridge' ? deps.openStudio() : open(device)) : false);

  const handlerFor = (device, name) => {
    const own = byKind[device.kind]?.[name];
    if (own) return own;
    if (name === 'open') return OPEN;
    if (PLUGIN_ACTION.test(name)) {
      return (dev, payload) => {
        const plugins = deps.plugins();
        if (!plugins) { notice('The plug-in host is not available in this build.', 'warning'); return false; }
        return plugins.handleAction(dev.id, name, payload ?? {});
      };
    }
    return null;
  };

  return {
    /**
     * Run one action of one unit. Resolves to whether the action did something; never throws.
     * @param {{id:string, kind:string}} device
     * @param {string} name
     * @param {object} [payload]
     * @returns {Promise<boolean>}
     */
    async run(device, name, payload = {}) {
      if (!device || typeof device.kind !== 'string' || typeof name !== 'string') return false;
      const handler = handlerFor(device, name);
      if (!handler) { notice(`The ${name} key is not wired on this unit.`, 'info'); return false; }
      try { return Boolean(await handler(device, payload)); } catch (error) {
        notice(error instanceof Error ? error.message : 'This action could not be completed.', 'error');
        return false;
      }
    },

    /** Every action name some unit can emit and the page can handle. */
    names() {
      const out = new Set(['open']);
      for (const table of Object.values(byKind)) for (const name of Object.keys(table)) out.add(name);
      return [...out].sort();
    },

    /**
     * Whether an action of a kind has a handler (plug-in actions and `open` count for every kind).
     * @param {string} name
     * @param {string} [kind]
     * @returns {boolean}
     */
    has(name, kind = '') {
      if (kind && byKind[kind]?.[name]) return true;
      if (!kind) return Object.values(byKind).some(table => table[name]) || name === 'open' || PLUGIN_ACTION.test(name);
      return name === 'open' || PLUGIN_ACTION.test(name);
    }
  };
}
