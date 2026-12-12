# ADR 0043: OpenCode Go as a first-class provider client, outside the Ollama IR

**Status**: Accepted
**Date**: 2026-12-12

## Context

The OpenCode integration assessment (milestones OC-001…OC-004) asked for TypeScript access to [OpenCode's Go coding-model service](https://opencode.ai/docs/console/go). The Go service is OpenAI-compatible on the wire, but it is a distinct provider with a contract beyond the chat protocol:

1. **Sessions.** Every chat request must carry a stable `x-opencode-session` header per conversation — OpenCode routes one conversation to one upstream and tracks it by that id. Clients must also identify themselves with a coding-agent `User-Agent`, which OpenCode monitors and routes by.
2. **A dedicated catalog.** `GET /v1/models` returns the Go catalog — OpenAI's list shape plus `go` metadata (monthly plan usage share, `training`, zero-data-retention, regional limits).
3. **Usage windows.** `GET /v1/usage` reports the rolling 5-hour, weekly, and monthly allowance windows with percent-used and reset instants — live server-side quota state.
4. **Billing metadata.** Every response and final stream usage event carries `usage.cost` plus a `usage.opencode` block (`billing_source`, `list_cost`, Go `allowance`, billed token counts).

The SDK had three possible homes for this: the canonical Ollama IR (which exists to mirror Ollama's documented API surface), the `client.openai` compatibility bridge (which targets Ollama's own OpenAI-compat layer through the endpoint registry and failover), or a new provider-specific client.

## Decisions

1. **A provider-specific client, not an `OllamaClient` configuration.** `OpenCodeGoClient` reuses the SDK's transport primitives — `HttpClient`, timeout bridging, bounded retry, SSE decoding, the OpenAI Chat Completions / Responses stream accumulators — behind a client that speaks the Go contract. `OllamaClient`'s endpoint registry, failover, and Ollama IR surface model Ollama's API; bending them to a single-endpoint provider with a session-scoped routing contract would complicate both.

2. **OpenCode schemas stay out of the canonical Ollama IR.** The IR feeds the contract-first consumers (generated classes, Zod, parity, conformance, drift watch); making them depend on a service Ollama doesn't operate would couple the contract pipeline to an external catalog. OpenCode's shapes live in `src/opencode/types.ts` and pass through as the service sends them — surfaced, not narrowed.

3. **Sessions are memoized inside the client.** `OpenCodeGoClient.session({ id })` returns the same instance for the same id, so the one-header-per-conversation invariant is enforced rather than delegated to callers. Distinct conversations get distinct sessions; an omitted id generates a `ses_<random>` once per session instance.

4. **Billing metadata joins the shared compat types, optionally.** `OpenAIUsage` and `OpenAIResponsesUsage` gain optional `cost` and `opencode` fields, so the metadata survives the TypeScript boundary and every existing Ollama-shaped usage object stays assignable. `src/opencode/usage.ts` is deliberately dependency-free so the integrations layer can reference the type without an import cycle; `parseOpenCodeUsageMetadata` treats OpenCode payloads as untrusted input and degrades to `undefined` fields instead of throwing.

5. **HTTP 429 is never retried.** ADR 0035 made `withRetry` honor `Retry-After` verbatim — correct for a provider whose 429 means "try again in two minutes", wrong for a Go window that resets in hours: sleeping the window out stalls the caller, and an immediate retry only guarantees another 429. `OpenCodeGoUsageLimitError` keeps `retryAfterMs` for display, but the Go retry predicate excludes it; callers react via `usage()`.

6. **The allowance guard reads the server; it does not count.** `QuotaManager` tracks locally-configured budgets for services that expose no quota API. OpenCode does expose one, so `OpenCodeGoAllowanceGuard` reads `GET /v1/usage` (cached per `cacheMs`, default 15 s) before each chat/responses request and throws `OpenCodeGoAllowanceExceededError` — an `OllamaQuotaExceededError` naming the blocking window. Usage-fetch failures fail open: the server's own 429 remains the authority.

7. **Credential hygiene mirrors `OLLAMA_API_KEY`.** The `OPENCODE_API_KEY` env fallback only applies when the resolved base URL is `opencode.ai` (or a loopback host); an ambient key must not silently follow a custom `baseUrl` to an arbitrary third-party host.

## Declined

- **Routing OpenCode through the OpenAI compat bridge.** The bridge participates in endpoint failover and targets `/v1/*` relative to an Ollama endpoint; the Go paths (`/openai/v1/…`, `/v1/usage`) and the session/agent contract don't fit without special cases on both sides.
- **Adding OpenCode to the Ollama IR.** It would make every contract consumer — including the upstream drift watch — depend on a service Ollama doesn't operate.
- **Retrying 429 per ADR 0035.** See decision 5.

## Consequences

- `OllamaClient` is untouched; existing users see no behavior change. `OpenAIUsage` gains only optional fields, so every existing Ollama-shaped usage object remains assignable.
- OpenCode-specific errors extend the existing hierarchy (`OpenCodeGoAccessError` → `OllamaAuthError` on 403; `OpenCodeGoUsageLimitError` → `OllamaRateLimitError` on 429; `OpenCodeGoAllowanceExceededError` → `OllamaQuotaExceededError` client-side), so existing `instanceof` handling keeps working.
- The Go client does not participate in the multi-endpoint failover layer — there is one Go service root. Callers needing fallback combine `usage()`-aware error handling with their own billing fallback.
- If OpenCode changes its catalog/usage shapes, the SDK passes the new fields through untouched (they are optional and unvalidated beyond billing metadata parsing); only the documented request paths and the session header are contractual.
