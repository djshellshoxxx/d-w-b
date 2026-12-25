# THE RACK page: app layer

`bridge/index.html` (and its alias `studio/index.html`) load `src/bridge.js`, which calls `bootRack()` from
`src/rack/app.js`. The page is the rack: a service strip, a status tray, the chassis (`RackView`), and one Studio
dialog for everything that is not a unit. Zero dependencies, no bundler, relative asset paths only (GitHub Pages serves
under `/d-w-b/`).

`src/rack/app.js` is the only module that touches the DOM, timers and the browser. Everything in `src/rack/app/` is
small, portable and unit-tested in node (`tests/rack-app-*.test.js`). A module here never reads `window`; the browser
pieces (BroadcastChannel, AudioContext, clocks) are injected, so the tests use fakes.

## Modules

| module | job |
| --- | --- |
| `mappings.js` | which rack parameters are really project parameters; project overlay; knob to project command; `routeCommand` |
| `live.js` | real telemetry only: engine/session/lamps/meters/MIDI rate, in the `live-contract` shape the fronts read |
| `status-tray.js` | `TrayModel` (post/dismiss, severity, counts) and `StatusTray` (DOM, `role=status`, `.dwb-tray*`) |
| `rack-model.js` | `RackModel`: RackStore + RackHistory glue (load, apply, undo/redo, import, reset, save) and the undo-domain rule |
| `session-host.js` | `SessionHost`: owns the `BridgeController` (ownership, serialized project commands, peers, MIDI log) |
| `audio-host.js` | `AudioHost`: owner-only AudioContext + `RackRuntime`, created on the first gesture |
| `actions.js` | front `action` names to behaviour (transport, sequencer, synth, drums, recorder, export, tool open, plugins) |
| `rack-sync.js` | `RackSyncHost` and the wire protocol (see below) |
| `persist.js` | `createPluginPersistence`: makes plug-in state blobs current and stores them in the rack (see Persistence) |
| `panels.js` | `StudioDialog`: project name, files, checkpoints, recovery, mix, export, session, monitor, MIDI log, rack tools |

## Ownership and audio

- One page per session id owns the session (Web Locks + BroadcastChannel, via `BridgeController`). Other pages are
  read-only viewers: the owner badge says so, a standing tray warning says so, rack and project edits are refused with
  a message (`READ_ONLY_MESSAGE`), and the chassis snaps back to the shown rack (`freshState`). Selecting a unit,
  switching front/rear and the cable view are transient and stay allowed. **Claim control** (Studio dialog or the tray
  action) takes over when the owner is gone; the new owner reloads the rack from the store.
- A viewer never creates an `AudioContext`, a runtime, or a store writer.
- The owner creates the context only inside a user gesture (capture-phase `pointerdown`/`keydown`/`touchend`, or after
  Claim when the browser already reports user activation). `context.resume()` is called synchronously before the first
  await. The runtime does not wait for the resume, so a context the browser keeps suspended still gives a usable rack;
  telemetry says `Suspended` and meters stay empty until it runs.
- `SessionHost` creates its own `AudioEngine` (inside `BridgeController`); `AudioHost` adopts the same context when the
  engine already has one, then builds `RackRuntime`. A MIDI cable decides who hears the sequencer: cut the
  `sequencer.midi-out -> synth.midi-in` cable and the synth is silent (also for the front panel Audition key).

## Two histories, one Undo

- Rack history (`RackHistory`, persisted by `RackStore`): everything the chassis edits (cables, positions, names,
  bypass, plain parameters, plugin loads).
