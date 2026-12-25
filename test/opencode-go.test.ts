/**
 * OpenCode Go integration tests — milestones OC-001 through OC-004:
 *
 * - OC-001 client construction, session-scoped headers, chat + SSE
 * - OC-002 Go model catalog discovery
 * - OC-003 usage windows + billing metadata parsing
 * - OC-004 error mapping, retry policy, allowance guard
 *
 * All network traffic is mocked at the `fetch` boundary (same pattern as
 * test/integration-bridges.test.ts). No test talks to opencode.ai.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OpenCodeGoClient,
  OpenCodeGoSession,
  decodeOpenCodeGoChatResult,
  normalizeOpenCodeGoBaseUrl,
  parseOpenCodeUsageMetadata,
  extractOpenCodeAllowanceUsd,
  OPENCODE_API_KEY_ENV_VAR,
} from '../src/opencode/index.js';
import {
  OpenCodeGoAccessError,
  OpenCodeGoAllowanceExceededError,
  OpenCodeGoUsageLimitError,
} from '../src/opencode/index.js';
import {
  OllamaAbortError,
  OllamaAuthError,
  OllamaOverloadedError,
  OllamaRateLimitError,
  OllamaTimeoutError,
} from '../src/errors.js';
import type { OpenAIChatCompletionResponse } from '../src/integrations/openai.js';

// ---------------------------------------------------------------------------
// Fixtures — shapes documented at https://opencode.ai/docs/console/{go,api/*}.
// ---------------------------------------------------------------------------

const GO_ROOT = 'https://opencode.ai/inference/go';
const CHAT_URL = `${GO_ROOT}/openai/v1/chat/completions`;
const MODELS_URL = `${GO_ROOT}/v1/models`;
const USAGE_URL = `${GO_ROOT}/v1/usage`;

const OPENCODE_USAGE_BLOCK = {
  prompt_tokens: 1200,
  completion_tokens: 300,
  total_tokens: 1500,
  cost: 0,
  opencode: {
    billing_source: 'go',
    list_cost: 0.00412,
    allowance: 0.00082,
    tokens: { input: 1200, output: 300, reasoning: 120, cache_read: 8000 },
  },
};

const CHAT_RESPONSE = {
  id: 'chatcmpl-go-test',
  object: 'chat.completion',
  created: 1760000000,
  model: 'glm-5.3',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'Hello from Go!' },
      finish_reason: 'stop',
    },
  ],
  usage: OPENCODE_USAGE_BLOCK,
};

const TOOL_CALL_RESPONSE = {
  ...CHAT_RESPONSE,
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' },
          },
        ],
      },
      finish_reason: 'tool_calls',
    },
  ],
};

const USAGE_RESPONSE = {
  usage: {
    rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
    weekly: { status: 'ok', percent: 45, resetsAt: '2026-11-23T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 50, resetsAt: '2026-12-01T00:00:00.000Z' },
  },
};

const MODELS_RESPONSE = {
  object: 'list',
  data: [
    {
      id: 'glm-5.3',
      object: 'model',
      created: 1760000000,
      owned_by: 'opencode-go',
      name: 'GLM 5.3',
      type: 'chat',
      family: 'glm',
      limit: { context: 200000, output: 128000 },
      modalities: { input: ['text', 'image/png'], output: ['text'] },
      go: { monthly_usage: 12, training: false, zdr: true, limited_regions: false },
    },
    {
      id: 'qwen3-embedding-8b',
      object: 'model',
      created: 1760000000,
      owned_by: 'opencode-go',
      type: 'embedding',
    },
  ],
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function jsonResponse(
  body: unknown,
  init?: { status?: number; headers?: Record<string, string> },
): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
}

function sseResponse(events: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${event}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/** A fetch that never settles until aborted — for timeout/abort-path tests. */
function hangingFetch(): ReturnType<typeof vi.fn> {
  return vi.fn(
    (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        const abortReason = (): unknown =>
          signal?.reason instanceof Error
            ? signal.reason
            : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
        if (signal?.aborted) {
          reject(abortReason());
          return;
        }
        signal?.addEventListener('abort', () => reject(abortReason()), { once: true });
      }),
  );
}

function lastCall(mock: ReturnType<typeof vi.fn>): [string | URL | Request, RequestInit] {
  return mock.mock.calls[0] as [string | URL | Request, RequestInit];
}

