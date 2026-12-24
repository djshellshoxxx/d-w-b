// Mixer adapter: the rack's 8-channel line mixer. Channels 1..n bind, in order,
// to the project tracks (keys, drums) so the existing mixer tool, project faders
// and engine meters keep working; remaining channels are plain local strips.
// Solo is global across both kinds, except that it never silences the attached mix
// (the engine and the WAV export always play it). Aux sends tap the post-fader
// channel sum (never the returns, so send->effect->return cannot loop). MIT.
//
// The engine has one set of project strips and one master, so only one mixer may
// hold them: the runtime gives `routing` to the first mixer in the rack. Every
// other mixer gets null and is a separate console with its own strips, master and solo.
//
// Source of truth: for bound channels and the master fader the PROJECT owns the
// value (its AudioParams are driven by the engine). Rack param changes for them
// are forwarded through services.setTrack(trackId, patch) / services.setMaster(v)
// and are otherwise ignored here, so the two can never fight over one AudioParam.
import { asSwitch, createGate, descriptorPorts, levelToGain, paramTable, slew } from './common.js';
import { clamp, createMeter, createPortNode, dict, finiteOr, safeDisconnect } from '../util.js';

const DEFAULT_CHANNELS = 8;
const MAX_CHANNELS = 16;

function isAnalyser(node) {
  return node && typeof node.getFloatTimeDomainData === 'function';
}

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export function createMixerAdapter(context, device, services = {}) {
  const descriptor = services.descriptor ?? null;
  const declared = descriptorPorts(descriptor, 'in').filter(p => /^ch\d+$/.test(p.id)).map(p => p.id);
  const channelIds = declared.length ? declared.slice(0, MAX_CHANNELS)
    : Array.from({ length: DEFAULT_CHANNELS }, (_, i) => `ch${i + 1}`);
  const hasAux = descriptor ? descriptor.ports.some(p => p.id === 'aux1-send') : true;

  const chSum = context.createGain();
  const bus = context.createGain();
  chSum.connect(bus);
  const returns = [];
  for (const n of hasAux ? [1, 2] : []) {
    const jack = createPortNode(context, 2);
    const gain = context.createGain();
    gain.gain.value = levelToGain(finiteOr(device?.params?.[`aux${n}-return`], 0.5));
    jack.connect(gain);
    gain.connect(bus);
    returns.push({ n, jack, gain });
  }

  // Own master only when the engine's routed master is unavailable.
  let ownMaster = null;
  let meterOut = null;
  let masterLevel = finiteOr(device?.params?.master, 0.7);
  let routing = services.routing ?? null;
  const createOwnMaster = () => {
    const gain = context.createGain();
    gain.gain.value = masterLevel;
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    gain.connect(analyser);
    ownMaster = { gain, analyser };
  };
  if (!routing) createOwnMaster();

  const bypass = createGate(context, true);
  const hpBypass = createGate(context, true);
  const masterOut = createPortNode(context, 2);
  const phonesOut = createPortNode(context, 2);
  const hp = context.createGain();
  hp.gain.value = levelToGain(finiteOr(device?.params?.['hp-level'], 0.6));
  bypass.node.connect(masterOut);
  hp.connect(hpBypass.node);
  hpBypass.node.connect(phonesOut);

  const sends = [];
  for (const n of hasAux ? [1, 2] : []) {
    const gain = context.createGain();
    const jack = createPortNode(context, 2);
    const gate = createGate(context, true);
    chSum.connect(gain);
    gain.connect(gate.node);
    gate.node.connect(jack);
    sends.push({ n, jack, gate, gain });
  }

  const inputs = dict();
  const channels = channelIds.map((id, index) => ({
    id, n: index + 1, trackId: null, jack: null, strip: null, gain: null, pan: null, tap: null,
    value: { gain: 0.7, pan: 0, mute: false, solo: false },
  }));
  const meterMap = new Map();
  let mediaChannels = [];
  let projectSolo = false;
  let lastExternalSolo = null;
  let masterConnected = null;
  let tracks = [];

  const unbindChannel = channel => {
    if (channel.strip) safeDisconnect(channel.strip.output, chSum);
    if (channel.tap && channel.tapSource) safeDisconnect(channel.tapSource, channel.tap);
    if (channel.jack && !channel.strip) {
      for (const node of [channel.jack, channel.gain, channel.pan]) safeDisconnect(node);
      safeDisconnect(channel.pan, channel.tap);
    }
    channel.strip = null;
    channel.trackId = null;
    channel.tap = null;
    channel.tapSource = null;
    channel.jack = null;
    channel.gain = null;
    channel.pan = null;
  };

  const bindChannel = channel => {
    const track = tracks[channel.n - 1];
    const strip = track && routing ? routing.strips.get(track.id) : null;
    if (strip) {
      channel.trackId = track.id;
      channel.strip = strip;
      channel.jack = strip.input;
      strip.output.connect(chSum);
      if (isAnalyser(strip.output)) channel.tap = strip.output;
      else { const m = createMeter(context, strip.output); channel.tap = m.analyser; channel.tapSource = strip.output; }
    } else {
      channel.jack = createPortNode(context, 1); // like the project strips: a mono source keeps the mono pan law
      channel.gain = context.createGain();
      channel.pan = context.createStereoPanner();
      channel.jack.connect(channel.gain);
      channel.gain.connect(channel.pan);
      channel.pan.connect(chSum);
      const m = createMeter(context, channel.pan);
      channel.tap = m.analyser;
      channel.tapSource = channel.pan;
    }
    inputs[channel.id] = channel.jack;
    meterMap.set(channel.id, channel.tap);
  };

  const connectMaster = () => {
    if (masterConnected) {
      safeDisconnect(bus, masterConnected.input);
      safeDisconnect(masterConnected.output, bypass.node);
      safeDisconnect(masterConnected.output, hp);
    }
    const master = routing ? routing.master : { input: ownMaster.gain, output: ownMaster.analyser };
    masterConnected = master;
    bus.connect(master.input);
    master.output.connect(bypass.node);
    master.output.connect(hp);
    meterOut = isAnalyser(master.output) ? master.output : createMeter(context, master.output).analyser;
    adapter.meter = meterOut;
  };

  const applyLocal = () => {
    const extraSolo = channels.some(c => !c.strip && c.value.solo);
    const anySolo = extraSolo || projectSolo;
    for (const c of channels) {
      if (c.strip) continue;
      const silent = c.value.mute || (anySolo && !c.value.solo && !mediaChannels.includes(c.id));
      slew(context, c.gain.gain, silent ? 0 : c.value.gain);
      slew(context, c.pan.pan, c.value.pan);
    }
    if (routing && lastExternalSolo !== extraSolo) {
      lastExternalSolo = extraSolo;
      routing.setExternalSolo(extraSolo);
    }
  };

  const bindAll = () => {
    tracks = services.getProject?.()?.tracks ?? [];
    projectSolo = Boolean(routing) && tracks.some(t => t.solo);
    for (const c of channels) bindChannel(c);
    connectMaster();
    applyLocal();
  };

  const channelSetters = {};
  for (const c of channels) {
    const forward = patch => { if (c.trackId) services.setTrack?.(c.trackId, patch); };
    channelSetters[`gain${c.n}`] = v => { c.value.gain = clamp(Number(v), 0, 1); if (c.trackId) forward({ gain: c.value.gain }); else applyLocal(); };
    channelSetters[`pan${c.n}`] = v => { c.value.pan = clamp(Number(v), -1, 1); if (c.trackId) forward({ pan: c.value.pan }); else applyLocal(); };
    channelSetters[`mute${c.n}`] = v => { c.value.mute = asSwitch(v); if (c.trackId) forward({ mute: c.value.mute }); else applyLocal(); };
    channelSetters[`solo${c.n}`] = v => { c.value.solo = asSwitch(v); if (c.trackId) forward({ solo: c.value.solo }); else applyLocal(); };
  }
  for (const r of returns) {
    channelSetters[`aux${r.n}-return`] = v => slew(context, r.gain.gain, levelToGain(Number(v)));
  }
  channelSetters['hp-level'] = v => slew(context, hp.gain, levelToGain(Number(v)));
  channelSetters.master = v => {
    masterLevel = clamp(Number(v), 0, 1);
    if (routing) services.setMaster?.(masterLevel);
    else if (ownMaster) slew(context, ownMaster.gain.gain, masterLevel);
  };

  const outputs = dict();
  outputs['master-out'] = masterOut;
  outputs.headphone = phonesOut;
  for (const s of sends) outputs[`aux${s.n}-send`] = s.jack;
  for (const r of returns) inputs[`aux${r.n}-return`] = r.jack;

  const adapter = {
    inputs,
    outputs,
    params: paramTable(channelSetters),
    meter: null,
    meters: meterMap,
    portOrder: {
      in: [...channelIds, ...returns.map(r => `aux${r.n}-return`)],
      out: ['master-out', ...sends.map(s => `aux${s.n}-send`), 'headphone'],
    },
    /** Re-attach to a rebuilt engine graph (or detach with null). */
    bind(next) {
      for (const c of channels) unbindChannel(c);
      routing = next ?? null;
      if (!routing && !ownMaster) createOwnMaster();
      if (routing && ownMaster) { safeDisconnect(ownMaster.gain); ownMaster = null; }
      lastExternalSolo = null;
      bindAll();
    },
    /**
     * This mixer is being removed and another one takes the project strips now: they enter the shared master once. The
     * master still leaves through this unit's cables too until they have faded out (8 ms).
     */
    releaseStrips() {
      for (const c of channels) if (c.strip) safeDisconnect(c.strip.output, chSum);
      lastExternalSolo = false; // The engine's solo flag now belongs to the next mixer.
    },
    /** Channel ids that carry the attached mix and nothing else. */
    setMediaChannels(ids) {
      if (ids.join() === mediaChannels.join()) return;
      mediaChannels = ids;
      applyLocal();
    },
    /** Called with the validated project whenever it changes (solo awareness). */
    onProject(project) {
      tracks = project?.tracks ?? tracks;
      const solo = Boolean(routing) && tracks.some(t => t.solo);
      if (solo !== projectSolo) { projectSolo = solo; applyLocal(); }
    },
    setBypassed(value) {
      const open = value !== true;
      bypass.set(open);
      hpBypass.set(open);
      for (const s of sends) s.gate.set(open);
    },
    dispose() {
      for (const c of channels) unbindChannel(c);
      if (masterConnected) {
        safeDisconnect(bus, masterConnected.input);
        safeDisconnect(masterConnected.output, bypass.node);
        safeDisconnect(masterConnected.output, hp);
      }
      if (routing && lastExternalSolo) routing.setExternalSolo(false);
      const nodes = [chSum, bus, hp, masterOut, phonesOut, bypass.node, hpBypass.node];
      for (const r of returns) nodes.push(r.jack, r.gain);
      for (const s of sends) nodes.push(s.jack, s.gate.node, s.gain);
      for (const node of nodes) safeDisconnect(node);
      if (ownMaster) { safeDisconnect(ownMaster.gain); safeDisconnect(ownMaster.analyser); }
    },
  };
  bindAll();
  return adapter;
}
