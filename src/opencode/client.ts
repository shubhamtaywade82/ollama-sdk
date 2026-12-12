/**
 * OpenCode Go client — first-class TypeScript access to OpenCode's Go coding
 * model service (https://opencode.ai/docs/console/go).
 *
 * OpenCode's Go service is OpenAI-compatible on the wire, but it is a distinct
 * provider with its own contract beyond the chat protocol itself:
 *
 * - **Conversation sessions** — every chat request must carry a stable
 *   `x-opencode-session` header so OpenCode can route one conversation to the
 *   same upstream; clients must also identify themselves with their own
 *   coding-agent `User-Agent` string.
 * - **A dedicated model catalog** — `GET /v1/models` returns the Go catalog in
 *   OpenAI's list shape plus Go metadata (plan usage share, training flag,
 *   zero-data-retention, regional restrictions).
 * - **Usage windows** — `GET /v1/usage` reports the rolling (5-hour), weekly,
 *   and monthly allowance windows with percent-used and reset instants — the
 *   server-side quota state Ollama Cloud lacks.
 * - **Billing metadata** — responses and final stream usage events carry
 *   `usage.opencode` (`billing_source`, `list_cost`, `allowance`, billed token
 *   counts) alongside a plain `usage.cost`.
 *
 * Rather than bending `OllamaClient` (whose endpoint registry, failover, and
 * Ollama-IR surface model Ollama's API), this module reuses the SDK's transport
 * primitives — `HttpClient`, timeout bridging, bounded retry, SSE decoding, and
 * the OpenAI Chat Completions / Responses stream accumulators — behind a
 * provider-specific client:
 *
 * ```ts
 * const opencode = new OpenCodeGoClient({ apiKey: process.env.OPENCODE_API_KEY! });
 * const session = opencode.session({ id: 'ses_nexum_123' }); // one per conversation
 *
 * const result = await session.chat({
 *   model: 'glm-5.3',
 *   messages: [{ role: 'user', content: 'Explain this repository.' }],
 * });
 * console.log(result.content, result.usage?.opencode?.allowance);
 *
 * const models = await opencode.listModels();  // Go catalog with `go` metadata
 * const windows = await opencode.usage();      // rolling / weekly / monthly
 * ```
 *
 * Error contract (see `./errors.ts`): 401 stays `OllamaAuthError`; 403 becomes
 * `OpenCodeGoAccessError` (entitlement / model access); 429 becomes
 * `OpenCodeGoUsageLimitError` (a usage window is exhausted — NOT retried;
 * check `usage()`); 5xx are retried per the bounded retry policy and surface
 * as the SDK's existing server-error hierarchy.
 */

import type { AbortableAsyncIterable } from '../streaming/types.js';
import type { SseEvent } from '../streaming/sse.js';
import {
  OpenAIChatCompletionStream,
  OpenAIResponsesStream,
  type OpenAIChatCompletionRequest,
  type OpenAIChatCompletionResponse,
  type OpenAIResponsesRequest,
  type OpenAIResponsesResponse,
  type OpenAITextContentPart,
} from '../integrations/openai.js';
import { HttpClient } from '../transport/http.js';
import { DEFAULT_BACKOFF } from '../transport/backoff.js';
import { withRetry, type RetryConfig } from '../transport/retry.js';
import { createTimeoutSignal } from '../transport/timeout.js';
import { OllamaClientError, OllamaRateLimitError } from '../errors.js';
import { NOOP_LOGGER, type Logger } from '../logger.js';
import { mapOpenCodeGoError } from './errors.js';
import { OpenCodeGoAllowanceGuard } from './allowance.js';
import {
  DEFAULT_OPENCODE_GO_BASE_URL,
  DEFAULT_OPENCODE_USER_AGENT,
  OPENCODE_API_KEY_ENV_VAR,
  type OpenCodeGoAllowanceGuardOptions,
  type OpenCodeGoChatRequest,
  type OpenCodeGoChatResult,
  type OpenCodeGoClientConfig,
  type OpenCodeGoModelListResponse,
  type OpenCodeGoSessionOptions,
  type OpenCodeGoUsageResponse,
} from './types.js';

