# Publishing the web DAW

The project site opens directly in the rack, the full-viewport home page of the app. The Bridge is one of its units; `/bridge/` and `/studio/` are the same page, and `/` redirects to `/bridge/`. The standalone tool pages (Piano roll, Mixer, Effects, Instruments, Recorder, Audio editor, Arranger, Export) open from the rack as close-ups or in their own windows. All runtime JavaScript, styles and audio processing are served from this project. A Node server is only needed for local development.

[Web DAW](https://djshellshoxxx.github.io/d-w-b/) · [Circuit Drift Labs](https://djshellshoxxx.github.io/circuitdriftlabs/) · [Qualification and publication runs](https://github.com/djshellshoxxx/d-w-b/actions/workflows/qualification.yml)

## Release flow

1. A push to `main` or an open pull request runs the Node tests and browser workflows in Chromium, Firefox and WebKit. Firefox uses a virtual audio output.
2. Once all four jobs pass, the workflow archives the tested commit's runtime routes, `src/`, `index.html`, `.nojekyll` and the MIT license. It rejects unexpected routes or links in the package. Developer files, screenshots, recordings and browser recovery data are outside the deployed package.
3. Chromium loads the packaged site under `/d-w-b/` (`scripts/pages-smoke.py`), served with GitHub Pages' content types and without cross-origin isolation headers. It checks:
   - the package: every plugin asset named in `src/plugins/registry.json` is present with its registered size and SHA-256;
   - every entry path (the rack at `/`, `/studio/` and `/bridge/`, plus the eight tool pages), with no failed or erroring request and the Circuit Drift Labs link;
   - the rack: 16 units boot, the Studio dialog opens and closes, each tool unit opens its page as a `?embed=1` close-up under `/d-w-b/`, and the layout does not overflow at three widths;
   - the plugins: `registry.json` is fetched from the project path, every hash-pinned asset URL resolves to the registered bytes, `.wasm` is served as `application/wasm` and compiles with `WebAssembly.compileStreaming`, and a bundled WebCLAP and a bundled WAM plugin load and run through the rack's plugin host.

   All route failures are collected and listed together.
4. Pushes, pull requests and ordinary manual runs finish after package qualification. Publication requires a manual run on `main` with **Publish the qualified main commit to GitHub Pages** enabled. That run repeats all qualification gates, uploads its tested directory and deploys it through the `github-pages` environment. Deployments are serialized. After taking its place in the queue, each release verifies that its commit still matches `main`; a superseded commit is not deployed.

For a manual qualification, open **DAW qualification → Run workflow** and leave the publication option disabled (the default). To publish an approved release, select **main** and explicitly enable **Publish the qualified main commit to GitHub Pages**. A request on any other branch cannot upload a Pages artifact or deploy. Merging a pull request does not publish the site. The deployment job links to the resulting site. A completed browser job alone establishes only its own test result.

## Repository settings and recovery

Set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**. The deployment job uses the workflow token's Pages write and OIDC permissions. If a protected environment requires approval, approve the matching deployment in Actions. Preserve any configured domain. [Pages settings](https://github.com/djshellshoxxx/d-w-b/settings/pages)

If qualification fails, review the first failing job on the proposed commit. The currently published site remains available while engineering work is integrated and qualified. For a shipped regression, revert the affected change on `main`, verify qualification, then request an explicit manual publication of the correction. The publication run must qualify the corrected commit again before deployment.

To check a release, open the public site in a fresh browser profile. Open the Mixer close-up from the rack, import two short PCM16 WAV files, preview the mix and export it. Then open the Piano roll close-up and connect it to verify shared transport. In the Network panel, `src/plugins/registry.json` and a `.wasm` plugin should load from `/d-w-b/` with `application/json` and `application/wasm` content types (the smoke test serves those types itself; only the live site proves GitHub Pages does). Use synthetic or disposable audio for checks. Browser recovery belongs to the user's browser and origin. Keep a portable project backup before changing host or clearing site data.

## Running the Pages smoke test locally

Stage the tracked runtime files the same way the workflow does, then point the script at the staging parent:

```sh
site=$(mktemp -d)/d-w-b; mkdir -p "$site"
git archive --format=tar HEAD -- .nojekyll LICENSE index.html src bridge studio piano-roll mixer audio-editor effects arranger export instruments recorder | tar -xf - -C "$site"
python scripts/pages-smoke.py "$(dirname "$site")"
```

If the Playwright-pinned Chromium build is not installed, the script falls back to any other Chromium under `PLAYWRIGHT_BROWSERS_PATH` (default `/opt/pw-browsers`) with `--no-sandbox`. CI always has the pinned build, so the fallback never changes what CI runs.
