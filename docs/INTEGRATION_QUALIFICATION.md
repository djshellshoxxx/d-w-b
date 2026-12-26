# Recovery and Rack v2 successor qualification

## Interface tracker round — December 26, 2026 (Pacific)

### Final local core-interface candidate

Local `1c1a512ea5cb989e905d5b07010802f26c254ebb`, tree
`30ed0be76e1eb91ec87335d253ad649b43b2fa56`: full Node suite passed
1,459/1,459, zero failures/skips (34.14s, Node 24.24.0). New native checks are
wired into a 63-scope hosted matrix; all original checks remain present.

The local sample browser uses only selected WAV files, keyboard navigation,
continuous selected-file audition and explicit frame placement. One shared
MediaPreviewPlayer serves both Arranger and audition; generation checks retire
old sources/callbacks, one reader/cache coalesces navigation, and placement pins
file identity plus project revision before adopting one undo step. No new
session owner, backend, route or serialized project format is introduced.
Linked/framed/session-tagged audition is disabled with an explanation. Audits
repaired persisted-page restoration and retained every existing assertion.

Coordinator task-local WebKit 26.0 passed the strict sample journey (ten switches,
one context/one live source, stale-end refusal, explicit placement, original
WAV/portable Undo/Redo), the full existing Arranger native suite, preview
interruption/restart and exact output. Model stress includes 1,000 coalesced
selections and 1,000 single-source switches. Physical audio/touch and owner-
mediated embedded audition remain unqualified.

Piano ruler, note ARIA positions and open context-menu labels now use the same
validated project meter/formatPosition as transport. Eight bar.beat labels span
the existing 32 steps without changing the 825 controls. The combined WebKit
position and unchanged full focus/audition checks passed; Firefox position
checks passed separately. Three new failure-first tests cover the prior beat5
versus bar2.beat1 mismatch and all 160 meter/step combinations. Meter loads
update labels in place without project/history writes or focus loss. Arranger
remains frame/seconds based; adding a tempo/meter mapping is a separate decision.

### Retained 112eb15 failures and verified local repairs

Run 51969526704 passed Node; Chromium 59/61, Firefox 59/61 and WebKit 57/61 left
Pages skipped. Newly caught regressions are retained, not relabeled as passes:
numeric focus erased a canceled-stem warning, Remove focused a new Reset button,
exact fields compressed on mobile, and a native dialog-close assertion ran
before its asynchronous default action completed.

Failure-first production-view tests now preserve cancellation feedback and reject
the old pointer tail while allowing a fresh numerical edit. A stable removal
marker restores the remaining Remove button (or import when empty). Exact rows
wrap with 45px minima and the width assertion is strengthened from 40 to 44px.
The native dialog test polls the unchanged closed-state condition.

Coordinator task-local WebKit passed the complete original Bridge stem journey
(PCM, bytes, peer history, stale gestures/recovery), original imported-Mixer
keyboard/removal focus, strengthened exact-field layout and strict sticky
Play/Stop. Existing close-up recording/refusal/quick-close/restoration checks
also passed locally. This launcher uses the pinned Playwright 1.57 Debian WebKit
bundle with prepared local libraries; it is not the hosted Ubuntu browser
environment, and a current-head hosted pass is still mandatory before merging.

### Second combined interface increment — local qualification

Local commit `6815fd2ee44590eeb8a7c3d0949d1480e68920da`, tree
`96b8aa14fa945fdbb0867590096e357c9b3c6f4c`: full Node suite passed
1,441/1,441 with zero failures/skips. Coordinator-native Firefox execution of
all five new scopes passed sequentially against this combined tree:

- `check_arranger_inspector`: one selected clip, original control nodes, keyboard
  and clear-selection focus, 100 selection switches, stale retired-node and
  held-event refusal, trim/split/history and byte-identical portable roundtrip
  at 1280/320px. Before repair, old index-based controls edited a different clip;
  a held gesture could also rebase after selection changed. Both failure-first
  regressions now pass. Selection remains UI-only, single-clip and frame-based.
