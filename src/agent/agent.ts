/**
 * Multi-turn tool execution loop agent.
 */

import {
  OllamaAgentMaxIterationsError,
  OllamaAgentMaxToolCallsError,
  OllamaAgentToolLoopError,
  OllamaIncompatibleModelError,
} from '../errors.js';
import {
  withSpan,
  ATTR_GEN_AI_SYSTEM,
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_REQUEST_MODEL,
  ATTR_OLLAMA_AGENT_MAX_ITERATIONS,
  ATTR_OLLAMA_AGENT_ITERATION,
  GEN_AI_SYSTEM_OLLAMA,
} from '../telemetry/index.js';
import { ensureToolCallIds } from '../tools/tool-call-id.js';
import type { ModelCapabilities } from '../capabilities/capabilities.js';
import type { Message, ModelOptions, ThinkValue, ToolCall, ToolDefinition } from '../types.js';
import type { ToolRegistry } from '../tools/registry.js';
import type {
  AgentConfig,
  AgentHooks,
  AgentResult,
  AgentRunInput,
  AgentStopReason,
  AgentTurn,
} from './types.js';

export interface AgentChatClient {
  capabilities?: ((model: string, signal?: AbortSignal) => Promise<ModelCapabilities>) | undefined;
  chat(request: {
    readonly model: string;
    readonly messages: readonly Message[];
    readonly tools?: readonly ToolDefinition[] | undefined;
    readonly options?: ModelOptions | undefined;
    readonly think?: ThinkValue | undefined;
    readonly stream?: false | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly message: Message; readonly done_reason?: string | undefined }>;
}

/** Cap on the `signature` carried by {@link OllamaAgentToolLoopError} — enough to
 * identify the call, small enough not to bloat logs with a huge payload. */
const SIGNATURE_REPORT_LIMIT = 200;

/** `JSON.stringify` with recursively sorted object keys, so key order never
 * splits one logical value into several distinct strings. `undefined` maps
 * to `'null'` to keep the output a valid JSON fragment. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${stableStringify(entryValue)}`);
  return `{${entries.join(',')}}`;
}

/**
 * Canonical signature of a tool call for cycle detection: `name(args)` with
 * recursively key-sorted arguments, so the same call re-emitted by a model
 * in a different argument key order collapses to one signature instead of
 * counting as two "distinct" calls.
 *
 * ```ts
 * canonicalToolCallSignature({ function: { name: 'search', arguments: { q: 'x' } } })
 * // 'search({"q":"x"})'
 * ```
 */
export function canonicalToolCallSignature(toolCall: ToolCall): string {
  return `${toolCall.function.name}(${stableStringify(toolCall.function.arguments)})`;
}

function reportableSignature(signature: string): string {
  return signature.length <= SIGNATURE_REPORT_LIMIT
    ? signature
    : `${signature.slice(0, SIGNATURE_REPORT_LIMIT)}…`;
}

function stopReasonOf(message: Message, doneReason: string | undefined): AgentStopReason {
  if (doneReason === 'length') return 'truncated';
  const hasToolCall = (message.tool_calls?.length ?? 0) > 0;
  if (!hasToolCall && (message.content ?? '').trim().length === 0) return 'empty';
  return 'answered';
}

/**
 * Runs a multi-turn `chat` + tool-execution loop until the model responds without
 * requesting further tool calls, or `maxIterations` is exceeded. Tool calls within a
 * single turn are handed to `ToolRegistry.executeToolCalls` and their results are
 * appended to history in the same order the model requested them. Native Ollama tool-result
 * messages use `tool_name` on the wire; the SDK-generated `toolCallId` remains execution
 * metadata and is not sent to Ollama.
 * `Agent` assigns ids defensively even when `AgentChatClient` isn't `OllamaClient` (e.g. a
 * custom/test implementation), so this guarantee holds regardless of which chat client is
 * supplied.
 */
export class Agent {
  private readonly client: AgentChatClient;
  private readonly tools?: ToolRegistry | undefined;
  private readonly maxIterations: number;
  private readonly maxToolCalls?: number | undefined;
  private readonly maxRepeatedToolCalls?: number | undefined;
  private readonly hooks?: AgentHooks | undefined;
  private readonly validateToolCapability: boolean;
  private readonly toolContextSize: number;

  constructor(client: AgentChatClient, config: AgentConfig = {}) {
    this.client = client;
    this.tools = config.tools;
    this.maxIterations = config.maxIterations ?? 10;
    this.maxToolCalls = config.maxToolCalls;
    this.maxRepeatedToolCalls = config.maxRepeatedToolCalls;
    this.hooks = config.hooks;
    if (
      this.maxToolCalls !== undefined &&
      (!Number.isInteger(this.maxToolCalls) || this.maxToolCalls < 0)
    ) {
      throw new RangeError('Agent maxToolCalls must be a non-negative integer');
    }
    if (
      this.maxRepeatedToolCalls !== undefined &&
      (!Number.isInteger(this.maxRepeatedToolCalls) || this.maxRepeatedToolCalls < 1)
    ) {
      throw new RangeError('Agent maxRepeatedToolCalls must be a positive integer');
    }
    this.validateToolCapability = config.validateToolCapability ?? true;
    this.toolContextSize = config.toolContextSize ?? 32768;
    if (!Number.isInteger(this.toolContextSize) || this.toolContextSize <= 0) {
      throw new RangeError('Agent toolContextSize must be a positive integer');
    }
  }

