import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SCORE_SCHEMA } from '../src/analyze.mjs';
import { OLLAMA, TASKS } from '../src/config.mjs';
import { runTask } from '../src/llm/index.mjs';
import { checkOllama, ollamaChat } from '../src/llm/ollama.mjs';

const recorded = (name) => JSON.parse(readFileSync(new URL(`./fixtures/ollama/${name}.json`, import.meta.url), 'utf8'));

// A stand-in for fetch that records requests and answers with the given replies in order.
function fakeFetch(...replies) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const reply = replies[Math.min(calls.length, replies.length) - 1];
    if (reply instanceof Error) throw reply;
    return new Response(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
  fn.calls = calls;
  return fn;
}

const chat = (fetch, extra = {}) =>
  ollamaChat({ ...OLLAMA, system: 'SYSTEM', messages: [{ role: 'user', content: 'USER' }], schema: SCORE_SCHEMA, fetch, ...extra });

test('a chat request asks for structured output from the configured model', async () => {
  const fetch = fakeFetch({ body: recorded('ai-engineer-lumenfield.score') });
  const result = await chat(fetch, { think: true });

  assert.equal(fetch.calls[0].url, `${OLLAMA.url}/api/chat`);
  const body = fetch.calls[0].body;
  assert.equal(body.model, OLLAMA.model);
  assert.equal(body.stream, false);
  assert.equal(body.think, true);
  assert.deepEqual(body.format, SCORE_SCHEMA);
  assert.deepEqual(body.options, OLLAMA.options);
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'SYSTEM' },
    { role: 'user', content: 'USER' },
  ]);
  assert.equal(result.model, 'qwen3.8:27b');
  assert.equal(JSON.parse(result.text).fit_score, 72);
});

test('Ollama not running is explained in plain words', async () => {
  const fetch = fakeFetch(new TypeError('fetch failed'));
  await assert.rejects(chat(fetch), { kind: 'unavailable', message: /Ollama is not running at http:\/\/127\.0\.0\.1:11434/ });
});

test('a slow model times out with a clear message', async () => {
  const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  await assert.rejects(chat(fakeFetch(timeout), { timeoutMs: 2000 }), { kind: 'timeout', message: /within 2 seconds/ });
});

test('a model that is not pulled says how to pull it', async () => {
  const fetch = fakeFetch({ status: 404, body: { error: "model 'qwen3.8:27b' not found" } });
  await assert.rejects(chat(fetch), { kind: 'model_missing', message: /Run: ollama pull qwen3\.8:27b/ });
});

test('other Ollama errors and unreadable replies are reported', async () => {
  await assert.rejects(chat(fakeFetch({ status: 500, body: { error: 'out of memory' } })), {
    kind: 'api',
    message: /out of memory/,
  });
  await assert.rejects(chat(fakeFetch({ body: '<html>proxy</html>' })), { kind: 'api', message: /cannot read/ });
});

test('a reply cut off by the length limit is not used', async () => {
  const reply = recorded('ai-engineer-lumenfield.score');
  const fetch = fakeFetch({ body: { ...reply, done_reason: 'length', message: { ...reply.message, content: '{"requ' } } });
  await assert.rejects(chat(fetch), { kind: 'truncated', raw: '{"requ' });
});

test('checkOllama reports running, model installed or missing, and not running', async () => {
  const tags = { models: [{ name: 'qwen3.8:27b', model: 'qwen3.8:27b' }, { name: 'tiny:latest', model: 'tiny:latest' }] };
  assert.deepEqual(await checkOllama({ url: OLLAMA.url, model: 'qwen3.8:27b', fetch: fakeFetch({ body: tags }) }), {
    running: true,
    modelInstalled: true,
    message: 'Ollama is running with qwen3.8:27b.',
  });
  assert.equal((await checkOllama({ url: OLLAMA.url, model: 'tiny', fetch: fakeFetch({ body: tags }) })).modelInstalled, true);

  const missing = await checkOllama({ url: OLLAMA.url, model: 'other:7b', fetch: fakeFetch({ body: tags }) });
  assert.equal(missing.modelInstalled, false);
  assert.match(missing.message, /ollama pull other:7b/);

  const down = await checkOllama({ url: OLLAMA.url, model: 'qwen3.8:27b', fetch: fakeFetch(new TypeError('fetch failed')) });
  assert.equal(down.running, false);
  assert.match(down.message, /not running/);
});

// runTask: the shared retry logic, exercised through the default Ollama provider.

function withContent(content) {
  const reply = recorded('ai-engineer-lumenfield.score');
  return { body: { ...reply, message: { ...reply.message, content } } };
}

test('runTask uses the task settings and labels the model', async () => {
  const fetch = fakeFetch({ body: recorded('ai-engineer-lumenfield.score') });
  const result = await runTask('score', { system: 'S', user: 'U', schema: SCORE_SCHEMA, fetch });
  assert.equal(fetch.calls[0].body.think, TASKS.score.think);
  assert.equal(result.model, 'ollama/qwen3.8:27b');
  assert.equal(result.data.fit_score, 72);
});

test('a reply that breaks the schema is retried once with the errors', async () => {
  const good = recorded('ai-engineer-lumenfield.score');
  const bad = JSON.stringify({ ...JSON.parse(good.message.content), fit_score: 150 });
  const fetch = fakeFetch(withContent(bad), { body: good });

  const result = await runTask('score', { system: 'S', user: 'U', schema: SCORE_SCHEMA, fetch });
  assert.equal(fetch.calls.length, 2);
  assert.equal(result.data.fit_score, 72);
  const retryMessages = fetch.calls[1].body.messages;
  assert.deepEqual(retryMessages.slice(1, 3), [
    { role: 'user', content: 'U' },
    { role: 'assistant', content: bad },
  ]);
  assert.match(retryMessages[3].content, /\$\.fit_score: must be at most 100/);
});

test('a second bad reply gives up and keeps the raw reply', async () => {
  const fetch = fakeFetch(withContent('not json'), withContent('{"fit_score": 50}'));
  await assert.rejects(runTask('score', { system: 'S', user: 'U', schema: SCORE_SCHEMA, fetch }), (err) => {
    assert.equal(err.kind, 'invalid_reply');
    assert.equal(err.raw, '{"fit_score": 50}');
    assert.ok(err.details.includes('$.requirements: missing'));
    return true;
  });
  assert.equal(fetch.calls.length, 2);
});

test('runTask refuses unknown tasks and providers', async () => {
  await assert.rejects(runTask('dance', { system: 'S', user: 'U', schema: SCORE_SCHEMA }), /Unknown task/);
  await assert.rejects(runTask('score', { system: 'S', user: 'U', schema: SCORE_SCHEMA, provider: 'gpt' }), /Unknown provider/);
});
