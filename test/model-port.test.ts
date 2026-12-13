import { describe, it, expect, vi } from 'vitest';
import { OllamaModelPort } from '../src/adapter/index.js';

interface FakeClient {
  chat: (req: unknown) => Promise<unknown>;
}

function fakeClient(text: string, promptTokens = 12, completionTokens = 7) {
  return {
    chat: vi.fn().mockResolvedValue({
      model: 'fake',
      created_at: '2026-12-12T10:00:00Z',
      message: { role: 'assistant', content: text },
      done: true,
      prompt_eval_count: promptTokens,
      eval_count: completionTokens,
    }),
  };
}

describe('OllamaModelPort (PROGRAM §6.4)', () => {
  it('maps chat completion to ModelResponse with usage telemetry', async () => {
    const port = new OllamaModelPort({});
    (port as unknown as { client: FakeClient }).client = fakeClient('hello world', 12, 7);
    const res = await port.complete({ prompt: 'say hi' });
    expect(res.text).toBe('hello world');
    expect(res.usage.input_tokens).toBe(12);
    expect(res.usage.output_tokens).toBe(7);
  });

  it('honors a model passed on the request', async () => {
    const port = new OllamaModelPort({ defaultModel: 'llama3.2' });
    const client = fakeClient('ok', 1, 1);
    (port as unknown as { client: FakeClient }).client = client;
    await port.complete({ prompt: 'hi', model: 'qwen2.5' });
    expect(client.chat).toHaveBeenCalledWith(expect.objectContaining({ model: 'qwen2.5' }));
  });

  it('falls back to the default model when none is passed', async () => {
    const port = new OllamaModelPort({ defaultModel: 'llama3.2' });
    const client = fakeClient('ok', 1, 1);
    (port as unknown as { client: FakeClient }).client = client;
    await port.complete({ prompt: 'hi' });
    expect(client.chat).toHaveBeenCalledWith(expect.objectContaining({ model: 'llama3.2' }));
  });

  it('sends the prompt as a user message with streaming disabled', async () => {
    const port = new OllamaModelPort({});
    const client = fakeClient('ok', 1, 1);
    (port as unknown as { client: FakeClient }).client = client;
    await port.complete({ prompt: 'hello' });
    expect(client.chat).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: false,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    );
  });

  it('tolerates missing usage counts', async () => {
    const port = new OllamaModelPort({});
    (port as unknown as { client: FakeClient }).client = {
      chat: vi.fn().mockResolvedValue({
        model: 'fake',
        created_at: '2026-12-12T10:00:00Z',
        message: { role: 'assistant', content: 'ok' },
        done: true,
      }),
    };
    const res = await port.complete({ prompt: 'hi' });
    expect(res.text).toBe('ok');
    expect(res.usage.input_tokens).toBe(0);
    expect(res.usage.output_tokens).toBe(0);
  });
});
