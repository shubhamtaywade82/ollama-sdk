/**
 * OpenCode Go — chat, streaming, model catalog, and usage windows against
 * OpenCode's Go coding-model service (https://opencode.ai/docs/console/go).
 *
 * The Go service is OpenAI-compatible on the wire, but adds a service contract
 * the OpenCodeGoClient implements for you:
 *   - one `x-opencode-session` header per conversation (sessions are memoized)
 *   - a coding-agent `User-Agent` (set your application's own — monitored)
 *   - the Go model catalog (plan usage share, training, zero-data-retention)
 *   - live usage windows: rolling 5-hour, weekly, monthly allowance state
 *   - billing metadata on every response: `usage.cost`, `usage.opencode`
 *
 * Requires an OpenCode API key (oc_sk_...) — pass `apiKey` or set
 * OPENCODE_API_KEY. No local Ollama server is involved.
 *
 *   OPENCODE_API_KEY=... npm run example examples/opencode-go.ts
 */
import {
  OpenCodeGoAllowanceExceededError,
  OpenCodeGoClient,
  OpenCodeGoUsageLimitError,
} from '../src/index.js';

async function main() {
  // `userAgent` should identify YOUR coding agent — OpenCode routes and
  // monitors traffic by agent string. Contributor models (`beam-contributor`,
  // `iceman-contributor-free`) have cost=0/allowance=0 but `training=true` and
  // `zdr=false` — do not send secrets or private data you cannot share.
  // Enable `allowanceGuard: true` only for billed Go models; it checks
  // `GET /v1/usage` globally and would block free models when monthly is 100%.
  const model = process.env.OPENCODE_MODEL ?? 'beam-contributor';
  const opencode = new OpenCodeGoClient({
    ...(process.env.OPENCODE_API_KEY ? { apiKey: process.env.OPENCODE_API_KEY } : {}),
    userAgent: 'my-coding-agent/1.0.0',
    allowanceGuard: false,
  });

  // One session per conversation: every request carries the same
  // x-opencode-session id; different conversations get different sessions.
  const session = opencode.session({ id: 'ses_example_conversation' });

  // 1. Model catalog — Go metadata beyond ids: context limits, plan usage
  //    share, whether requests train, zero-data-retention, region limits.
  const models = await opencode.listModels();
  for (const model of models.data) {
    console.log(
      `${model.id} — ${model.name ?? model.id}` +
        (model.limit?.context ? ` (ctx ${model.limit.context})` : '') +
        (model.go
          ? ` [go: $${model.go.monthly_usage}/mo, trains=${model.go.training}, zdr=${model.go.zdr}]`
          : ''),
    );
  }

  // 2. Live allowance windows — rolling (5h), weekly, monthly.
  const usage = await opencode.usage();
  for (const [window, state] of Object.entries(usage.usage) as [
    keyof typeof usage.usage,
    (typeof usage.usage)[keyof typeof usage.usage],
  ][]) {
    console.log(`${window}: ${state.percent}% used (${state.status}), resets ${state.resetsAt}`);
  }

  // 3. One-shot chat with tool support — billing metadata rides on usage.
  const result = await session.chat({
    model,
    messages: [{ role: 'user', content: 'Explain the architecture of this repository.' }],
  });
  console.log(`\n${result.content}`);
  const billing = result.usage?.opencode;
  console.log(
    `billed via ${billing?.billing_source ?? 'n/a'}: cost=$${result.usage?.cost ?? 0}` +
      `, list=$${billing?.list_cost ?? 'n/a'}, allowance=$${billing?.allowance ?? 'n/a'}`,
  );

  // 4. Streaming chat — include_usage is defaulted on, so the final chunk
  //    carries usage + billing; finalResult assembles the full message.
  const stream = await session.chatStream({
    model,
    messages: [{ role: 'user', content: 'Summarize it in one sentence.' }],
  });
  for await (const chunk of stream) {
    process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
  }
  const final = await stream.finalResult;
  console.log(`\n[stream finished: ${final.usage?.total_tokens ?? '?'} tokens]`);

  // 5. Distinct conversation — its own session id, its own stable routing.
  const other = opencode.session({ id: 'ses_example_other_task' });
  await other.chat({ model, messages: [{ role: 'user', content: 'List open TODOs.' }] });

  // 6. Production posture: a 429 means a Go window is exhausted (do not
  //    retry); the guard turns it into a pre-flight error with reset times.
  try {
    await session.chat({ model, messages: [{ role: 'user', content: 'One more.' }] });
  } catch (error) {
    if (error instanceof OpenCodeGoAllowanceExceededError) {
      console.error(
        `allowance: window "${error.windowId}" resets at ${new Date(error.resetAt).toISOString()}`,
      );
    } else if (error instanceof OpenCodeGoUsageLimitError) {
      console.error(
        `rate-limited by OpenCode (retry after ${error.retryAfterMs ?? '?'}ms) — check usage()`,
      );
    } else {
      throw error;
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