/**
 * Header OpenCode uses to pin one conversation to one upstream and track it.
 * Sent on every chat/responses request a session makes.
 */
export const OPENCODE_SESSION_HEADER = 'x-opencode-session';

/** Chat Completions path, relative to the Go service root. */
export const OPENCODE_GO_CHAT_COMPLETIONS_PATH = '/openai/v1/chat/completions';

/** Responses API path, relative to the Go service root. */
export const OPENCODE_GO_RESPONSES_PATH = '/openai/v1/responses';

/** Go model catalog path, relative to the Go service root. */
export const OPENCODE_GO_MODELS_PATH = '/v1/models';

/** Go usage-window path, relative to the Go service root. */
export const OPENCODE_GO_USAGE_PATH = '/v1/usage';

/**
 * Reads a process environment variable, if any. Guarded with `typeof process`
 * rather than importing `node:process` so this stays safe in Edge runtimes,
 * where `process` doesn't exist (same pattern as `src/config.ts`).
 */
function readEnv(name: string): string | undefined {
  return typeof process !== 'undefined' && process.env ? process.env[name] : undefined;
}

/**
 * Strips any number of trailing `/` characters without a polynomial regex —
 * constant-time per character, so a hostile `baseUrl` of a million slashes
 * cannot trigger quadratic work (static security analysis: ReDoS).
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

/**
 * Normalizes a Go service root URL: scheme-less hosts become `https://` (an
 * OpenCode host is never a bare Ollama `host:port`), trailing slashes are
 * stripped. A path prefix (proxy mount) is preserved.
 */
export function normalizeOpenCodeGoBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return stripTrailingSlashes(withScheme);
}

/**
 * Whether an ambient `OPENCODE_API_KEY` may be sent to `baseUrl` — only
 * OpenCode's own host and loopback hosts (local tests) qualify. Mirrors the
 * credential-scoping rule `resolveEndpointApiKey` applies to `OLLAMA_API_KEY`:
 * an ambient env var must not silently follow a custom `baseUrl` to an
 * arbitrary third-party host.
 */
function isOpenCodeEnvApiKeyHost(baseUrl: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (hostname === 'opencode.ai' || hostname.endsWith('.opencode.ai')) return true;
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  return (
    hostname === '[::1]' ||
    hostname === '::1' ||
    hostname === '0.0.0.0' ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname)
  );
}

/** Resolves the API key: explicit config first, then the env var for safe hosts. */
function resolveOpenCodeApiKey(
  configApiKey: string | undefined,
  baseUrl: string,
): string | undefined {
  if (configApiKey !== undefined) return configApiKey;
  const envKey = readEnv(OPENCODE_API_KEY_ENV_VAR);
  return envKey !== undefined && isOpenCodeEnvApiKeyHost(baseUrl) ? envKey : undefined;
}

let sessionSequence = 0;

/**
 * Generates a `ses_<random>` conversation id for sessions created without one.
 *
 * `crypto.randomUUID` is the primary source (Node 18+, Edge runtimes, secure
 * browser contexts). The fallback needs only *uniqueness* — the id routes a
 * conversation, it is not a secret — so timestamp + an in-process sequence
 * suffices and avoids `Math.random`, which static security analysis rejects
 * in identifier generation.
 */
function generateSessionId(): string {
  const cryptoObj: Crypto | undefined = globalThis.crypto;
  if (cryptoObj !== undefined && typeof cryptoObj.randomUUID === 'function') {
    return `ses_${cryptoObj.randomUUID()}`;
  }
  sessionSequence += 1;
  return `ses_${Date.now().toString(36)}-${sessionSequence.toString(36)}`;
}

