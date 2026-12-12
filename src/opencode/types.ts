/**
 * Public types for the OpenCode Go client — configuration, the Go model
 * catalog, and the Go usage/allowance windows.
 *
 * OpenCode (https://opencode.ai) is a separate provider with its own protocol
 * translations and billing contract. These schemas are therefore deliberately
 * NOT part of the canonical Ollama IR in `src/generated/` (which mirrors
 * Ollama's documented API surface) — they model what OpenCode's Go service
 * actually returns on top of the OpenAI-compatible shapes the SDK's
 * integrations layer already types.
 */

import type { FetchLike } from '../transport/http.js';
import type { RetryConfig } from '../transport/retry.js';
import type { Logger, RequestLifecycleHook } from '../logger.js';
import type { Middleware } from '../middleware.js';
import type {
  OpenAIChatCompletionRequest,
  OpenAIModelItem,
  OpenAIUsage,
} from '../integrations/openai.js';

/**
 * Root of OpenCode's Go inference service. Every documented Go endpoint hangs
 * off this prefix:
 *
 * - Chat Completions — `<base>/openai/v1/chat/completions`
 * - Responses — `<base>/openai/v1/responses`
 * - Model catalog — `<base>/v1/models`
 * - Usage windows — `<base>/v1/usage`
 */
export const DEFAULT_OPENCODE_GO_BASE_URL = 'https://opencode.ai/inference/go';

/**
 * Default `User-Agent` sent when `OpenCodeGoClientConfig.userAgent` is unset.
 *
 * OpenCode asks coding-agent clients to identify themselves with their own
 * recognizable agent string (it routes and monitors traffic by agent). A
 * library cannot know the embedding application's name, so the default is the
 * SDK's own package id — **production coding agents should set `userAgent`**
 * (e.g. `nexum/1.0.0`) rather than relying on this default.
 */
export const DEFAULT_OPENCODE_USER_AGENT = '@nemesis-oss/ollama-sdk/opencode-go';

/** Environment variable consulted for the default API key (see the client config). */
export const OPENCODE_API_KEY_ENV_VAR = 'OPENCODE_API_KEY';

/** One usage window from `GET /inference/go/v1/usage`. */
export interface OpenCodeGoUsageWindow {
  /**
   * `ok` while the window has budget left; `rate-limited` once the limit is
   * used up — requests then fail with HTTP 429 until `resetsAt`.
   */
  readonly status: 'ok' | 'rate-limited';
  /** How much of the window's limit is used, 0–100. */
  readonly percent: number;
  /** When the window resets, ISO 8601. */
  readonly resetsAt: string;
}

/** Response of `GET /inference/go/v1/usage` — the three Go usage windows. */
export interface OpenCodeGoUsageResponse {
  /**
   * Go shares one allowance across every paid model on a plan:
   *
   * - `rolling` — 5-hour window, starts with the first request that uses it,
   *   capped at 20% of the monthly allowance.
   * - `weekly` — resets Monday 00:00 UTC, capped at 50% of the monthly
   *   allowance.
   * - `monthly` — resets with the billing cycle.
   */
  readonly usage: {
    readonly rolling: OpenCodeGoUsageWindow;
    readonly weekly: OpenCodeGoUsageWindow;
    readonly monthly: OpenCodeGoUsageWindow;
  };
}

/** Go-catalog-specific model metadata (the `go` object on `GET /v1/models`). */
export interface OpenCodeGoModelGoInfo {
  /** Monthly usage limit this model draws from, in US dollars of list price. */
  readonly monthly_usage?: number | undefined;
  /** Whether requests to this model train on your data. */
  readonly training?: boolean | undefined;
  /** Whether the model runs under a zero-data-retention policy. */
  readonly zdr?: boolean | undefined;
  /** Whether the model refuses requests from some countries. */
  readonly limited_regions?: boolean | undefined;
}

/** Context/output limits advertised by the Go catalog for one model. */
export interface OpenCodeGoModelLimit {
  readonly context?: number | undefined;
  readonly input?: number | undefined;
  readonly output?: number | undefined;
}

