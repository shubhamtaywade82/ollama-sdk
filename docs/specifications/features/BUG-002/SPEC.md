# BUG-002: Extract nested error messages in HttpClient JSON error responses

## Overview

Fix `HttpClient.request()` error message extraction when a non-2xx JSON response carries a structured `error` object (e.g., OpenCode Go's `{ type: "error", error: { type: "GoUsageLimitError", message: "..." } }`) instead of a plain string (`{ error: "..." }`).

## Problem

In `src/transport/http.ts:464-467`, `HttpClient.request()` coerces `errorBody.error` with `String(...)`. For OpenAI/OpenCode-style nested error objects, `String(errorBody.error)` yields `"[object Object]"`, producing unhelpful errors such as:

`OpenCode Go usage limit reached: [object Object]`

## Scope

### In Scope

- Add a focused `extractErrorMessage(errorBody, status, statusText)` helper in `src/transport/http.ts` that:
  - returns `error` directly when it is a string (preserving Ollama native `{ error: "..." }` behavior),
  - returns `error.message` when `error` is an object with a non-empty string `message`,
  - falls back to `JSON.stringify(error)` for non-null objects without a string `message` (never `"[object Object]"`),
  - preserves `String(error)` for primitive non-null/non-undefined `error` values,
  - falls back to ``HTTP ${status} ${statusText}`` otherwise.
- Add regression tests in `test/opencode-go.test.ts` verifying nested `{ type: "error", error: { type, message } }` payloads surface the server message without `"[object Object]"`, and object payloads without `message` serialize cleanly instead of `"[object Object]"`.

### Out of Scope

- Changing `requestSseStream` or `requestStream` error body handling (they pass raw text).
- Changing `OpenCodeGoUsageLimitError` or `OpenCodeGoAccessError` class hierarchy or retry semantics.
- Modifying `.worktrees/` or any unrelated files.

## Reuse Decisions

| Capability | Decision | Evidence |
| --- | --- | --- |
| Non-2xx response body parsing | reuse | `src/transport/http.ts:169-184` (`readErrorBody`) |
| HTTP error message extraction | extend | `src/transport/http.ts:463-468` (`HttpClient.request`) |
| OpenCode Go 429/403 error mapping | reuse | `src/opencode/errors.ts:107-134` (`mapOpenCodeGoError`) |
| OpenCode Go error mapping tests | extend | `test/opencode-go.test.ts:567-590` |

## Acceptance Criteria

- **ACC-001**: When an endpoint returns HTTP 429 with `{ type: "error", error: { type: "GoUsageLimitError", message: "OpenCode Go usage limit reached (monthly)" } }`, `OpenCodeGoUsageLimitError.message` contains `"OpenCode Go usage limit reached (monthly)"` and does NOT contain `"[object Object]"`.
- **ACC-002**: When an endpoint returns `{ error: "plain message" }`, the extracted message remains `"plain message"`.
- **ACC-003**: When an endpoint returns `{ error: { code: "limit_reached" } }` (no string `message`), the error message does NOT contain `"[object Object]"` and includes the serialized fields.
- **ACC-004**: `npm test`, `npm run lint`, `npm run typecheck`, and `npm run build` pass.