/**
 * Retry predicate for the Go service: everything the transport marks
 * retryable (network failures, 5xx) EXCEPT HTTP 429 — a Go usage window
 * resets in hours, so an immediate retry only guarantees another 429 (and
 * `withRetry` would otherwise honor `Retry-After` verbatim, potentially
 * sleeping for hours). React to `OpenCodeGoUsageLimitError` by checking
 * `usage()` or switching billing, not by retrying.
 */
function isOpenCodeGoRetryable(error: Error): boolean {
  if (error instanceof OllamaRateLimitError) return false;
  return error instanceof OllamaClientError && error.retryable;
}

function resolveRetryConfig(retries: number | Partial<RetryConfig> | undefined): RetryConfig {
  const partial: Partial<RetryConfig> =
    typeof retries === 'number' ? { maxRetries: retries } : (retries ?? {});
  return {
    maxRetries: partial.maxRetries ?? 3,
    backoff: partial.backoff ?? DEFAULT_BACKOFF,
    shouldRetry: partial.shouldRetry ?? isOpenCodeGoRetryable,
    ...(partial.onRetry !== undefined ? { onRetry: partial.onRetry } : {}),
  };
}

/** @internal One transport-level request as the client issues it. */
export interface OpenCodeGoTransportRequest {
  readonly path: string;
  readonly method?: 'GET' | 'POST' | 'DELETE' | 'HEAD' | undefined;
  readonly body?: unknown;
  readonly headers?: Record<string, string> | undefined;
  readonly signal?: AbortSignal | undefined;
}

/**
 * @internal
 * Transport surface the client hands to `OpenCodeGoSession` instances — keeps
 * sessions from depending on the client class itself.
 */
export interface OpenCodeGoTransport {
  jsonRequest<T>(options: OpenCodeGoTransportRequest): Promise<T>;
  sseRequest(options: OpenCodeGoTransportRequest): Promise<AbortableAsyncIterable<SseEvent>>;
  assertAllowance(signal?: AbortSignal | undefined): Promise<void>;
}

/**
 * Decodes a Chat Completions response into the convenience result shape
 * returned by `OpenCodeGoSession.chat`. Content parts other than text are
 * dropped; `usage` is passed through untouched, so OpenCode billing metadata
 * (`usage.opencode`) survives.
 */
export function decodeOpenCodeGoChatResult(
  response: OpenAIChatCompletionResponse,
): OpenCodeGoChatResult {
  const choice = response.choices[0];
  const message = choice?.message;
  const content =
    typeof message?.content === 'string'
      ? message.content
      : (message?.content ?? [])
          .filter((part): part is OpenAITextContentPart => part.type === 'text')
          .map((part) => part.text)
          .join('');
  return {
    content,
    toolCalls: message?.tool_calls ?? [],
    finishReason: choice?.finish_reason,
    usage: response.usage,
    response,
  };
}

/**
 * One conversation-scoped view of the OpenCode Go service: every request this
 * session makes carries the same `x-opencode-session` header, as OpenCode's
 * service contract requires. Create via `OpenCodeGoClient.session()` — one
 * session per conversation; reuse it across turns of the same conversation and
 * create distinct sessions for distinct conversations.
 *
 * Chat and Responses requests go through the full client pipeline: pre-flight
 * allowance guard (when configured), timeout, bounded retry (never for 429),
 * and OpenCode-specific error mapping.
 */
export class OpenCodeGoSession {
  /** Stable conversation id sent as `x-opencode-session` on every request. */
  readonly sessionId: string;

  /** @internal Construct via `OpenCodeGoClient.session()`. */
  constructor(
    private readonly transport: OpenCodeGoTransport,
    sessionId: string,
  ) {
    if (sessionId === '') {
      throw new Error('OpenCode Go session id must be a non-empty string.');
    }
    this.sessionId = sessionId;
  }

