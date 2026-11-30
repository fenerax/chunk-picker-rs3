# Chunk Picker agents

Read `README.md` for the current runtime and `PRODUCT.md` for product decisions. Choose work by its "Current work priority" section: user-visible fixes first, from open GitHub issues. For tests, use `docs/testing.md`; for a PR review, use `docs/pr-review.md`.

## Public history

- Keep personal identities, real saves, operational internals and nonpublic inputs out of this repository and its history; use synthetic fixtures.
- Use the repository's configured GitHub noreply address for both author and committer. Check both identities before publication, because the publication guard refuses other addresses. Merge pull requests locally with that noreply identity and push to `main` (instead of GitHub's web/API merge button) unless the GitHub account enforces noreply merges, because GitHub-authored merge commits fail the `main` `secrets` attribution check.
- Omit AI coauthor email trailers: the corpus scanner rejects unapproved email addresses in commit messages too.
- Standing authorization of 2026-10-21 permits ordinary pushes to `fenerax/chunk-picker-rs3` main after a clean corpus scan and noreply checks. History rewrites, tags, releases and asset uploads need their own authorization; explicit task restrictions take precedence.

## Verification

- Before pushing, fetch `origin/main` and run targeted tests for the changed behavior, respecting task-specific test limits. Use `docs/testing.md` for the test environment and shared-PC lock, BelowNormal priority, one worker and ten-minute lease. Targeted local checks still require the complete CI gate.
- When a change adds a browser module or static route, run `tests/server.test.mjs` and `tests/browser-module-graph.test.mjs`.
- Explore the UI after releases and UI changes on an isolated synthetic server. Treat difficulty finding controls as a usability defect; keep exploratory writes away from live saves.
- After gallery, response-header or browser-startup loading changes, check real samples both directly and inside the gallery frame; direct previews miss frame-policy and fetch-guard failures.
- Before removing a worktree, preserve ignored pinned inputs needed to reproduce its committed outputs.

## Autonomous mode

- GitHub issues carry `autonomy:autonomous` (measurable bug fixes, performance, hardening, or tooling that does not need the owner's visual review, product call, external outreach, or live deployment approval) or `autonomy:needs-owner` (visual taste, UX/product decisions, outside-tester scheduling, upstream outreach, or production go-live).
- When the owner asks to run in autonomous mode, chain through `autonomy:autonomous` issues in priority order (`priority:pre-invite`, then `priority:wave-1`, then `priority:deferred`) — implementing, verifying, opening PRs, waiting for CI/review, and merging cleanly to `main` — without starting `autonomy:needs-owner` issues or touching live production.

