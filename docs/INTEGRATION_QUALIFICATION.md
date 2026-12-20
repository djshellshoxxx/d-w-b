# Recovery and Rack v2 successor qualification

Date: 2026-12-19 Pacific. Candidate: [draft #79](https://github.com/djshellshoxxx/d-w-b/pull/79).
The shared intake is `INTEGRATION_INVENTORY.json`; the independent source review
is `INTEGRATION_REVIEW.md`. No production publication or main merge is claimed.

## Consolidation

The successor retains both #78 `0a263b71` and #62 `24f82544` as parents. #60 and
#61 are ancestors of #62, so their useful loop/stem work is retained without
merging the unsafe intermediate transport trees serially. Controller/session
source follows the cumulative recovery implementation. The engine combines its
rollback/retirement/media-loop guards with Rack's optional routing/adoption seam.

The first remote milestone `19cf54c275295ed25b1a87fbbcb216e976752f22` has tree
`2d0a87e171915826f85af6535ed3caa7bb1e97eb`, identical to local source milestone
`902cce4`. A later reviewed cancellation-availability fix keeps Stop/Pause/Panic
reachable during owner recovery work while refusing inactive/viewer/closed pages.

## Evidence and limits

| Check | Observed result | Scope |
| --- | --- | --- |
| Full Node suite on the first remote milestone tree | 1,006 passed, zero failures/skips | Production modules with existing test boundaries; not native browser audio |
| Later cancellation-availability/actions checks | 22 passed | Owner cancellation during migration/replacement, viewer refusal and stale-start fences |
| Full Node suite with the cancellation fix | 1,007 passed, zero failures/skips | Final product source in remote milestone `b14e863` |
| Independent adoption/start/ownership checks | 15 passed after demonstrated baseline failures | Actual controllers/engine/actions with bounded context/runtime test seams |
| Audio diagnostic self/fixture checks | All three required commands passed | Synthetic WAV/latency diagnostic correctness; no physical hardware |
| Editor recovery browser helper | Passed on cached WebKit and Firefox | Real IndexedDB, original bytes, editable history/redo, invalid-name rejection before read, reload and subsequent checkpoint |
| Recorder race browser helper | Passed on cached WebKit | Real synthetic MediaStream/AudioWorklet, queued capture-limit before Stop, exact PCM/WAV, track release, duplicate suppression and byte-identical recovered WAV |
| Rack transport, independent native run | 18 passed | Real controls, advancing beat, Stop, keyboard tempo, undo grouping and mixer/synth mappings |
| Rack cable objective, coordinator native run | 6 passed | Measured synth peak 0.1584 patched; 0.00000 cut and audition; Undo restored 0.1633; no console/page errors |
| Attached-media loop helper | Passed on cached WebKit | Real playback/peer Stop, one-pass nonzero WAV, exact bundle/history/recovery generations, stopped reload/reconnect, detach/undo/redo and reopened original bytes |
| Stem/authority local browser matrix | Partial | Positive native PCM/drag/edit cases passed; longer runs encountered browser content/process crashes. Uncompleted cases remain required in hosted CI |
| Pinned Chromium/Firefox/WebKit and Pages package | Pending exact-head hosted result | Local results cannot substitute for mandatory gates |
| Deployable package at `/d-w-b/`, cached WebKit | All 12 route checks passed | All eight real embedded tool close-ups, mobile widths, prefix resources, branding, standalone readiness and quarantine/notices checks |

Local native tests used Python Playwright 1.57 with explicit cached WebKit 26.0
or Firefox 153.0 executables; those are not CI's pinned browser builds. The
pinned downloads were unavailable, the system Chromium wrapper had no binary,
and the local PulseAudio socket was denied. These are recorded limitations;
assertions and browser policies were not bypassed. The native Recorder helper
retains the original production callback for duplicate delivery after teardown
clears `port.onmessage`; it does not keep capture resources alive.

The prefix-package check initially rejected successful local blob audio previews
reported by WebKit. Its reviewed exception permits only HTTP-200 media/image
blob responses with exactly the server's embedded scheme/host/port; script,
fetch/XHR, opaque and foreign-origin blobs remain rejected. The complete package
rerun passed after that test-contract correction. This does not claim a hosted
Chromium Pages pass.

## Public package and publication

Only the two source-built MIT daewaeb plugins are offered by default. Uncertain
Burns/WAM-SDK/Signalsmith/Clack redistribution inputs remain in Git for provenance
but are excluded from the Pages artifact and marked unavailable in the default
catalogue. Saved plugin state survives in labeled placeholders. Root third-party
notices ship with the package; prefix packaging checks assert the exclusions.

Production Pages remains a separate manual `workflow_dispatch` with
`publish_pages=true` on current main and the existing final SHA check. Wiki
synchronization on main guide changes is an acknowledged existing workflow side
effect; no Wiki or Pages publication has been invoked in this work.

## Remaining pre-merge blocker: #77

Current shared renderer blobs differ from R277's guarded installer pins. The
archive `daw-r277-installer-guard.zip` and its full source were not found in saved
files; historical comments contain identities and requirements, not the complete
guarded implementation. No installer pin was changed to force application.

A fresh native WebKit test used the actual Effects route and `renderEffectsWav`:
48 kHz mono, 24,000 frames, 50 ms delay, wet mix, width one. Feedback zero peaked
at frame 2,400. Feedback 0.5 peaked at 2,400/4,928/7,456/9,984/12,512/15,040:
repeat spacing 2,528 instead of 2,400 frames. Original WAV bytes and exact output
length were preserved. This confirms the retained 128-frame timing defect in
the current shared node builder; recovery and Rack integration do not fix it.

Required next input: recover the prepared source/archive, review its adaptation
against the current live/offline shared builder, preserve installer guards, and
qualify timing/lifecycle/parity on the resulting exact head. Keep #79 draft until
#77 and concrete hosted failures are resolved and mandatory gates are green.
Future SDK/interchange/overdub expansion and discretionary stress/fuzz remain
deferred.
