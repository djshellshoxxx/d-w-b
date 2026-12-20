# Recovery and Rack v2 integration review

Review date: 2026-12-19 (Pacific). This is a bounded defensive implementation review by an independent implementation worker, not a security certification or a GitHub approval.

## Scope and immutable inputs

| Input | Commit |
| --- | --- |
| Main | `74bacf7958c1e147c1004768d86409b7893dad4f` |
| Cumulative recovery #62 | `24f82544394ba8b83c01dd73596a8741a321d8ce` |
| Rack #78 | `0a263b71eef44c2ed61a99be18ac2cbaaa2ff974` |
| First combined review baseline | `4e93e89bc004b55fc4a010f6b90984f5055d0fd5` (tree `658842704a157d799902fb3904e1aa58a18096d4`) |

The coordinator refreshed repository heads, checks, comments, inline review threads and assignments once into the shared inventory. This review reused that inventory and local Git history. More than 350 files differ from main; coverage is surgical: recovery adoption, transport cancellation, ownership/context lifetime, Rack audio routing, plugin provenance and the Pages package boundary. It does not claim a line-by-line review of all vendored plugin code or every decorative frontend change.

Both #60 `b3401d9272d3efc2b4beeb1e0f9a15bd152bf121` and #61 `5db3a7f4f59018432e7dfdec9a3d2b96e87d59ce` are ancestors of #62. Consolidation therefore preserves their history without publishing their unsafe intermediate transport trees. At the combined baseline, `bridge-controller.js`, `project-controller.js`, `tool-controller.js` and `session.js` are byte-identical to #62. The cumulative engine was deliberately retained at the initial conflict boundary; Rack adoption/routing must be added back while retaining the cumulative retirement and rollback guards.

## Defensive context

| Invariant | Production boundary and evidence |
| --- | --- |
| One playback/session authority | `BridgeController.claim()` elects a Web Locks owner; `writable`, active host, closed/migration checks protect controller actions. Rack `SessionHost.owner` reflects the controller authority. |
| Urgent cancellation fences queued starts | Session protocol v3 binds playback to owner epoch and transport generation; Stop/Pause/Panic bypass ordinary queue residence. Expired or superseded start requests must fail, and a later explicit start remains possible. |
| Failed adoption preserves authoritative project/history | Project/Bridge controllers validate and adopt via the engine before committing history. Cumulative `AudioEngine.loadProject()` restores prior project/media/position on partial graph failure and retires compromised resources. |
| Recovery writes cannot cross ownership | Captured checkpoint destination, owner and generation remain fenced through asynchronous writes; close drains or refuses unresolved audio cleanup before ownership release. |
| Rack placement is separate from signal routing | Pure Rack commands validate state/cable endpoints; runtime adapters enact cables. Unpatched output must be silent, not bypass the cable graph through the old engine destination. |
| An async loader cannot create sound after authority loss | AudioHost and runtime must recheck live ownership/disposal after asynchronous loading and release their own resources exactly once. |
| Portable data remains valid | Existing editor/Bridge/Rack formats and original media bytes remain unchanged. Unsupported WAV filenames must be refused before replacing the editable project, not normalized into an unreviewed format. |
| Plugin hashes are integrity checks, not license evidence | Registry pins and SOURCE records establish byte/provenance identity. Missing redistribution evidence remains unresolved even if the plugin renders correctly. |
| The deployable package is the acceptance target | Package only reviewed runtime content; load routes, modules, frames and assets from `/d-w-b/`; keep manual production publication gated separately. |

## Findings raised during consolidation

