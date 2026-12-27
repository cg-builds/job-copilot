// Picks the model for each task from src/config.mjs, loads prompts, and checks every reply against
// its schema: one retry that shows the model its mistakes, then a clear error with the raw reply.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE, DEMO, OLLAMA, OLLAMA_PC, TASKS } from '../config.mjs';
import { claudeChat } from './claude.mjs';
import { checkOllama, ollamaChat } from './ollama.mjs';
import { LlmError, parseReply } from './schema.mjs';

const PROMPTS_DIR = fileURLToPath(new URL('../../prompts/', import.meta.url));

export function loadPrompt(name) {
  return readFileSync(join(PROMPTS_DIR, `${name}.md`), 'utf8').replace(/\r\n?/g, '\n').trim();
}

export function claudeAvailable(env = process.env) {
  return !DEMO && Boolean(env.ANTHROPIC_API_KEY);
}

// 'pc' is the desktop PC's model alone: no Claude and no server fallback.
export const PROVIDERS = ['auto', 'ollama', 'claude', 'pc'];

// True when a task run with this provider may send text to Claude (so personal details are
// removed first). apiKey is for tests.
export function mayUseClaude(provider, { apiKey, env = process.env } = {}) {
  if (DEMO) return false;
  if (provider === 'claude') return true;
  return provider === 'auto' && Boolean(apiKey ?? env.ANTHROPIC_API_KEY);
}

// Until when to skip a PC that failed its quick check, per fetch function and URL, so a PC that is
// off costs one short wait a minute.
const pcDownUntil = new WeakMap();

// The places a provider may use, in the order they are tried (see src/config.mjs).
// The public demo only ever uses the server's model.
function routeFor(provider, apiKey) {
  if (DEMO) return [{ kind: 'ollama', ...OLLAMA }];
  const route = [];
  if (provider === 'pc') return [{ kind: 'ollama', ...OLLAMA_PC, quickCheck: true }];
  if (provider !== 'claude') route.push({ kind: 'ollama', ...OLLAMA_PC, quickCheck: true });
  if (mayUseClaude(provider, { apiKey })) route.push({ kind: 'claude', label: 'Claude' });
  if (provider !== 'claude') route.push({ kind: 'ollama', ...OLLAMA });
  return route;
}

// Throws an LlmError when this place cannot be used right now.
async function ready(place, fetch = globalThis.fetch) {
  if (!place.quickCheck) return;
  if (!pcDownUntil.has(fetch)) pcDownUntil.set(fetch, new Map());
  const down = pcDownUntil.get(fetch);
  if ((down.get(place.url) ?? 0) > Date.now()) {
    throw new LlmError(`${place.label} did not answer a moment ago; skipped.`, { kind: 'unavailable' });
  }
  const status = await checkOllama({ url: place.url, model: place.model, timeoutMs: place.checkMs, fetch });
  if (!status.running) down.set(place.url, Date.now() + place.skipMs);
  if (!status.running || !status.modelInstalled) {
    throw new LlmError(status.message, { kind: status.running ? 'model_missing' : 'unavailable' });
  }
}

// For tasks that wait for the PC rather than use another model: true when its Ollama answers with
// the model installed. fetch is for tests.
export async function pcReady(fetch = globalThis.fetch) {
  if (DEMO) return false;
  const status = await checkOllama({ url: OLLAMA_PC.url, model: OLLAMA_PC.model, timeoutMs: OLLAMA_PC.checkMs, fetch });
  if (status.running && status.modelInstalled) pcDownUntil.get(fetch)?.delete(OLLAMA_PC.url);
  return status.running && status.modelInstalled;
}

// provider overrides the task default ('auto', 'ollama' or 'claude'). fetch and apiKey are for tests.
// Each place is tried in turn until one gives a valid reply; if none does, the error lists them all.
// Returns { data, raw, model } where model reads like "ollama/qwen3.8:27b".
export async function runTask(task, { system, user, schema, provider, fetch, apiKey }) {
  const settings = TASKS[task];
  if (!settings) throw new Error(`Unknown task "${task}".`);
  const which = provider ?? settings.provider;
  if (!PROVIDERS.includes(which)) throw new Error(`Unknown provider "${which}".`);

  const failures = [];
  let lastError;
  for (const place of routeFor(which, apiKey)) {
    try {
      await ready(place, fetch);
      return await runOn(place, settings, { system, user, schema, fetch, apiKey });
    } catch (err) {
      if (!(err instanceof LlmError)) throw err;
      failures.push(`${place.label}: ${err.message}`);
      lastError = err;
    }
  }
  if (failures.length === 1) throw lastError;
  throw new LlmError(`No model could do this. ${failures.join(' ')}`, {
    kind: lastError.kind,
    raw: lastError.raw,
    details: lastError.details,
  });
}

// One place: ask, check the reply against the schema, and retry once with the mistakes shown.
async function runOn(place, settings, { system, user, schema, fetch, apiKey }) {
  const call = (messages) =>
    place.kind === 'claude'
      ? claudeChat({ ...CLAUDE, system, messages, schema, fetch, apiKey })
      : ollamaChat({ ...place, think: place.think ?? settings.think, system, messages, schema, fetch });

  const first = [{ role: 'user', content: user }];
  let reply = await call(first);
  let { data, errors } = parseReply(reply.text, schema);

  if (errors.length) {
    const retry = [
      ...first,
      { role: 'assistant', content: reply.text },
      {
        role: 'user',
        content: `That reply did not match the required JSON schema:\n- ${errors.slice(0, 10).join('\n- ')}\nReply again with corrected JSON only.`,
      },
    ];
    reply = await call(retry);
    ({ data, errors } = parseReply(reply.text, schema));
    if (errors.length) {
      throw new LlmError(`The model's reply did not match the expected format after one retry: ${errors.slice(0, 3).join('; ')}`, {
        kind: 'invalid_reply',
        raw: reply.text,
        details: errors,
      });
    }
  }
  return { data, raw: reply.text, model: `${place.kind}/${reply.model}` };
}