  /** Headers every session-scoped request carries. */
  private get sessionHeaders(): Record<string, string> {
    return { [OPENCODE_SESSION_HEADER]: this.sessionId };
  }

  /**
   * Convenience chat call: one non-streaming Chat Completions request decoded
   * into content, tool calls, finish reason, and usage (including OpenCode
   * billing metadata when the service reports it).
   */
  async chat(request: OpenCodeGoChatRequest, signal?: AbortSignal): Promise<OpenCodeGoChatResult> {
    const response = await this.chatCompletions({ ...request, stream: false }, signal);
    return decodeOpenCodeGoChatResult(response);
  }

  /**
   * Streaming chat: opens an SSE Chat Completions stream and returns the
   * accumulated-event async iterable. `stream_options.include_usage` defaults
   * to `true` (unless the request overrides it) so the final usage chunk —
   * with OpenCode billing metadata — is always reported.
   */
  async chatStream(
    request: OpenCodeGoChatRequest,
    signal?: AbortSignal,
  ): Promise<OpenAIChatCompletionStream> {
    const stream = await this.chatCompletions(
      {
        ...request,
        stream: true,
        stream_options: request.stream_options ?? { include_usage: true },
      },
      signal,
    );
    return stream;
  }

  /**
   * OpenAI-shaped Chat Completions against the Go service
   * (`POST <go-root>/openai/v1/chat/completions`).
   */
  async chatCompletions(
    request: OpenAIChatCompletionRequest & { stream: true },
    signal?: AbortSignal,
  ): Promise<OpenAIChatCompletionStream>;
  async chatCompletions(
    request: OpenAIChatCompletionRequest & { stream?: false | undefined },
    signal?: AbortSignal,
  ): Promise<OpenAIChatCompletionResponse>;
  async chatCompletions(
    request: OpenAIChatCompletionRequest,
    signal?: AbortSignal,
  ): Promise<OpenAIChatCompletionResponse | OpenAIChatCompletionStream> {
    await this.transport.assertAllowance(signal);
    if (request.stream) {
      const source = await this.transport.sseRequest({
        path: OPENCODE_GO_CHAT_COMPLETIONS_PATH,
        body: request,
        headers: this.sessionHeaders,
        signal,
      });
      return new OpenAIChatCompletionStream(source, signal);
    }
    return this.transport.jsonRequest<OpenAIChatCompletionResponse>({
      path: OPENCODE_GO_CHAT_COMPLETIONS_PATH,
      body: request,
      headers: this.sessionHeaders,
      signal,
    });
  }

  /**
   * OpenAI Responses API against the Go service
   * (`POST <go-root>/openai/v1/responses`). Usage (with billing metadata) is
   * reported on the `response.completed` event — `OpenAIResponsesStream.finalResult`
   * carries it.
   */
  async responses(
    request: OpenAIResponsesRequest & { stream: true },
    signal?: AbortSignal,
  ): Promise<OpenAIResponsesStream>;
  async responses(
    request: OpenAIResponsesRequest & { stream?: false | undefined },
    signal?: AbortSignal,
  ): Promise<OpenAIResponsesResponse>;
  async responses(
    request: OpenAIResponsesRequest,
    signal?: AbortSignal,
  ): Promise<OpenAIResponsesResponse | OpenAIResponsesStream> {
    await this.transport.assertAllowance(signal);
    if (request.stream) {
      const source = await this.transport.sseRequest({
        path: OPENCODE_GO_RESPONSES_PATH,
        body: request,
        headers: this.sessionHeaders,
        signal,
      });
      return new OpenAIResponsesStream(source, signal);
    }
    return this.transport.jsonRequest<OpenAIResponsesResponse>({
      path: OPENCODE_GO_RESPONSES_PATH,
      body: request,
      headers: this.sessionHeaders,
      signal,
    });
  }
}

