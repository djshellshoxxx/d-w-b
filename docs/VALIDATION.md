# Draft validation and handoff

Status at GUI-first checkpoint: **prototype; browser and visual qualification incomplete**.

## Evidence

- `npm test`: 31 passed, 0 failed. Includes 18 project/persistence interface tests, 7 audio scheduler/PCM tests with fake audio nodes, 3 rack connection-state tests and 3 workspace-navigation logic tests with fake windows.
- JavaScript syntax checks passed for the changed Bridge, rack-display, Effects, tool and navigation modules and local server. Earlier checks also cover session/controller modules, engine and browser persistence test module.
- Static HTML checks passed for Bridge, Effects, Mixer and Piano Roll: unique IDs and existing local links/assets. All original Bridge control IDs remain, with eight matching source/destination socket pairs. Whitespace checks passed.
- Native IndexedDB browser checks are authored but have not executed.
- Browser audio, cross-page integration, responsive layouts, waveform display and actual sound quality are not verified.

The bundled headless browser was absent. System Chromium could not launch because the environment rejected a socket operation. The available cloud browser could not reach the local preview server; attempts stopped at that restriction. Do not treat these as application test failures or as evidence of browser compatibility.

## Current boundaries

Bridge, Piano Roll and Mixer have audio/project prototypes; Effects has a standalone GUI layout preview. Bridge now has a physical controller and cabled equipment rack with real note/peak readouts for the two existing tools. Piano Roll and both Mixer orientations use mounted screens, metal panels and physical control styling. Effects offers individual rack devices, layout editing and planned WebCLAP/WAM 2 CRT host slots. The new rendering, drag controls and window focus behavior still require real browser qualification.

Mixer audio is the two built-in synth/drum tracks. There is no imported-audio mixing, WAM/WebCLAP/native plugin hosting, bus routing, external MIDI, recorder or arranger. Effects controls and serial routing are a layout preview, with separate local storage; they do not process audio or join Bridge. Generated concept images show explicitly labeled example data and future devices, not browser screenshots or verified plugin output.

The Bridge draft uses Web Locks for a single owner and BroadcastChannel for same-origin state/telemetry. It requires a user gesture in Bridge to enable connected playback. A duplicate Bridge shows a read-only saved snapshot, not a live subscriber. Connected views retain the last received state when the owner disappears; automatic engine takeover is not implemented.

Recovery stores two validated note/mix/instrument/settings snapshots in IndexedDB. It cannot reconstruct edits that were never saved, unsaved recordings, unavailable media or cleared browser storage. Downloaded project files provide a separate portable backup.

The scheduler uses AudioContext.currentTime with timer-driven lookahead. It is not an AudioWorklet scheduler. Note/transport edits reanchor scheduling and can interrupt sounding notes. Render/export is one eight-beat sequence with a bounded tail. Meter values are mono monitoring peaks, not true-peak or CPU measurements.

## Next work after GUI decisions

Qualify standalone input/playback/save/export; cross-page handshake/edit/conflict/disconnection; duplicate ownership; snapshot rollback and storage failures; keyboard and touch interactions; waveform calculations; and real browser/device interruption behavior. Do not mark a whole DAW capability verified from these unit tests.

## Local follow-up — Bridge note screen (2026-11-29)

On the owner-supplied 47-file archive, cleared the note thumbnail and playhead when the Piano Roll link is unavailable; reconnection restores the same pattern, and suspended playback hides the playhead. Initial markup also hides the playhead and announces the unavailable state. This fixes stale GUI telemetry without changing audio or session ownership. `npm test` passed 32/32 (one new fake-DOM regression). `node --check src/bridge-rack.js` and `git diff --check` passed. Actual browser visual/audio acceptance is still outstanding. This local follow-up is not evidence of a remote merge; canonical repository `djshellshoxxx/d-w-b` still requires baseline import.

## Local follow-up — edit history (2026-11-29)

`ProjectController.dispatch` now detects a validated no-op before updating history, revision, engine, autosave or session publication. Re-entering an unchanged normalized name no longer consumes an undo slot or destroys a redo entry. Command schema and viewer write checks still run first. Two controller-level tests cover these behaviors, including validation and write permissions; the primary regression fails against the preceding controller. `npm test`: 34 passed, 0 failed on Node 22.16.0. Browser qualification remains blocked: Chromium 144 launched with alternate headless flags but navigation to the local server returned `net::ERR_BLOCKED_BY_ADMINISTRATOR`; no bypass attempted. Direct Git DNS resolution also remains unavailable; no remote import claimed.

## Local follow-up — browser recovery test entry point (2026-11-29)

Added `tests/persistence-runner.html`, a same-origin manual browser entry point for the previously authored `runPersistenceBrowserTests()` suite. Serve the repository with `npm start` and open `http://127.0.0.1:4173/tests/persistence-runner.html`; the page exposes named check results and a `data-test-status` signal. Tests use randomly generated recovery scopes and clean up after execution. The test runner does not touch normal project scopes. Added `tests/server.test.js` which starts the real local HTTP server and verifies all standalone tool routes, the test page/module, static MIME types, and refusal to serve hidden/unknown paths.

Node.js 22.16.0 `npm test`: 35/35 passed (34 previous plus one new HTTP integration test). Chromium 144 browser executable launched, but local test navigation returned `net::ERR_BLOCKED_BY_ADMINISTRATOR` in this environment; real IndexedDB browser pass remains **unverified**. No browser pass is claimed and no policy bypass attempted. The archive can be incorporated into the owner-designated `djshellshoxxx/d-w-b` repository when Git write access to the local source is available. The canonical remote was rechecked and still contained only `LICENSE` on `main` with no open PRs or other branches at this run.

## Local follow-up — administrator environment diagnosis and static server boundary (2026-11-29)

