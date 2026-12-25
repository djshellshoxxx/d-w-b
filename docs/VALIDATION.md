# Release qualification

## Rack home page smoke (the rack replaced the Bridge page)

The Bridge page is now the full-viewport rack (`src/rack/app.js`, see `src/rack/app/README.md`). The browser and Pages smoke tests were migrated to it without removing or weakening any check:

| Legacy | Now |
| --- | --- |
| `#play #pause #stop #loop #metronome #panic` | The Bridge unit's keys: `.dwb-unit[data-device="bridge"] .dwb-btn[data-action="play|pause|stop|loop|click|panic"]`. The play, pause and stop lamps (`data-on`) report what the engine really does. |
| `#bpm` | The tempo knob on the Bridge (`role="slider"`, `data-param="tempo"`); one arrow-key step is 2 bpm and lands in the project. |
| `#undo #redo` | `#rack-undo` and `#rack-redo` in the bar. |
| `#project-name #save #open #new #claim #attach-mix #detach-mix #render-bundle #export-wav #rescue-* #restore #migrate-recovery #checkpoint #save-bundle #open-bundle #freeze-midi #clear-midi #peer-list #midi-log #owner-label #session-id` and the hidden file inputs | The same ids inside the modal `dialog#studio`. Open it with `#studio-open` or the Bridge Chkpt key and close it before using the rack: a modal dialog keeps the rack inert. |
| `#notice` | The status tray (`.dwb-tray`): the standing messages are listed in `.dwb-tray__list`. |
| `#module-<tool>` cards and "Open ... in a new tab" links | The unit's Open key opens a `?embed=1` close-up iframe; a Shift-click opens the standalone tool in its named window. |

Recovery-state and ownership expectations that poll IndexedDB or Web Locks writes now wait up to 15 s instead of Playwright's 5 s default, with the asserted text unchanged. A WebKit run under load failed once on the shorter limit.

New checks: `check_rack_home` boots `/bridge/` and `/studio/` and requires 16 units, no console error, no failed request, the Studio dialog opening and closing (keyboard, Escape, focus return, Chkpt key), the tempo knob reaching the project, Play and Stop driving the engine and its lamps, and a Mixer close-up opening as `?embed=1` and closing with the Close button and with Escape. `scripts/pages-smoke.py` repeats the rack boot under `/d-w-b/` and adds all eight tool close-ups, the plugin registry, every hash-pinned asset URL and two real plugin loads (see [Pages deployment](PAGES_DEPLOYMENT.md)).

### Running the smoke tests on a workstation

```sh
python -m pip install playwright==1.57.0
python -m playwright install chromium firefox webkit        # on Linux add: python -m playwright install-deps
python scripts/browser-smoke.py chromium                    # also: firefox, webkit
```

If the pinned Chromium build is not installed, `scripts/smoke_launch.py` falls back to any other Chromium under `PLAYWRIGHT_BROWSERS_PATH` (default `/opt/pw-browsers`) with `--no-sandbox`; the scripts print which executable they used. CI always has the pinned build, so its launch is unchanged. Firefox needs a working audio output, so create a virtual sink as the workflow does:

```sh
pulseaudio --start --exit-idle-time=-1
pactl load-module module-null-sink sink_name=daewaeb_ci
pactl set-default-sink daewaeb_ci
PULSE_SINK=daewaeb_ci python scripts/browser-smoke.py firefox
```

Without an audio device Firefox keeps its `AudioContext` suspended and the playback checks cannot pass; this is an environment limit, not an application failure.

### Local results (Linux, Playwright 1.57.0, 2026-12-25)

`browser-smoke.py` printed 71 passed checks on Chromium, 70 on Firefox 144 (with a PulseAudio null sink) and 70 on WebKit 26.0 (also once under a CPU load average of about 9 on four cores), with no failures, after the Loop-key telemetry fix below. `pages-smoke.py` checked 12 entry paths, 21 hash-pinned plugin assets (4 `.wasm`), 8 tool close-ups and 2 real plugin loads.

Problems the migrated checks found, reported rather than relaxed (both are fixed now):

- With a mix attached, the Bridge's Loop key was not announced as disabled and its Attach lamp and MIX field stayed dark: `src/rack/app.js` passed `attachedMix: Boolean(c.hasAttachedMix)`, but `src/rack/app/live.js` only accepts a string. Fixed in `25e6989` (a string reaches the Bridge front); `check_bridge_portable_bundle` passes on Chromium and WebKit again.
- The rack pages (`/`, `/studio/`, `/bridge/`) had no Circuit Drift Labs home link while every other page had one, and `pages-smoke.py` requires it on every route. Restored in `c6d1756`; `pages-smoke.py` passes against the staged package again.