/**
 * First-class client for OpenCode's Go coding-model service.
 *
 * Use {@link OpenCodeGoClient.session} for chat (the service contract requires
 * a stable `x-opencode-session` per conversation) and the root methods —
 * {@link OpenCodeGoClient.listModels}, {@link OpenCodeGoClient.usage} — for
 * catalog discovery and allowance accounting.
 */
export class OpenCodeGoClient implements OpenCodeGoTransport {
  /** Resolved Go service root every request path is joined against. */
  readonly baseUrl: string;
  private readonly http: HttpClient;
  private readonly timeoutMs: number | undefined;
  private readonly retryConfig: RetryConfig;
  private readonly logger: Logger;
  private readonly sessions = new Map<string, OpenCodeGoSession>();
  private readonly guard: OpenCodeGoAllowanceGuard | undefined;

  constructor(config: OpenCodeGoClientConfig = {}) {
    this.baseUrl = normalizeOpenCodeGoBaseUrl(config.baseUrl ?? DEFAULT_OPENCODE_GO_BASE_URL);
    this.timeoutMs = config.timeoutMs === undefined ? 30_000 : config.timeoutMs;
    this.retryConfig = resolveRetryConfig(config.retries);
    this.logger = config.logger ?? NOOP_LOGGER;

    const apiKey = resolveOpenCodeApiKey(config.apiKey, this.baseUrl);
    this.http = new HttpClient({
      baseUrl: this.baseUrl,
      ...(apiKey !== undefined ? { apiKey } : {}),
      headers: {
        'User-Agent': config.userAgent ?? DEFAULT_OPENCODE_USER_AGENT,
        ...(config.headers ?? {}),
      },
      ...(config.fetch !== undefined ? { fetch: config.fetch } : {}),
      ...(config.middleware !== undefined ? { middleware: config.middleware } : {}),
      ...(config.onLifecycleEvent !== undefined
        ? { onLifecycleEvent: config.onLifecycleEvent }
        : {}),
    });

    if (config.allowanceGuard !== undefined && config.allowanceGuard !== false) {
      this.guard = new OpenCodeGoAllowanceGuard(
        {
          fetchUsage: (signal?: AbortSignal | undefined) => this.fetchUsageOnce(signal),
          logger: this.logger,
        },
        config.allowanceGuard === true ? {} : config.allowanceGuard,
      );
    }
  }

  /**
   * Returns the conversation session for `options.id` — the same instance for
   * the same id, so all requests of one conversation reuse it (the invariant
   * OpenCode's `x-opencode-session` routing depends on). Different ids yield
   * distinct sessions. When no id is given, a fresh `ses_<random>` id is
   * generated for the new session instance.
   */
  session(options: OpenCodeGoSessionOptions = {}): OpenCodeGoSession {
    const id = options.id ?? generateSessionId();
    if (id === '') {
      throw new Error('OpenCode Go session id must be a non-empty string.');
    }
    const existing = this.sessions.get(id);
    if (existing !== undefined) return existing;
    const session = new OpenCodeGoSession(this, id);
    this.sessions.set(id, session);
    return session;
  }

  /**
   * The Go model catalog (`GET <go-root>/v1/models`): OpenAI list shape plus
   * Go metadata — `go.monthly_usage` (plan usage share), `go.training`,
   * `go.zdr` (zero data retention), `go.limited_regions`, context/output
   * limits, pricing, capabilities, and per-protocol API entry points.
   *
   * Distinct from `OllamaClient.openai.listModels()`: that hits `/v1/models`
   * relative to an Ollama (or compat) endpoint, this hits OpenCode's
   * Go-specific catalog.
   */
  async listModels(signal?: AbortSignal): Promise<OpenCodeGoModelListResponse> {
    return this.jsonRequest<OpenCodeGoModelListResponse>({
      path: OPENCODE_GO_MODELS_PATH,
      method: 'GET',
      signal,
    });
  }