function headersOf(init: RequestInit): Headers {
  return new Headers(init.headers as HeadersInit);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// OC-001 — client construction, configuration, sessions, chat, SSE
// ---------------------------------------------------------------------------

describe('OpenCode Go: construction and configuration', () => {
  it('targets the documented Go service root by default', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(CHAT_RESPONSE));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });

    const session = client.session({ id: 'ses_construct' });
    await session.chat({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] });

    const [url] = lastCall(fetchMock);
    expect(String(url)).toBe(CHAT_URL);
  });

  it('sends Bearer auth, the agent User-Agent, and the session header together', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(CHAT_RESPONSE));
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_test',
      userAgent: 'nexum/1.0.0',
      fetch: fetchMock as never,
    });

    const session = client.session({ id: 'ses_headers' });
    await session.chat({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] });

    const [, init] = lastCall(fetchMock);
    const headers = headersOf(init);
    expect(headers.get('authorization')).toBe('Bearer oc_sk_test');
    expect(headers.get('user-agent')).toBe('nexum/1.0.0');
    expect(headers.get('x-opencode-session')).toBe('ses_headers');
  });

  it('falls back to the OPENCODE_API_KEY env var for OpenCode hosts only', async () => {
    vi.stubEnv(OPENCODE_API_KEY_ENV_VAR, 'oc_sk_env');

    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(CHAT_RESPONSE));
    const client = new OpenCodeGoClient({ fetch: fetchMock as never });
    const session = client.session({ id: 'ses_env' });
    await session.chat({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] });
    expect(headersOf(lastCall(fetchMock)[1]).get('authorization')).toBe('Bearer oc_sk_env');

    // An ambient env var must NOT follow a custom baseUrl to an arbitrary host.
    const otherHostFetch = vi.fn().mockResolvedValue(jsonResponse(CHAT_RESPONSE));
    const otherHost = new OpenCodeGoClient({
      baseUrl: 'https://proxy.example.com/opencode/go',
      fetch: otherHostFetch as never,
    });
    await otherHost
      .session({ id: 'ses_env2' })
      .chat({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] });
    expect(headersOf(lastCall(otherHostFetch)[1]).get('authorization')).toBeNull();

    // ...unless the key is passed explicitly.
    const explicitFetch = vi.fn().mockResolvedValue(jsonResponse(CHAT_RESPONSE));
    const explicit = new OpenCodeGoClient({
      baseUrl: 'https://proxy.example.com/opencode/go',
      apiKey: 'oc_sk_explicit',
      fetch: explicitFetch as never,
    });
    await explicit
      .session({ id: 'ses_env3' })
      .chat({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] });
    expect(headersOf(lastCall(explicitFetch)[1]).get('authorization')).toBe(
      'Bearer oc_sk_explicit',
    );
  });

  it('treats a scheme-less baseUrl as https (never an Ollama port)', () => {
    expect(normalizeOpenCodeGoBaseUrl('opencode.ai/inference/go')).toBe(
      'https://opencode.ai/inference/go',
    );
    expect(normalizeOpenCodeGoBaseUrl('https://opencode.ai/inference/go/')).toBe(GO_ROOT);
    expect(normalizeOpenCodeGoBaseUrl('https://proxy.example.com/ai/go')).toBe(
      'https://proxy.example.com/ai/go',
    );
  });

  it('memoizes sessions by id and generates ses_<uuid> ids when omitted', () => {
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test' });
    const a = client.session({ id: 'ses_shared' });
    const b = client.session({ id: 'ses_shared' });
    const other = client.session({ id: 'ses_other' });
    expect(a).toBe(b);
    expect(a).not.toBe(other);

    const generated = client.session();
    expect(generated.sessionId).toMatch(/^ses_/);
    expect(client.session()).not.toBe(generated);

    expect(() => client.session({ id: '' })).toThrow(/non-empty/);
  });
});