  run(input: AgentRunInput): Promise<AgentResult> {
    return withSpan(
      `invoke_agent ${input.model}`,
      {
        [ATTR_GEN_AI_SYSTEM]: GEN_AI_SYSTEM_OLLAMA,
        [ATTR_GEN_AI_OPERATION_NAME]: 'invoke_agent',
        [ATTR_GEN_AI_REQUEST_MODEL]: input.model,
        [ATTR_OLLAMA_AGENT_MAX_ITERATIONS]: this.maxIterations,
      },
      () => this.runLoop(input),
    );
  }

  private async runLoop(input: AgentRunInput): Promise<AgentResult> {
    const history: Message[] = [...input.messages];
    const turns: AgentTurn[] = [];
    const toolDefs = this.tools?.definitions();
    const hasTools = toolDefs !== undefined && toolDefs.length > 0;
    let capabilities: ModelCapabilities | undefined;

    if (hasTools && this.validateToolCapability && this.client.capabilities) {
      capabilities = await this.client.capabilities(input.model, input.signal);
      if (!capabilities.supportsTools) {
        throw new OllamaIncompatibleModelError(
          `Model "${input.model}" does not advertise the "tools" capability.`,
          {
            model: input.model,
            capability: 'tools',
            reportedCapabilities: capabilities.reported,
          },
        );
      }
    }

    const shouldAutoSizeContext =
      hasTools &&
      this.validateToolCapability &&
      capabilities !== undefined &&
      input.options?.num_ctx === undefined;

    const effectiveOptions = shouldAutoSizeContext
      ? {
          ...(input.options ?? {}),
          num_ctx: Math.min(
            this.toolContextSize,
            capabilities?.contextLength ?? this.toolContextSize,
          ),
        }
      : input.options;

    let toolCallsExecuted = 0;
    /** Canonical-signature execution counts for cycle detection — one entry per
     * distinct `name(args)` pair this run has handed to the registry. */
    const signatureCounts = new Map<string, number>();

    for (let iteration = 1; iteration <= this.maxIterations; iteration++) {
      const outcome = await withSpan(
        'ollama.agent.turn',
        { [ATTR_OLLAMA_AGENT_ITERATION]: iteration },
        async () => {
          this.hooks?.onTurnStart?.(iteration);

          const response = await this.client.chat({
            model: input.model,
            messages: history,
            ...(toolDefs !== undefined ? { tools: toolDefs } : {}),
            ...(effectiveOptions !== undefined ? { options: effectiveOptions } : {}),
            ...(input.think !== undefined ? { think: input.think } : {}),
            stream: false,
            ...(input.signal !== undefined ? { signal: input.signal } : {}),
          });

          const rawToolCalls = response.message.tool_calls;
          const toolCalls = ensureToolCallIds(rawToolCalls);
          const assistantMessage: Message =
            toolCalls === rawToolCalls
              ? response.message
              : { ...response.message, tool_calls: toolCalls };
          history.push(assistantMessage);

          if (!toolCalls || toolCalls.length === 0 || !this.tools) {
            const finalTurn: AgentTurn = { iteration, message: assistantMessage };
            turns.push(finalTurn);
            this.hooks?.onTurnEnd?.(finalTurn);
            return {
              done: true as const,
              finalMessage: assistantMessage,
              stopReason: stopReasonOf(assistantMessage, response.done_reason),
            };
          }

          if (
            this.maxToolCalls !== undefined &&
            toolCallsExecuted + toolCalls.length > this.maxToolCalls
          ) {
            throw new OllamaAgentMaxToolCallsError(
              `Agent exceeded max tool calls (${this.maxToolCalls})`,
              { maxToolCalls: this.maxToolCalls, toolCallsExecuted },
            );
          }

          // Cycle detection: prospective per-signature counts for this batch
          // (duplicate calls within one batch see each other). Checked before
          // any of the batch executes and before onToolCallStart fires, so hook
          // pairing stays consistent and the doomed batch is never started —
          // mirroring the maxToolCalls semantics above.
          if (this.maxRepeatedToolCalls !== undefined) {
            for (const tc of toolCalls) {
              const signature = canonicalToolCallSignature(tc);
              const executions = (signatureCounts.get(signature) ?? 0) + 1;
              if (executions > this.maxRepeatedToolCalls) {
                throw new OllamaAgentToolLoopError(
                  `Agent would repeat tool call "${tc.function.name}" ${executions} times ` +
                    `(max ${this.maxRepeatedToolCalls}) without changing arguments — stuck in a tool loop`,
                  {
                    toolName: tc.function.name,
                    repeatedExecutions: executions,
                    maxRepeatedToolCalls: this.maxRepeatedToolCalls,
                    signature: reportableSignature(signature),
                  },
                );
              }
              signatureCounts.set(signature, executions);
            }
          }

          for (const tc of toolCalls) {
            this.hooks?.onToolCallStart?.(tc);
          }

          const toolResults = await this.tools.executeToolCalls(toolCalls, {
            signal: input.signal,
          });
          toolCallsExecuted += toolCalls.length;

          for (const res of toolResults) {
            this.hooks?.onToolCallEnd?.(res);
            history.push({
              role: 'tool',
              tool_name: res.toolName,
              content: res.outputString,
            });
          }

          const turn: AgentTurn = { iteration, message: assistantMessage, toolCalls, toolResults };
          turns.push(turn);
          this.hooks?.onTurnEnd?.(turn);
          return { done: false as const };
        },
      );

      if (outcome.done) {
        return {
          finalMessage: outcome.finalMessage,
          stopReason: outcome.stopReason,
          turns,
          totalIterations: iteration,
        };
      }
    }

    throw new OllamaAgentMaxIterationsError(
      `Agent exceeded max iterations (${this.maxIterations}) without converging`,
      { maxIterations: this.maxIterations },
    );
  }
}