1. **High, ownership/resource lifetime:** Rack `AudioHost.#start()` in #78 checks only disposal after awaiting the runtime loader, then constructs the runtime without rechecking `isOwner()`. Losing the Bridge lock during the await can create a runtime in a viewer. Failed loading/disposal before runtime creation also leaves a newly allocated context unreleased. Baseline evidence: `src/rack/app/audio-host.js:108–132,195–200`; history: `4b43e16`. Reported to the sole runtime owner for implementation and race regressions.
2. **High, integration correctness:** Replacing cumulative `engine.js` with the Rack version would remove guarded retirement, atomic rollback and media-loop behavior. Conversely the initial combined baseline retains #62 engine and therefore lacks Rack's required `adoptContext()`/`setRouter()` seam. This interim tree is not qualified. The runtime owner must reconcile both behaviors and test native audio rather than publish either blind selection.
3. **Medium, missing acceptance reachability:** #78's browser driver carries obsolete media-loop restrictions while #62 intentionally supports attached-media loops. The combined tree retains the cumulative controller capability but the Rack availability/panel state and legacy smoke assumptions disagree. Positive media-loop, stem, urgent transport and recovery evidence is required; merely deleting the obsolete assertion is insufficient.
4. **Medium, hidden Pages regression:** `scripts/pages-smoke.py` still assumes the old Bridge module cards, initial `#owner-label`, Studio redirect and old branding placement. Because all #78 browser jobs failed, the package job was skipped and never exposed these stale assertions. The current harness now checks the Rack shell, opens Studio explicitly and drives all eight real close-up controls with prefix/session/embed assertions. Standalone route readiness, Recorder initial/recovery states, prefix-only resources, mobile overflow and CDL navigation/logo assertions are retained. This reviewer implemented the harness change; independence applies to reviewed product code, not this authored test.
5. **Release/provenance, unresolved upstream evidence:** Root `THIRD-PARTY-NOTICES.md` records missing license-text/embedded-component evidence for Burns WAMs, WAM SDK and Signalsmith/Clack runtime/helper content. The old package copied every asset and omitted the authoritative root notice. A registry `dev-only` flag alone does not remove bytes from the static artifact. Packaging and registry must accurately quarantine uncertain redistribution inputs and keep unresolved/plugin state labeled; no legal permission was invented.

## Verification performed by this reviewer

At baseline `4e93e89`, this command passed **33/33**, with zero skips/failures:

```sh
node --test tests/bridge-audio-ownership-close.test.js tests/bridge-claim-close-completion.test.js tests/bridge-migration-audio-retirement.test.js tests/project-adoption-atomicity.test.js tests/session-transport-fencing.test.js tests/session-playback-expiry.test.js tests/session-handshake-fence.test.js tests/session-client-payload-ownership.test.js
```

These exercise actual production controller/session implementations with native Node BroadcastChannel and bounded injected audio/storage boundaries. They are not physical audio, real IndexedDB or final Rack acceptance evidence. Python compilation and `git diff --check` passed for the Pages harness. A local baseline Chromium attempt could not launch the missing pinned browser or installed fallback, so no package assertions executed in that attempt; this is unavailable, not pass.

## Review and release disposition

The current owner instruction authorizes a reviewed successor and correction of the known findings, superseding historical instructions to leave frozen trees untouched. It does not supply fabricated personal sign-offs or retroactive independent approvals. The refreshed inventory reports no formal reviews or inline threads on #60/#61/#62/#78; visible rulesets are empty and the detailed branch-protection endpoint returns 403. The coordinator must use GitHub's actual merge evaluation and exact-head guard and preserve any requirements it enforces.

The Wiki workflow publishes maintained guide pages when qualifying `docs/wiki/**` changes reach main; that side effect must remain explicitly acknowledged in integration disposition. The production Pages artifact upload and deployment remain `workflow_dispatch` plus `publish_pages == true` on main, followed by a current-main SHA check in `.github/workflows/qualification.yml`. No publication was performed by this reviewer.

Final exact-tree source review, native Rack/recovery behavior and hosted Node/browser/Pages checks remain pending. This report must be updated with the integrated product SHA, resolved findings and actual acceptance evidence before it is used to support merge readiness. Future SDK/interchange/overdub work, broad stress/fuzz campaigns and physical hardware qualification are outside this bounded review.
