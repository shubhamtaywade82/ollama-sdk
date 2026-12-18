# CI-032: Retire ollama-sdk tools/ci-agent and Nexum CI Healer

## Overview

Consolidate `ollama-sdk` on standalone `shubhamtaywade82/ci-agent` (`@nemesis-oss/ci-agent*`) as the single CI automation authority (CD-01 / ADR-0048) by deleting the legacy repository-local `tools/ci-agent/` implementation, retiring the redundant `Nexum CI Healer` (`@nemesis-oss/nexum`) runner in `.github/workflows/ai-autofix.yml` in favor of standalone `ci-agent` `mode: fix`, retiring `.github/workflows/ai-release-readiness.yml`, and enforcing single CI authority with a deterministic Vitest guard.

## Problem

Although `.github/workflows/ai-review.yml`, `ai-scan.yml`, and `ai-improve.yml` already run standalone `shubhamtaywade82/ci-agent/action`, `ollama-sdk` still carries the legacy `tools/ci-agent/` duplicate (24 files), CI test/typecheck jobs for it, `.github/workflows/ai-release-readiness.yml`, and the separate `Nexum CI Healer` workflow in `.github/workflows/ai-autofix.yml` (which pulls `@nemesis-oss/nexum@2.0.0`, creating a circular dependency and maintaining a second CI repair engine).

## Scope

### In Scope

- Add `test/ci-authority.test.ts` (included in `npm test`) to fail if `tools/ci-agent/`, `@nemesis-oss/nexum`, `nexum ci-healer`, `release-readiness.ts`, `test:ci-agent`, or `typecheck:ci-agent` reappear in workflows or `package.json`, and to verify `.github/workflows/ai-autofix.yml` delegates bounded failed-CI repair to `shubhamtaywade82/ci-agent/action`.
- Delete `tools/ci-agent/` completely (source, scripts, tests, configs, README).
- Retire `.github/workflows/ai-release-readiness.yml` (deterministic release gates already live in `ci.yml`, `release-please.yml`, `publish.yml`, `npm run verify:release`, and `npm run release:check`).
- Replace `Nexum CI Healer` in `.github/workflows/ai-autofix.yml` with standalone `shubhamtaywade82/ci-agent/action` (`mode: fix`) using the existing `.nemesis/ci-agent.yml` manifest and ephemeral GitHub App installation token.
- Remove `test:ci-agent` and `typecheck:ci-agent` from `package.json`, `.github/workflows/ci.yml`, and `CONTRIBUTING.md`.
- Retire `AGENTS.md` (Nexum CI Healer instructions), remove stale `'tools'` path from `scripts/auto-fix-ci.ts`, and update `docs-site/guide/ci-agent.md` to reflect `ai-autofix.yml`.

### Out of Scope

- Runtime/SDK behavior under `src/`, API contracts under `contracts/`, or package version/changelog bumps (handled by `release-please`).
- Upstream standalone `ci-agent` action code or upgrading the pinned `a642b828d70946f726c8cf9dd55bb38078befd75` commit SHA across existing workflows.
- Removing deterministic local auto-fix helpers (`scripts/auto-fix-ci.ts`, `scripts/auto-fix-ci-policy.ts`, `test/auto-fix-ci.test.ts`) or deterministic release preflight (`scripts/release-check.ts`).
- Historical ADRs (`docs/adr/`).

## Reuse Decisions

| Capability | Decision | Evidence |
| --- | --- | --- |
| Workflow YAML parsing & CI guards | reuse | `test/release/workflow-guards.test.ts:1-81` (`js-yaml` `load` + `readdirSync` pattern) |
| Standalone CI Agent workflow & App token pattern | reuse | `.github/workflows/ai-improve.yml:63-91` (`actions/create-github-app-token` + `shubhamtaywade82/ci-agent/action@a642b828d70946f726c8cf9dd55bb38078befd75`) |
| Bounded fix policy manifest | reuse | `.nemesis/ci-agent.yml:36-64` (`modes.fix`, `allowPaths`, `denyPaths`, `autoMerge: false`) |
| Single CI authority guard structure | extend | `test/ci-authority.test.ts:1-1` (new Vitest suite alongside `test/release/workflow-guards.test.ts`) |

## Acceptance Criteria

- **ACC-001**: `tools/ci-agent/` no longer exists on disk, and no script in `package.json`, workflow in `.github/workflows/`, or doc step in `CONTRIBUTING.md` references `tools/ci-agent`, `test:ci-agent`, `typecheck:ci-agent`, or `release-readiness.ts`.
- **ACC-002**: `Nexum CI Healer` (`@nemesis-oss/nexum`, `nexum ci-healer`, `AGENTS.md`) is retired; `.github/workflows/ai-autofix.yml` runs standalone `shubhamtaywade82/ci-agent/action` in `mode: fix` using `.nemesis/ci-agent.yml`, read-only top-level workflow permissions, and an ephemeral App token, skipping gracefully without a PR or credentials.
- **ACC-003**: `test/ci-authority.test.ts` fails as assertions before retirement and passes after retirement as part of `npm test`.
- **ACC-004**: Repository verification (`npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run typecheck:examples`, `npm test`, `npm run build`, `npm run test:coverage`, `npm run verify:contract-parity -- --skip-live-docs`, `npm run verify:tarball`, `npm run verify:consumer-types`) passes with no `tools/ci-agent` leftovers.