describe('OpenCode Go: session chat (OC-001)', () => {
  it('forwards the OpenAI-shaped request body (model, messages, tools)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(CHAT_RESPONSE));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });
    const session = client.session({ id: 'ses_body' });

    await session.chat({
      model: 'glm-5.3',
      messages: [{ role: 'user', content: 'Explain the architecture of this repository.' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'read_file',
            description: 'Read a file from the workspace',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        },
      ],
    });

    const body = JSON.parse(String(lastCall(fetchMock)[1].body));
    expect(body.model).toBe('glm-5.3');
    expect(body.messages[0].content).toContain('architecture');
    expect(body.tools[0].function.name).toBe('read_file');
    expect(body.stream).toBe(false);
  });

  it('decodes content, tool calls, finish reason, and billing metadata', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(TOOL_CALL_RESPONSE));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });
    const session = client.session({ id: 'ses_decode' });

    const result = await session.chat({
      model: 'glm-5.3',
      messages: [{ role: 'user', content: 'weather?' }],
    });

    expect(result.content).toBe('');
    expect(result.toolCalls).toEqual([
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' },
      },
    ]);
    expect(result.finishReason).toBe('tool_calls');
    expect(result.usage?.cost).toBe(0);
    expect(result.usage?.opencode?.billing_source).toBe('go');
    expect(result.usage?.opencode?.allowance).toBe(0.00082);
    expect(result.usage?.opencode?.tokens?.cache_read).toBe(8000);
  });

  it('rejects when the session id is an empty string', () => {
    expect(() => new OpenCodeGoSession({} as never, '')).toThrow(/non-empty/);
  });

  it('exposes the raw response on the decoded result', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(CHAT_RESPONSE));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });
    const session = client.session({ id: 'ses_raw' });
    const result = await session.chat({ model: 'glm-5.3', messages: [] });
    expect(result.response.object).toBe('chat.completion');
    expect(result.response.id).toBe('chatcmpl-go-test');
  });
});

describe('OpenCode Go: chat streaming (OC-001)', () => {
  const SSE_EVENTS = [
    '{"id":"c1","object":"chat.completion.chunk","created":0,"model":"glm-5.3","choices":[{"index":0,"delta":{"role":"assistant","content":"Hel"}}]}',
    '{"id":"c1","object":"chat.completion.chunk","created":0,"model":"glm-5.3","choices":[{"index":0,"delta":{"content":"lo!"},"finish_reason":"stop"}]}',
    `{"id":"c1","object":"chat.completion.chunk","created":0,"model":"glm-5.3","choices":[],"usage":${JSON.stringify(OPENCODE_USAGE_BLOCK)}}`,
    '[DONE]',
  ];

  it('auto-injects stream_options.include_usage and streams SSE chunks', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(SSE_EVENTS));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });
    const session = client.session({ id: 'ses_stream' });

    const stream = await session.chatStream({
      model: 'glm-5.3',
      messages: [{ role: 'user', content: 'hi' }],
    });

    const [, init] = lastCall(fetchMock);
    expect(String(lastCall(fetchMock)[0])).toBe(CHAT_URL);
    expect(headersOf(init).get('x-opencode-session')).toBe('ses_stream');
    expect(headersOf(init).get('accept')).toBe('text/event-stream');
    const body = JSON.parse(String(init.body));
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });

    let text = '';
    for await (const chunk of stream) {
      text += chunk.choices[0]?.delta?.content ?? '';
    }
    expect(text).toBe('Hello!');

    const final = await stream.finalResult;
    expect(final.choices[0]?.message.content).toBe('Hello!');
    expect(final.usage?.opencode?.billing_source).toBe('go');
    expect(final.usage?.opencode?.allowance).toBe(0.00082);
  });

  it('preserves an explicit stream_options override', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(SSE_EVENTS));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });
    const session = client.session({ id: 'ses_stream_opts' });

    await session.chatStream({
      model: 'glm-5.3',
      messages: [{ role: 'user', content: 'hi' }],
      stream_options: { include_usage: false },
    });

    expect(JSON.parse(String(lastCall(fetchMock)[1].body)).stream_options).toEqual({
      include_usage: false,
    });
  });

  it('supports the OpenAI-shaped chatCompletions(stream: true) overload', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(SSE_EVENTS));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });
    const session = client.session({ id: 'ses_overload' });

    const stream = await session.chatCompletions({ model: 'glm-5.3', messages: [], stream: true });
    for await (const _chunk of stream) {
      // Drain to completion so finalResult resolves.
    }
    expect(await stream.finalResult).toMatchObject({ object: 'chat.completion' });
  });
});

// ---------------------------------------------------------------------------
// OC-002 — Go model catalog
// ---------------------------------------------------------------------------