- Project history (the controller's undo stack, shared with the tool pages): the parameters the project owns.

Mapping table (`mappings.js`):

| rack parameter | project field |
| --- | --- |
| `bridge.tempo` | `transport.bpm` (40..240) |
| `bridge.level`, `mixer.master` | `master.gain` |
| `mixer.gain1..8`, `pan`, `mute`, `solo` (N = 1, 2 ...) | `tracks[N - 1].gain/pan/mute/solo` |
| `synth.waveform` (index into sine, triangle, sawtooth, square), `attack`, `release`, `cutoff` | `instrument.*` |

Those parameters are never rack history. The chassis shows the project value (`overlayProject`, memoized per project and
rack revision); a knob move is intercepted in the view dispatch and sent to the project as one command with a coalescing
key, so one knob gesture is one project undo step (`GESTURE_MS` = 600 ms, same key, unchanged revision). Echoes of values
the project already holds are dropped. A tool page changing tempo or a fader shows up on the rack knob.

Undo/redo has one affordance (`#rack-undo`, `#rack-redo`, Ctrl/Cmd+Z and Ctrl/Cmd+Y/Shift+Z). Which history it acts on
(`chooseDomain`):

1. Focus is in the dock, drawer, menu, a jack, a cable or an ear, or a unit is turned to its rear: **rack**.
2. Otherwise the domain of the last edit (project when nothing was edited).
3. If that history is empty the other one is used.

The live region announces what was undone or redone and which history it was.

## Persistence and recovery

`RackModel` loads through `RackStore.load()`. A damaged record gives the default rack plus a tray warning
(`corrupt-fallback`, `recovered-previous`, `legacy-migrated`, `storage-unavailable`); the unreadable data is kept as a
labelled backup. Saves are debounced; `flush` runs on hidden-visibility, `pagehide` and the unload guard. Import writes a
`pre-import` backup first. The writer lock (`daewaeb:rack:<session>`) follows the session owner: pages that open together
race for both locks, so the page that wins the election and holds no writer polls for it (`WRITER_RETRY_MS`, up to
`WRITER_WAIT_MS`), a page that lost lets go after flushing (`RackModel.releaseWriter`), and a newly taken lock is not
`writable` until `reload()` has re-read what the previous holder saved. `dispatch` refuses every non-transient edit on a page
that is not the owner. A batch applies its rack part first, so one that is refused leaves the project untouched too.

Plug-in state: a plug-in's own state call is asynchronous, the rack state is written synchronously, so the page makes the
blobs current first (`app/persist.js`). `persist()` (async) refreshes every plug-in adapter (`adapter.refreshState()`, time
limited), lets the `PluginController` store its blobs (`persistAll()`), then stores what is left from the freshly refreshed caches
(devices whose editor is open). It runs before a rack export, before an import or reset replaces the rack (so the backup is
current), in `__dawRack.flush()`, when the page becomes hidden (after a synchronous store of the cached blobs), and every
`PERSIST_INTERVAL_MS` (10 s) while the page is visible. A caller arriving while a pass waits on the plug-ins gets one fresh
follow-up pass. `persistSync()` (no waiting: `runtime.snapshotPluginStates()`) runs on `beforeunload` (after the unsaved-work
decision, so it never causes a prompt) and `pagehide` (before the runtime is disposed); the cached blob it stores is at most
one interval old. A blob over `RACK_LIMITS.maxPluginState`, or one that would push the rack past its 256 KiB limit, is never
stored; the user gets a `plugin-state-large` tray warning (and the unit a notice) and the plug-in keeps it in memory. Stores are `setPlugin` commands with `silent: true`: saved, but not an undo step, no redo clearing and no
undo-domain change. `chassis.js` ignores `plugin.state` when it decides whether to rebuild a faceplate, so a store never
tears down an open editor.

A plug-in that reports a changed state (a faceplate encoder, the editor panel, automation: the `'state'` event) is stored by the
`PluginController` 0.6 s after the last change (`STATE_SETTLE_MS`), and the rack store writes 0.4 s later, so a reload about a
second after an edit restores it; before this a reload inside the 10 s periodic window could lose the edit (the page-hide store
is not awaited by the browser). While an editor is open the controller also pulls the plug-in's parameters every 0.4 s, so the
faceplate encoders follow what the plug-in's own GUI does. A plug-in the user brought (URL or file) is saved as `url:` / `file:`
plus the hash of the address or bytes, never the address or the bytes: after a reload it is a placeholder that says so (code
`user-plugin`, saved state kept), and choosing the same URL / file again loads it (and asks the WAM confirm again).

The unload guard (`beforeunload`) fires when the project has unsaved work (`SessionHost.hasUnsavedWork()`) or the rack
model is dirty and not yet flushed. It stays quiet otherwise. The page is bfcache-friendly: `pagehide` disposes, and a
persisted `pageshow` reloads.

## Telemetry rules (`live.js`)

Fronts receive `live = {meters, status, telemetry}` (`src/rack/devices/live-contract.js`). A value is present only when
it was really read: engine stats (beat, bpm, state), project fields, session peers and lamps, MIDI events per second,
analyser peaks (only while the context runs), microphone/plugin status callbacks. No simulated motion, no smoothing, no
placeholders: a missing value is absent and the front prints an em dash. Meters appear only after the first gesture.

## Close-ups, pop-out, Studio

`CloseupManager` (WS-B) opens a tool page as an overlay iframe (`<tool>/?embed=1&session=<id>`); the rack stays alive
behind it. Escape or Close removes it. Pop out (button in the overlay, or a modifier-click on a unit's open key) opens
the standalone tool in the named session window (`workspaceTarget(tool, session)`), no `embed`. Bridge's own open key
opens the Studio dialog instead of an iframe.

`dialog#studio` keeps the ids the old Bridge page had: `#project-name`, `#save`, `#open`, `#new`, `#claim`,
`#attach-mix`, `#detach-mix`, `#render-bundle`, `#export-wav`, `#rescue-latest`, `#rescue-previous`, `#restore`,
`#migrate-recovery`, `#checkpoint`, `#save-bundle`, `#open-bundle`, `#freeze-midi`, `#clear-midi`, `#peer-list`,
`#midi-log`, `#owner-label`, `#session-id`. Hidden file inputs: `#project-file`, `#mix-file`, `#bundle-file`,
`#render-bundle-file`, `#rack-file`. Open it with `#studio-open`, the Bridge CHKPT key, or `__dawRack.openStudio()`.

## Rack sync protocol (`rack-sync.js`)

A BroadcastChannel named `daewaeb-rack:<session>` lets another page of the same origin and session watch the rack and send
commands. Only the owner page hosts it; a page that is not the owner ignores every message.

Every message is an envelope `{app:'daewaeb', proto:'rack', v:1, session, sender, type, ...fields}`. Unknown keys,
other versions, other sessions and malformed ids are dropped silently.

| type | direction | fields |
| --- | --- | --- |
| `rack-hello` | client to host | `kind` (`^[a-z][a-z0-9-]{0,31}$`) |
| `rack-command` | client to host | `requestId`, `revision`, `command` |
| `rack-state` | host to client | `to?` (sender id, omitted = broadcast), `revision`, `state` |
| `rack-result` | host to client | `to`, `requestId`, `ok`, `error?`, `revision` |

Flow: a client says hello, the host answers with a `rack-state` addressed to it. After that the host broadcasts the shown
rack whenever it changed, coalesced to one message per 100 ms, each carrying a growing `revision`. A client sends a
`rack-command`; the host runs it through the page's own dispatcher (the same one the chassis uses, so history, limits and
validation are identical) and answers with a `rack-result`.

Limits and rules (`SYNC_LIMITS`, `refuseCommand`):

- a command is at most 64 KB serialized; `batch` nests at most 3 deep;
- at most 100 messages per second per sender and at most 32 senders; excess is dropped and counted (`stats`). Messages are
  charged on arrival, before parsing. Cheap messages cannot hide expensive commands: the time the owner spends applying a
  sender's commands is booked too (`senderBudgetMs` 250 ms and `totalBudgetMs` 500 ms per second); over budget the sender gets
  `ok:false` "busy" (`stats.throttled`). A full sender table evicts idle senders, then the oldest one that never said hello;
- a remote `setParam` coalesces per device and parameter like a local knob move (a stream of moves is one undo step);
- the protocol has no replay guard: replaying a toggle (`bypass`, `collapse` without `value`) toggles again, and any page of
  the origin can say hello (there is no page identity);
- `restore` is never accepted from another page; transient commands (select, setView, flip) are refused remotely;
- structural commands (`addDevice`, `removeDevice`, `moveDevice`, `insertIntoChain`, `connect`, `disconnect`, `duplicate`,
  `group`, `ungroup`, `autoConnect`, `addCabinet`, `removeCabinet`, `setPlugin`) must carry the revision the client based
  them on; a stale one gets `ok:false` and the client should re-read the state. `setParam` does not need a base revision
  (last write wins, like a fader);
- project-owned parameters (table above) go through the same route as local knob moves, so they land in the project and
  its undo stack.

The host never executes anything it did not validate; an error from the dispatcher becomes `ok:false` with the message.

## `window.__dawRack` (test and tooling API)

A frozen object, present once the page is built. `await __dawRack.ready` resolves after the rack loaded and the shell was
painted.

| member | meaning |
| --- | --- |
| `version`, `session` | api version, session id |
| `ready` | promise |
| `state`, `shown` | stored rack, rack as shown (project values overlaid) |
| `project`, `owner`, `writable` | validated project (null in a viewer), ownership, rack writable |
| `live` | the last `live` object handed to the fronts |
| `audio` | `{phase, context, error, report}`; phase `none/starting/ready/failed/unavailable/disposed`, context state or null, runtime report |
| `tray`, `sync` | tray entries, sync host stats |
| `undoDepth` | `{rack, project}` |
| `closeup` | `{open, src}`; `studioOpen` |
| `stats()` | engine stats (beat, bpm, state) or null |
| `editProject(command, key?)` | test seam: a project command as a tool page would send it |
| `actions` | `{names(), collected(), run(deviceId, name, payload)}` |
| `dispatch(command, meta?)` | rack command; returns `{ok, error?, transient?}` |
| `undo()`, `redo()`, `claim()`, `flush()` | as the UI |
| `openStudio(section?)`, `openTool(deviceId, popOut?)`, `closeCloseup()` | as the UI |

## Adding units

The dock has a **+ Unit** button (`RackView.openAddMenu`, `ADDABLE_KINDS`): WebCLAP host (HX-C), WAM 2 host (HX-W), Patchbay,
Contour EQ, Press compressor, Drift delay. Choosing one dispatches `addDevice` with `autoConnect:true`; the unit goes into the
emptiest cabinet and the add is one undo step.

## QA

`python3 scripts/rack-integration-qa.py [--modes plain,prefix] [--only journey,persist,corrupt,user,cycles,closeups] [--shots DIR]`
is the real-plug-in end-to-end pass (Chromium, 2700x1800 so every rear jack is on screen). It adds an HX-C and an HX-W from the
**+ Unit** menu, loads every bundled catalogue entry, patches synth -> host -> mixer with real pointer drags on the REAR panel, plays
through Audition / Bridge Play and MEASURES with an analyser tapped onto the context destination (the plug-in must pass the
audio and audibly change it: gain, delay tail, three instruments that sound only while their MIDI cable is patched), changes
parameters from the faceplate encoder (typed and dragged) and from the editor (parameter panel, Burns GUI, Signalsmith WebView),
reloads, undoes / redoes plug-in load, replacement and unload, corrupts an asset hash (placeholder with reason, Retry, audio passes),
supplies a WAM URL (confirm) and WCLAP files (hostile ones refused), runs 20 load / unload cycles per host with a forced-GC node
count, opens the Piano Roll, Mixer, Effects and Recorder close-ups with a plug-in running, and exports a WAV. Plain
(`scripts/serve.mjs`) and under `/d-w-b/` (`scripts/serve-prefix.mjs`, which ships the same files as the Pages archive).
Known and recorded, not hidden: the Export unit renders the project (keys + drums), not rack plug-ins or rack effect units;
Burns Synth-101 is `offlineRender:false` (silent in an OfflineAudioContext); a looping noise source inside Synth-101 outlives
its unload (one source + one gain per load, third-party code the host cannot reach).

`python3 scripts/rack-app-qa.py [--only boot,election,...] [--shots DIR] [--axe PATH]` drives the real page in Chromium:
seven viewports (320x568 to 1920x1080), two-tab ownership election, the real plug-in path (Load key to running plug-in, state stored on flush/export/periodic refresh/close, restored after reload), a patchbay between two devices carrying audio with its lamps following the cables, the compressor's live gain reduction and keyed sidechain, no audio before a gesture, Play/Stop/tempo through the
rack controls moving the real engine, cable cut silencing the synth (analyser peaks), moving a unit leaving cables
untouched, reload restoring the rack, a corrupt store giving the default rack plus a warning, undo domains, the Studio
dialog, every close-up opening and closing, pop-out, the unload guard, axe-core on the chrome. The script makes
`navigator.userActivation` follow real input events, because automation otherwise hands every page sticky activation.
