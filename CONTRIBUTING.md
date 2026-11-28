# Contributing

## Local setup

Use Node.js 22 or newer and install the locked dependencies:

```sh
npm ci
```

The repository installs its Git hooks through `prepare`.

## Automatic fixes

Run the repository-wide deterministic fixers at any time:

```sh
npm run fix
```

This runs Prettier and ESLint's supported automatic fixes. It does not attempt to repair type errors, failing tests, or behavioral defects.

The pre-commit hook automatically runs `npm run fix:staged` against files already staged for commit. It formats supported staged file types, applies ESLint fixes to staged JavaScript/TypeScript files, and re-stages only those same paths. It does not stage unrelated unstaged files. The existing repository-wide lint, formatting, and typecheck gates then run.

To inspect the exact changes before committing:

```sh
git diff --cached
git diff
```

You can bypass the hook with `git commit --no-verify`, but CI remains authoritative. Do not bypass verification to conceal a failure.

## Verification

Run the relevant checks after changes:

```sh
npm run format:check
npm run lint
npm run typecheck
npm run typecheck:examples
npm run typecheck:ci-agent
npm run test:ci-agent
npm test
npm run build
```

## Releasing

Versions and `CHANGELOG.md` are produced by release-please (ADR 0040, ADR 0042). Do not edit either by hand.

1. Merge feature PRs with Conventional Commit titles: `fix:` for a patch, `feat:` for a minor, `feat!:` or a `BREAKING CHANGE:` footer for a major.
2. release-please keeps one release PR (`chore: release X.Y.Z`) open against `main`.
3. Before merging it, check out the release PR branch and run the preflight. Use the version in the PR title:

   ```sh
   npm ci
   npm run release:check -- --expect-tag vX.Y.Z
   ```

   Every check must print `PASS` or `SKIP`. Any `FAIL` blocks the release. `--offline` skips the registry checks (C3 and the `latest` comparison in C4).
4. Merge the release PR. The release is created and published automatically through npm trusted publishing. No npm token is used.

Manual publish: **Actions → Release Please → Run workflow**. It publishes the version in `package.json` at the selected ref. Run it from `main` only. Until the branch guard on the publish job lands (a follow-up to ADR 0042), a run from any other branch publishes that branch's code.

Automated fixes are intentionally limited to deterministic formatter and linter transformations. Type errors, test failures, security findings, and behavior changes require diagnosis and review.
