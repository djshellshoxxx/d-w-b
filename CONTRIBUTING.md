# Contributing

Start with [the roadmap](docs/ROADMAP.md) and [tool contracts](docs/TOOLS.md).

1. Claim a scoped task with branch, base commit, files, and acceptance criteria.
2. Deliver one usable standalone workflow at a time.
3. Reuse shared modules for projects, media, audio, storage, and plugins.
4. Verify the behavior changed, including actual audio/browser checks when relevant.
5. Record exact results, limitations, and remaining work in the ledger.
6. Commit coherent changes and provide a concise handoff.

Check existing branches and handoffs before duplicating work. Use isolated branches/worktrees for parallel workers and coordinate overlapping files.

## Product requirements

- Every completed tool works at its own URL without the Studio.
- Connected tools use one authoritative session and playback owner.
- Preserve original media and unsaved work.
- Keep browser-edition audio processing local.
- Retain missing-plugin state and clearly report unresolved dependencies.
- Qualify browser/hardware support separately from unit tests.
- Record external code and asset provenance before reuse.

## Current scope

GUI design is the current priority. Static native ES module prototypes and Node unit tests are present. Use `npm start` to serve locally and `npm test` for unit checks. A proposed Node/browser qualification workflow is included; actual CI execution, browser integration, visual review and deployment remain pending; do not infer compatibility from unit tests. Read docs/GUI_DESIGN.md before extending the feature set.
