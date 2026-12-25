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

## #77 Drift delay timing: corrected in draft #82

The defect measured on #79: 48 kHz, 50 ms, feedback 0.5 repeated every 2,528
frames instead of 2,400, because a native feedback cycle adds one 128-frame
block per pass. The archive `daw-r277-installer-guard.zip` was not found, so
draft [#82](https://github.com/djshellshoxxx/d-w-b/pull/82) carries a new
implementation written from the R270-R277 specification in the issue. It claims
no equivalence to the lost archive.

One fractional-delay kernel (`src/core/drift-delay.js`) serves the offline
worker and the live AudioWorklet. Delays without feedback stay native and render
byte for byte as before.

| Check on `a4957e4` | Observed result | Scope |
| --- | --- | --- |
| `scripts/effects_timing_checks.py` before the fix | Failed: echoes at 400, 928, 1,456 for an expected spacing of 400 | Chromium 159, 8 kHz mono |
| The same script after the fix | 4 of 4 areas passed; worst error 1.12 PCM16 codes against an independent reference; live and offline agree within 1.20 codes | Chromium 159: 16 renders, effect order, headroom, the Effects page with Cancel, retry and worker release |
| Full Node suite | 1,040 passed, zero failures | Includes 33 new tests |
| Native-to-worklet swap in a running AudioContext | No sample off by more than 0.002 with 1, 12 and 24 delays | Chromium 159, independent reviewer |
| Injected processor failure while live | Engine returned to native, level unchanged, silent after disposal | Chromium 159, independent reviewer |
| 50 renders of 12 delays, 60 s stereo | JS heap 0.93 to 1.10 MiB, no worker left | Chromium 159 |

`check_effects_timing` runs in the hosted browser smoke for all three engines;
Firefox and WebKit evidence comes only from there. Physical audio hardware was
not tested. #79 stays draft until #82 is merged into it and the mandatory gates
are green on that head. Expansion of SDK, interchange and overdub scope and
discretionary stress and fuzz work remain deferred.

## Other corrections in draft #82

The corrections came with regression checks. All 51 browser checks run for
Chromium, Firefox and WebKit in the hosted workflow; the result for the current
head is on [#82](https://github.com/djshellshoxxx/d-w-b/pull/82/checks).

| Check | Observed result | Scope |
| --- | --- | --- |
| Full Node suite | 1,386 passed, zero failures | Node 22 |
| Browser smoke | 51 of 51 passed | Local Chromium 159, not the CI-pinned build |
| Pages package at `/d-w-b/` | Passed | Local Chromium 159 |
| [Hosted run 51604592205](https://github.com/djshellshoxxx/d-w-b/actions/runs/51604592205) on `4fe073e` | Node, Chromium 49 of 49, Firefox 49 of 49, WebKit 47 of 49 | CI-pinned builds; predates the two attached-mix checks |
| [Hosted run 51688121586](https://github.com/djshellshoxxx/d-w-b/actions/runs/51688121586) on `b09714f` | Node, Chromium 51 of 51, Firefox 51 of 51, WebKit 50 of 51 | CI-pinned builds |
| [Hosted run 51697943474](https://github.com/djshellshoxxx/d-w-b/actions/runs/51697943474) on `0882fc7` | Node, Chromium 51 of 51, Firefox 51 of 51, WebKit 50 of 51 | CI-pinned builds |
| [Hosted run 51702973414](https://github.com/djshellshoxxx/d-w-b/actions/runs/51702973414) on `86ea41a` | Node, Chromium 51 of 51, Firefox 51 of 51, WebKit 50 of 51 | CI-pinned builds |
| [Hosted run 51709484386](https://github.com/djshellshoxxx/d-w-b/actions/runs/51709484386) on `b7213ef` | Node, Chromium 51 of 51, Firefox 51 of 51, WebKit 49 of 51 | CI-pinned builds; a slow WebKit runner, 629 s |
| Files of a stored mix removed or cut on disk | Projects offered without the mix, the other generation intact, nothing written over | Chromium 159 |

The two WebKit failures of the first run have one cause outside this code. WebKit 26.0 on Linux
stands still after a dialog for as long as the audio of the page had been
running ([WebKit bug 302391](https://bugs.webkit.org/show_bug.cgi?id=302391),
fixed upstream in February 2026). The same delay put into Chromium fails both
checks at the same lines. The checks now ask each question on a page whose audio
has just started; no assertion was removed.

The WebKit failure of the second run was in the test. Its synthetic microphone
was set on the `navigator.mediaDevices` object, which WebKit may collect together
with everything set on it; the page then asked for a real microphone. Local
WebKitGTK lost it in 6 of 14 starts, and in none of 10 with the microphone on
`MediaDevices.prototype`, where all four recording checks have it now.

The WebKit failure of the third run was in the Bridge. Pop out right after an
edit saved the edit, closed the close-up and opened no window, because the call
came from the end of a save in a frame that was gone by then. With its pop-up
blocker on, WebKit also opens none that long after the click. The window now
opens from a timer made in the click. Local WebKitGTK opened it in 12 of 12
tries after an ordinary short save, with the blocker on and off, and in none of
14 before. When a save takes about a second or more and the browser blocks the
window, the Bridge says so.

The WebKit failure of the fourth run was in the Bridge too. Closing Studio gave
the focus back twice: the browser at once, and the Bridge again on the later
close event. Between the two the check had moved to Undo, so its Enter opened
Studio again and undid nothing. Local WebKitGTK under load lost 1 of 13 undos
that way, and none of 21 since only the browser gives the focus back. With the
event delivered at that moment, Chromium failed at the same line. The rack's own
dialogs had the same fault.

The fifth run had two WebKit failures. In the first, a rack file chosen while the
one before it was still being saved was dropped without a word. Files chosen in
the Bridge now wait for their turn. With every storage write reported 150 ms
late, Chromium failed at the same line, and passes since; the other 50 checks
pass with that delay too.

The second one is not explained. The close-up check with a running take gave no
result for 480 s and left no error, which means that the page stopped answering.
It passed in the runs before, on faster runners; it does not hang in
nine rounds of local WebKitGTK under load, nor in Chromium with the delay of
WebKit bug 302391 copied in. A check that gives no result now reports the line
where it stands and the state of its browser processes.

Limits: a mix that the browser loses while a page is open is noticed at the next
read, not by each save. The project of a closed session that lost its mix can be
downloaded and opened in another session, not reopened in place. Plugin notes can be late when
the page is blocked for longer than about 40 ms. Physical audio and touch
hardware were not tested.