describe('OpenCode Go: model catalog (OC-002)', () => {
  it('lists the Go catalog with OpenCode-specific metadata', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(MODELS_RESPONSE));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });

    const models = await client.listModels();

    const [url, init] = lastCall(fetchMock);
    expect(String(url)).toBe(MODELS_URL);
    expect(headersOf(init).get('x-opencode-session')).toBeNull(); // catalog is not session-scoped
    expect(headersOf(init).get('authorization')).toBe('Bearer oc_sk_test');

    expect(models.object).toBe('list');
    const chat = models.data[0];
    expect(chat?.id).toBe('glm-5.3');
    expect(chat?.name).toBe('GLM 5.3');
    expect(chat?.limit?.context).toBe(200000);
    expect(chat?.go?.monthly_usage).toBe(12);
    expect(chat?.go?.training).toBe(false);
    expect(chat?.go?.zdr).toBe(true);
    expect(chat?.go?.limited_regions).toBe(false);
    expect(models.data[1]?.go).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// OC-003 — usage windows + billing metadata
// ---------------------------------------------------------------------------

describe('OpenCode Go: usage windows (OC-003)', () => {
  it('reports the rolling, weekly, and monthly windows', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(USAGE_RESPONSE));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });

    const usage = await client.usage();

    const [url] = lastCall(fetchMock);
    expect(String(url)).toBe(USAGE_URL);
    expect(usage.usage.rolling).toEqual({
      status: 'ok',
      percent: 30,
      resetsAt: '2026-11-21T15:00:00.000Z',
    });
    expect(usage.usage.weekly.percent).toBe(45);
    expect(usage.usage.monthly.resetsAt).toBe('2026-12-01T00:00:00.000Z');
  });

  it('parses billing metadata defensively', () => {
    const metadata = parseOpenCodeUsageMetadata(OPENCODE_USAGE_BLOCK);
    expect(metadata?.billing_source).toBe('go');
    expect(metadata?.list_cost).toBe(0.00412);
    expect(metadata?.tokens).toEqual({
      input: 1200,
      output: 300,
      reasoning: 120,
      cache_read: 8000,
    });

    // Missing / malformed billing_source → undefined entirely.
    expect(parseOpenCodeUsageMetadata({ opencode: {} })).toBeUndefined();
    expect(parseOpenCodeUsageMetadata({ opencode: { billing_source: 'wat' } })).toBeUndefined();
    expect(parseOpenCodeUsageMetadata({})).toBeUndefined();
    expect(parseOpenCodeUsageMetadata(undefined)).toBeUndefined();
    expect(parseOpenCodeUsageMetadata('usage')).toBeUndefined();

    // Tolerates partial payloads.
    expect(
      parseOpenCodeUsageMetadata({ opencode: { billing_source: 'balance', allowance: 1.5 } }),
    ).toEqual({ billing_source: 'balance', allowance: 1.5 });

    expect(extractOpenCodeAllowanceUsd(OPENCODE_USAGE_BLOCK)).toBe(0.00082);
    expect(extractOpenCodeAllowanceUsd({ prompt_tokens: 1 })).toBeUndefined();
  });

  it('keeps cost and opencode fields on the shared OpenAIUsage type', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(CHAT_RESPONSE));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });
    const session = client.session({ id: 'ses_usage_type' });

    const response: OpenAIChatCompletionResponse = await session.chatCompletions({
      model: 'glm-5.3',
      messages: [],
    });

    const usage: OpenAIChatCompletionResponse['usage'] = response.usage;
    expect(usage?.cost).toBe(0);
    expect(usage?.opencode?.billing_source).toBe('go');
    expect(usage?.opencode?.list_cost).toBe(0.00412);
    expect(usage?.prompt_tokens).toBe(1200);
  });

  it('decodes text content parts and drops non-text parts', () => {
    const response = {
      ...CHAT_RESPONSE,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant' as const,
            content: [
              { type: 'text' as const, text: 'a' },
              { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,xxx' } },
              { type: 'text' as const, text: 'b' },
            ],
          },
          finish_reason: 'stop',
        },
      ],
    } satisfies OpenAIChatCompletionResponse;
    expect(decodeOpenCodeGoChatResult(response).content).toBe('ab');
  });
});

// ---------------------------------------------------------------------------
// OC-004 — error mapping, retry policy, allowance guard
// ---------------------------------------------------------------------------

