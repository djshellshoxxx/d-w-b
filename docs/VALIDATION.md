# Release qualification

## Physical audio acceptance kit — DW-012 / DW-024

Run these tools outside the browser on an authorized test workstation with disposable synthetic audio. They never open a microphone, driver or network connection. Python 3.10+ is sufficient for the standard-library probe; use Python 3.11+ for the optional differential delay analyzer with NumPy 2.3.5 (local synthetic tests used Python 3.13.5). Keep device settings and recordings local unless explicitly sharing evidence.

From the repository root:

```sh
python scripts/daw_hardware_probe.py self-test
python scripts/daw_hardware_probe.py fixture-test
python scripts/daw_hardware_probe.py generate hardware-fixtures
python scripts/daw_hardware_probe.py inspect take.wav
python scripts/daw_hardware_probe.py verify-fixture take.wav --offset-frames 0
```

The generated fixture is four seconds of 48 kHz PCM16, left 440 Hz and right 880 Hz at separate times, with quiet intervals and conservative peaks. Use the stereo fixture for channel checks. Import it into the DAW, export without processing, and inspect the output; if recording a physical loopback, route line outputs into suitable line inputs at low level and disable input monitoring/feedback paths. Do not connect powered speaker outputs directly to audio-interface inputs. Capture at 48 kHz stereo and align to the beginning of the reference fixture; pass the measured leading frame count as `--offset-frames`. Resampling and automatic alignment are not supported by the channel verifier. Its default isolation and quiet ratio thresholds are 20 dB; any full-scale sample within the four-second window fails. The final declared stereo PCM16 frame must also be present, even when the selected four-second fixture is complete; truncated declared capture tails fail. This payload check does not extend the signal measurements beyond the fixture window. This does not prove absence of analog clipping or quantify distortion. Do not mark a failed or unsupported test as passed. Generation never overwrites an existing output; if a concurrent collision leaves a partial generated set, choose a new empty directory.

For differential latency, create an isolated Python environment and install NumPy using the platform's normal package manager, then run:

```sh
python -m pip install numpy==2.3.5
python scripts/daw_loopback_delay.py self-test
python scripts/daw_loopback_delay.py generate stimulus.wav
python scripts/daw_loopback_delay.py measure capture.wav --start 0.5 --start 1.3 --start 2.1
```

Split the mono stimulus into a reference and a test path, then capture both simultaneously as one stereo PCM16 file. Channel 1 is reference; channel 2 is return. The example start times assume the reference begins exactly at capture time zero; adjust them for the actual captured reference and retain the complete signed search window. The analyzer measures relative integer-sample delay, rejects weak/ambiguous or rail-clipped matches, and reports median and peak-to-peak variation. Default search radius is 100 ms. Calibrate the reference and test paths independently before interpreting results as absolute DAW round-trip latency. Repeated markers do not establish sustained scheduling jitter or sub-sample accuracy.

Fixture verification checks the worst 100 ms RMS window in each channel's expected quiet regions, excluding 100 ms around each tone's onset and end. This catches inter-tone noise and brief off-channel bursts that long-window averages can conceal. Active-tone continuity is also checked over overlapping 50 ms RMS windows (25 ms hop) within each interior 0.8 s tone: the minimum must be at least 32 PCM codes and half the overall active RMS (approximately -6 dB). This rejects substantial interior dropouts without imposing an absolute loudness target beyond the existing signal floor. The same windows must also retain at least 32 PCM codes and half the aggregate expected-frequency quadrature amplitude (`active_tone_continuity`; `minimum_active_50ms_tone_pcm` in the JSON report). This rejects substantial tone interruptions concealed by noise while preserving the RMS check. Both tests are fixture-specific; they do not establish absence of shorter dropouts, distortion, frequency drift, or physical hardware defects.

For every hardware run record commit SHA, browser/OS versions, interface/driver, routing, sample rate, input/output settings, fixture and captured SHA-256, exact command, JSON result, permission/reconnect behavior and any limitation. Use the Recorder to capture, stop, save, reopen, and export a disposable take. Independently verify stereo/mono, expected sound, preserved audio, permission denial/regrant and device disconnect/reconnect where supported. Touch and screen-reader acceptance require separate physical/browser checks. The synthetic script self-tests are not physical acceptance evidence.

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