/** Input/output modalities advertised by the Go catalog for one model. */
export interface OpenCodeGoModelModalities {
  readonly input?: readonly string[] | undefined;
  readonly output?: readonly string[] | undefined;
}

/**
 * One model from `GET /inference/go/v1/models`.
 *
 * The Go catalog returns OpenAI's list shape (`id`, `object`, `created`,
 * `owned_by`) enriched with OpenCode's catalog metadata — display name, model
 * family, context/output limits, pricing, capabilities, per-protocol API
 * entry points, and the Go-specific `go` object (plan usage share, training,
 * zero-data-retention, regional restrictions). Fields are optional and
 * surfaced as sent: OpenCode owns the catalog shape, the SDK passes it through
 * without narrowing it beyond what callers need to route work.
 */
export interface OpenCodeGoModelItem extends OpenAIModelItem {
  readonly name?: string | undefined;
  readonly type?: 'chat' | 'embedding' | 'image' | 'decision' | (string & {}) | undefined;
  readonly family?: string | undefined;
  readonly release_date?: string | undefined;
  readonly limit?: OpenCodeGoModelLimit | undefined;
  readonly modalities?: OpenCodeGoModelModalities | undefined;
  readonly capabilities?: Record<string, unknown> | undefined;
  readonly cost?: Record<string, unknown> | undefined;
  readonly api?: Record<string, Record<string, unknown>> | undefined;
  /** Go-subscription-specific metadata — absent on non-Go catalogs. */
  readonly go?: OpenCodeGoModelGoInfo | undefined;
}

/** Response of `GET /inference/go/v1/models` — the Go model catalog. */
export interface OpenCodeGoModelListResponse {
  readonly object: 'list';
  readonly data: readonly OpenCodeGoModelItem[];
}

/** Options for {@link OpenCodeGoClient.session} — identifies one conversation. */
export interface OpenCodeGoSessionOptions {
  /**
   * Stable identifier for the conversation, sent as the `x-opencode-session`
   * header on every request the session makes. OpenCode routes one
   * conversation to the same upstream and tracks it by this id, so all
   * requests from one conversation MUST reuse it and different conversations
   * MUST use distinct ids. When omitted, a `ses_<uuid>` id is generated once
   * per `OpenCodeGoSession` instance.
   */
  readonly id?: string | undefined;
}

/** A chat request as accepted by `OpenCodeGoSession` (non-streaming shape). */
export type OpenCodeGoChatRequest = Omit<OpenAIChatCompletionRequest, 'stream'>;

/** A Responses-API request as accepted by `OpenCodeGoSession` (non-streaming shape). */
export type OpenCodeGoResponsesRequest = Omit<
  import('../integrations/openai.js').OpenAIResponsesRequest,
  'stream'
>;

/**
 * Convenience result of `OpenCodeGoSession.chat` — the decoded assistant turn
 * plus the raw response for anything not pre-decoded (raw `usage` includes
 * OpenCode's billing metadata when the service sends it).
 */
export interface OpenCodeGoChatResult {
  /** Assistant text (image/audio parts are dropped; text parts are joined). */
  readonly content: string;
  /** Tool calls the assistant requested, in wire order. */
  readonly toolCalls: readonly import('../integrations/openai.js').OpenAIToolCall[];
  /** Finish reason of the first choice (`'stop'`, `'tool_calls'`, …). */
  readonly finishReason: string | undefined;
  /** Usage reported by the service — includes `usage.opencode` billing metadata. */
  readonly usage: OpenAIUsage | undefined;
  /** The full Chat Completions response, untouched. */
  readonly response: import('../integrations/openai.js').OpenAIChatCompletionResponse;
}

/** Options for the pre-flight Go-allowance guard. */
export interface OpenCodeGoAllowanceGuardOptions {
  /**
   * Block when any window's `percent` reaches this value (0–100), even before
   * OpenCode itself returns 429. Defaults to 100 — i.e. only block once a
   * window is actually `rate-limited`.
   */
  readonly thresholdPercent?: number | undefined;
  /**
   * How long a fetched usage snapshot stays fresh, in milliseconds. The guard
   * runs before every chat request, so caching keeps it from adding a usage
   * round-trip per turn. Defaults to 15_000; `0` disables caching entirely.
   */
  readonly cacheMs?: number | undefined;
}

