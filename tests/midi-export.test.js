import test from 'node:test';
import assert from 'node:assert/strict';
import { createProject } from '../src/core/project.js';
import { encodePatternMidi } from '../src/core/midi-export.js';

function readTracks(midi) {
  const bytes = Buffer.from(midi);
  assert.equal(bytes.subarray(0, 14).toString('hex'), '4d546864000000060001000301e0');
  let offset = 14;
  const tracks = [];
  while (offset < bytes.length) {
    assert.equal(bytes.toString('ascii', offset, offset + 4), 'MTrk');
    const size = bytes.readUInt32BE(offset + 4);
    const payload = bytes.subarray(offset + 8, offset + 8 + size);
    assert.equal(payload.length, size);
    tracks.push(payload);
    offset += size + 8;
  }
  assert.equal(tracks.length, 3);
  return tracks;
}

test('MIDI carries meter, tempo, blank bars, and General MIDI percussion', () => {
  const project = createProject();
  project.notes = [];
  project.transport.beatsPerBar = 5;
  project.transport.bpm = 150;
  project.drums = [
    { beat: 0, voice: 'kick', velocity: 1 },
    { beat: 0, voice: 'hat', velocity: 0.5 },
    { beat: 1, voice: 'snare', velocity: 0.75 },
  ];
  const [meta, keys, drums] = readTracks(encodePatternMidi(project));
  // 400000 microseconds/quarter, 5/4, end after 3840 ticks independently of meter.
  assert.equal(meta.toString('hex'), '00ff5103061a8000ff5804050218089e00ff2f00');
  assert.equal(keys.toString('hex'), '00ff03044b6579739e00ff2f00');
  assert.equal(drums.toString('hex'), '00ff03054472756d73' +
    '0099247f00992a407889240000892a00826899265f788926009928ff2f00');
});

test('MIDI retriggers repeated pitches, combines coincident starts and preserves tails beyond the pattern', () => {
  const project = createProject();
  project.drums = [];
  project.notes = [
    { id: 'end', pitch: 84, beat: 7.75, duration: 1.5, velocity: 1 },
    { id: 'long', pitch: 60, beat: 0, duration: 4, velocity: 1 },
    { id: 'next', pitch: 60, beat: .5, duration: .25, velocity: .8 },
    { id: 'near', pitch: 60, beat: .5001, duration: 1, velocity: .5 },
  ];
  const unchanged = structuredClone(project);
  const [meta, keys, drums] = readTracks(encodePatternMidi(project));
  // Key is released at 240 just before its retrigger, then at 720. Last note
  // sustains from tick 3720 through 4440; no stale release follows a retrigger.
  assert.equal(keys.toString('hex'), '00ff03044b65797300903c7f8170803c0000903c66' +
    '8360803c00973890547f855080540000ff2f00');
  for (const track of [meta, drums]) assert.equal(track.subarray(-5).toString('hex'), 'a258ff2f00');
  assert.deepEqual(project, unchanged);
});

test('MIDI validates the existing project contract before writing any track data', () => {
  const project = createProject();
  project.notes[0].pitch = 128;
  assert.throws(() => encodePatternMidi(project), /Note pitch/);
});
