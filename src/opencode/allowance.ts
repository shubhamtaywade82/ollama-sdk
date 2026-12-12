/**
 * OpenCode Go allowance guard — client-side pre-flight gating on the Go
 * subscription's usage windows.
 *
 * Unlike Ollama Cloud, OpenCode's Go service *does* expose live quota state:
 * `GET /inference/go/v1/usage` reports the rolling (5-hour), weekly, and
 * monthly windows with a percent-used figure and a reset instant. The guard
 * turns that into a fail-fast check callers can run before starting new work
 * — the mirror image of `QuotaManager` (which tracks locally-configured
 * budgets for a service that exposes none): here the server is the source of
 * truth, so the guard *reads* it instead of *counting* against it.
 *
 * Failure policy: fail OPEN. If the usage endpoint cannot be reached (network
 * error, 5xx), the guarded request proceeds anyway — the inference request
 * itself remains the authority and will surface a 429 if a window really is
 * exhausted. Only caller cancellation propagates.
 */

import { OllamaAbortError } from '../errors.js';
import { NOOP_LOGGER, type Logger } from '../logger.js';
import { OpenCodeGoAllowanceExceededError } from './errors.js';
import type {
  OpenCodeGoAllowanceGuardOptions,
  OpenCodeGoAllowanceStatus,
  OpenCodeGoUsageResponse,
  OpenCodeGoUsageWindow,
} from './types.js';

/** Dependencies injected by the client (keeps this module free of import cycles). */
export interface OpenCodeGoAllowanceGuardDeps {
  /** Fetches the live usage windows — `OpenCodeGoClient.usage` by default. */
  readonly fetchUsage: (signal?: AbortSignal) => Promise<OpenCodeGoUsageResponse>;
  /** Warnings on fail-open fetch failures go here. */
  readonly logger?: Logger | undefined;
  /** Clock override for tests. Defaults to `Date.now`. */
  readonly now?: (() => number) | undefined;
}

/** The three Go windows, in the order the guard evaluates them. */
const WINDOW_IDS: readonly ('rolling' | 'weekly' | 'monthly')[] = ['rolling', 'weekly', 'monthly'];

/** Default freshness window for cached usage snapshots (ms). */
export const DEFAULT_ALLOWANCE_GUARD_CACHE_MS = 15_000;

function windowResetAtMs(window: OpenCodeGoUsageWindow): number {
  const parsed = Date.parse(window.resetsAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Gates new work on the Go subscription's live usage windows.
 *
 * Constructed via `OpenCodeGoClient.createAllowanceGuard()` (or implicitly by
 * `OpenCodeGoClientConfig.allowanceGuard`); can also be used standalone
 * against any usage-fetching function.
 */
export class OpenCodeGoAllowanceGuard {
  private readonly fetchUsage: (signal?: AbortSignal) => Promise<OpenCodeGoUsageResponse>;
  private readonly logger: Logger;
  private readonly thresholdPercent: number;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private cached:
    | {
        readonly fetchedAt: number;
        readonly windows: OpenCodeGoAllowanceStatus['windows'];
      }
    | undefined;

  constructor(deps: OpenCodeGoAllowanceGuardDeps, options: OpenCodeGoAllowanceGuardOptions = {}) {
    this.fetchUsage = deps.fetchUsage;
    this.logger = deps.logger ?? NOOP_LOGGER;
    this.thresholdPercent = options.thresholdPercent ?? 100;
    this.cacheMs = options.cacheMs ?? DEFAULT_ALLOWANCE_GUARD_CACHE_MS;
    this.now = deps.now ?? Date.now;
  }

  private isFresh(fetchedAt: number): boolean {
    return this.cacheMs > 0 && this.now() - fetchedAt < this.cacheMs;
  }

  /**
   * Fetches (or reuses a cached) usage snapshot and reports whether new work
   * may start under the current windows. Never throws for fetch failures —
   * degrades to `allowed: true` and a warning (fail-open); caller aborts
   * propagate as `OllamaAbortError`.
   */
  async status(signal?: AbortSignal): Promise<OpenCodeGoAllowanceStatus> {
    if (this.cached && this.isFresh(this.cached.fetchedAt)) {
      const windows = this.cached.windows;
      return { ...this.evaluate(windows), windows };
    }
    try {
      const response = await this.fetchUsage(signal);
      const windows = {
        rolling: response.usage.rolling,
        weekly: response.usage.weekly,
        monthly: response.usage.monthly,
      };
      this.cached = { fetchedAt: this.now(), windows };
      return { ...this.evaluate(windows), windows };
    } catch (error) {
      if (signal?.aborted || error instanceof OllamaAbortError) throw error;
      this.logger.warn('OpenCode Go allowance check failed open', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { allowed: true, windows: this.fallbackWindows() };
    }
  }

  private fallbackWindows(): OpenCodeGoAllowanceStatus['windows'] {
    const unknown: OpenCodeGoUsageWindow = {
      status: 'ok',
      percent: 0,
      resetsAt: '',
    };
    return { rolling: unknown, weekly: unknown, monthly: unknown };
  }

  private evaluate(windows: OpenCodeGoAllowanceStatus['windows']): {
    allowed: boolean;
    blocked?: OpenCodeGoAllowanceStatus['blocked'];
  } {
    for (const windowId of WINDOW_IDS) {
      const window = windows[windowId];
      if (window === undefined) continue;
      if (window.status === 'rate-limited' || window.percent >= this.thresholdPercent) {
        return {
          allowed: false,
          blocked: { windowId, window },
        };
      }
    }
    return { allowed: true };
  }

  /**
   * Like {@link status}, but throws {@link OpenCodeGoAllowanceExceededError}
   * naming the blocking window when new work should not start. A no-op when
   * the windows allow work. Called automatically before every chat/responses
   * request when the client is configured with `allowanceGuard`.
   */
  async assert(signal?: AbortSignal): Promise<void> {
    const { allowed, blocked } = await this.status(signal);
    if (!allowed && blocked !== undefined) {
      const resetAt = windowResetAtMs(blocked.window);
      throw new OpenCodeGoAllowanceExceededError(
        `OpenCode Go "${blocked.windowId}" window is exhausted ` +
          `(${blocked.window.percent}% used, status: ${blocked.window.status}) — ` +
          `new work is blocked until ${blocked.window.resetsAt || 'the window resets'}.`,
        { windowId: blocked.windowId, resetAt, window: blocked.window },
      );
    }
  }

  /** Drops the cached usage snapshot — the next check refetches. */
  reset(): void {
    this.cached = undefined;
  }
}