- `check_arranger_zoom`: 80 native Zoom-to-selection actions, preserved focus,
  selection, audio bytes and history, far offsets, one-frame clips and clear/
  removal fallback to unchanged Fit arrangement. Three core cases include
  10,000 bounded viewport calculations. Musical bar/beat display is separate.
- `check_imported_mixer_exact`: whole-percent track/master gain and pan, resets,
  Undo/Redo, rejection/cancellation, retired numeric/range/mute/remove events,
  persistent-master focus tails, original WAV byte identity, portable reopen,
  IndexedDB recovery and four viewport widths. Actual baseline callbacks could
  address a different remaining track after removal; new identity/version/DOM
  guards reject them. One thousand modeled control transitions are included.
- `check_media_exact`: actual shared-view controls with bounded authority/
  dispatch seams, typed values/reset, pending focus, rejection and successful-
  acknowledgement focus tails, explicit fresh-key/paste retry and four widths.
  This fixture is not Bridge or audio acceptance.
- `check_media_exact_bridge`: real Bridge and connected Mixer commands for gain,
  signed pan and submix, three Undo/Redo steps, portable roundtrip and every
  original WAV byte preserved. This is not local live playback or physical audio.

Independent reciprocal review found and repaired the numeric automatic-focus
rearming cases before qualification. Peer revision, authority, epoch, pending,
retired controls and ownership checks remain; no project/media schema or source
audio-buffer copying was introduced. Actual render/gesture and source-byte tests
remain distinct from synthetic stress and unavailable physical equipment.

### Updated live-silence oracle and retained WebKit finding

Run 51967725546 on `197e9bf` passed Node and Chromium 55/55. Firefox passed
54/55: the click was actually off, playback and its AudioContext were running,
but the analyser retained a peak of `1.7681436903063175e-16`. WebKit passed
54/55, failing recording progress after a refused close-up; Pages was skipped.

The proposed live-float oracle uses a finite peak <=1e-12 (-240 dBFS), explicit
metronome-off state, the original >0.02 click-positive condition, playing state
and an advancing running AudioContext. Existing offline/PCM assertions and
runtime DSP are unchanged. Independent native Firefox Float32 fixtures passed
13/13 controls, rejecting values just over the floor, 1e-11, 1e-10, a PCM16 LSB,
click amplitude and nonfinite input. This establishes numerical silence, not
literal zero bits or physical-output silence; the residue's exact DSP cause is
not claimed. The close-up progress assertion and deadline remain unchanged;
case/recording/input-context diagnostics were added to expose any recurrence.
Both results must be confirmed by current-head hosted qualification.

The numerical oracle now has a reproducible `check_live_silence_oracle` helper
using the same TAP peak scanner and exported predicate as the live check.
Coordinator and independent Firefox execution passed all 13 Float32 controls;
the helper is included in every hosted browser. This raises the matrix to
61 distinct check scopes while retaining all 55 original scopes. Independent
combined-source review and 37 focused guard tests passed without a blocking
finding; the prepared single-clip/zoom/imported/attached source remains locally
qualified, not merged or physically accepted.

### Hosted candidate 96c6655 — failed qualification retained

Run 51966451101: Node passed. Chromium passed 54/55; the faceplate check
reported a compressor handle clipped by 132px at 390px. Firefox passed 53/55;
strict metronome-off silence timed out, and an exact-control box measured
43.999938px against the 44px minimum. WebKit was still running at this checkpoint.
No failed candidate is merge-ready. The new editor/history/sticky scopes passed
in Chromium, including real advancing transport and Stop.

Final result for that run: WebKit passed 55/55 in 436 seconds. Node passed;
Chromium and Firefox failures above leave Pages skipped. The 45px exact-control
correction subsequently passed the unchanged native Firefox exact-Mixer check.

