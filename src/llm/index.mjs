// Picks the model for each task from src/config.mjs, loads prompts, and checks every reply against
// its schema: one retry that shows the model its mistakes, then a clear error with the raw reply.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE, OLLAMA, TASKS } from '../config.mjs';
import { claudeChat } from './claude.mjs';
import { ollamaChat } from './ollama.mjs';
import { LlmError, parseReply } from './schema.mjs';

const PROMPTS_DIR = fileURLToPath(new URL('../../prompts/', import.meta.url));

export function loadPrompt(name) {
  return readFileSync(join(PROMPTS_DIR, `${name}.md`), 'utf8').replace(/\r\n?/g, '\n').trim();
}

export function claudeAvailable(env = process.env) {
  return Boolean(env.ANTHROPIC_API_KEY);
}

// provider overrides the task default ('ollama' or 'claude'). fetch and apiKey are for tests.
// Returns { data, raw, model } where model reads like "ollama/qwen3.8:27b".
export async function runTask(task, { system, user, schema, provider, fetch, apiKey }) {
  const settings = TASKS[task];
  if (!settings) throw new Error(`Unknown task "${task}".`);
  const which = provider ?? settings.provider;
  if (which !== 'ollama' && which !== 'claude') throw new Error(`Unknown provider "${which}".`);

  const call = (messages) =>
    which === 'claude'
      ? claudeChat({ ...CLAUDE, system, messages, schema, fetch, apiKey })
      : ollamaChat({ ...OLLAMA, think: settings.think, system, messages, schema, fetch });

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
  return { data, raw: reply.text, model: `${which}/${reply.model}` };
}
