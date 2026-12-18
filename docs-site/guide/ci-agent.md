---
outline: [2, 3]
---

# Self-Improving CI (ci-agent)

The repository runs [ci-agent](https://github.com/shubhamtaywade82/ci-agent) —
a policy-gated CI agent powered by Ollama Cloud inference through this very
SDK — as an **advisory layer** around the deterministic pipeline. Deterministic
tools establish facts, the model explains and proposes, policy gates every
action, and normal CI plus human review decide acceptance. **The agent never
approves or merges a pull request.**

Four workflows form the standalone `ci-agent` automation layer:

| Workflow | Trigger | What it does |
| --------- | ------- | ------------ |
| `ai-review.yml` | after green CI on a PR | Advisory COMMENT-only review of the changed files (focused kinds: correctness, security, testing, …) |
| `ai-autofix.yml` | after failed CI on an opted-in PR | Bounded draft-PR repair (`mode: fix`, requiring `nemesis:autofix`) using `.nemesis/ci-agent.yml` |
| `ai-scan.yml` | weekly (Mon 09:10 IST) | Runs the manifest's toolchain commands, records evidence, and opens prioritized improvement issues (max 15 per run) |
| `ai-improve.yml` | weekdays (09:53 IST) or manual | Picks the highest-priority open issue carrying the `nemesis:autofix` label and opens a **draft PR** that fixes it |

## The improve loop, end to end

```
      ┌──────────────┐   evidence-backed    ┌───────────────┐
      │  ai-scan.yml │──────issues────────▶ │    backlog    │
      └──────────────┘   (deduped, capped)  └───────┬───────┘
                                                    │ human adds
                                                    │ nemesis:autofix
                                                    ▼
      ┌────────────────┐   draft PR (closes #N)  ┌──────────────┐
      │ ai-improve.yml │────────────────────────▶ │ human review │
      └────────────────┘                        └──────────────┘
```

1. **Scan.** `ai-scan.yml` executes exactly the commands declared in
   `.nemesis/ci-agent.yml` (`npm ci`, then `npm run typecheck`, `npm test`,
   `npm run build`, `npm run lint`) with a minimal environment and a
   per-command timeout. A green pipeline opens **nothing** — only real
   failures (or lint findings) become bounded, redacted evidence that the
   model clusters into prioritized issues.
2. **Opt in.** A human triages the issues and adds the `nemesis:autofix`
   label to authorize a repair attempt. The label is the decision gate —
   issues are never auto-fixed without it.
3. **Draft fix.** `ai-improve.yml` extracts the repository paths the issue
   names, consults the model under the policy manifest, and opens a **draft
   PR** against `main` that closes the issue, with an attempt-ledger comment
   on the issue itself. CI runs on the draft PR (the branch is pushed with a
   GitHub App installation token, so the run triggers), and a human decides.
4. **Repeat.** Each issue gets at most `modes.fix.maxAttempts` (2) attempts,
   deduplicated by a deterministic branch per issue/attempt.

The upstream drift watcher (`upstream-watch.yml`) is the deterministic
complement: it re-pins Ollama docs sources and opens the `upstream-sync/auto`
candidate PR when the upstream API changes shape.

## The policy manifest

`.nemesis/ci-agent.yml` is the single contract the agent obeys:

```yaml
toolchain:
  adapter: node-npm
  commands:
    install: npm ci
    verify: [npm run typecheck, npm test, npm run build]
    lint: npm run lint
  commandTimeoutMs: 1800000 # per-command ceiling for a cold-cache runner
  passEnv: []               # secrets are never inherited implicitly
modes:
  fix:
    autonomy: draft-pr      # the ceiling: branch + draft PR, never merge
    optInLabel: nemesis:autofix
    maxAttempts: 2
  scan:
    autonomy: issue
    maxFindings: 15
policy:
  allowPaths: [src/**, test/**, docs/**]
  denyPaths: [.github/**, '**/*.lock', '**/.env*', '**/*secret*']
  autoMerge: false          # invariant — the manifest refuses to set it true
dataPolicy:
  classification: public
  sendSourceToCloud: true
```

Key invariants:

- **Patches are whole-file** and only for paths covered by `allowPaths`;
  workflow files, lockfiles, dependency manifests and secrets are always
  denied even if an allowlist would permit them.
- **Only high-confidence, low-risk proposals** may be applied; anything else
  degrades to a comment and a human.
- **Fork PRs never reach the model**; the review is COMMENT-only and pinned
  to the head SHA the diff was built from.
- **Every action is audited** to `.nemesis/audit.jsonl` (uploaded as a
  workflow artifact) with evidence hashes — never raw source or credentials.

## Setup

The workflows are safe no-ops until the repository is configured; every
missing piece degrades to a benign skip (exit 0), never a red CI run.

| Name | Kind | Needed by |
| ---- | ---- | --------- |
| `OLLAMA_API_KEY` | Secret | review / autofix / scan / improve (Ollama Cloud inference) |
| `OLLAMA_MODEL_REVIEW` | Variable | advisory review model tag |
| `OLLAMA_MODEL_FIX` | Variable | draft-fix model tag |
| `OLLAMA_MODEL_SCAN` | Variable | improvement scan model tag |
| `CI_AGENT_APP_ID` | Variable | ai-autofix / ai-improve (draft-PR pushes that must trigger CI) |
| `CI_AGENT_APP_PRIVATE_KEY` | Secret | ai-autofix / ai-improve (GitHub App private key) |
| `nemesis:autofix` | Label | the human opt-in gate on issues and PR autofix |

The GitHub App must be installed on this repository with **Actions: read,
Contents: write, Issues: write, Pull requests: write** — the improve workflow
mints a short-lived installation token per run, because `GITHUB_TOKEN` pushes
do not trigger the follow-up CI run a draft PR needs.

Fork PRs and draft PRs are excluded from review; the review workflow checks
out only trusted default-branch code and reads PR diffs as data through the
API.