describe('OpenCode Go: error mapping (OC-004)', () => {
  it('maps 401 to OllamaAuthError', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ error: 'Unauthorized' }, { status: 401 }));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_bad', fetch: fetchMock as never });
    const session = client.session({ id: 'ses_401' });

    await expect(session.chat({ model: 'glm-5.3', messages: [] })).rejects.toBeInstanceOf(
      OllamaAuthError,
    );
  });

  it('maps 403 to OpenCodeGoAccessError (still an OllamaAuthError)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        jsonResponse({ error: 'Your key is not covered by a Go subscription.' }, { status: 403 }),
      );
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_notgo', fetch: fetchMock as never });
    const session = client.session({ id: 'ses_403' });

    const failure = session.chat({ model: 'glm-5.3', messages: [] });
    await expect(failure).rejects.toBeInstanceOf(OpenCodeGoAccessError);
    await failure.catch((error: OpenCodeGoAccessError) => {
      expect(error).toBeInstanceOf(OllamaAuthError);
      expect(error.status).toBe(403);
      expect(error.message).toContain('Go access denied');
    });
  });

  it('maps 429 to OpenCodeGoUsageLimitError with Retry-After and never retries', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        jsonResponse(
          { error: 'Usage limit reached' },
          { status: 429, headers: { 'Retry-After': '3600' } },
        ),
      );
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_limited',
      fetch: fetchMock as never,
      retries: 5, // even with retries configured, a 429 must not be retried
    });
    const session = client.session({ id: 'ses_429' });

    const failure = session.chat({ model: 'glm-5.3', messages: [] });
    await expect(failure).rejects.toBeInstanceOf(OpenCodeGoUsageLimitError);
    await failure.catch((error: OpenCodeGoUsageLimitError) => {
      expect(error).toBeInstanceOf(OllamaRateLimitError);
      expect(error.retryAfterMs).toBe(3_600_000);
      expect(error.message).toContain('Go usage limit reached');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('extracts nested error.message from OpenCode Go 429 payloads instead of [object Object]', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        {
          type: 'error',
          error: {
            type: 'GoUsageLimitError',
            message: 'OpenCode Go usage limit reached (monthly)',
          },
        },
        { status: 429, headers: { 'Retry-After': '3600' } },
      ),
    );
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_limited',
      fetch: fetchMock as never,
      retries: 0,
    });

    const failure = client
      .session({ id: 'ses_429_nested' })
      .chat({ model: 'glm-5.3', messages: [] });
    await expect(failure).rejects.toBeInstanceOf(OpenCodeGoUsageLimitError);
    await failure.catch((error: OpenCodeGoUsageLimitError) => {
      expect(error.message).toContain('OpenCode Go usage limit reached (monthly)');
      expect(error.message).not.toContain('[object Object]');
    });
  });

  it('serializes nested error objects without a string message instead of [object Object]', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ error: { code: 'limit_reached' } }, { status: 429 }));
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_limited',
      fetch: fetchMock as never,
      retries: 0,
    });

    const failure = client.session({ id: 'ses_429_obj' }).chat({ model: 'glm-5.3', messages: [] });
    await expect(failure).rejects.toBeInstanceOf(OpenCodeGoUsageLimitError);
    await failure.catch((error: OpenCodeGoUsageLimitError) => {
      expect(error.message).toContain('limit_reached');
      expect(error.message).not.toContain('[object Object]');
    });
  });

  it('retries 503s a bounded number of times, then surfaces OllamaOverloadedError', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'overloaded' }, { status: 503 }))
      .mockResolvedValueOnce(jsonResponse({ error: 'overloaded' }, { status: 503 }))
      .mockResolvedValueOnce(jsonResponse({ error: 'overloaded' }, { status: 503 }));
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_test',
      fetch: fetchMock as never,
      retries: {
        maxRetries: 2,
        backoff: { initialDelayMs: 0, maxDelayMs: 1, backoffFactor: 1 },
      },
    });
    const session = client.session({ id: 'ses_503' });

    await expect(session.chat({ model: 'glm-5.3', messages: [] })).rejects.toBeInstanceOf(
      OllamaOverloadedError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  it('recovers when a retried 503 succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'overloaded' }, { status: 503 }))
      .mockResolvedValue(jsonResponse(CHAT_RESPONSE));
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_test',
      fetch: fetchMock as never,
      retries: { maxRetries: 1, backoff: { initialDelayMs: 0, maxDelayMs: 1, backoffFactor: 1 } },
    });
    const session = client.session({ id: 'ses_503_ok' });

    const result = await session.chat({ model: 'glm-5.3', messages: [] });
    expect(result.content).toBe('Hello from Go!');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects with OllamaTimeoutError when establishment exceeds timeoutMs', async () => {
    const fetchMock = hangingFetch();
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_test',
      fetch: fetchMock as never,
      timeoutMs: 25,
      retries: 0,
    });
    const session = client.session({ id: 'ses_timeout' });

    await expect(session.chat({ model: 'glm-5.3', messages: [] })).rejects.toBeInstanceOf(
      OllamaTimeoutError,
    );
  });

  it('propagates caller cancellation as OllamaAbortError', async () => {
    const fetchMock = hangingFetch();
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });
    const session = client.session({ id: 'ses_abort' });

    const controller = new AbortController();
    controller.abort();
    await expect(
      session.chat({ model: 'glm-5.3', messages: [] }, controller.signal),
    ).rejects.toBeInstanceOf(OllamaAbortError);
  });
});