Prepared corrections keep all assertions: each faceplate is scrolled into view
before its unchanged geometry oracle, because Rack units use content-visibility
auto; IDs must be nonempty/unique and all panels are measured at all six widths.
The corrected check passed pinned Firefox and independent source review, but
Chromium confirmation remains pending. Exact controls now have a 45px CSS floor,
leaving margin for fractional-position rounding while keeping the strict 44px
test. Metronome-off still requires exact zero: diagnostics now report project
transport, actual peak and audio-context time/state on failure. No production
cause or repair of that audio failure is claimed without further evidence.

The second local increment adds descriptive standalone Piano/Mixer history and
focus-aware Control/Command undo/redo shortcuts, plus the single original sticky
transport. No history/project schema or connected-owner behavior is changed.
The reviewer caught and natively reproduced a disabled-button focus defect:
clicking the final Undo dropped keyboard Redo. The correction moves focus only
from the retiring focused history button to its enabled opposite, never from
an unrelated field. Seven history tests plus one focus regression include
1,000 actual ProjectController edit/undo/redo cycles; the native helper verifies
input/dialog/IME/repeated-key refusal and immediate Redo after the last Undo.

Sticky transport baseline at 320x480 and scrollY 900 placed Stop above the
viewport in both tools (Piano -663px; Mixer -353px). The correction splits the
file panel from the original single transport without cloning controls or
dispatch handlers. The Firefox layout-only check passed ten profiles, including
320x240, embedded tools, both internal-scroll extremes, readable BPM/position,
40 reflows, keyboard clearance and top-layer dialog focus. A ResizeObserver
updates scroll padding and is removed on teardown, with a resize fallback.
The strict default hosted helper additionally requires advancing playback and
Stop; `--layout-only` explicitly does not claim that audio result.

These increments were independently reviewed by the other implementation and
browser-QA workers. New native helpers run in each hosted browser, preserving
existing assertions. The final remote candidate and its hosted run must be
recorded separately; the local receipts below are not a green hosted claim.

The owner requested parallel implementation, testing, stress checks, independent
bug review and qualified merges against the Interface, Ergonomics and QA Tracker.
This round starts from correction PR #82 `b5755950f48a5ff13dcb39147b96ad7b5c405598`,
stacked on successor #79; main is `74bacf7958c1e147c1004768d86409b7893dad4f`.
The older #60 → #61 → #62 serial merge plan is superseded by the successor's
preserved ancestry. Do not merge those held intermediate trees.

Source-bound local milestones:

- Editor selection: baseline failed both blur and resize interruption checks;
  the correction restores the prior selection, releases capture and ignores
  stale pointer events. Three new Node tests include 1,000 interrupted cycles.
  A native Firefox check covers real drag/resize, explicitly injected window
  blur, restoration, late release and a fresh gesture at 800/390 CSS px. This
  is not physical touch or operating-system focus acceptance.
- Built-in Mixer: exact whole-percent gain/pan fields, labeled reset to the
  project defaults and invalid/stale-draft rejection use existing commands and
  ownership fences. Seven new Node tests include 1,000 modeled transitions.
  Firefox verifies exact entry, negative pan, invalid/fraction rejection,
  Escape/reset, portable save/load, renamed accessible labels and four widths
  (320/390/768/1280) in two layouts. Imported media and attached-stem numerical
  controls remain separate work; no complete Mixer acceptance is claimed.
- Rack reconnect qualification: baseline current-head hosted run 51720841522
  passed Node/Chromium but failed Firefox/WebKit in `check_rack_controls`;
  Pages was skipped. The old test raced a disconnect against a disabled click
  and mistook any changed status text for a replacement owner. Its correction
  explicitly drops one outgoing native command, waits for the real replacement
  host identity, checks unchanged restored state/empty history and requires
  one fresh native edit/one undo step. The isolated corrected reconnect scope
  passed three consecutive pinned-Firefox runs. Two of three full control checks
  passed; another run exposed an intermittent earlier exact-entry failure,
  which remains under investigation rather than being discarded.

