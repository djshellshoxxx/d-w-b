# Roadmap and engineering ledger

This file is the initial authoritative task ledger. Allowed statuses: Planned, In progress, Implemented, Verified, Blocked, Deferred. Record evidence before marking a capability Verified.

## Current GUI-first checkpoint

The user has prioritized GUI design and approved a realistic Reason-like rack concept. FL Studio is the mixer/composition functionality reference. The canonical remote is `djshellshoxxx/d-w-b`; the historical GUI draft has been imported and the latest integrated baseline is recorded in the handoffs below.

Bridge, Piano Roll and built-in two-track Mixer prototypes have hosted browser regression evidence; full workflow, visual and hardware acceptance remain open. The rack GUI now has a cabled Bridge overview, mounted screens for visual workspaces, and an Effects layout preview with individual devices and WebCLAP/WAM 2 CRT housings. Plugin hosting remains planned. These prototypes do not fulfill the broader feature gates below. See [validation](VALIDATION.md), [GUI brief](GUI_DESIGN.md), [Bridge rack behavior](BRIDGE_RACK_GUI.md), and [prototype contract](BRIDGE_IMPLEMENTATION.md). Prioritize standalone workflow completion and GUI qualification before speculative engine expansion.

| ID | Deliverable | Status | Required evidence |
| --- | --- | --- | --- |
| DW-001 | Product brief and standalone contracts | Implemented | README and docs describe requirements without claiming working tools |
| DW-010 | Stack and static page entry strategy | Planned | Direct load and refresh of each implemented tool URL |
| DW-011 | Project model and edit commands | Planned | Versioned save/reopen, undo, and invalid-input behavior |
| DW-012 | Engine and transport | Planned | Stable timing independent of visible controls |
| DW-013 | Media persistence and portable projects | In progress | Media collection, missing assets, interrupted writes, quota handling |
| DW-020 | Standalone mixer | In progress | Mix and export two imported tracks; save/reopen |
| DW-021 | Standalone piano roll | Planned | Compose, hear, save/reopen, and export with bundled instrument |
| DW-022 | Standalone editor | Planned | Select, edit, undo, export; preserve original media |
| DW-023 | Standalone arranger | Planned | Multiple clips/tracks; accurate preview and rendered timing |
| DW-024 | Standalone recorder | Planned | Record, audition, download; interruption/device checks |
| DW-025 | Standalone instruments | Planned | Playable default instrument and saved presets |
| DW-026 | Standalone effects | Planned | Audition and render a saved effect chain |
| DW-027 | Standalone export | Planned | Supported input renders without another page |
| DW-028 | Standalone plugin workbench | Planned | Instrument and effect independently auditioned |
| DW-030 | Studio session coordinator | Planned | One authoritative session and playback owner |
| DW-031 | Mixer/piano-roll attachment | Planned | Snapshots, shared edits/undo, no duplicate audio |
| DW-032 | Attach/detach and disconnection recovery | Planned | Preserve standalone work and recover interrupted sessions |
| DW-040 | WAM 2 adapter | Planned | Load, events, automation, state, delay, dispose, export |
| DW-041 | WebCLAP adapter and qualification | Requested, planned | Exact plugins/builds and recorded compatibility results |
| DW-050 | Recording overdubs | Planned | Measured recording alignment on qualified devices |
| DW-051 | Buses, sends, automation | Planned | Preview/export agreement and predictable routing |
| DW-052 | Mobile and accessibility qualification | Planned | Touch, keyboard, focus, resize, interruption/resume evidence |
| DW-060 | Detachable windows | Deferred | Reliable independent tools and Studio attachment first |
| DW-061 | Comping, stretching, freeze, stems | Deferred | Separate bounded feature definitions |
| DW-070 | Native plugin hosting | Deferred | Separate product/architecture decision |
| DW-071 | Collaboration and remote control | Deferred | Separate synchronization and product scope |

## Ownership and handoffs

Before beginning, record task ID, owner/session, branch, base commit, intended files, and acceptance criteria. Inspect existing work and handoffs before duplicating a feature. Use isolated branches/worktrees for parallel edits and one integrator for overlapping work.

For completed work, record exact commit, checks, actual results, browser/device versions when applicable, limitations, and follow-up tasks. Unit tests alone do not prove browser, hardware, audio-quality, or production compatibility.

## Initial product checkpoint

A standalone mixer can import several parts, mix them, save its project with media, reopen it, and export the intended result. A standalone piano roll can then create and export a playable composition. Their shared Studio session is qualified after both independent workflows work.

### Baseline import and GUI follow-up (2026-11-29)