  /**
   * Live Go usage windows (`GET <go-root>/v1/usage`): `rolling` (5-hour),
   * `weekly`, and `monthly`, each with `status`, `percent`, and `resetsAt`.
   * After any window turns `rate-limited`, inference requests fail with
   * `OpenCodeGoUsageLimitError` until the window resets.
   */
  async usage(signal?: AbortSignal): Promise<OpenCodeGoUsageResponse> {
    return this.jsonRequest<OpenCodeGoUsageResponse>({
      path: OPENCODE_GO_USAGE_PATH,
      method: 'GET',
      signal,
    });
  }

  /**
   * Standalone allowance guard bound to this client's `usage()` — for
   * orchestrators that gate work explicitly rather than configuring
   * `allowanceGuard` on the client. Not the auto-configured guard; that one
   * is applied automatically before every session request.
   */
  createAllowanceGuard(options?: OpenCodeGoAllowanceGuardOptions): OpenCodeGoAllowanceGuard {
    return new OpenCodeGoAllowanceGuard(
      {
        fetchUsage: (signal?: AbortSignal | undefined) => this.fetchUsageOnce(signal),
        logger: this.logger,
      },
      options,
    );
  }

  // --- Transport surface (internal; used by OpenCodeGoSession) ---

  /** @internal JSON request with timeout, bounded retry, and Go error mapping. */
  async jsonRequest<T>(options: OpenCodeGoTransportRequest): Promise<T> {
    const timeout = createTimeoutSignal(this.timeoutMs, options.signal);
    try {
      return await withRetry(
        () =>
          this.http.request<T>({
            path: options.path,
            method: options.method,
            ...(options.body !== undefined ? { body: options.body } : {}),
            ...(options.headers !== undefined ? { headers: options.headers } : {}),
            signal: timeout.signal,
          }),
        this.retryConfig,
        options.signal,
      );
    } catch (error) {
      throw mapOpenCodeGoError(error);
    } finally {
      timeout.cancel();
    }
  }

  /**
   * @internal SSE establishment with timeout + bounded retry. The timeout
   * covers connection and response headers only — stream consumption is
   * governed by the caller's own `AbortSignal` (wired into the stream
   * wrappers), since a streaming completion can legitimately run for minutes.
   */
  async sseRequest(options: OpenCodeGoTransportRequest): Promise<AbortableAsyncIterable<SseEvent>> {
    const timeout = createTimeoutSignal(this.timeoutMs, options.signal);
    try {
      return await withRetry(
        () =>
          this.http.requestSseStream({
            path: options.path,
            ...(options.body !== undefined ? { body: options.body } : {}),
            ...(options.headers !== undefined ? { headers: options.headers } : {}),
            signal: timeout.signal,
          }),
        this.retryConfig,
        options.signal,
      );
    } catch (error) {
      throw mapOpenCodeGoError(error);
    } finally {
      timeout.cancel();
    }
  }

  /** @internal Pre-flight allowance check; no-op unless `allowanceGuard` is configured. */
  async assertAllowance(signal?: AbortSignal | undefined): Promise<void> {
    if (this.guard !== undefined) {
      await this.guard.assert(signal);
    }
  }

  /**
   * @internal Single-attempt usage fetch for the pre-flight allowance guard.
   *
   * The guard fails open, so burning the retry budget (potentially seconds of
   * backoff) before a fail-open decision would be pure latency added to every
   * guarded request. One attempt, the caller's timeout, Go error mapping —
   * the guard's catch turns anything else into a warning.
   */
  private async fetchUsageOnce(signal?: AbortSignal | undefined): Promise<OpenCodeGoUsageResponse> {
    const timeout = createTimeoutSignal(this.timeoutMs, signal);
    try {
      return await this.http.request<OpenCodeGoUsageResponse>({
        path: OPENCODE_GO_USAGE_PATH,
        method: 'GET',
        signal: timeout.signal,
      });
    } catch (error) {
      throw mapOpenCodeGoError(error);
    } finally {
      timeout.cancel();
    }
  }
}
