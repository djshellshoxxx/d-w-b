/** Shared audio synthesis for live playback and offline export. */
const noiseBuffers = new WeakMap();

// Opt-in routing seam (rack). With `options.routed === true` nothing is wired to
// the destination or to the master bus: voices land on per-source buses
// (`graph.sources`: one per project track plus 'click' and 'media') and the
// channel strips / master are exposed through `graph.routing` so a router can
// patch them. Without the option the graph is exactly the historical one.
export const ROUTED_BUS_NAMES = Object.freeze(['click', 'media']);

/** Node a voice for `trackId` should connect to ('keys', 'drums', ...). */
export function voiceBus(graph, trackId) {
  return graph.sources ? graph.sources.get(trackId) : graph.channels.get(trackId).input;
}

/** Node the metronome click connects to. */
export function clickBus(graph) {
  return graph.sources ? graph.sources.get('click') : graph.master;
}

/** Node media-mix playback connects to. */
export function mediaBus(graph) {
  return graph.sources ? graph.sources.get('media') : graph.master;
}

function createRoutedGraph(context, project, meter) {
  const master = context.createGain();
  let analyser = null;
  if (meter) {
    analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    master.connect(analyser);
  }
  const channels = new Map();
  const sources = new Map();
  const strips = new Map();
  for (const track of project.tracks) {
    const gain = context.createGain();
    const pan = context.createStereoPanner();
    gain.connect(pan);
    let channelAnalyser = null;
    if (meter) {
      channelAnalyser = context.createAnalyser();
      channelAnalyser.fftSize = 1024;
      pan.connect(channelAnalyser);
    }
    const output = channelAnalyser ?? pan;
    channels.set(track.id, { input: gain, gain, pan, analyser: channelAnalyser, output });
    strips.set(track.id, { input: gain, output });
    sources.set(track.id, context.createGain());
  }
  for (const name of ROUTED_BUS_NAMES) sources.set(name, context.createGain());
  const graph = { master, channels, analyser, routed: true, sources, externalSolo: false };
  graph.routing = {
    context,
    sources,
    strips,
    master: { input: master, output: analyser ?? master },
    // A router that owns extra channels reports their solo state here so solo
    // stays global; `refreshMix` is assigned by the engine.
    setExternalSolo(value) {
      graph.externalSolo = value === true;
      graph.routing.refreshMix?.();
    },
    refreshMix: null,
  };
  updateMix(context, graph, project, false);
  return graph;
}

/** Release every connection of a graph (used when the engine swaps graphs). */
export function disposeGraph(graph) {
  if (!graph) return;
  const nodes = [graph.master, graph.analyser];
  for (const channel of graph.channels.values()) nodes.push(channel.gain, channel.pan, channel.analyser);
  for (const node of graph.sources?.values() ?? []) nodes.push(node);
  for (const node of nodes) {
    try { node?.disconnect(); } catch { /* Already disconnected. */ }
  }
}

export function createGraph(context, project, meter = false, options = undefined) {
  if (options?.routed === true) return createRoutedGraph(context, project, meter);
  const master = context.createGain();
  const channels = new Map();
  let analyser = null;
  if (meter) {
    analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    master.connect(analyser);
    analyser.connect(context.destination);
  } else master.connect(context.destination);
  for (const track of project.tracks) {
    const gain = context.createGain();
    const pan = context.createStereoPanner();
    gain.connect(pan);
    let channelAnalyser = null;
    if (meter) {
      channelAnalyser = context.createAnalyser();
      channelAnalyser.fftSize = 1024;
      pan.connect(channelAnalyser);
      channelAnalyser.connect(master);
    } else pan.connect(master);
    channels.set(track.id, { input: gain, gain, pan, analyser: channelAnalyser });
  }
  const graph = { master, channels, analyser };
  updateMix(context, graph, project, false);
  return graph;
}

export function updateMix(context, graph, project, smooth = true) {
  const now = context.currentTime;
  const set = (parameter, value) => {
    parameter.cancelScheduledValues(now);
    // A suspended clock has no audible transition to preserve. Deferring a
    // pre-play mute would leak the old gain into the first rendered frames.
    if (smooth && context.state !== 'suspended') parameter.setTargetAtTime(value, now, 0.008);
    else parameter.setValueAtTime(value, now);
  };
  const anySolo = graph.externalSolo === true || project.tracks.some(track => track.solo);
  set(graph.master.gain, project.master.gain);
  for (const track of project.tracks) {
    const channel = graph.channels.get(track.id);
    if (!channel) continue;
    set(channel.gain.gain, track.mute || (anySolo && !track.solo) ? 0 : track.gain);
    set(channel.pan.pan, track.pan);
  }
}

function noiseBuffer(context) {
  let buffer = noiseBuffers.get(context);
  if (buffer) return buffer;
  buffer = context.createBuffer(1, Math.ceil(context.sampleRate * 0.5), context.sampleRate);
  const samples = buffer.getChannelData(0);
  let seed = 0x7a319;
  for (let i = 0; i < samples.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    samples[i] = ((seed >>> 0) / 2147483648) - 1;
  }
  noiseBuffers.set(context, buffer);
  return buffer;
}