Canonical destination: https://github.com/djshellshoxxx/d-w-b (owner-designated). DW-000 baseline import remains blocked on publishing the archive; see repository issue #1. The local archive follow-up fixes stale note-screen telemetry on disconnect/suspension, with a 32/32 Node suite (fake-DOM regression, not browser proof). No remote commit or merge is claimed. Preserve this change alongside the original source, then qualify GUI/IndexedDB in browsers before completing DW-020 and DW-021. Reconcile against current remote main before import or applying the follow-up.

### Edit-history follow-up (2026-11-29)

DW-011 partial progress: corrected no-op dispatch so unchanged edits preserve undo/redo and do not produce spurious revisions or writes; 34/34 Node tests pass. Preserve this incremental change and the earlier Bridge note-screen fix in the next source import. Browser and persistence acceptance remain open. DW-000 still blocks remote integration; see issue #1.

### Browser persistence qualification entry point (2026-11-29)

DW-013 remains Planned, but a local browser runner now exists at `/tests/persistence-runner.html` to execute the pre-existing IndexedDB suite against real browser storage without overwriting normal recovery scopes. The local HTTP integration test validates that the runner and existing standalone routes are served correctly. `npm test`: 35/35 passed in Node 22.16.0. Chromium local navigation was blocked by environment policy; do not mark DW-013 Verified until actual browser checks pass in Chromium/Firefox/WebKit as available. Source publication remains blocked until the owner archive is imported to `djshellshoxxx/d-w-b`; continue from this qualified source snapshot, not the older 34-test artifact.

### Static server isolation follow-up (2026-11-29)

DW-010 partial qualification: the local HTTP server now prevents static symlinks escaping the source root and restricts methods to GET/HEAD; the security integration test first reproduced the leak, then passed after the fix. `npm test` remains 35/35 with stronger test assertions. Chrome administrator policy prevents localhost navigation in this execution environment; use a permitted browser for visual/IndexedDB checks rather than modifying the administrator policy. DW-000 import into owner repository is still required; no source merge claimed.

### R5 — bounded replacement history and portable browser qualification (2026-11-29)

DW-011 partial: project load/new/restore now uses the same fifty-entry history bound as ordinary edits and redo. A regression test reproduces the prior unbounded 55-entry history and verifies the retained undo range. The local suite passes 36/36 tests. DW-010/DW-013 partial: the server reports its actual bound port when requested to use port 0; the integration test and Playwright runner use this to avoid port collisions. The new `DAW qualification` workflow runs Node tests and browser smoke/IndexedDB checks in Chromium, Firefox and WebKit on GitHub-hosted Linux runners. The workflow, browser runner syntax, and ephemeral server startup are locally checked, but the browser matrix has not run and is not a verified compatibility claim. No audio-device or cross-page session acceptance is implied. DW-000 remains blocked on remote source import; do not reimplement these local changes. Import the R5 archive as a reviewed baseline preserving the existing MIT LICENSE and main history, reconcile any newer remote source before writing, and then qualify DW-013, DW-020 and DW-021.

### R6 — project replacement safety and portable recovery (2026-11-29)

DW-011/DW-013 partial: a clean standalone project can be replaced from a portable project file even when browser recovery storage is unavailable. A dirty current project is not replaced after a failed preceding checkpoint; concurrent edits and lost write ownership invalidate a pending replacement. Once a replacement is adopted, failure to checkpoint it is reported as an explicit recovery warning, not as a failed load. If the old checkpoint failed but the new one succeeds, the old project remains in bounded undo history and its unavailable recovery checkpoint is disclosed. The standalone and Bridge UI preserve warning feedback. Six controller regressions were added; three reproduced failures before repair, and the complete Node suite passes 42/42. A separate browser storage-denial fixture was added to the hosted smoke runner; it remains unexecuted. DW-000 remains blocked on source import; direct Git DNS failed again, and the connected GitHub API sees only LICENSE on main at b42d1524ec06e31ea1f51773e81681e6dd857093. Use the R6 snapshot instead of R5 when importing, and reconcile any newer remote work. No remote integration or native browser acceptance is claimed.

### R7 — attachment serialization, interrupted audition cleanup, and publication transport (2026-11-29)

