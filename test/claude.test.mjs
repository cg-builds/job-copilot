import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXTRACT_SCHEMA } from '../src/analyze.mjs';
import { CLAUDE } from '../src/config.mjs';
import { claudeChat } from '../src/llm/claude.mjs';
import { runTask } from '../src/llm/index.mjs';

// Handwritten replies in the documented Messages API shape (no key is used in tests).
const FAKE_KEY = 'test-key-not-real';
const EXTRACTED = {
  title: 'WordPress Developer',
  company: 'Cedar & Quill Agency',
  location: 'Riverton, NY',
  remote: 'hybrid',
  salary_text: null,
  salary_min: null,
  salary_max: null,
  salary_period: null,
  required_skills: ['PHP'],
  nice_to_haves: [],
  years_experience: 4,
  track: 'wordpress',
};

function message({ text = JSON.stringify(EXTRACTED), stop_reason = 'end_turn', model = CLAUDE.model, ...rest } = {}) {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model,
    content: [
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'text', text },
    ],
    stop_reason,
    stop_details: null,
    usage: { input_tokens: 10, output_tokens: 10 },
    ...rest,
  };
}

function fakeFetch(reply, status = 200) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply), { status });
  };
  fn.calls = calls;
  return fn;
}

const chat = (fetch, extra = {}) =>
  claudeChat({
    ...CLAUDE,
    system: 'SYSTEM',
    messages: [{ role: 'user', content: 'USER' }],
    schema: EXTRACT_SCHEMA,
    apiKey: FAKE_KEY,
    fetch,
    ...extra,
  });

test('without ANTHROPIC_API_KEY nothing is sent', async () => {
  const fetch = fakeFetch(message());
  await assert.rejects(chat(fetch, { apiKey: '' }), { kind: 'no_key', message: /ANTHROPIC_API_KEY is not set/ });
  assert.equal(fetch.calls.length, 0);
});

test('the request uses JSON-schema output, the configured model and refusal fallbacks', async () => {
  const fetch = fakeFetch(message());
  const result = await chat(fetch);

  const { url, init, body } = fetch.calls[0];
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['x-api-key'], FAKE_KEY);
  assert.equal(init.headers['anthropic-version'], '2023-06-01');
  assert.equal(init.headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.max_tokens, CLAUDE.maxTokens);
  assert.equal(body.system, 'SYSTEM');
  assert.deepEqual(body.messages, [{ role: 'user', content: 'USER' }]);
  assert.equal(body.fallbacks, 'default');
  assert.equal(body.output_config.effort, CLAUDE.effort);
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.doesNotMatch(JSON.stringify(body.output_config.format.schema), /"(minimum|maximum|minLength)"/);
  assert.equal(body.thinking, undefined, 'thinking cannot be turned off on this model, so it is not sent');

  assert.deepEqual(JSON.parse(result.text), EXTRACTED);
  assert.equal(result.model, 'claude-opus-5-5');
});

test('when a fallback model answered, its name is returned', async () => {
  const result = await chat(fakeFetch(message({ model: 'claude-opus-4-8' })));
  assert.equal(result.model, 'claude-opus-4-8');
});

test('a refusal is reported before reading the content', async () => {
  const fetch = fakeFetch(message({ text: '', stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' } }));
  await assert.rejects(chat(fetch), { kind: 'refused', message: 'Claude declined this request (cyber).' });
});

test('a reply cut off at max_tokens is not used', async () => {
  await assert.rejects(chat(fakeFetch(message({ text: '{"title":', stop_reason: 'max_tokens' }))), {
    kind: 'truncated',
    raw: '{"title":',
  });
});

test('API errors are explained without ever showing the key', async () => {
  const fetch = fakeFetch({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 401);
  await assert.rejects(chat(fetch), (err) => {
    assert.equal(err.kind, 'api');
    assert.match(err.message, /401: ANTHROPIC_API_KEY was not accepted/);
    assert.doesNotMatch(err.message, new RegExp(FAKE_KEY));
    return true;
  });
  await assert.rejects(chat(fakeFetch({ type: 'error', error: { message: 'slow down' } }, 429)), /Too many requests/);
  await assert.rejects(chat(fakeFetch({ type: 'error', error: { message: 'overloaded' } }, 529)), /having trouble/);
});

test('no internet connection is explained', async () => {
  await assert.rejects(chat(fakeFetch(new TypeError('fetch failed'))), { kind: 'unavailable', message: /internet connection/ });
});

test('runTask can switch a task to Claude and labels the model', async () => {
  const fetch = fakeFetch(message());
  const result = await runTask('extract', { system: 'S', user: 'U', schema: EXTRACT_SCHEMA, provider: 'claude', apiKey: FAKE_KEY, fetch });
  assert.equal(result.model, 'claude/claude-opus-5-5');
  assert.deepEqual(result.data, EXTRACTED);
});