## Continuous integration (`.github/workflows/qualification.yml`)

What a push or pull request runs, all jobs side by side on their own runners. Every job is listed because a job that is not listed is not a gate.

| Job | What it runs | Runners |
| --- | --- | --- |
| `node` | `npm test` | 1 |
| `browser` | `scripts/browser-smoke.py <browser> --shard K/N` | Chromium 1, Firefox 2 slices, WebKit 3 slices |
| `rack-qa` | The Chromium suites of the rack, below | 9 legs |
| `pages-package` | Stages the Pages package and runs `scripts/pages-smoke.py` against it | 1 |
| `pages-deploy` | Publication, only for a manual run on `main` with `publish_pages` enabled; needs `node`, `browser`, `rack-qa` and `pages-package` (every leg and slice of them) | 1 |

The `rack-qa` legs and what each runs (a failing exit status, an unknown suite name, or any `SKIP` row in a suite's output fails the leg; every suite of a leg still runs):

| Leg | Suites |
| --- | --- |
| ui | `scripts/rack-ui-qa.py` (layout, flip, move, patch, knobs, menus, close-ups, axe-core, frame times) |
| devices | `scripts/rack-devices-qa.py` (the eight C1 device fronts) |
| devices c2 and audio | `scripts/rack-devices-c2-qa.py` (the nine WS-C2 fronts), `scripts/rack-audio-qa.py` (offline renders and the live engine) |
| app and sync | `scripts/rack-app-qa.py` (the rack page), `scripts/rack-sync-qa.py` (sync client and the Effects close-up) |
| plugins | `scripts/plugin-qa.py --mode all` (every bundled plugin served plain at `/`, under `/d-w-b/` through `scripts/serve-prefix.mjs`, and cross-origin isolated) |
| fuzz and recorder | `scripts/rack-fuzz-qa.py` (seeded random rack commands, hostile sync traffic, hostile stored records, tab races), `scripts/rack-recorder-qa.py` (real Rec / Stop keys with Chrome's fake media device, plain and under `/d-w-b/`) |
| export | `scripts/rack-export-qa.py` (rack export against a live capture; needs numpy, which only this leg installs, pinned) |
| integration plain | `scripts/rack-integration-qa.py --modes plain` (every bundled plugin inside the live rack, real pointer cabling, measured audio, reload, undo, corrupted assets, user plugins, load/unload cycles; served by `scripts/serve.mjs`) |
| integration prefix | `scripts/rack-integration-qa.py --modes prefix` (the same journeys under `/d-w-b/` through `scripts/serve-prefix.mjs`) |

The `rack-qa` job checks out the full history (`fetch-depth: 0`). `scripts/rack-audio-qa.py` compares the offline effects render with the version from before `effects-render.js` shared `effects-nodes.js`, which it reads with `git show`; in the depth-1 clone that `actions/checkout` makes by default it finds none, reports `SKIP` for scenario S7, and a `SKIP` fails the leg.

Four legs were added last, sized from the local durations in the next section: `integration` is the longest suite (about 7 minutes for both serving modes), so it is two legs, `integration plain` (`--modes plain`) and `integration prefix` (`--modes prefix`, the `/d-w-b/` copy that ships the same files as the Pages archive), each about half of that; `export` is the only leg that installs a Python package besides Playwright (`numpy==2.2.6`, through a `matrix.numpy` flag); `fuzz and recorder` pair the two shortest suites so a runner is not spent on each. Splitting the browser job by browser slices and these suites by leg is the same rule: nothing is dropped, and a suite appears in exactly one leg (the two integration legs together cover both modes). A new suite needs a `matrix` entry and a `case` line in the `rack-qa` step; the step rejects an unknown suite name instead of ignoring it. The accessibility scans need axe-core, so the job installs the exact version the suites were written against (`axe-core@4.14.1`, `--ignore-scripts`) and sets `AXE_CORE`; without it each suite would report SKIP and fail the leg.

Run a suite on a workstation the way a leg does (install axe-core once, outside the checkout, then point the suites at it):

```sh
npm install --prefix "$TMPDIR/axe" --no-save --no-audit --no-fund --ignore-scripts axe-core@4.14.1
export AXE_CORE="$TMPDIR/axe/node_modules/axe-core/axe.min.js"
python scripts/rack-ui-qa.py --shots "$TMPDIR/shots"      # also rack-devices-qa, rack-devices-c2-qa, rack-app-qa, rack-sync-qa
python scripts/rack-audio-qa.py
python scripts/plugin-qa.py --mode all
python scripts/rack-fuzz-qa.py
python scripts/rack-recorder-qa.py --shots "$TMPDIR/shots/recorder"      # Chrome's fake media device, plain and /d-w-b/
python -m pip install numpy==2.2.6 && python scripts/rack-export-qa.py --shots "$TMPDIR/shots/export"
python scripts/rack-integration-qa.py --shots "$TMPDIR/shots/integration"      # both modes; --modes plain or --modes prefix for one
python scripts/browser-smoke.py webkit --shard 2/3          # one slice; run 1/3, 2/3 and 3/3 for the whole suite
```

How the checks are kept whole when they are split:

- `browser-smoke.py --shard K/N` runs the K-th of N independent slices (default `1/1`, everything). Slice 1 also runs the journey that shares one page and the storage-denial check. The split is deterministic, uses the rough durations in `CHECK_SECONDS` only to balance the slices, and the script asserts before it starts that the N slices together run every check exactly once and that no `check_*` function is defined without being scheduled. Wrong weights cost time, never a check.
- Every K of 1..N must be a matrix entry for its browser. Dropping an entry from the workflow drops that slice's checks; the script cannot see that, so review a matrix change as a coverage change.
- `scripts/pages-smoke.py` also requires `LICENSE` and `THIRD-PARTY-NOTICES.md` in the package, so a package that forgot the notices fails.

Skipped runs and cancellations: a change that touches only `docs/` (other than the Wiki pages, the screenshots and `PAGES_DEPLOYMENT.md` / `ROADMAP.md`, which `tests/documentation.test.js` reads) does not start the workflow, and a manual run always does. A newer push cancels the older run of the same pull request or of `main`; a manual run, including every publication, is never cancelled. If branch protection ever requires this workflow as a status check, a skipped docs-only pull request would wait for it forever, so make the job names the required checks only after dropping the path filter.

Playwright's `--with-deps` runs `apt-get update`, which fails when any configured source fails. The runner image carries the Microsoft apt sources, which the browsers do not need and which answered 403 once. Each install step removes any apt source that mentions `packages.microsoft.com`, sets `Acquire::Retries "3"` and retries the install up to three times. It uses no third-party action; only `actions/*` are used.

### Measured durations (and what is estimated)

Measured on 2026-12-24 from the hosted runs of this repository (`gh api repos/djshellshoxxx/d-w-b/actions/runs/<id>/jobs`, Ubuntu 24.04 runners, the commits of that day, so not the current rack code). Job time is started to completed; the time a job waited for a runner is not included and varied from minutes to well over an hour that day, which the workflow cannot change.

| Step | Time |
| --- | --- |
| `npm test` | 30 to 39 s |
| `playwright install --with-deps` | 17 to 39 s, once 109 s while it downloaded packages from the Ubuntu mirror |
| `browser-smoke.py chromium` | 124 to 144 s |
| `browser-smoke.py firefox` | 285 to 327 s |
| `browser-smoke.py webkit`, the one all-green run | 848 s (the job took 897 s against its 900 s limit) |
| `pages-smoke.py` on the old package | 9 s plus 31 s browser install |

The critical path was therefore the WebKit job (about 15 min) followed by the package job (about 1.5 min).

Measured locally on four cores shared with other work (load average 2 to 8), Chromium from `/opt/pw-browsers` (the pinned build is missing), Firefox 144 and WebKit 26.0, current tree, whole script start to finish:

| Run | Time |
| --- | --- |
| `browser-smoke.py chromium` | 125 s |
| `browser-smoke.py firefox` | 186 s unsharded; 115 s and 131 s as two slices run at once |
| `browser-smoke.py webkit` | 255 s as the sum of three slices run one after the other (105, 75, 75 s); 145 to 198 s as three slices run at once on this one shared box, at a load average above 12 |
| `rack-ui-qa.py` / `rack-devices-qa.py` / `rack-devices-c2-qa.py` | 82 / 102 / 91 s |
| `rack-app-qa.py` / `rack-sync-qa.py` / `rack-audio-qa.py` | 64 / 43 / 17 s |
| `plugin-qa.py` plain, prefix, coi | 20, 21, 21 s as three runs; 65 s as `--mode all` (1002 checks, none skipped) |
| `rack-fuzz-qa.py` | 157 s |
| `rack-recorder-qa.py` (both serving modes, 118 checks) | 57 to 60 s on the CI-like setup below; 78 s when it ran next to other jobs |
| `rack-export-qa.py` (both modes, 112 checks and 12 INFO rows) | 179 to 188 s |
| `rack-integration-qa.py --modes plain` / `--modes prefix` (123 checks each) | 209 s / 206 s as two runs one after the other; 408 s for both modes in one run (246 checks) |

The four newest suites were run on 2026-12-25 on that same machine and tree, one after the other with nothing else running unless stated. The recorder and export runs used what a CI leg has: Playwright 1.57.0 with Chromium's headless shell (`chromium_headless_shell` from the Playwright cache, the browser `chromium.launch()` picks) and `numpy==2.2.6` (the newest numpy that has a Python 3.12 wheel for the runner; the local default numpy 2.5.3 gave the same export result, 112 passed). The recorder suite failed once in its first timing run (`plain/record: the unit reports a non-zero level while recording, and the real analyser agrees`, 117 of 118 passed) while the machine was also installing packages. Cause, found by repeating that scenario: Chrome's default fake microphone only beeps for a few milliseconds twice a second, and the rack's meter is an instantaneous analyser read every 100 ms, so about one run in three never read a beep. The suite now feeds Chrome a steady 440 Hz tone (`--use-file-for-fake-audio-capture`); six repeats of that scenario, two full recorder runs and the later timing run all passed (118 of 118). The assertion itself is unchanged. This was measured on one machine; it is not a promise about CI timing or about every future Chromium.

Estimate, not measured on CI: each runner spends about 45 to 70 s on checkout, Node, Python, Playwright and the browser install before its suites start. Splitting the browser matrix should put the slowest job at roughly 3 to 4 minutes (WebKit slice about 100 s plus setup, against about 15 min before), the slowest rack QA leg at about 4 to 5 minutes (the integration legs: about 210 s of suites plus setup; the export leg is about 190 s plus setup and the numpy install), and the package job beside them. That is about 4 to 5 minutes with the rack QA suites added and the Pages package no longer waiting for the other jobs, if the runners are as fast as this machine (a shared 4-core box); a hosted runner may be slower. Running all four of the newest suites as one leg would take about 12 minutes of suites (157 + 60 + 190 + 410 s), which is why they are split. The next hosted run replaces these estimates; record it here.

## December 2 browser DAW

The combined app incorporated PR #56 and the Circuit Drift Labs styling on `8bb2962`. PR #56 merged at `f923bef` after independent local checks on the same tree as the GitHub merge.

| Check | Result |
| --- | --- |
| Node.js 24 | 198/198 tests passed. |
| Chromium 143, Firefox 144.0.2 and WebKit 26.0 on Linux | Each completed the full Playwright journey suite. Coverage includes native IndexedDB, cross-tab Bridge ownership, media-inclusive backup and recovery, WAV/MIDI downloads, Effects presets, editing, mixing and synthetic recording. |
| Packaged GitHub Pages artifact | Chromium opened all 12 entry paths at `/d-w-b/`, loaded the CDL logo, followed the workspace links, and checked the Bridge layout at 375, 768 and 1440 pixels. |
| Source and documentation | Tracked JavaScript passed Node syntax checks, Python scripts parsed, and the README/Wiki test resolved local links and validated the screenshot files. |

The tested product source is represented by tree `b9009404b7455643efdf6db6a3e3035d493d8934`, including the final screenshots. Browser sessions used generated audio, synthetic capture and a virtual audio sink. Real microphone/driver combinations, touch hardware and round-trip recording latency remain open.

[Run the same checks](wiki/Installation-and-Setup.md) · [GitHub Actions](https://github.com/djshellshoxxx/d-w-b/actions/workflows/qualification.yml) · [Release inventory](ROADMAP.md)

To regenerate the three documentation screenshots in an isolated browser profile, install the test browser and Pillow, then run the capture script. It generates its own audio fixtures.

```sh
python -m pip install playwright==1.57.0 Pillow
python -m playwright install chromium
python scripts/capture-docs.py
```

## Historical engineering evidence

The following entries record early prototype checkpoints from November 29.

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
