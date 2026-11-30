# GitHub Pages deployment

Status: preparation only; publication and live HTTPS acceptance are separate gates.

Repository: https://github.com/djshellshoxxx/d-w-b

Candidate baseline: a38c500deb6b0567abf17df2b68891541c63a589.
The November 30, 2026 [main qualification run](https://github.com/djshellshoxxx/d-w-b/actions/runs/46384018443) passed Node, Chromium, Firefox and WebKit. Those results do not apply to later commits or prove a Pages deployment. Main subsequently advanced to `63e88f1eb321d5b3e5bd9d5b87c564e3086fbb10` (merged recorder recovery #19); its [main qualification run](https://github.com/djshellshoxxx/d-w-b/actions/runs/46412817096) succeeded. Requalification of the synchronized Pages candidate is still required.

## Deployment contract

- Expected project URL: https://djshellshoxxx.github.io/d-w-b/ (confirm configured Pages URL and any custom domain).
- No production npm build or backend required; publish the checked-out commit's static runtime only. Preserve the directory layout, relative URLs, .nojekyll and LICENSE.
- Reuse DAW qualification. Node and all three browser jobs must succeed; package only tracked runtime routes and src; run an actual Chromium smoke test on the packaged site at /d-w-b/.
- Pull requests, push events, and ordinary workflow dispatches must not publish. Only an explicit main-branch workflow dispatch with publish_pages enabled uploads and deploys the tested artifact. The deploy job alone has pages:write and id-token:write permissions.
- The standalone recorder is now integrated in main; package it when its page exists in the dispatch commit. Require initialized controls and completed recovery startup in its packaged-site smoke check. Recorder interruption improvements in #20 are not part of this candidate unless independently qualified and merged. New tool routes must be reviewed and added to the package contract.
- Do not upload personal audio, recordings, backups, test fixtures or development files.

## Operator checklist

1. Review this change and verify every qualification and package job passes on the exact candidate. Merge only after review and a current-main integration check.
2. Review repository Settings > Pages (https://github.com/djshellshoxxx/d-w-b/settings/pages); record the current source, URL, custom domain and last successful deployment before changing anything. Pages is reported enabled; source and live status were not accessible to the preparer.
3. For this workflow choose GitHub Actions as Pages source. Restrict the github-pages environment to main and enable HTTPS. Do not change custom DNS without separate approval. The existing MIT LICENSE must remain in the deployment artifact; resolve any third-party asset rights before publication.
4. From Actions > DAW qualification > Run workflow, select main, enable publish_pages and run. Record exact SHA, run URL, resulting deployment URL and status. A passing qualification alone is not a deployment.
5. Verify live HTTPS root and Studio redirect, Bridge, Mixer (both modes), Piano Roll, Audio Editor, Recorder and Effects preview; no script or stylesheet failures, no unexpected third-party requests, successful local WAV import/export, portable save/reopen and cross-tab Bridge attach/detach. Treat browser storage as origin-wide: do not test with personal projects on a shared GitHub Pages origin. Verify Recorder initializes without microphone permission and its explicit start action, permission handling, stop, WAV download and reload recovery with non-sensitive synthetic or test audio. Physical audio devices, microphone and mobile visual acceptance remain distinct; do not claim active-recording crash durability.
6. If deployment fails, do not mark published or switch to branch publishing to bypass gates. If a release regresses, review the previous known-good deployment and revert the offending changes through normal Git history, qualify the new main commit, then dispatch again. Keep portable project backups; deployment rollback does not roll back browser storage.

Public status: qualified prototype / preview, not a complete DAW. Effects remain a layout preview and plugin hosting is planned. Do not claim unqualified audio-device or browser support.
