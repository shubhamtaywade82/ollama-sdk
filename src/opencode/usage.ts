/**
 * OpenCode billing metadata — the `usage.opencode` object OpenCode attaches to
 * inference responses.
 *
 * OpenCode (https://opencode.ai) reports billing details beyond plain token
 * counts inside the OpenAI-compatible `usage` object of every response — the
 * same final-usage event on streams. The fields distinguish what was actually
 * charged from what the model's list price would have cost, and how much of a
 * Go subscription's allowance a request consumed:
 *
 * ```json
 * "usage": {
 *   "prompt_tokens": 1200,
 *   "completion_tokens": 300,
 *   "total_tokens": 1500,
 *   "cost": 0,
 *   "opencode": {
 *     "billing_source": "go",
 *     "list_cost": 0.00412,
 *     "allowance": 0.00082,
 *     "tokens": {
 *       "input": 1200,
 *       "output": 300,
 *       "reasoning": 120,
 *       "cache_read": 8000
 *     }
 *   }
 * }
 * ```
 *
 * This module is deliberately dependency-free (no imports from elsewhere in
 * the SDK) so `src/integrations/openai.ts` can reference
 * {@link OpenCodeUsageMetadata} on `OpenAIUsage` without creating an import
 * cycle with the OpenCode client module — the metadata is part of the wire
 * shape OpenCode returns inside OpenAI-compatible responses, so it belongs on
 * the shared compat type rather than only on OpenCode-specific ones.
 */

/**
 * Where OpenCode billed a request:
 *
 * - `free` — free-tier usage (no charge, no allowance).
 * - `balance` — workspace prepaid credits.
 * - `go` — the Go subscription's included allowance.
 * - `go-plus` — the Go Plus subscription's included allowance.
 * - `byok` — a workspace-connected provider key ("bring your own key");
 *   `usage.cost` is then typically an
 *   {@link OpenCodeUsageMetadata.estimated estimate}.
 */
export type OpenCodeBillingSource = 'free' | 'balance' | 'go' | 'go-plus' | 'byok';

/**
 * Token counts as billed by OpenCode. `input` EXCLUDES cache reads/writes and
 * `output` INCLUDES `reasoning` — these are the numbers OpenCode charges on,
 * which can differ from the raw `prompt_tokens`/`completion_tokens` totals in
 * the surrounding usage object.
 */
export interface OpenCodeUsageTokens {
  readonly input?: number | undefined;
  readonly output?: number | undefined;
  readonly reasoning?: number | undefined;
  readonly cache_read?: number | undefined;
  readonly cache_write_5m?: number | undefined;
  readonly cache_write_1h?: number | undefined;
}

/**
 * The `usage.opencode` billing object OpenCode attaches to inference responses
 * and final stream usage events.
 */
export interface OpenCodeUsageMetadata {
  /**
   * Which pot paid for the request — see {@link OpenCodeBillingSource}.
   */
  readonly billing_source: OpenCodeBillingSource;
  /**
   * US dollars at the model's list price (including peak-hour and long-context
   * pricing). Compare against `usage.cost` to see how much cheaper the
   * subscription route was.
   */
  readonly list_cost?: number | undefined;
  /**
   * `true` when `cost` is an estimate rather than an actual charge — only set
   * when billing ran against a workspace's own provider key (BYOK).
   */
  readonly estimated?: boolean | undefined;
  /**
   * Go subscriptions only: US dollars of the plan's monthly allowance this
   * request consumed. Absent for `balance`/`free`/`byok` billing.
   */
  readonly allowance?: number | undefined;
  /**
   * Token counts as OpenCode bills them — see {@link OpenCodeUsageTokens}.
   */
  readonly tokens?: OpenCodeUsageTokens | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Defensively parses the `opencode` billing object out of a raw usage value.
 *
 * OpenCode is an external service, so its payloads are treated as untrusted
 * data at the TypeScript boundary: anything missing or malformed degrades to
 * `undefined` fields rather than throwing, and a payload without the documented
 * `billing_source` field yields `undefined` entirely. Never use this to
 * validate — use it to surface what the server actually sent.
 */
export function parseOpenCodeUsageMetadata(raw: unknown): OpenCodeUsageMetadata | undefined {
  if (!isRecord(raw)) return undefined;
  const source = raw['opencode'];
  if (!isRecord(source)) return undefined;
  const billingSource = source['billing_source'];
  if (
    billingSource !== 'free' &&
    billingSource !== 'balance' &&
    billingSource !== 'go' &&
    billingSource !== 'go-plus' &&
    billingSource !== 'byok'
  ) {
    return undefined;
  }

  const tokensRaw = isRecord(source['tokens']) ? source['tokens'] : undefined;
  const input = readNumber(tokensRaw?.['input']);
  const output = readNumber(tokensRaw?.['output']);
  const reasoning = readNumber(tokensRaw?.['reasoning']);
  const cacheRead = readNumber(tokensRaw?.['cache_read']);
  const cacheWrite5m = readNumber(tokensRaw?.['cache_write_5m']);
  const cacheWrite1h = readNumber(tokensRaw?.['cache_write_1h']);
  const tokens: OpenCodeUsageTokens | undefined =
    tokensRaw !== undefined
      ? {
          ...(input !== undefined ? { input } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(reasoning !== undefined ? { reasoning } : {}),
          ...(cacheRead !== undefined ? { cache_read: cacheRead } : {}),
          ...(cacheWrite5m !== undefined ? { cache_write_5m: cacheWrite5m } : {}),
          ...(cacheWrite1h !== undefined ? { cache_write_1h: cacheWrite1h } : {}),
        }
      : undefined;

  const listCost = readNumber(source['list_cost']);
  const estimated = readBoolean(source['estimated']);
  const allowance = readNumber(source['allowance']);

  return {
    billing_source: billingSource,
    ...(listCost !== undefined ? { list_cost: listCost } : {}),
    ...(estimated !== undefined ? { estimated } : {}),
    ...(allowance !== undefined ? { allowance } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
  };
}

/**
 * Extracts the `usage.opencode.allowance` figure — US dollars consumed from a
 * Go plan's monthly allowance — from a raw response usage object. Returns
 * `undefined` when the response carries no OpenCode billing metadata or no
 * allowance (e.g. requests billed to workspace balance instead of the Go
 * subscription).
 */
export function extractOpenCodeAllowanceUsd(usage: unknown): number | undefined {
  return parseOpenCodeUsageMetadata(usage)?.allowance;
}
