# Bridge prototype integration contract

The Bridge is the optional session owner. Piano Roll and Mixer also run independently.
Static ES modules, no production dependencies, real directory entry pages.

## Attached media and loop playback

### Attached stem controls

Bridge and a connected Mixer expose gain, pan, mute and solo for each attached
stem, plus the media submix level before the composition's main Master. Solo is
limited to the attached media submix; it does not mute the built-in instruments.
Controls apply once when a range gesture is released or a button is activated.
A changed control stops playback at zero. An unchanged value does not stop
playback, consume undo/redo history or create another recovery generation.

The shared view sends `media.track.set` or `media.master.set` through the existing
controller command path. Each payload carries the `expectedRevision` captured at
the start of the gesture, including while a connected request waits in a queue.
Same-revision snapshots preserve the local draft. A changed revision, owner or
connection cancels the unfinished gesture and restores authoritative controls;
pending acknowledgement disables the stem panel. A rejected edit restores the
current values and reports why it could not be applied.

Connected snapshots may include copied control metadata (`name`, `masterGain`
and each stem's `id`, `name`, `gain`, `pan`, `mute`, `solo`). They carry no media
bytes. Missing metadata from an older host leaves stem editing unavailable and
retains the incomplete-copy safeguards. Package labels are always rendered as
literal text. Original WAV bytes remain unchanged inside the existing portable
mix and whole-state history/recovery formats. Complete backup, export, undo and
redo remain Bridge-owned.

### Loop playback and complete export

Attached media uses the composition's existing `loop`, `loopStart` and `loopEnd`
transport fields. With Loop enabled, the selected region within the eight-beat
sequence repeats at the media's original speed. Beat offsets map to original
audio seconds using the current BPM. Short media contributes silence through
the end of the loop; playback padding never changes the original mix package.
Audio outside the selected region remains in the portable bundle and recovery.

Bridge owns the media source and musical clock. Connected Piano Roll and Mixer
can change Loop through ordinary validated transport commands, without receiving
audio bytes or creating another playback engine. Pause, seek, loop edits and
interruption cancel the old source before a replacement can play. A BPM change
with attached media stops at zero; playback does not stretch or resample media
to fit a new tempo. Hard loop boundaries can expose discontinuities already in
the source; this workflow does not add crossfades.

Loop state and original media participate in the same staged history, portable
bundle and combined recovery checkpoint. Attach, open and recovery start stopped.
Invalid loop regions, stale reads, failed CAS writes and incomplete peer exports
retain their existing rejection behavior. No storage or session schema changes
are required.

**WAV export always renders one complete pass**, including the full composition,
note tails and all attached media, regardless of Loop or its selected region.
It neither crops to the loop region nor repeats the media. Native loop timing
and source lifecycle require the browser qualification journeys in addition to
the Node controller/history checks. The historical candidate notes below record
earlier implementation checkpoints and their restrictions.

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

## DW-031 media attachment storage (first implementation candidate)

`BridgeMediaStore(session, projectId)` is a separate IndexedDB store using the
existing snapshot compare-and-swap transaction. It stores a validated, byte-exact
DWMIX001 package or explicit null detach marker, with scope and version in every
snapshot. Invalid session IDs reject rather than defaulting to main. Reads return
`{token, bytes, mix, recoveredPrevious}`; the absent record has null token.
`save(bytesOrNull, expectedToken)` resolves only on transaction completion.
Stale tokens reject, abort leaves the prior checkpoint intact, and previous
valid snapshots are retained. A fallback flagged recoveredPrevious is not
permission to route automatically: the owner must explicitly inspect/restore.
Standalone media storage is untouched.

This is storage only. No UI attachment, ownership handshake, project envelope,
audio routing, or BroadcastChannel extension is enabled. The next owner must
validate the live session lock, epoch and project revision, block transport
during replacement, and acknowledge only the committed state. Portable backup
and combined-project save/open must be specified before enabling actual playback.
Keep binary packages out of v1 snapshots and messages.

## DW-013 portable Bridge bundle (codec candidate)

`DWBRG001` is a local binary envelope, not a session message. Eight ASCII magic bytes, then two little-endian uint32 lengths (project UTF-8 JSON and media package), then exactly those payloads. Project length 1–512 KiB; media length zero (explicit absence) or a validated DWMIX001 within its existing limit. No trailing bytes, external references, session IDs, owner epochs or storage tokens. Original media bytes are copied and preserved without re-encoding. Unknown format/version, malformed UTF-8, invalid project, invalid nested mix and out-of-bounds lengths reject before adoption. `encodeBridgeBundle(project, mediaBytesOrNull)`, `decodeBridgeBundle(bytes)` and `readBridgeBundle(file)` are pure/local helpers; decoding returns {project, mediaBytes, mix}. Existing JSON project files and standalone mixes remain unchanged. No live adoption, combined recovery, UI, playback, or routing is enabled by this codec. Future combined save/open must use explicit owner-controlled atomic replacement with transport stopped; no implicit playback or fallback attachment activation.


## DW-031 locked recovery handshake (candidate)

SessionHost holds the Web Lock during an optional asynchronous preparation callback; it opens no BroadcastChannel, sends no welcome/pulse and accepts no requests until preparation succeeds. BridgeController stays non-writable, coalesces concurrent claims, reads current recovery under the lock, and uses latest or valid previous checkpoint. Storage failure leaves recovery baseline unknown and blocks recovery writes through the existing compare-and-swap guard; portable export remains available. Closing during preparation releases the lock and prevents late snapshot adoption or publication. No media attachment or playback routing is enabled by this change.


## DW-031 checkpoint ownership drain (candidate)

A closed Bridge must not start queued recovery writes. Recheck writability at the checkpoint's actual write boundary. Immediately disconnect peers and stop audio on close, but retain the Web Lock until any already-started checkpoint and its queue settle, whether successful or rejected. Repeated close is idempotent with respect to lock release. A successor reads recovery only after the old owner releases the lock. Browser tab destruction can terminate asynchronous work; the existing IndexedDB transaction/CAS remains the persistent safety boundary. This is not a guarantee that pending autosave completes on tab exit. Apply equivalent lifecycle guards to future attachment writes before enabling shared media.


## DW-031/DW-013 stale replacement reads (candidate)

Capture the current project identity, revision, mode, host/epoch, client and engine before asynchronous file or recovery reads. Revalidate ownership and identity before replacement and again after the preceding checkpoint. Reject stale reads without new history entries or checkpoint writes; a later explicit retry is permitted. Closing the controller invalidates pending replacement operations. This guard is a prerequisite for future media file reads, not an implementation of combined persistence or audio routing.

## DW-031 atomic combined recovery (candidate)

BridgeCombinedStore(session) keeps one IndexedDB record per session with a CAS token and two generations, latest and previous. A generation is a validated DWBRG001 project bundle plus, when a mix is attached, the id of that mix. Each distinct mix is stored once under its own key (session, slash, id) in the same object store and is written and deleted in the transaction of the record, so both generations can share it and a project edit neither reads nor writes audio. Every save that writes also deletes the mixes of its own session that neither generation names; it looks at keys only. While either generation has a mix, both are stored as version 2 (id, or null for no mix). Pages from before this layout only know version 1 and refuse such a record. When neither has a mix, both are stored as version 1 and older pages can use them. Version 1 records with the mix inside the bundle and records with one generation in each form still load. Project replacement and explicit no-media state rotate together, and recovery fallback is always the previous entire bundle, never a mix of generations. If a stored mix is missing or damaged, or the browser fails to read it, its generation is not valid; a failed read is repeated without that mix, so the intact projects stay reachable. A page that still holds that mix in memory uses its copy and stores it again with its next save, also an identical one, unless that save drops the mix from the record. Until a save has committed it keeps that copy, and leaving the page asks. Damage while the page is open is noticed when it reads again, not by each save. When the loss affects the latest generation, the session stays closed with `review-required`, nothing is written, and the Bridge offers the intact project as a download without its mix and says so. When it affects only the previous generation, the session opens, says so, offers the same download and reads again on Restore previous; the next save that writes replaces that generation, as always. Reopening a closed session with the project of its latest generation is not implemented.

## DW-031 recovery authority and explicit migration (candidate)

BridgeRecoveryAuthority(session) scopes both stores to the same session. Under the existing exclusive Web Lock, inspect(assertOwner) reads combined first; a present token is authoritative even with no media or previous-bundle fallback. A read failure is never interpreted as absence. Only absent combined storage permits reading legacy project snapshots. Empty, legacy latest, legacy previous-only and combined fallback are distinct outcomes. Previous-only/fallback requires explicit review. migrate(reviewed, assertOwner) re-reads and compares the entire reviewed valid legacy pair, encodes both generations with explicit no media, and initializes both in one empty-record-only CAS transaction. No staged media is implicitly attached; legacy data is retained unchanged. Ownership must be checked before/after each read and before the write; caller must hold the lock through write settlement, drain it on close, and recheck before adoption. This helper is not wired into the live controller: activation must switch all reads, checkpoint/restore, file replacement and owner operations together, with explicit fallback UI and combined portable backup. Older application versions must be closed/reloaded before migration; independent legacy DB writes outside the lock are not atomically fenced by the combined transaction. No audio or deployment enabled.


## DW-013 project-only portable controls (candidate)

Bridge owner can explicitly download and open a DWBRG001 `.daewaeb-bridge` bundle without attached audio, alongside unchanged legacy JSON controls. The binary file is validated before replacement, and the existing replacement guard covers the entire asynchronous read. Media-bearing bundles are rejected without changes rather than silently discarding media; invalid files, lost ownership and stale reads also fail without history or checkpoint changes. Successful opens use existing stopped replacement and undo/recovery behavior. Native browser download/reopen acceptance must establish exact roundtrip bytes and unchanged undo after rejection. This is not combined-recovery activation: do not enable migration or media attachment until authoritative reads, checkpoints, restore, portable backup, fallback review and ownership-drained transactions switch coherently. No audio routing or deployment.


## DW-031 live existing project-only combined recovery (candidate)

Under exclusive Web Lock the live controller first reads the combined project-only adapter. An existing valid no-media pair becomes the authoritative checkpoint/restore store, with token CAS and exact-byte identical-save preservation of the prior generation. Both generations are projected to the existing project-only controller contract with unknown checkpoint times (not fabricated dates). A failed combined read, previous-only fallback, or media in either valid generation blocks the claim before peer publication. There is no legacy fallback in those cases. Only an absent combined record permits the legacy read/write path. Startup no longer reads legacy before locking; unavailable viewers cannot export a placeholder as their saved project. Combined replacement requires successful backup even when the current project is clean. Existing legacy storage is not modified when combined authority is selected. Explicit migration, reviewed fallback repair, media-inclusive live adoption, attachment and routing are still pending. Native browser qualification must cover exact CAS, unchanged legacy pair, recovery after release and rejection without media loss.


## DW-031 explicit reviewed legacy recovery migration (candidate)

The owner-only Migrate recovery control requires a clean current project matching the reviewed latest legacy checkpoint. It displays both checkpoint names/times for confirmation. No implicit migration or audio attachment occurs. The controller freezes local and peer edits/checkpoints during the transition, drains preceding saves, stops playback and cancels pending auditions, and adds the migration promise to the queue held by the session lock. It revalidates ownership, revision, and exact pair before initializing combined storage; only a committed result switches authority. Legacy records remain intact. The revision increments so asynchronous replacement guards cannot cross authority changes. Unexpected migration failure requires reclaiming control under a fresh locked recovery read rather than continuing legacy writes. Native acceptance and fault/close testing remain outstanding. This is project-only; attached audio and combined media playback are not implemented.

Acceptance additions: verify cancel leaves migration available; confirm hides the migration control after committed authority adoption. Exercise close after actual IndexedDB commit but before live adoption, prove lock stays held until operation settles, and prove successor recovers committed combined state. A competing combined record must remain unchanged and prevent resumed legacy writes. These browser checks are pending.

Migration failure must stop the transport and cancel active/pending audio before closing the owner host, even if a preceding checkpoint rejects before the normal migration stop. The owner lock still drains the migration promise. A Node regression simulates a running transport and scheduled voice through the real engine stop path; native audio output is not claimed by that test.

## DW-031 read-only recovery rescue (candidate)
When combined authority refuses media or a previous-generation fallback, the claim may inspect the valid combined pair under the same session lock. The controller retains only copied exact bundle bytes; it still refuses ownership and never adopts any project or starts audio. Explicit download controls expose each valid generation independently, including original media, as a portable recovery backup. An invalid generation has no download control. Copies represent the last inspection, not a fresh current checkpoint; a new claim or close clears them. No writes, legacy fallback, automatic restore or media routing. Native acceptance checks exact downloads, unchanged recovery token and stale controls cleared on a competing claim. Full media-inclusive live controller and rendering remain the next dependency; no publication.


## DW-031 combined offline bundle render (candidate)
A separate explicit file selection renders a validated DWBRG001 without adoption, including while Bridge ownership is blocked. Media starts at time zero, plays once at original speed, and extends the output if longer than the eight-beat composition plus tail. Existing DWMIX001 mix gain/pan/mute/solo apply within the media submix; synth/drum controls remain separate; both meet at the project master. OfflineAudioContext resamples the stereo float media source to 44.1 kHz; clamp only at final PCM16 WAV encoding. No metronome, loop, live playback, time stretch, peer binary transfer or recovery write. Exact per-browser PCM tests pending; cross-engine resampling is not guaranteed bit-identical. A closed controller rejects late download. Keep media adoption refusal until full live state, history, recovery and authoritative transport are connected.


## DW-031 whole-state history dependency (candidate)

BridgeStateHistory privately owns validated project and DWMIX001 bytes. Omitted media preserves the active immutable package; explicit null detaches. A package is held as a header (names, gains, pans, mutes) and one buffer per stem, and entries share byte-identical stems, so a stem control edit adds only a header. Project getters and explicit media reads return copies. The staged replace/undo/redo contract exposes a copied project and mediaChanged flag; callers should copy media only on actual replacement, stage the audio engine synchronously, then commit and publish/checkpoint under the existing owner/revision guard. Stale or repeated commits reject; invalid input and no-ops leave redo intact. No looping while media attached. Combined past/future is bounded to 50 entries and 32 MiB of retained headers and stems, each distinct buffer counted once and those of the current state not at all. The oldest undo steps are dropped first, then the furthest redo steps, and the Bridge says so when the audio size was the reason; transient decode/audio engine and caller-held staged copies are outside that history bound. Do not retain abandoned stage objects. This is an isolated state dependency, not a second persistence store. The live controller must still wire every edit, replacement, undo/redo, combined checkpoint/restore and portable export path together before enabling media recovery. Node regressions pending; no live integration or device claim.


## DW-031 distinct combined checkpoint preservation (candidate)

Full combined recovery now recognizes byte-identical complete bundles as no-op checkpoints, preserving the previous distinct generation and CAS token. Stale writers still fail even for identical bytes; recovery from a corrupt latest still requires a distinct repair transaction and does not take the no-op shortcut. This prevents repeated autosaves of detached media from erasing the only prior media-bearing generation. Native IndexedDB acceptance added; controller remains fail-closed for media recovery until whole-state integration.


## DW-031 staged live controller history (candidate)

Bridge now uses the staged whole-state history for command edits, portable replacement, undo and redo while preserving the existing project-only recovery guard. Engine-originated synchronous status/MIDI notifications are deferred during adoption; revision and history are committed before controller change/publication. Engine rejection before stage commit does not consume history. A fresh recovery ownership claim resets history. Existing standalone controllers retain their own history. Media-bearing bundles remain refused until full combined CAS, recovery, portable and connected export guards are wired; this candidate does not yet attach live media. Two Node regressions plus strengthened browser stale-read undo/redo qualification pending.


## DW-031 whole-state recovery controller contract (candidate)

The existing combined recovery database now has an opt-in whole-state controller adapter with explicit `{project, mediaBytes}` checkpoint input, both exact recovery generations, no invented timestamps, and CAS result adoption without rereading a later writer. It captures caller and reviewed state before asynchronous storage, and rejects omitted media rather than converting omission into detach. Its underlying combined store refuses previous-only fallback at both read and write boundaries, even if corruption occurs after a valid read; the normal rescue path remains available and explicit repair is not enabled by this adapter. This is not a new database, migration, or live media activation. The project-only adapter and owner behavior remain unchanged. Native IndexedDB tests exercise attachment, detach, stale CAS, duplicate save and corruption-after-review across the same store. Node and browser qualification pending.


## DW-031 live project-only recovery integrity (candidate)

The live project-only adapter shares the whole-state reviewed-pair comparison inside the existing atomic CAS. Snapshot the reviewed pair before awaiting storage; return a private committed pair even for a duplicate, without changing the project-only public shape or allowing any media-bearing generation. This closes the same-token corruption/changed-generation gap on the current Bridge save path while retaining fail-closed media adoption. Native migration-path fault injection and a Node regression are included; qualification pending.


## DW-031 explicit live checkpoint state contract (candidate)

The actual Bridge combined recovery path now uses the whole-state CAS adapter with its underlying project-only gate still enforced on both reads and writes. The generic controller captures its store-specific state synchronously before the serialized checkpoint queue; Bridge obtains independent project and explicit media from private history and rejects a divergent public project. Queued writes retain #53 destination/owner guards and advance the acknowledged reviewed pair in order. Legacy and standalone stores still receive project-only state. Explicit migration maps both reviewed generations to null media without touching legacy records. Media-bearing and fallback records still refuse live ownership and retain exact rescue bytes. Whole-state media restore, portable file and peer/export guards remain prerequisites for enabling actual media attachment. Two Node regressions and strengthened native workflow assertions are pending qualification.


## DW-031 explicit whole-state replacement and restore (candidate)

Bridge replacement accepts an explicit state with validated project and mediaBytes; while the project-only gate remains active only null is accepted. JSON/new project explicitly supply null; a combined recovery snapshot must supply its own field, whereas the known legacy schema maps absent media to null. Both stored generations are validated before claim adoption. Replacement and restoration use the existing before/after backup transaction and stale-context guard; stage history before waiting, commit synchronously after the guard. Portable bundle backup now derives from authoritative private history and refuses omission. Three Node regressions added; qualification pending. This does not activate media-bearing projects or authorize incomplete peer exports.

## DW-031 project-only export completeness boundary (candidate)

Bridge JSON and composition-only WAV export require owner authority, private history agreement and no attached history or engine media. Session v2 snapshots include a mandatory boolean mediaAttached, never binary media. Version 1 peers must reload to avoid ignoring the flag. Connected tools retain the flag with the last accepted project even on disconnect; stale snapshots cannot downgrade it. Project-only export, recovery capture and detach reject media-bearing copies rather than silently discarding audio. Standalone complete projects retain their normal workflow. Two Node regression cases pending qualification. This is not media activation; complete portable save/open, restore, attachment and browser acceptance remain outstanding.

### Equal-revision completeness ordering (candidate)

A same-revision snapshot cannot clear an already observed mediaAttached=true flag. Cached response replays and unexpected engine media changes without a revision increment must not turn an incomplete peer copy into an apparently complete one. A strictly newer validated snapshot or a new handshake may establish completeness. Update revision, flag, stats and timeout before notifying consumers. Verify replay, new revision recovery and actual BroadcastChannel transport; no media adoption enabled.
