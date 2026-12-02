import { PROJECT_LIMITS, validateProject } from './project.js';

const PPQN = 480;
const drumPitch = { kick: 36, snare: 38, hat: 42 };
const tick = beat => Math.round(beat * PPQN);

function variableLength(value) {
  const bytes = [value & 0x7f];
  while (value >= 128) {
    value = Math.floor(value / 128);
    bytes.unshift((value & 0x7f) | 0x80);
  }
  return bytes;
}

function performanceEvents(notes, channel) {
  // A channel has one note-off per pitch. Retrigger overlapping notes cleanly
  // and combine starts that land on the same MIDI tick after quantization.
  const unique = [];
  const pendingByPitch = new Map();
  for (const note of notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch)) {
    const prior = pendingByPitch.get(note.pitch);
    if (prior?.start === note.start) {
      prior.end = Math.max(prior.end, note.end);
      prior.velocity = Math.max(prior.velocity, note.velocity);
      continue;
    }
    if (prior) prior.end = Math.min(prior.end, note.start);
    pendingByPitch.set(note.pitch, note);
    unique.push(note);
  }
  const events = [];
  for (const note of unique) {
    events.push({ at: note.start, bytes: [0x90 | channel, note.pitch, Math.round(127 * note.velocity)] });
    events.push({ at: note.end, bytes: [0x80 | channel, note.pitch, 0] });
  }
  // Note-off (0x8n) precedes note-on (0x9n) at a shared boundary.
  return events.sort((a, b) => a.at - b.at || a.bytes[0] - b.bytes[0]);
}

function writeTrack(events, endTick) {
  const bytes = [];
  let previous = 0;
  for (const { at, bytes: message } of events) {
    bytes.push(...variableLength(at - previous), ...message);
    previous = at;
  }
  bytes.push(...variableLength(endTick - previous), 0xff, 0x2f, 0);
  return [0x4d, 0x54, 0x72, 0x6b, bytes.length >>> 24, bytes.length >>> 16 & 255,
    bytes.length >>> 8 & 255, bytes.length & 255, ...bytes];
}

function trackName(name) {
  const text = new TextEncoder().encode(name);
  return { at: 0, bytes: [0xff, 3, ...variableLength(text.length), ...text] };
}

/** SMF type 1, quarter-note timing; preserves the entire editable pattern. */
export function encodePatternMidi(value) {
  const project = validateProject(value);
  const tempo = Math.round(60_000_000 / project.transport.bpm);
  const conductor = [
    { at: 0, bytes: [0xff, 0x51, 3, tempo >>> 16, tempo >>> 8 & 255, tempo & 255] },
    { at: 0, bytes: [0xff, 0x58, 4, project.transport.beatsPerBar, 2, 24, 8] },
  ];
  const keys = performanceEvents(project.notes.map(n => ({
    start: tick(n.beat), end: tick(n.beat + n.duration), pitch: n.pitch, velocity: n.velocity,
  })), 0);
  const drums = performanceEvents(project.drums.map(hit => ({
    start: tick(hit.beat), end: tick(hit.beat + 0.25), pitch: drumPitch[hit.voice], velocity: hit.velocity,
  })), 9);
  const endTick = Math.max(tick(PROJECT_LIMITS.sequenceBeats), keys.at(-1)?.at ?? 0, drums.at(-1)?.at ?? 0);
  const name = id => trackName(project.tracks.find(track => track.id === id).name);
  return Uint8Array.from([
    0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, 3, PPQN >>> 8, PPQN & 255,
    ...writeTrack(conductor, endTick), ...writeTrack([name('keys'), ...keys], endTick),
    ...writeTrack([name('drums'), ...drums], endTick),
  ]);
}
