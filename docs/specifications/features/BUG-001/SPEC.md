# BUG-001: Sync OpenAI Responses truncation parity and ignore nested worktrees

## Overview

Fix upstream contract parity drift where Ollama now documents `truncation` as supported on `/v1/responses` (`openaiResponses`), and prevent Prettier and Git from scanning nested `.worktrees/` checkouts and Kit machinery state during pre-commit checks.

## Problem

Live `docs.ollama.com` parity verification (`npm run verify:contract-parity`) fails with `[openaiResponses] Explicitly unsupported request field(s) changed status in Ollama docs: truncation`. Additionally, `npm run format:check` inside `.githooks/pre-commit` scans nested `.worktrees/` directories (hitting verbatim upstream pins inside sibling worktrees) and `.ai-kit/{state,journal,reports}/` because neither is ignored in `.prettierignore` or `.gitignore`.

## Scope

### In Scope

- Update `contracts/overlays/openai.yaml`, `contracts/ir/ollama.ir.json`, `docs/upstream/ollama-openai-compatibility.mdx`, `src/integrations/openai.ts`, `test/api-parity-status.test.ts`, and `test/strict-compat-types.test.ts` so `truncation` is modeled as supported (`OllamaOpenAIResponsesRequest` no longer omits `truncation`).
- Ignore `.worktrees/`, `.ai-kit/state/`, `.ai-kit/journal/`, and `.ai-kit/reports/` in `.gitignore` and `.prettierignore`.

### Out of Scope

- Unrelated upstream parity changes on other endpoints or modifying sibling worktrees.
- Retiring `tools/ci-agent` (tracked separately under `CI-032` / PR `#189`).

## Reuse Decisions

| Capability | Decision | Evidence |
| --- | --- | --- |
| Live & structural parity check | reuse | `scripts/verify-contract-parity.ts:1-40` |
| Pinned doc status assertions | extend | `test/api-parity-status.test.ts:129-138` |
| Strict compat type assertions | extend | `test/strict-compat-types.test.ts:95-122` |
| Prettier / Git ignore patterns | extend | `.prettierignore:1-12` and `.gitignore:39-41` |

## Acceptance Criteria

- **ACC-001**: `test/api-parity-status.test.ts` asserts `/v1/responses` `truncation` status is `'supported'` (fails as an assertion prior to updating `docs/upstream/ollama-openai-compatibility.mdx`, passes after).
- **ACC-002**: `npm run contract:validate`, `npm run contract:diff`, `npm run contract:drift -- --strict`, `npm run contract:generate` (clean `src/generated/`), and live `npm run verify:contract-parity` pass.
- **ACC-003**: `.prettierignore` and `.gitignore` ignore `.worktrees/` and `.ai-kit/{state,journal,reports}/`, and `npm run format:check` passes even when `.worktrees/` exists.
- **ACC-004**: `npm run lint`, `npm run typecheck`, `npm run typecheck:examples`, `npm test`, and `npm run build` pass.