Owner/session: R7 sequential local engineering; source anchor R6 archive SHA-256 `ef88152ac7f37deb34f7e69b512a834e48648bdd9bb65968056feaf07de5bb29`; observed remote main `b42d1524ec06e31ea1f51773e81681e6dd857093`. DW-012 partial: an interrupted audio context now clears audition voices and queued MIDI even with transport stopped, and cancels at the frozen clock instead of leaving an audible fade scheduled on resume. DW-031/DW-032 partial: attachment reserves the connecting state before storage and engine shutdown, shares one in-flight connection, blocks edits and replacement during the transition, leaves standalone intact after failed checkpoint, and ignores stale client events after detach/close. Added six controller regressions, one audio regression, and one Node integration test using genuine BroadcastChannel with substituted lock/recovery boundaries. `npm test`: 50/50. Hosted browser runner now includes two-page attach/edit/disconnect/recovery and Piano Roll compose/save/reopen/non-silent stereo PCM export, not yet executed. DW-020 imported-media mixer remains Planned; these changes do not implement media channels. DW-000 remains blocked on remote publication; direct Git DNS still fails. Use R7 complete archive (supersedes R6) or accompanying ASCII exact-blob transfer manifest to publish a complete reviewed source branch through the connected GitHub API without relying on CLI network. Compare all source blob SHAs and final tree, preserve existing LICENSE/history and do not merge before applicable qualification/review. See issue #1. No native browser or hardware acceptance claimed.

### DW-000 — GitHub source publication (2026-11-29)

Current owner/session: integration coordinator; branch `import/daewaeb-r7-baseline`, PR #2, parent main `b42d1524ec06e31ea1f51773e81681e6dd857093`. The complete R7 snapshot (54 files) is now published in commit `58bd5ddc946389f5d6683d6b9fe618a9c08eddc0`; the GitHub tree `63a29da676cc0cc23c7c4758db7c7e5e42be6ac0` matches the locally verified exact R7 manifest plus unchanged LICENSE. DW-000 **In progress**: publication complete, integration pending. Node 50/50 local pass; hosted Node check passed. Run 46285673248 failed all three browser jobs before browser tests ran: ubuntu-latest resolved to unsupported 26.04 with Playwright 1.57. Pin browser runner to ubuntu-24.04 and requalify on current head. Required browser cases and assertions unchanged. Do not merge until checks and review qualify; branch protection detail API denied (403). The earlier import-blocked notes are historical, not current. DW-020 and DW-021 remain planned; no hardware acceptance or full browser acceptance yet.

### DW-000 closed acceptance / DW-020 PCM media foundation (2026-11-29)

The authoritative repository is `djshellshoxxx/d-w-b`. Baseline PR #2 merged at `adb99d72eebdcd435c6c7b1ec10fa69e40ef2830`; post-merge run 46285946345 completed successfully (Node, Chromium, Firefox, WebKit). Import branch has zero unique commits and is retained. Prior publication blockers above are historical. No hardware/visual acceptance is implied.

DW-020 / DW-013 dependency: first bounded media slice, owned by sequential integration coordinator on `feature/dw020-pcm-media-foundation` based on the above main SHA. New `src/core/media.js` and `tests/media.test.js`: strict mono/stereo PCM16 RIFF/WAVE import, file size check before read, finite normalized PCM, deterministic stereo mix at a shared sample rate, gain/pan/mute/solo/master, zero padding, and reuse of the existing WAV exporter. Limit 16 MiB per file, 60 seconds per track, 8 tracks, 6 million aggregate channel samples, 8–48 kHz; mixed rates, unsupported layouts/encodings and malformed files are explicitly rejected. PCM headroom is retained until PCM16 encoding. No resampling, real-time playback, persistent media, UI controls, or shared Bridge routing are implemented by this slice. Eight new Node tests including malformed chunk fuzz and export roundtrip; hosted CI pending for this candidate. Acceptance still requires at least two imported tracks in the actual Mixer UI, preview/playback and media-inclusive portable save/reopen, recovery and rendered export with browser evidence. Next: integrate media assets and track identity in a versioned project contract without invalidating v1 recovery; then wire the standalone UI and live/offline parity. Keep the current two built-in tracks working and avoid parallel conflicting project schema changes.

### R9 — DW-020 foundation integrated / DW-013 portable media envelope (2026-11-29)

PR #3 merged at `e7e086f6caa785c0cd16393a05bb2f8b0984979b` after all four exact-head CI jobs passed (run 46291846855); import branch is an ancestor, retained. Coordinator reviewed the three-file diff; no external reviewer was recorded. Post-merge Node passed; browser jobs pending at first observation. New sequential candidate `feature/dw013-portable-media-mix` owns `src/core/media-mix.js`, `tests/media-mix.test.js`, `docs/MEDIA_MIX_PACKAGE.md` and this ledger. Implements bounded binary media envelope with original PCM WAV bytes, stable identity and mix controls, exact length and version validation, same-rate and aggregate limits, and local file preflight. Six new Node tests authored; current-head qualification pending. Existing v1 project/session untouched. No IndexedDB media recovery, UI or live audio integration yet. Next implement standalone media mode with atomic recovery, preview/export and browser fixture roundtrip as specified in [media package](MEDIA_MIX_PACKAGE.md). Do not mark DW-013/DW-020 Verified yet.


### R10 — DW-013 merged; DW-020 standalone imported media interface (2026-11-29)