function voiceHandle(context, source, envelope, nodes, start, end) {
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const node of [source, envelope, ...nodes]) node.disconnect();
  };
  source.addEventListener('ended', cleanup, { once: true });
  return {
    start, end,
    cancel(now = context.currentTime) {
      const gain = envelope.gain;
      // The audio clock is frozen during interruption. A fade scheduled in
      // its future would otherwise become audible when the device resumes.
      if (context.state !== 'running') {
        gain.cancelScheduledValues(now);
        gain.setValueAtTime(0, now);
        try { source.stop(now); } catch { /* Already ended. */ }
        this.end = Math.min(end, now);
        cleanup();
        return;
      }
      if (now < start) {
        gain.cancelScheduledValues(now);
        gain.setValueAtTime(0, now);
      } else {
        if (gain.cancelAndHoldAtTime) gain.cancelAndHoldAtTime(now);
        else {
          const value = gain.value;
          gain.cancelScheduledValues(now);
          gain.setValueAtTime(value, now);
        }
        gain.linearRampToValueAtTime(0, now + 0.006);
      }
      try { source.stop(now + 0.008); } catch { /* Already ended. */ }
      this.end = Math.min(end, now + 0.008);
    },
    cleanup,
  };
}

export function scheduleSynth(context, output, instrument, note, start, duration) {
  const oscillator = context.createOscillator();
  const filter = context.createBiquadFilter();
  const envelope = context.createGain();
  oscillator.type = instrument.waveform;
  oscillator.frequency.setValueAtTime(440 * 2 ** ((note.pitch - 69) / 12), start);
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(Math.min(instrument.cutoff, context.sampleRate * 0.45), start);
  filter.Q.setValueAtTime(0.6, start);
  const attack = Math.max(0.001, Math.min(instrument.attack, duration * 0.6));
  const decay = Math.min(0.05, Math.max(0.001, (duration - attack) * 0.5));
  const level = 0.22 * note.velocity;
  const end = start + duration + instrument.release + 0.01;
  envelope.gain.setValueAtTime(0, start);
  envelope.gain.linearRampToValueAtTime(level, start + attack);
  envelope.gain.linearRampToValueAtTime(level * 0.72, start + attack + decay);
  envelope.gain.setValueAtTime(level * 0.72, start + duration);
  envelope.gain.exponentialRampToValueAtTime(0.0001, end - 0.005);
  oscillator.connect(filter);
  filter.connect(envelope);
  envelope.connect(output);
  oscillator.start(start);
  oscillator.stop(end);
  return voiceHandle(context, oscillator, envelope, [filter], start, end);
}

export function scheduleDrum(context, output, hit, start) {
  const envelope = context.createGain();
  const nodes = [];
  let source;
  let duration;
  let level;
  if (hit.voice === 'kick') {
    source = context.createOscillator();
    source.type = 'sine';
    source.frequency.setValueAtTime(145, start);
    source.frequency.exponentialRampToValueAtTime(44, start + 0.12);
    duration = 0.32;
    level = 0.7;
    source.connect(envelope);
  } else {
    source = context.createBufferSource();
    source.buffer = noiseBuffer(context);
    const filter = context.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.setValueAtTime(hit.voice === 'snare' ? 1400 : 6500, start);
    source.connect(filter);
    filter.connect(envelope);
    nodes.push(filter);
    duration = hit.voice === 'snare' ? 0.19 : 0.075;
    level = hit.voice === 'snare' ? 0.36 : 0.16;
  }
  const end = start + duration;
  envelope.gain.setValueAtTime(0, start);
  envelope.gain.linearRampToValueAtTime(level * hit.velocity, start + 0.002);
  envelope.gain.exponentialRampToValueAtTime(0.0001, end - 0.002);
  envelope.connect(output);
  source.start(start);
  source.stop(end);
  return voiceHandle(context, source, envelope, nodes, start, end);
}

export function scheduleClick(context, output, accent, start) {
  const oscillator = context.createOscillator();
  const envelope = context.createGain();
  oscillator.frequency.setValueAtTime(accent ? 1400 : 950, start);
  envelope.gain.setValueAtTime(0.1, start);
  envelope.gain.exponentialRampToValueAtTime(0.0001, start + 0.04);
  oscillator.connect(envelope);
  envelope.connect(output);
  oscillator.start(start);
  oscillator.stop(start + 0.045);
  return voiceHandle(context, oscillator, envelope, [], start, start + 0.045);
}

export function encodeWav(buffer, { pcm16Input = false } = {}) {
  const channels = buffer.numberOfChannels;
  const dataLength = buffer.length * channels * 2;
  const bytes = new ArrayBuffer(44 + dataLength);
  const view = new DataView(bytes);
  const writeText = (offset, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeText(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeText(8, 'WAVE');
  writeText(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeText(36, 'data');
  view.setUint32(40, dataLength, true);
  const channelData = Array.from({ length: channels }, (_, index) => buffer.getChannelData(index));
  let offset = 44;
  for (let sample = 0; sample < buffer.length; sample++) {
    for (let channel = 0; channel < channels; channel++) {
      const input = channelData[channel][sample];
      if (!Number.isFinite(input)) throw new Error(`WAV export received a non-finite sample at frame ${sample}, channel ${channel}.`);
      const value = Math.max(-1, Math.min(1, input));
      // Decoded PCM16 already uses 1/32768 units, including positive samples.
      const code = pcm16Input ? Math.min(32767, Math.round(value * 32768)) : value < 0 ? value * 0x8000 : value * 0x7fff;
      view.setInt16(offset, code, true);
      offset += 2;
    }
  }
  return new Blob([bytes], { type: 'audio/wav' });
}
