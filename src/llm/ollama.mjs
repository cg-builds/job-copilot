// Ollama chat with JSON-schema structured output (the `format` field), so replies always parse.
import { LlmError, readJson } from './schema.mjs';

async function send(fetch, url, init, timeoutMs, baseUrl) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    if (err.name === 'TimeoutError') {
      throw new LlmError(`Ollama did not answer within ${Math.round(timeoutMs / 1000)} seconds.`, { kind: 'timeout' });
    }
    throw new LlmError(`Ollama is not running at ${baseUrl}. Start Ollama and try again.`, { kind: 'unavailable' });
  }
}

// messages: [{ role: 'user' | 'assistant', content }]. Returns { text, model }.
export async function ollamaChat({
  url,
  model,
  system,
  messages,
  schema,
  think = false,
  options = {},
  timeoutMs,
  fetch = globalThis.fetch,
}) {
  const body = {
    model,
    stream: false,
    format: schema,
    think,
    options,
    messages: [{ role: 'system', content: system }, ...messages],
  };
  const res = await send(
    fetch,
    `${url}/api/chat`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    timeoutMs,
    url,
  );
  const reply = await readJson(res);
  if (!res.ok) {
    const message = reply?.error ?? `HTTP ${res.status}`;
    if (res.status === 404 && /not found/i.test(message)) {
      throw new LlmError(`The model "${model}" is not installed in Ollama. Run: ollama pull ${model}`, { kind: 'model_missing' });
    }
    // The public demo's model gate answers 429 (limit reached) or 503 (busy) with a message for people.
    if ((res.status === 429 || res.status === 503) && reply?.error) throw new LlmError(message, { kind: 'busy' });
    throw new LlmError(`Ollama returned an error: ${message}`, { kind: 'api' });
  }
  if (!reply?.message) throw new LlmError('Ollama sent a reply this app cannot read.', { kind: 'api' });

  const text = reply.message.content ?? '';
  if (reply.done_reason === 'length') {
    throw new LlmError('The local model stopped before finishing its answer (length limit). Try a shorter posting.', {
      kind: 'truncated',
      raw: text,
    });
  }
  return { text, model: reply.model ?? model };
}

// Plain-words status for the page: is Ollama running, and is the model pulled?
export async function checkOllama({ url, model, timeoutMs = 3000, fetch = globalThis.fetch }) {
  let res;
  try {
    res = await send(fetch, `${url}/api/tags`, {}, timeoutMs, url);
  } catch (err) {
    return { running: false, modelInstalled: false, message: err.message };
  }
  const tags = (await readJson(res))?.models ?? [];
  const names = new Set(tags.flatMap((m) => [m.name, m.model]));
  const modelInstalled = names.has(model) || (!model.includes(':') && names.has(`${model}:latest`));
  return {
    running: true,
    modelInstalled,
    message: modelInstalled ? `Ollama is running with ${model}.` : `Ollama is running, but ${model} is not installed. Run: ollama pull ${model}`,
  };
}
