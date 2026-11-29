# Bridge prototype integration contract

The Bridge is the optional session owner. Piano Roll and Mixer also run independently.
Static ES modules, no production dependencies, real directory entry pages.

## Shared project (version 1)

```js
{
  format: 'daewaeb.project', version: 1, id: 'uuid', name: 'First light',
  updatedAt: 'ISO date',
  transport: { bpm: 120, beatsPerBar: 4, loop: true, loopStart: 0, loopEnd: 8, metronome: false },
  master: { gain: 0.7 },
  tracks: [
    { id: 'keys', name: 'Keys', kind: 'synth', gain: 0.7, pan: 0, mute: false, solo: false },
    { id: 'drums', name: 'Drums', kind: 'drums', gain: 0.65, pan: 0, mute: false, solo: false }
  ],
  instrument: { waveform: 'triangle', attack: 0.01, release: 0.2, cutoff: 8000 },
  notes: [{ id: 'n1', beat: 0, pitch: 60, duration: 0.5, velocity: 0.8 }],
  drums: [{ beat: 0, voice: 'kick', velocity: 0.85 }],
  settings: { lookaheadMs: 100, schedulerIntervalMs: 25, autosave: true, autosaveMs: 1000, heartbeatTimeoutMs: 8000 }
}
```

Exactly two built-in tracks in this prototype. Sequence length is 8 quarter-note beats.
Notes use pitch 48–84, beat 0–7.75, duration 0.25–4, velocity 0.05–1.
Commands: `project.rename {name}`, `transport.set {values}`, `master.set {values}`,
`track.set {id,values}`, `instrument.set {values}`, `notes.set {notes}`,
`settings.set {values}`. Each command has a `type` field. Validation must reject
unknown commands, malformed data, unsupported versions and invalid ranges.

## APIs and file ownership

### Project and persistence agent

`src/core/project.js`: `createProject()`, `validateProject(value)` (returns sanitized
deep copy or throws), `applyCommand(project,command)` (immutable), `formatPosition(beat,beatsPerBar)`.

`src/core/persistence.js`: `SnapshotStore(key)`; async `read()` returns
`{latest,previous}` (each `{project,savedAt}` or null), async `save(project)` rotates
last valid version atomically, async `clear()`. Use IndexedDB with an in-memory
failure surfaced, not silent loss. Constructor accepts scope key (bridge or tool).
Also `downloadProject(project)`, async `readProjectFile(file)` (limit size).
Unit tests under `tests/project.test.js`; persistence browser tests may be separate.

### Engine agent

`src/core/engine.js`: `AudioEngine` extends EventTarget. Constructor no arguments.
`setProject(project)`, async `start()` (user gesture), `pause()`, `stop()` (reset),
`seek(beat)`, async `preview(pitch,velocity=0.8,duration=0.3)`, `panic()`, `close()`.
`getStats()` returns `{state,playing,beat,bpm,sampleRate,baseLatency,outputLatency,
activeVoices,peak,scheduledEvents,lateTicks}`. `state`: idle/running/suspended/closed;
unavailable API values null. `midi` CustomEvent detail `{data:[status,note,velocity],
source:'sequence'|'audition',timestamp}`. `statechange` when transport/engine changes.
Only AudioContext.currentTime is the musical clock; schedule with lookahead.
`renderWav(project)` returns Promise<Blob> for one 8-beat pass plus bounded tail;
uses the same synthesis, gain, pan, mute/solo behavior as live engine.

### Root

`src/core/session.js` connection handshake, heartbeat, revisions, Web Lock ownership;
`src/core/controller.js` shared standalone/connected facade and persistence;
`src/bridge.js`, shared styles, static server, integration tests, docs.

### Tool UI agent

`src/tools.js`, `piano-roll/index.html`, `mixer/index.html`, `src/tools.css`.
Use shared `../src/styles.css` and import `{ToolController}` from `./core/controller.js`.
`new ToolController(kind)` where kind `piano-roll` or `mixer`. Async `init()`.
Controller EventTarget `change` and `status`; properties `project`, `mode`
(`standalone`/`connecting`/`connected`/`disconnected`), `statusText`, `revision`.
`dispatch(command)`, async `play()`, `pause()`, `stop()`, `panic()`, async
`preview(pitch,velocity,duration)`, `getStats()`, async `save()`, async `load(file)`,
async `exportWav()`, async `connect(sessionId='main')`, async `detach()`, `close()`.
`connect` snapshots and stops local engine before attaching; `detach` clones current
project but stays stopped. `save()` downloads project in either mode. `load()` only
allowed standalone, connected project loading goes through Bridge. Async actions
reject with human-readable Error; UI handles and reports. Direct linked tool URL
may have `?session=main`, but connection remains explicit via Connect button.
Shared classes `.app-shell`, `.topbar`, `.brand`, `.button`, `.primary`, `.panel`,
`.muted`, `.mono`, `.status-dot`, `.toolbar`, `.field`, `.notice`, `.sr-only`.

## Status honesty

Implemented: Bridge, Piano Roll and Mixer with built-in synth/drum tracks.
Other tools remain clearly planned in the launcher, with no fake online status.
No native/WAM plugins, external media, hardware MIDI, multiuser sync or worklet
clock in this slice. Save covers notes, drum patterns, mix, transport and settings.
An interrupted owner requires explicit user playback resume; recovery cannot
reconstruct unsaved media or restore audio which was never persisted.
