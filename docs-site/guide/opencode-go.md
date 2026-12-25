---
outline: [2, 3]
---

# OpenCode Go

[OpenCode's Go service](https://opencode.ai/docs/console/go) is a subscription-backed coding-model inference service. Its endpoints are OpenAI-compatible on the wire, but the service adds a contract beyond the chat protocol itself — conversation sessions, a coding-agent identity, a Go-specific model catalog, live usage windows, and billing metadata on every response.

`OpenCodeGoClient` implements that contract natively. It is a standalone, first-class client built on the SDK's transport primitives — HTTP client, timeout bridging, bounded retry, SSE decoding, and the OpenAI stream accumulators — with no Ollama server involved and `OllamaClient` untouched.

## When to use the Go client

- Your application talks to OpenCode's Go coding-model service directly and wants the Go contract handled for you: session headers, agent identity, catalog metadata, allowance windows, billing.
- You want live server-side quota state instead of guessing with local budgets — the allowance guard reads `GET /v1/usage` and fails fast *before* a window is exhausted.
- You want billing metadata (`usage.cost`, `usage.opencode.allowance`) typed and surfaced in TypeScript instead of discarded at the boundary.

For requests against an Ollama server's own OpenAI-compatibility layer, use `client.openai` instead — see [OpenAI Compatibility](./openai-compat).

## Constructing the client

```typescript
import { OpenCodeGoClient } from '@nemesis-oss/ollama-sdk';

const opencode = new OpenCodeGoClient({
  apiKey: process.env.OPENCODE_API_KEY, // or set OPENCODE_API_KEY
  userAgent: 'my-coding-agent/1.0.0', // your agent's identity — set this in production
});
```

Requests go to the documented Go endpoints — `<base>/openai/v1/chat/completions`, `<base>/openai/v1/responses`, `<base>/v1/models`, `<base>/v1/usage` — where `<base>` defaults to `https://opencode.ai/inference/go`. Override `baseUrl` for proxies and self-hosted gateways; a scheme-less value is treated as `https://`, never as an Ollama `host:port`.

Key options:

| Option           | Meaning                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`         | OpenCode API key (`oc_sk_…`), sent as `Authorization: Bearer <key>`. Falls back to `OPENCODE_API_KEY` for `opencode.ai` and loopback hosts only. |
| `userAgent`      | Your coding agent's identity. OpenCode monitors and routes traffic by agent string — set your own in production.               |
| `baseUrl`        | Go service root. Defaults to `https://opencode.ai/inference/go`.                                                              |
| `timeoutMs`      | Per-request establishment timeout (and full body read for non-streaming calls). Defaults to `30_000`; `0` disables.           |
| `retries`        | Retry count or partial `RetryConfig` for transient failures (network, 5xx). Defaults to 3. HTTP 429 is never retried.         |
| `allowanceGuard` | Pre-flight usage-window check before each chat/responses request. `true`, or `{ thresholdPercent, cacheMs }`.                 |
| `middleware`     | Request/response middleware — same contract as `OllamaClient`'s.                                                              |
| `logger`         | Structured logger; allowance-guard warnings go here.                                                                          |

An ambient `OPENCODE_API_KEY` never follows a custom `baseUrl` to an arbitrary third-party host — the same credential-hygiene rule the SDK applies to `OLLAMA_API_KEY`. Pass `apiKey` explicitly for proxies.

## Sessions — one per conversation

OpenCode routes one conversation to one upstream and tracks it by the `x-opencode-session` header. The client memoizes sessions by id, so the invariant is enforced rather than delegated to callers:

```typescript
const session = opencode.session({ id: 'ses_project_task_123' });

// The same id returns the same session instance —
// every request carries the same header.
opencode.session({ id: 'ses_project_task_123' }) === session; // true

// A different conversation gets its own session.
const other = opencode.session({ id: 'ses_other_task' });
```

When no id is given, a `ses_<random>` id is generated once per session instance. Use one session per conversation and reuse it across turns.

## Chat

`session.chat` sends one non-streaming Chat Completions request and decodes the first choice into content, tool calls, finish reason, and usage:

```typescript
const result = await session.chat({
  model: 'glm-5.3',
  messages: [{ role: 'user', content: 'Explain the architecture of this repository.' }],
  tools: [/* OpenAI tool definitions */],
});

console.log(result.content);
console.log(result.toolCalls); // wire order
console.log(result.finishReason); // 'stop' | 'tool_calls' | …
console.log(result.usage?.opencode?.allowance); // Go allowance consumed (USD)
console.log(result.response); // the full Chat Completions response
```

The OpenAI-shaped overloads are available too:

```typescript
// Non-streaming, full OpenAI response shape.
const response = await session.chatCompletions({
  model: 'glm-5.3',
  messages: [/* … */],
});

// Streaming variant — returns the SSE-backed async iterable.
const stream = await session.chatCompletions({
  model: 'glm-5.3',
  messages: [/* … */],
  stream: true,
});
```

## Streaming

`session.chatStream` opens an SSE stream and returns the accumulated-event async iterable. `stream_options.include_usage` defaults to `true` (unless overridden), so the final usage chunk — with billing metadata — is always reported:

```typescript
const stream = await session.chatStream({
  model: 'glm-5.3',
  messages: [{ role: 'user', content: 'Summarize it in one sentence.' }],
});

for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
}

const final = await stream.finalResult; // assembled message + usage
console.log(final.usage?.opencode?.billing_source); // 'go' | 'go-plus' | …
```

The SSE timeout covers connection and response headers only — stream consumption is governed by your own `AbortSignal`, since a streaming completion can legitimately run for minutes.

## Responses API

The OpenAI Responses API works with the same session scoping:

```typescript
const response = await session.responses({
  model: 'glm-5.3',
  input: 'Say hi',
});

// Streaming — the response.completed event carries usage + billing.
const stream = await session.responses({ model: 'glm-5.3', input: 'hi', stream: true });
for await (const event of stream) {
  if (event.type === 'response.output_text.delta') process.stdout.write(event.delta);
}
const final = await stream.finalResult;
console.log(final.usage?.opencode?.allowance);
```

## Model catalog

`listModels()` returns the Go catalog — OpenAI's list shape enriched with Go metadata:

```typescript
const models = await opencode.listModels();

for (const model of models.data) {
  console.log(model.id, {
    context: model.limit?.context, // context/output limits
    monthlyUsage: model.go?.monthly_usage, // plan usage share (USD of list price)
    training: model.go?.training, // whether requests train on your data
    zdr: model.go?.zdr, // zero-data-retention
    limitedRegions: model.go?.limited_regions,
  });
}
```

This is distinct from `OllamaClient.openai.listModels()`: that hits `/v1/models` relative to an Ollama (or compat) endpoint; this hits OpenCode's Go-specific catalog.

## Usage windows and billing

`usage()` reports the three Go allowance windows — the live server-side quota state:

```typescript
const { usage } = await opencode.usage();

usage.rolling; // rolling 5-hour window (capped at 20% of monthly)
usage.weekly; // resets Monday 00:00 UTC (capped at 50% of monthly)
usage.monthly; // resets with the billing cycle

// each: { status: 'ok' | 'rate-limited', percent, resetsAt }
```

Every response (and the final stream usage event) carries billing metadata on the shared `OpenAIUsage` type:

```typescript
result.usage?.cost; // USD actually charged (0 for free models and Go within limits)
result.usage?.opencode?.billing_source; // 'free' | 'balance' | 'go' | 'go-plus' | 'byok'
result.usage?.opencode?.list_cost; // USD at the model's list price
result.usage?.opencode?.allowance; // Go plans: USD of monthly allowance consumed
result.usage?.opencode?.tokens?.cache_read; // billed token counts (incl. reasoning, cache)
```

`parseOpenCodeUsageMetadata` and `extractOpenCodeAllowanceUsd` are root-exported for defensive parsing of raw payloads — anything missing or malformed degrades to `undefined` fields instead of throwing.

## Allowance guard

`allowanceGuard: true` (or tuned via `{ thresholdPercent, cacheMs }`) checks the usage windows before every chat / responses request and throws `OpenCodeGoAllowanceExceededError` — an `OllamaQuotaExceededError` carrying `windowId`, `resetAt`, and the raw window — so orchestrators stop starting new work *before* the subscription allowance is exhausted:

```typescript
import { OpenCodeGoAllowanceExceededError } from '@nemesis-oss/ollama-sdk';

const opencode = new OpenCodeGoClient({
  apiKey,
  userAgent: 'my-coding-agent/1.0.0',
  allowanceGuard: { thresholdPercent: 90, cacheMs: 15_000 },
});

try {
  await session.chat({ model: 'glm-5.3', messages: [/* … */] });
} catch (err) {
  if (err instanceof OpenCodeGoAllowanceExceededError) {
    console.log(`window "${err.windowId}" resets at ${new Date(err.resetAt).toISOString()}`);
  }
}
```

Or use a standalone guard for explicit gating:

```typescript
const guard = opencode.createAllowanceGuard({ cacheMs: 0 });
const status = await guard.status();
if (!status.allowed) {
  // status.blocked.windowId, status.blocked.window, status.windows
}
await guard.assert(); // throws OpenCodeGoAllowanceExceededError when blocked
guard.reset(); // drop the cached snapshot — the next check refetches
```

> **Zero-cost models & exhausted windows:** `allowanceGuard` checks `GET /v1/usage` globally across your subscription windows — if the monthly window is `rate-limited` (100%), it will also block zero-cost models client-side. Leave `allowanceGuard: false` (or unset) when intentionally routing to free models, and discover them dynamically from `listModels()` instead of hardcoding model IDs:
>
> ```typescript
> const catalog = await opencode.listModels();
> const freeModels = (catalog.data ?? []).filter(
>   (m) =>
>     m.go?.monthly_usage === null ||
>     (m.cost?.text?.input?.price === 0 && m.cost?.text?.output?.price === 0),
> );
> ```
>
> Check each model's `go.training` and `go.zdr` flags before sending sensitive prompts.

Usage-fetch failures **fail open** — a warning through the configured `logger`, and the request proceeds; the server's own 429 remains the authority. The guard complements `QuotaManager` (see [Failover & Routing](./failover)): `QuotaManager` tracks locally-configured budgets for services that expose no quota API — OpenCode does expose one, so the guard reads it instead of guessing.

## Errors

Errors map onto the SDK hierarchy with Go-specific meaning:

| Status | Class                       | Meaning                                                                                                        |
| ------ | --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 401    | `OllamaAuthError`           | Missing or invalid API key — unchanged base class.                                                             |
| 403    | `OpenCodeGoAccessError`     | Key not covered by the Go subscription / model not available — still an `OllamaAuthError`.                      |
| 429    | `OpenCodeGoUsageLimitError` | A usage window is exhausted — still an `OllamaRateLimitError`, preserves `Retry-After` as `retryAfterMs`.     |
| 5xx    | `OllamaServerError`         | Server-side failure — retried per the bounded retry policy (`retries`, default 3).                             |

A 429 is **never retried**: a Go window resets in hours, so an immediate retry (or sleeping the window out per `Retry-After`) is wrong — call `usage()` and react to the windows, or fall back to another billing route. Catch the specializations where the meaning changes your handling:

```typescript
import {
  OpenCodeGoAccessError,
  OpenCodeGoUsageLimitError,
} from '@nemesis-oss/ollama-sdk';

try {
  await session.chat({ model: 'glm-5.3', messages: [/* … */] });
} catch (err) {
  if (err instanceof OpenCodeGoUsageLimitError) {
    // window exhausted — do not retry; check opencode.usage()
  } else if (err instanceof OpenCodeGoAccessError) {
    // entitlement problem — the key has no Go subscription
  } else {
    throw err;
  }
}
```

See the [Errors reference](../api/errors) for the full hierarchy.

## Cancellation and timeouts

Pass an `AbortSignal` as the second argument of any request method. `timeoutMs` covers request establishment (and the full body read for non-streaming calls); streaming responses are governed by your signal once headers arrive:

```typescript
const controller = new AbortController();
setTimeout(() => controller.abort(), 5_000);

await session.chat({ model: 'glm-5.3', messages }, controller.signal);
```

## Next steps

- **[OpenAI Compatibility](./openai-compat)** — the bridge for Ollama's own OpenAI-compatible endpoints.
- **[Anthropic Compatibility](./anthropic-compat)** — the `/v1/messages` bridge.
- **[Failover & Routing](./failover)** — `QuotaManager` and the local-budget model the Go guard complements.
- **[Errors reference](../api/errors)** — the full hierarchy the Go specializations extend.
- **[ADR 0043](https://github.com/shubhamtaywade82/ollama-sdk/blob/main/docs/adr/0043-opencode-go-first-class-client.md)** — why OpenCode is a first-class client outside the Ollama IR.
- **[examples/opencode-go.ts](https://github.com/shubhamtaywade82/ollama-sdk/blob/main/examples/opencode-go.ts)** — a runnable tour (`OPENCODE_API_KEY=... npm run example examples/opencode-go.ts`).
