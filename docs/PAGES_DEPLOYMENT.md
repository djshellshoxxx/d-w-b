# Publishing the web DAW

The project site opens directly in Bridge. Studio is a compatibility entry point for the same workspace. All runtime JavaScript, styles and audio processing are served from this project. A Node server is only needed for local development.

[Web DAW](https://djshellshoxxx.github.io/d-w-b/) · [Circuit Drift Labs](https://djshellshoxxx.github.io/circuitdriftlabs/) · [Qualification and publication runs](https://github.com/djshellshoxxx/d-w-b/actions/workflows/qualification.yml)

## Release flow

1. A push to `main` or an open pull request runs the Node tests and browser workflows in Chromium, Firefox and WebKit. Firefox uses a virtual audio output.
2. Once all four jobs pass, the workflow archives the tested commit's runtime routes, `src/`, `index.html`, `.nojekyll` and the MIT license. It rejects unexpected routes or links in the package. Developer files, screenshots, recordings and browser recovery data are outside the deployed package.
3. Chromium loads the packaged site under `/d-w-b/`, checks each workspace, both redirect paths, the Bridge rack links and the Circuit Drift Labs link, and checks the Bridge layout at three widths.
4. Pushes, pull requests and ordinary manual runs finish after package qualification. Publication requires a manual run on `main` with **Publish the qualified main commit to GitHub Pages** enabled. That run repeats all qualification gates, uploads its tested directory and deploys it through the `github-pages` environment. Deployments are serialized. After taking its place in the queue, each release verifies that its commit still matches `main`; a superseded commit is not deployed.

For a manual qualification, open **DAW qualification → Run workflow** and leave the publication option disabled (the default). To publish an approved release, select **main** and explicitly enable **Publish the qualified main commit to GitHub Pages**. A request on any other branch cannot upload a Pages artifact or deploy. Merging a pull request does not publish the site. The deployment job links to the resulting site. A completed browser job alone establishes only its own test result.

## Repository settings and recovery

Set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**. The deployment job uses the workflow token's Pages write and OIDC permissions. If a protected environment requires approval, approve the matching deployment in Actions. Preserve any configured domain. [Pages settings](https://github.com/djshellshoxxx/d-w-b/settings/pages)

If qualification fails, review the first failing job on the proposed commit. The currently published site remains available while engineering work is integrated and qualified. For a shipped regression, revert the affected change on `main`, verify qualification, then request an explicit manual publication of the correction. The publication run must qualify the corrected commit again before deployment.

To check a release, open the public site in a fresh browser profile. Open the WAV mixer from Bridge, import two short PCM16 WAV files, preview the mix and export it. Then open the Piano roll from Bridge and connect it to verify shared transport. Use synthetic or disposable audio for checks. Browser recovery belongs to the user's browser and origin. Keep a portable project backup before changing host or clearing site data.
