// Optional Claude client over plain fetch (no SDK, by CG's choice). Only used when ANTHROPIC_API_KEY
// is set. The key is sent in the x-api-key header and never logged or put in error messages.
import { LlmError, forClaude, readJson } from './schema.mjs';

const API_VERSION = '2023-06-01';
// Server-side refusal fallback: if the model declines, the API reruns the request on a recommended
// fallback model and the reply's `model` field says which one answered.
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

// messages: [{ role: 'user' | 'assistant', content }]. Returns { text, model }.
export async function claudeChat({
  url,
  model,
  effort,
  maxTokens,
  system,
  messages,
  schema,
  timeoutMs,
  apiKey = process.env.ANTHROPIC_API_KEY,
  fetch = globalThis.fetch,
}) {
  if (!apiKey) throw new LlmError('Claude is off because ANTHROPIC_API_KEY is not set.', { kind: 'no_key' });

  const body = {
    model,
    max_tokens: maxTokens,
    system,
    messages,
    output_config: { effort, format: { type: 'json_schema', schema: forClaude(schema) } },
    fallbacks: 'default',
  };
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': API_VERSION,
        'anthropic-beta': FALLBACK_BETA,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err.name === 'TimeoutError') {
      throw new LlmError(`Claude did not answer within ${Math.round(timeoutMs / 1000)} seconds.`, { kind: 'timeout' });
    }
    throw new LlmError('Could not reach the Claude API. Check the internet connection.', { kind: 'unavailable' });
  }

  const reply = await readJson(res);
  if (!res.ok) {
    const detail = reply?.error?.message ?? `HTTP ${res.status}`;
    let hint = 'The request was rejected.';
    if (res.status === 401 || res.status === 403) hint = 'ANTHROPIC_API_KEY was not accepted.';
    else if (res.status === 429) hint = 'Too many requests; wait a minute and try again.';
    else if (res.status >= 500) hint = 'The Claude API is having trouble; try again later.';
    throw new LlmError(`Claude API error ${res.status}: ${hint} (${detail})`, { kind: 'api' });
  }
  if (!reply) throw new LlmError('Claude sent a reply this app cannot read.', { kind: 'api' });

  // Check the stop reason before reading content: a refused reply may not match the schema.
  if (reply.stop_reason === 'refusal') {
    const category = reply.stop_details?.category;
    throw new LlmError(`Claude declined this request${category ? ` (${category})` : ''}.`, { kind: 'refused' });
  }
  const text = (reply.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  if (reply.stop_reason === 'max_tokens') {
    throw new LlmError('Claude stopped before finishing its answer (max_tokens).', { kind: 'truncated', raw: text });
  }
  return { text, model: reply.model ?? model };
}