The managed Chromium profile has a system-enforced policy at `/etc/chromium/policies/managed/000_policy_merge.json` containing `"URLBlocklist": ["*"]`, which explains `net::ERR_BLOCKED_BY_ADMINISTRATOR` for localhost browser navigation. This is an environment restriction, not an application/browser failure, and was not bypassed or altered. This execution container also cannot resolve `github.com` through DNS; the connected GitHub app can still inspect and mutate GitHub objects where its supported operations permit it. Real browser IndexedDB verification therefore requires an authorized browser environment with localhost navigation enabled.

A new regression case reproduced an actual DAW static-server vulnerability: following a symlink inside the source tree could return a file outside the served root with status 200. The server now resolves the real path before reading and rejects targets outside the root; POST requests return 405, and HEAD serves headers without a response body. The symlink regression initially failed as expected, then passed after the fix. Full Node unit/integration suite: 35/35 passing, with additional security assertions added to the HTTP integration test (not counted as new top-level tests). Actual browser E2E and GitHub source publication remain pending.

## R5 — bounded history and browser qualification automation (2026-11-29)

A new controller regression reproduced 55 retained undo entries after 55 project replacements despite the intended cap of 50. `rememberProject()` now applies the same bounded history policy to dispatch, redo and replacement (load/new/restore); the test confirms that only the most recent 50 states can be undone. The test failed before the fix and passed afterward. Full `npm test` in Node 22.16.0: 36 passed, 0 failed. All JS/MJS syntax checks passed. The HTTP integration test now binds port 0 and parses the server's actual listening port instead of racing another process for a previously free port.

The local environment's browser restriction and GitHub DNS failure remain unresolved. To avoid weakening managed policies, `.github/workflows/qualification.yml` defines separate Node and three-browser jobs. `scripts/browser-smoke.py` starts the production static server on an ephemeral loopback port, checks Bridge ownership/rack, standalone mixer and piano-roll UI, Effects layout/connection view, and all nine existing native IndexedDB checks, failing on unexpected uncaught page errors. Local evidence is limited to Python syntax/CLI, workflow YAML parsing and ephemeral-port HTTP startup (runner page returned 200); no browser journey or hosted CI result is claimed. On an authorized environment with Python and browsers installed:

```sh
python -m pip install playwright==1.57.0
python -m playwright install chromium firefox webkit
python scripts/browser-smoke.py chromium
python scripts/browser-smoke.py firefox
python scripts/browser-smoke.py webkit
```

The workflow installs system dependencies on its Linux runner. A passing smoke run does not qualify physical audio devices, full visual ergonomics, offline audio output, all project persistence failure modes, or inter-tool audio/session handoffs. Record exact CI commit, browser versions and failures before declaring milestones verified. Source publication still requires importing the owner-provided archive; this local change has not been pushed or merged.

## R6 — portable recovery and replacement safety (2026-11-29)

Node 22.16.0: 42/42 tests passed. The new controller tests cover recovery-denied replacement of a clean project, refusal to discard dirty work if its preceding checkpoint fails, accurate status after a final checkpoint failure, concurrent edits during checkpoint, ownership loss, and the partial-recovery case where the new checkpoint succeeds but the previous one failed. Before the fix the clean-load, post-adoption failure and concurrent-edit tests failed. JavaScript syntax checks and Python browser-runner compilation passed. These tests inject checkpoint failure, not actual IndexedDB behavior. The browser smoke script now separately injects storage denial into a fresh context, opens a valid portable project and checks that the project name and recovery warning remain visible. This new browser test was not executed: Playwright's expected Chromium executable is absent, and installed system Chromium is managed by URLBlocklist ["*"]. No browser policy was changed. Hosted CI remains the intended qualification path after import.

### R7 local evidence (2026-11-29)

- Node 22.16.0: `npm test` 50/50. The added audio test exercises the production engine with a fake audio context; it reproduced retained audition voices and delayed interruption cancellation before repair. Six new ToolController tests cover duplicate attach requests, late edits, checkpoint failure, racing replacement, close during checkpoint and stale client events. A seventh session test exercises actual Node BroadcastChannel with a substituted Web Lock and recovery store, including checkpoint, remote edit, disconnect and stopped detach. This is not native browser IndexedDB/Web Locks proof.
- `node --check` on JavaScript sources/tests and `python -m py_compile scripts/browser-smoke.py` pass; `git diff --check` passes. Playwright 1.57.0 is installed, but its Chromium, Firefox and WebKit executables are absent. The expanded hosted smoke tests (two-page attachment and Piano Roll portable roundtrip/PCM export) have not run. No browser or physical audio acceptance is claimed.
- Canonical GitHub main remains license-only, with no other branches or open PRs observed. The branch protection detail endpoint returned 403; protection settings are not fully verified. Direct `git ls-remote` failed DNS resolution. The attached exact-blob text manifest is intended to enable API-based source import by a subsequent run; transfer through the connector has not been executed. Preserve all local changes and qualify the actual published tree before merging.

### Hosted qualification — baseline import PR #2 (2026-11-29)

Exact R7 import commit `58bd5ddc946389f5d6683d6b9fe618a9c08eddc0`, tree `63a29da676cc0cc23c7c4758db7c7e5e42be6ac0`, local Node 22.16.0 50/50. GitHub Actions run [46285673248](https://github.com/djshellshoxxx/d-w-b/actions/runs/46285673248) passed Node; Chromium, Firefox and WebKit failed during Playwright browser installation (Ubuntu 26.04 unsupported by pinned Playwright 1.57), before application execution. Browser job OS pinned to Ubuntu 24.04 for the next run; no assertions skipped or weakened. Verify exact new PR head, browser logs and protection/review state before integrating. Native audio-device evidence remains outstanding.