describe('OpenCode Go: allowance guard (OC-004)', () => {
  function routeFetch(handlers: {
    usage?: () => Response;
    chat?: () => Response;
  }): ReturnType<typeof vi.fn> {
    return vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === USAGE_URL) {
        return Promise.resolve(handlers.usage ? handlers.usage() : jsonResponse(USAGE_RESPONSE));
      }
      if (url === CHAT_URL) {
        return Promise.resolve(handlers.chat ? handlers.chat() : jsonResponse(CHAT_RESPONSE));
      }
      return Promise.resolve(jsonResponse({ error: `unexpected ${url}` }, { status: 404 }));
    });
  }

  it('checks usage before the first chat and passes when windows are ok', async () => {
    const fetchMock = routeFetch({});
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_test',
      fetch: fetchMock as never,
      allowanceGuard: true,
    });
    const session = client.session({ id: 'ses_guard_ok' });

    const result = await session.chat({ model: 'glm-5.3', messages: [] });

    expect(result.content).toBe('Hello from Go!');
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls[0]).toBe(USAGE_URL);
    expect(urls[1]).toBe(CHAT_URL);
  });

  it('blocks before sending work when a window is rate-limited', async () => {
    const fetchMock = routeFetch({
      usage: () =>
        jsonResponse({
          usage: {
            ...USAGE_RESPONSE.usage,
            rolling: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-21T15:00:00.000Z' },
          },
        }),
    });
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_test',
      fetch: fetchMock as never,
      allowanceGuard: true,
    });
    const session = client.session({ id: 'ses_guard_block' });

    const failure = session.chat({ model: 'glm-5.3', messages: [] });
    await expect(failure).rejects.toBeInstanceOf(OpenCodeGoAllowanceExceededError);
    await failure.catch((error: OpenCodeGoAllowanceExceededError) => {
      expect(error.windowId).toBe('rolling');
      expect(error.window.percent).toBe(100);
      expect(error.resetAt).toBe(Date.parse('2026-11-21T15:00:00.000Z'));
      expect(error.message).toContain('rolling');
    });
    // The chat endpoint must never have been called.
    expect(fetchMock.mock.calls.some(([url]) => String(url) === CHAT_URL)).toBe(false);
  });

  it('blocks at a configured threshold before the window is exhausted', async () => {
    const fetchMock = routeFetch({});
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_test',
      fetch: fetchMock as never,
      allowanceGuard: { thresholdPercent: 40 },
    });
    const session = client.session({ id: 'ses_guard_threshold' });

    await expect(session.chat({ model: 'glm-5.3', messages: [] })).rejects.toBeInstanceOf(
      OpenCodeGoAllowanceExceededError,
    );
  });

  it('caches the usage snapshot within cacheMs and refetches afterwards', async () => {
    const fetchMock = routeFetch({});
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_test',
      fetch: fetchMock as never,
      allowanceGuard: true,
    });
    const session = client.session({ id: 'ses_guard_cache' });

    await session.chat({ model: 'glm-5.3', messages: [] });
    await session.chat({ model: 'glm-5.3', messages: [] });
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === USAGE_URL)).toHaveLength(1);

    const uncached = new OpenCodeGoClient({
      apiKey: 'oc_sk_test',
      fetch: fetchMock as never,
      allowanceGuard: { cacheMs: 0 },
    });
    const uncachedSession = uncached.session({ id: 'ses_guard_nocache' });
    await uncachedSession.chat({ model: 'glm-5.3', messages: [] });
    await uncachedSession.chat({ model: 'glm-5.3', messages: [] });
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === USAGE_URL)).toHaveLength(3);
  });

  it('fails open when the usage endpoint is unavailable', async () => {
    const fetchMock = routeFetch({
      usage: () => jsonResponse({ error: 'boom' }, { status: 500 }),
    });
    const warn = vi.fn();
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_test',
      fetch: fetchMock as never,
      allowanceGuard: true,
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });
    const session = client.session({ id: 'ses_guard_open' });

    const result = await session.chat({ model: 'glm-5.3', messages: [] });
    expect(result.content).toBe('Hello from Go!');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('propagates cancellation raised during the guard check', async () => {
    const fetchMock = hangingFetch();
    const client = new OpenCodeGoClient({
      apiKey: 'oc_sk_test',
      fetch: fetchMock as never,
      allowanceGuard: true,
    });
    const session = client.session({ id: 'ses_guard_abort' });

    const controller = new AbortController();
    controller.abort();
    await expect(
      session.chat({ model: 'glm-5.3', messages: [] }, controller.signal),
    ).rejects.toBeInstanceOf(OllamaAbortError);
  });

  it('exposes a standalone guard via createAllowanceGuard', async () => {
    const fetchMock = routeFetch({
      usage: () =>
        jsonResponse({
          usage: {
            ...USAGE_RESPONSE.usage,
            weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-23T00:00:00.000Z' },
          },
        }),
    });
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });
    const guard = client.createAllowanceGuard({ cacheMs: 0 });

    const status = await guard.status();
    expect(status.allowed).toBe(false);
    expect(status.blocked?.windowId).toBe('weekly');
    expect(Object.keys(status.windows)).toEqual(['rolling', 'weekly', 'monthly']);

    await expect(guard.assert()).rejects.toBeInstanceOf(OpenCodeGoAllowanceExceededError);
    guard.reset();
    // After reset the next assert refetches the same limited windows — still throws.
    await expect(guard.assert()).rejects.toBeInstanceOf(OpenCodeGoAllowanceExceededError);
  });
});

