/**
 * Public surface of the OpenCode Go integration.
 *
 * `OpenCodeGoClient` is a first-class provider client for OpenCode's Go
 * coding-model service — separate from `OllamaClient` and from the canonical
 * Ollama IR, but built on the same transport primitives (HTTP, timeout,
 * bounded retry, SSE, error hierarchy). See `./client.ts` for the full
 * architecture notes and https://opencode.ai/docs/console/go for the service
 * contract.
 */

export {
  OpenCodeGoClient,
  OpenCodeGoSession,
  decodeOpenCodeGoChatResult,
  normalizeOpenCodeGoBaseUrl,
  OPENCODE_SESSION_HEADER,
  OPENCODE_GO_CHAT_COMPLETIONS_PATH,
  OPENCODE_GO_RESPONSES_PATH,
  OPENCODE_GO_MODELS_PATH,
  OPENCODE_GO_USAGE_PATH,
  type OpenCodeGoTransport,
  type OpenCodeGoTransportRequest,
} from './client.js';

export {
  OpenCodeGoAccessError,
  OpenCodeGoUsageLimitError,
  OpenCodeGoAllowanceExceededError,
  mapOpenCodeGoError,
} from './errors.js';

export {
  OpenCodeGoAllowanceGuard,
  DEFAULT_ALLOWANCE_GUARD_CACHE_MS,
  type OpenCodeGoAllowanceGuardDeps,
} from './allowance.js';

export {
  parseOpenCodeUsageMetadata,
  extractOpenCodeAllowanceUsd,
  type OpenCodeBillingSource,
  type OpenCodeUsageTokens,
  type OpenCodeUsageMetadata,
} from './usage.js';

export {
  DEFAULT_OPENCODE_GO_BASE_URL,
  DEFAULT_OPENCODE_USER_AGENT,
  OPENCODE_API_KEY_ENV_VAR,
  type OpenCodeGoClientConfig,
  type OpenCodeGoSessionOptions,
  type OpenCodeGoChatRequest,
  type OpenCodeGoResponsesRequest,
  type OpenCodeGoChatResult,
  type OpenCodeGoUsageWindow,
  type OpenCodeGoUsageResponse,
  type OpenCodeGoModelGoInfo,
  type OpenCodeGoModelLimit,
  type OpenCodeGoModelModalities,
  type OpenCodeGoModelItem,
  type OpenCodeGoModelListResponse,
  type OpenCodeGoAllowanceGuardOptions,
  type OpenCodeGoAllowanceStatus,
} from './types.js';