At local combined milestone `7b0e5dc809e0b5ee850f604e8e6c831df028dcec`
(tree `4b910fafc6eed65d9193aeb78cfad32c5428e0b2`), `npm test` passed
1,396 tests with zero failures/skips. Node was 24.24.0; CI still qualifies its
declared Node 22. Independent coordinator runs of `check_exact_mixer` and
`check_editor_interruption` passed using Python Playwright 1.57 / Firefox
144.0.2 (build 1497). Diagnostic self-test/fixture-test/self-test commands also
completed successfully with NumPy 2.3.5; those are synthetic, not device results.
These milestones do not qualify subsequent changed trees automatically.

Independent review: the keyboard/Mixer worker reviewed the editor change, the
editor worker reviewed the Mixer binding/authority changes, and the coordinator
reviewed both plus the reconnect test. No blocking finding remained in those
bounded source changes. This is not a formal GitHub approval, a security
certification or a review of every historical vendor/plugin line.

Current completion boundary: no physical audio/touch or human screen-reader
session was run. Local Chromium downloads failed and WebKit's required system
libraries were unavailable; these are unavailable, never passes. Mandatory
hosted Node, three browsers and Pages qualification on the final candidate,
independent review of later changes and post-merge verification remain required.
No production Pages publication is authorized by this round. The existing Wiki
sync is an acknowledged consequence if the cumulative guide changes reach main.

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

## Final integration readiness-race remediation — December 26, 2026

The frozen `fe615ca` tree passed run51971718583: Node, Chromium63/63,
Firefox63/63, WebKit63/63 and Pages packaging. PR82 merged normally into PR79
as `c7fb745`, preserving tree `3de04dcfd9f82ecec1a1f45b86055337485876f6`.
The resulting PR79 run51972779933 passed Node/Chromium/WebKit but Firefox
failed62/63: `check_arranger_inspector` could not find Third.wav immediately
after fixture import. Pages was skipped. This failed run remains a failure;
main integration was held.

Two workers independently reproduced the symptom by holding local recovery
for1.5s. Playwright1.57's `to_be_enabled()` on the disabled fieldset returned
success while its child file input remained disabled. The static empty-inspector
text also passed. `set_input_files` nevertheless dispatched change while the
application was busy; the existing import guard cleared/refused that operation.
After recovery, no clips existed and no page error occurred. Waiting for the
actual `#arr-import` input to become enabled made the same import succeed.
The original hosted run did not capture readiness diagnostics, so its precise
recovery scheduling is not independently known; this is a deterministic
reproduction of the same race and symptom, not a claim of a production defect.

Only the inspector/Zoom fixture readiness gates and regression coverage change.
Product import/recovery code, the existing five-second clip assertions and source-byte,
history, layout and stale-edit oracles remain intact. Actual input readiness uses
a bounded15-second wait, matching other file-operation readiness gates; there
are no retries or content-assertion timeout increases. New final-head hosted
Node/browser/Pages success is required before normal expected-head main merge.

Focused repair receipts: author-side complete native Firefox inspector and Zoom
journeys passed at1280/320px with delayed recovery; coordinator independently
passed both complete journeys on task-local WebKit26.0. Independent source review
was clear. Thirty ordinary Firefox startup/import cycles passed (maximum import
0.207s); the deterministic injected race, rather than a generic slow decode,
supports the corrected readiness target. These local receipts do not replace
hosted final-head qualification or physical-device acceptance.

## Post-merge muted-startup audit — December 26, 2026

PR79 merged after run51974659144 passed Node, all63 browser scopes on each
engine and Pages packaging. Main2db9cb5 has the identical d83d240 tree.
Automatic main run51975957985 subsequently passed Node/Chromium/WebKit but
Firefox62/63 failed live click-off silence: peak2.5345799677806147e-12
exceeded the1e-12 bound while metronomefalse, playingtrue and audio running.
Pages packaging was skipped. This remains a failed result; no rerun or floor
increase was used to relabel it.

