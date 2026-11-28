# ADR 0042: Release preflight, shared tarball verification and generated changelog

**Status**: Accepted
**Date**: 2026-11-28

## Context

ADR 0040 kept `CHANGELOG.md` hand-written and asked for a `## [Unreleased]` rename before merging each release PR. That step has not been followed. The file has no section for 1.25.0 through 1.27.1, although eight of those versions are on npm, and it has no `Unreleased` heading to rename. The published tarball ships that stale file.

The release gate also diverged from CI on `main`. `verify:release` ran the plain test script, so coverage thresholds were not enforced there. It did not run the consumer tarball smoke test that CI's `package` job runs. The publish job does not wait for CI on the merge commit. The inline smoke test in `ci.yml` covered six of the nine declared entry points.

A release-readiness review of the live publish path is tracked separately. The branch guard on manual dispatch (P2.1) is applied with this decision. The remaining open items are separating the OIDC-bearing publish job from the test run, environment scoping and post-publish verification. Those depend on an OIDC canary and are not part of this decision.

## Decisions

1. **release-please generates `CHANGELOG.md`.** `skip-changelog` is removed from `release-please-config.json`. Narrative context belongs in the release PR description. Historical sections are not backfilled.
2. **`npm run release:check` is a read-only preflight** (`scripts/release-check.ts`). It checks: manifest and `package.json` versions agree (C1); the release tag matches, when one is supplied (C2); the version is not already on the registry (C3); dist-tag safety, meaning a prerelease never takes `latest` and a `latest` publish must move forward (C4); the tarball contains only `dist/` plus four root files (C5); every declared entry point is in the tarball (C6); the tarball is within a size budget (C7); no secret-like files are present (C8); the working tree is clean (C9). It never publishes and never bumps a version.
3. **Tarball consumer smoke test lives in `scripts/verify-tarball.sh`** (`npm run verify:tarball`). CI's `package` job and the release gate both run it. It loads every `exports` subpath through both the `import` and `require` conditions.
4. **The release gate uses `test:coverage`**, which matches the coverage thresholds that CI enforces on `main`.
5. **Version selection stays with release-please.** No `release:patch|minor|major` commands. A forced version uses the existing `Release-As:` footer.
6. **The publish job is gated to `main`** (`release-please.yml`, `publish` job `if:`). A `workflow_dispatch` from any other ref skips it. This is the only change to the publish path in this ADR. Splitting the OIDC-bearing publish job from the test run, environment scoping and post-publish verification still require an OIDC canary first and are a follow-up. `test/release/workflow-guards.test.ts` pins the guard.

## Consequences

- Release-please writes changelog sections from Conventional Commit subjects, and the GitHub release notes and `CHANGELOG.md` agree.
- The hand-written, ADR-style changelog narrative is no longer produced automatically. Authors put it in PR descriptions.
- `verify:release` takes longer: coverage instrumentation, plus one more pack and install.
- Size budgets in `release-check.ts` are a deliberate, reviewed number. Raising one is a visible change.
- ADR 0040 decision 3 is superseded. Its other decisions stand.
