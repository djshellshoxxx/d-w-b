# Contributing

Start with [the roadmap](docs/ROADMAP.md) and [tool contracts](docs/TOOLS.md).

1. Claim a scoped task with branch, base commit, files, and acceptance criteria.
2. Deliver one usable standalone workflow at a time.
3. Reuse shared modules for projects, media, audio, storage, and plugins.
4. Verify the behavior changed, including actual audio/browser checks when relevant.
5. Record exact results, limitations, and remaining work in the ledger.
6. Commit coherent changes and provide a concise handoff.

Check existing branches and handoffs before duplicating work. Coordinate file ownership for parallel work and reuse existing branches or detached worktrees.

## Product requirements

- Every completed tool works at its own URL without the Studio.
- Connected tools use one authoritative session and playback owner.
- Preserve original media and unsaved work.
- Keep browser-edition audio processing local.
- Retain missing-plugin state and clearly report unresolved dependencies.
- Qualify browser/hardware support separately from unit tests.
- Record external code and asset provenance before reuse.

## Current scope

The static browser app runs with `npm start`. Run `npm test` for project, media, session and recovery checks. CI also exercises real browser workflows in Chromium, Firefox and WebKit, then packages the app and tests it under the Pages project path. Changes to audio or recovery behavior need coverage through the relevant workspace. See the [user guide](docs/wiki/Usage-Guide.md), [qualification workflow](.github/workflows/qualification.yml), [deployment guide](docs/PAGES_DEPLOYMENT.md) and [GUI direction](docs/GUI_DESIGN.md).
