// packages/.../ollama-sdk src/adapter/index.ts
//
// PROGRAM §5.1 / §6.4 — the /adapter subpath implements the kit's
// ModelPort over the SDK's provider-pure client. The SDK core stays
// provider-pure (no routing decisions); the adapter is the only place
// that maps SDK responses onto the kit's contract shape, including
// usage telemetry.

import type { ModelPort, ModelRequest, ModelResponse } from '@agentic-sdlc-kit/contracts';
import type { OllamaClientConfig } from '../config.js';
import { OllamaClient } from '../client.js';

export { OllamaClient } from '../client.js';
export type { OllamaClientConfig } from '../config.js';

export interface OllamaModelPortOptions {
  /** Client configuration forwarded to the SDK. */
  readonly config?: OllamaClientConfig;
  /** Default model tag when the request omits one. */
  readonly defaultModel?: string;
}

export class OllamaModelPort implements ModelPort {
  private readonly client: OllamaClient;
  private readonly defaultModel: string;

  constructor(opts: OllamaModelPortOptions = {}) {
    this.client = new OllamaClient(opts.config);
    this.defaultModel = opts.defaultModel ?? 'llama3.2';
  }

  /**
   * Complete a single prompt via the underlying Ollama client's
   * non-streaming chat endpoint.
   *
   * @param req - The model request. `req.prompt` is sent as a single
   *   user message; `req.model`, when provided, overrides the adapter's
   *   default model tag (default: `llama3.2`).
   * @returns The provider's completion text in `text`, along with usage
   *   telemetry in `usage`: `input_tokens` maps to `prompt_eval_count`
   *   and `output_tokens` maps to `eval_count`, both falling back to 0
   *   when the provider omits the counts.
   */
  async complete(req: ModelRequest): Promise<ModelResponse> {
    const res = await this.client.chat({
      model: req.model ?? this.defaultModel,
      messages: [{ role: 'user', content: req.prompt }],
      stream: false,
    });
    return {
      text: res.message.content,
      usage: {
        input_tokens: res.prompt_eval_count ?? 0,
        output_tokens: res.eval_count ?? 0,
      },
    };
  }
}
