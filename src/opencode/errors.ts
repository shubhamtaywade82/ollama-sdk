/**
 * OpenCode Go error semantics — thin, provider-specific specializations of the
 * SDK's existing error hierarchy.
 *
 * The transport (`HttpClient` + `mapError`) already maps HTTP statuses to the
 * SDK's typed errors. What OpenCode adds is *meaning*: a 403 from Go is a
 * subscription-entitlement problem, and a 429 means a usage window (5-hour /
 * weekly / monthly) is exhausted — not a transient rate spike. Both change
 * what a caller (e.g. Nexum) should do next, so this module specializes those
 * two statuses into dedicated classes — extending the base classes, so
 * existing `instanceof OllamaAuthError` / `OllamaRateLimitError` handling and
 * failover policies keep working unchanged.
 *
 * Documented OpenCode Go status semantics (https://opencode.ai/docs/console/go):
 *
 * | Status | Meaning                                                     |
 * | ------ | ----------------------------------------------------------- |
 * | 401    | Missing or invalid API key.                                 |
 * | 403    | Key not covered by the Go subscription, or model access.    |
 * | 429    | Usage window exhausted — check `usage()` for reset times.   |
 * | 5xx    | Server-side failure — retried per the bounded retry policy. |
 */

import {
  OllamaAuthError,
  OllamaClientError,
  OllamaClientErrorOptions,
  OllamaQuotaExceededError,
  OllamaRateLimitError,
} from '../errors.js';
import type { OpenCodeGoUsageWindow } from './types.js';

/**
 * Thrown for HTTP 403 from the OpenCode Go service: the key is valid but its
 * workspace is not entitled — typically "no Go subscription" / "Go doesn't
 * cover this key" / "model not available on Go". Extends
 * {@link OllamaAuthError} (code `auth_error`) so existing auth-failure
 * handling still matches; the message carries the server's explanation.
 */
export class OpenCodeGoAccessError extends OllamaAuthError {
  constructor(
    message: string,
    options?: Omit<OllamaClientErrorOptions, 'code' | 'retryable'> | undefined,
  ) {
    super(
      `OpenCode Go access denied: ${message} (the key is valid but its workspace lacks ` +
        `access — check the Go subscription or the model's Go availability)`,
      options,
    );
  }
}

/**
 * Thrown for HTTP 429 from the OpenCode Go service: one of the Go usage
 * windows (rolling/weekly/monthly) is exhausted. Extends
 * {@link OllamaRateLimitError} (code `rate_limited`), preserving the parsed
 * `retryAfterMs` when OpenCode sent a `Retry-After` header.
 *
 * The client deliberately does NOT retry these: a Go window resets in hours,
 * so callers should query `OpenCodeGoClient.usage()`, surface the reset time,
 * or fall back to a free model / workspace balance.
 */
export class OpenCodeGoUsageLimitError extends OllamaRateLimitError {
  constructor(
    message: string,
    options?:
      | (Omit<OllamaClientErrorOptions, 'code' | 'retryable'> & {
          retryAfterMs?: number | undefined;
        })
      | undefined,
  ) {
    super(`OpenCode Go usage limit reached: ${message}`, options);
  }
}

/**
 * Thrown client-side — before a request is sent — by the OpenCode Go allowance
 * guard when a usage window is already `rate-limited` (or past the configured
 * threshold). Extends {@link OllamaQuotaExceededError}, carrying the window id
 * and reset time; additionally exposes the raw window so callers can display
 * percent and the exact reset instant.
 */
export class OpenCodeGoAllowanceExceededError extends OllamaQuotaExceededError {
  readonly window: OpenCodeGoUsageWindow;
  constructor(
    message: string,
    options: Omit<OllamaClientErrorOptions, 'code' | 'retryable'> & {
      windowId: string;
      resetAt: number;
      window: OpenCodeGoUsageWindow;
    },
  ) {
    super(message, options);
    this.window = options.window;
  }
}

/**
 * Specializes transport-mapped errors for the OpenCode Go service: 403 →
 * {@link OpenCodeGoAccessError}, 429 → {@link OpenCodeGoUsageLimitError}.
 * Everything else — including 401 auth failures and 5xx server errors — is
 * returned untouched, since the base hierarchy already describes them.
 *
 * Applied by the OpenCode client to every request it issues (including SSE
 * establishment), so callers only ever see the specialized classes where
 * OpenCode's semantics differ from the generic ones.
 */
export function mapOpenCodeGoError(error: unknown): OllamaClientError {
  if (error instanceof OllamaRateLimitError) {
    return new OpenCodeGoUsageLimitError(error.message, {
      cause: error,
      status: error.status,
      request: error.request,
      response: error.response,
      retryAfterMs: error.retryAfterMs,
    });
  }
  if (error instanceof OllamaAuthError && error.status === 403) {
    return new OpenCodeGoAccessError(error.message, {
      cause: error,
      status: 403,
      request: error.request,
      response: error.response,
    });
  }
  if (error instanceof OllamaClientError) {
    return error;
  }
  return new OllamaClientError(
    error instanceof Error ? error.message : String(error),
    error instanceof Error
      ? { code: 'opencode_go_error', cause: error }
      : { code: 'opencode_go_error' },
  );
}