Two independent live Firefox investigations used a task-local loopback virtual
audio sink. A simple constant-source0.5-to0 control drained to exactzero.
The real default nonempty project, with both mutes accepted before Play,
produced a repeating0.35/420ms delay tail in raw audio frames and analyser data.
Removing only notes/drums in an in-memory control, or bypassing effects, removed
that tail. The nonempty production fixture is retained in the repaired test.

A separate held-command probe demonstrated a fixture setup race: the old
positive peak check could pass on instruments before mute/metronome commands
completed. Setup must await accepted edits and verify actual state. That change
alone did not remove the startup tail.

Causal tracing found the graph initialized while suspended after the first mute,
with drums still at0.65. A subsequent accepted drums mute scheduled a smooth
transition at the same suspended clock time. When audio first ran, that decay
leaked into the delay. Capturing and holding current AudioParam values alone did
not fix this case. Applying mix changes immediately while suspended did: the unchanged nonempty
live Rack had click peak0.0968857 and exactzero raw/analyser output from1.289s
through6.391s after click-off, with no page errors. Native controls linked the transient to a scheduled pre-play transition.
The final repair preserves existing running-context smoothing unchanged; broader
retarget automation changes and a simulated running-clock helper were excluded.

The1e-12 silence bound, original positive click, negative leakage/nonfinite
controls and offline/PCM oracles stay unchanged. This is synthetic native
virtual-output evidence, not physical speaker/device qualification. Fresh
current-head CI and normal expected-head follow-up integration remain required.

Separate Wiki run51975957899 could not clone d-w-b.wiki.git (repository not
found). The workflow recommends first-page initialization; that result alone
does not distinguish uninitialized Wiki from access/configuration. No Wiki
publication success or production Pages deployment is claimed.

Final repair also settles the authoritative mix at transport Start, inside the
existing guarded reanchor/failure-retirement boundary before scheduling voices.
This covers browsers whose context is already running before Play. Seek and
tempo reanchors retain their prior behavior; running mix-target smoothing is
unchanged. The fixture now awaits both accepted mute/unmute edits and actual
metronome-on state, retaining the original nonempty notes/effects and all
silence/positive/leakage assertions.

Two native browser regressions are mandatory in the hosted matrix:
- `check_mix_automation`: routed and ordinary native PCM,1,000 pre-render edits
  each, exact-zero muted startup plus configured nonunity gain/signed pan.
  Baseline failure had muted peak0.707106769; repaired output is zero.
- `check_engine_start_mix`: actual running AudioContext and raw worklet frame
  observations, immediate accepted mute followed by Start with no settling wait,
  finite advancing frames, exact-zero silence and unmuted positive control.
  Disabling only start settlement failed Firefox at0.00671424 and WebKit at
  0.00618502; actual source passed exactzero in both with positive peak above0.19
  and more than104 observed blocks. There is no simulated running clock.

Final full Node:1,460/1,460. Complete native Firefox144.0.2 and task-local
WebKit26.0 Rack mix checks passed with original strict1e-12 silence and original
offline/export/solo/attached-mix/second-mixer oracles. Independent source review
and counterfactual native verification found no blocker in the repair. A new
startup-settlement failure test verifies graph retirement, stopped state and
context cleanup. The shared rollback fault fixture still injects adoption then
rollback failure and keeps all original retirement assertions.

Coordinator independently passed both new native regressions plus the complete
original Rack mix journey on task-local WebKit26.0 after integration:112 silent
blocks with peak0,104 positive blocks with peak0.202463582, finite advancing
frames; both suspended PCM graphs peak0 with expected signed-pan values.
The final hosted matrix now contains65 scopes per browser, retaining all prior63.