describe('OpenCode Go: Responses API (OC-001/OC-003)', () => {
  const RESPONSES_URL = `${GO_ROOT}/openai/v1/responses`;

  const RESPONSES_PAYLOAD = {
    id: 'resp_go_test',
    object: 'response',
    created: 1760000000,
    model: 'glm-5.3',
    status: 'completed',
    output: [
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Hello from Responses!' }],
      },
    ],
    usage: {
      input_tokens: 1200,
      output_tokens: 300,
      total_tokens: 1500,
      cost: 0,
      opencode: { billing_source: 'go', allowance: 0.00082 },
    },
  };

  it('sends non-streaming Responses requests to the Go responses path', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(RESPONSES_PAYLOAD));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });
    const session = client.session({ id: 'ses_responses' });

    const response = await session.responses({ model: 'glm-5.3', input: 'Say hi' });

    const [url, init] = lastCall(fetchMock);
    expect(String(url)).toBe(RESPONSES_URL);
    expect(headersOf(init).get('x-opencode-session')).toBe('ses_responses');
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe('glm-5.3');
    expect(body.input).toBe('Say hi');
    expect(response.status).toBe('completed');
    expect(response.usage?.opencode?.billing_source).toBe('go');
  });

  it('streams Responses events and resolves the final response with billing metadata', async () => {
    const events = [
      JSON.stringify({
        type: 'response.output_text.delta',
        output_index: 0,
        item_id: 'msg_1',
        content_index: 0,
        delta: 'Hel',
      }),
      JSON.stringify({
        type: 'response.output_text.delta',
        output_index: 0,
        item_id: 'msg_1',
        content_index: 0,
        delta: 'lo!',
      }),
      JSON.stringify({ type: 'response.completed', response: RESPONSES_PAYLOAD }),
    ];
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(events));
    const client = new OpenCodeGoClient({ apiKey: 'oc_sk_test', fetch: fetchMock as never });
    const session = client.session({ id: 'ses_responses_stream' });

    const stream = await session.responses({ model: 'glm-5.3', input: 'hi', stream: true });
    let deltas = 0;
    for await (const event of stream) {
      if (event.type === 'response.output_text.delta') deltas += 1;
    }
    expect(deltas).toBe(2);

    const final = await stream.finalResult;
    expect(final.id).toBe('resp_go_test');
    expect(final.usage?.opencode?.allowance).toBe(0.00082);
  });
});