PR #4 merged with expected-head guard at `6237d3e425edbf4df2f0ff0b5e39473565f0977a` after all four jobs passed on head `4a8a76ad0c2551e5be034547aaa522eb0cd8db06` (run 46296951609). All prior branches are retained and ancestry-preserved. Post-merge run 46302589572 pending at initial observation. Coordinator reviewed full diff; no external review was recorded; main reports unprotected, rulesets empty, detailed protection read returned 403. No bypass. Candidate branch `feature/dw020-standalone-media-mixer` based on this merge provides separate `/mixer/?media=1` mode linked from existing Mixer; atomic multi-file import, eight-track bounded PCM mixing, gain/pan/mute/solo, master, local Web Audio preview with cancellation on edit/stop, portable save/open and PCM16 WAV export. No automatic IndexedDB media recovery yet; explicit download and unload/replace warnings protect unsaved work. Existing Bridge/v1 project is untouched by this mode; no media attachment or resampling claim. Three import tests and a browser fixture journey added; qualification pending. Next validate exact head and integrate only when green; then implement atomic current/previous media recovery with concurrent-writer protection, quota/denial tests and visual/mobile QA. DW-013 and DW-020 remain In progress.

### R11 — DW-020 browser qualification repair (2026-11-29)
PR #5 head `36913c5abca821a684da3c2181a5010a79a6d1fb` failed Firefox (run 46302841812; job 141471432136): native preview remained Starting preview for 5 s. Node, Chromium and WebKit passed. Main `6237d3e425edbf4df2f0ff0b5e39473565f0977a` post-merge run 46302589572 passed. Earlier donor branches have zero unique commits by ancestry. Same PR repair: bound pending audio resume to 3 s, close a failed context and allow retry, ignore stale context state callbacks, add unit and injected stalled-device browser tests, provision a real virtual output sink for Firefox CI. Missing headless audio output is a hypothesis, not a confirmed root cause. Keep the original native preview assertion. Qualification pending; no physical-device claim. DW-013 atomic media recovery remains next after DW-020 preview qualification. No parallel branches or merges in this repair.

### R11 — DW-020 merged; DW-013 automatic media recovery candidate (2026-11-29)
PR #5 merged at `7296627fe5c590a461ef963a3d58faa357e873c8` after 70/70 Node and Chromium, Firefox, WebKit passed on head 349bd4e2e193ae7e45f05c996771d015fbc205f0 (run 46308570057). Merge tree matches qualified head. Firefox native preview start/stop succeeded with a virtual PulseAudio output; injected stalled-resume failure and cancellation passed. Physical devices remain untested. Main post-merge run 46308737630 in progress at initial observation. DW-020 explicit import, mix, portable reopen and export are now integrated; overall DW-020/DW-013 remain in progress pending recovery and full acceptance. Single new candidate `feature/dw013-media-recovery`: separate IndexedDB current/previous record with opaque CAS token, exact original media envelope, explicit empty snapshots, atomic transaction completion and stale-writer rejection; debounced serialized GUI checkpoints, startup edit gate, previous valid fallback and persistent warning with portable backup when recovery is unavailable. No shared Bridge media or v1 schema changes. Three Node snapshot contract tests and native browser stale-tab, corruption/fallback, empty state, injected quota and denial acceptance added; pending current-head qualification. No cryptographic integrity guarantee for valid-looking changed PCM bytes. Next qualify, merge guarded when green, then mobile/keyboard UI and physical audio; DW-021 follow-up as planned.


### R12 — DW-013 recovery integrated; DW-052 imported mixer accessibility (2026-11-29)
PR #6 merged at `336e4cc27399c69a3078cedad62c97288ef97b40` with expected-head guard after all four jobs passed on exact head `2e835b42039208c20e8a567f7179f395facf334e` (run 46309036061); merge tree identical to qualified head. Prior main run 46308737630 passed. All five donor branches preserved; no other unique PR before merge. Coordinator reviewed full recovery diff; no independent reviews recorded. Main reports unprotected; rulesets empty, protection detail read denied. No bypass. Native browser recovery cases include stale tab, corrupt latest fallback, empty state, and injected quota/denial; physical devices and storage eviction guarantees remain out of scope. DW-020 and DW-013 remain In progress for broader acceptance. Next candidate DW-052, sequential coordinator, branch `feature/dw052-media-mixer-accessibility`, base the above merge: scoped light-panel text contrast, stable slider names, named track groups, focus restoration after remove, minimum 44px primary targets and responsive header/file controls. Hosted browser test covers 320/390/768/1280 CSS-pixel layouts, keyboard gain/mute/remove, and persisted empty state. Tests not yet executed on candidate; no physical touch or screen-reader claim. After qualification, continue DW-021 standalone piano roll; retain Phase 1.