/** Snapshot view used by the allowance guard. */
export interface OpenCodeGoAllowanceStatus {
  /** Whether new work may start under the current windows. */
  readonly allowed: boolean;
  /** The first window that blocks, when `allowed` is `false`. */
  readonly blocked?:
    { readonly windowId: string; readonly window: OpenCodeGoUsageWindow } | undefined;
  /** All three usage windows as last fetched. */
  readonly windows: Readonly<Record<'rolling' | 'weekly' | 'monthly', OpenCodeGoUsageWindow>>;
}

/**
 * Configuration for {@link OpenCodeGoClient}.
 */
export interface OpenCodeGoClientConfig {
  /**
   * OpenCode API key (`oc_sk_…`), sent as `Authorization: Bearer <key>`.
   *
   * Falls back to the `OPENCODE_API_KEY` environment variable — but only when
   * the resolved `baseUrl` is `opencode.ai` (or a loopback host, e.g. for
   * local tests). An ambient env var must not silently follow a custom
   * `baseUrl` to an arbitrary third-party host; pass `apiKey` explicitly for
   * proxies and self-hosted gateways.
   */
  readonly apiKey?: string | undefined;
  /**
   * Root of the Go inference service — requests are made against
   * `<baseUrl>/openai/v1/chat/completions`, `<baseUrl>/v1/models`, and
   * `<baseUrl>/v1/usage`. Defaults to
   * `https://opencode.ai/inference/go`. A scheme-less value is treated as
   * `https://` (unlike `OllamaClient`, no Ollama port is assumed).
   */
  readonly baseUrl?: string | undefined;
  /**
   * `User-Agent` sent on every request. OpenCode asks coding agents to
   * identify themselves (it monitors and routes by agent string) — set this to
   * your application's own name and version (e.g. `nexum/1.0.0`) in
   * production. Defaults to {@link DEFAULT_OPENCODE_USER_AGENT}.
   */
  readonly userAgent?: string | undefined;
  /** Extra static headers merged into every request (after `User-Agent`). */
  readonly headers?: Record<string, string> | undefined;
  /** Custom fetch implementation (defaults to `globalThis.fetch`). */
  readonly fetch?: FetchLike | undefined;
  /** Request/response middleware list — same contract as `OllamaClient`'s. */
  readonly middleware?: readonly Middleware[] | undefined;
  /** Structured logger; warnings from the allowance guard go here. */
  readonly logger?: Logger | undefined;
  /** Request lifecycle hook for telemetry/metrics. */
  readonly onLifecycleEvent?: RequestLifecycleHook | undefined;
  /**
   * Per-request timeout in milliseconds for request establishment (and full
   * body read for non-streaming calls). Streaming responses are governed by
   * the caller's own `AbortSignal` once headers arrive. Defaults to 30_000;
   * `0` disables.
   */
  readonly timeoutMs?: number | undefined;
  /**
   * Retry policy for transient failures. Number of retries (`maxRetries`)
   * or a full/partial `RetryConfig`. Defaults to 3 attempts with full-jitter
   * exponential backoff. HTTP 429 is NEVER retried — a Go usage window
   * exhausts for hours, so retrying immediately (or sleeping the window out)
   * is wrong; call `usage()` and react to the windows instead.
   */
  readonly retries?: number | Partial<RetryConfig> | undefined;
  /**
   * Pre-flight Go-allowance check before each chat/responses request: fetch
   * `GET /v1/usage` (cached per {@link OpenCodeGoAllowanceGuardOptions.cacheMs})
   * and throw `OpenCodeGoAllowanceExceededError` before sending work when a
   * window is `rate-limited` or past the threshold. `true` uses the defaults;
   * an object tunes them. Usage-fetch failures fail open (the request
   * proceeds; the server's own 429 remains the authority).
   */
  readonly allowanceGuard?: boolean | OpenCodeGoAllowanceGuardOptions | undefined;
}
