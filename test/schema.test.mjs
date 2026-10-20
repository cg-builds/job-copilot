import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EXTRACT_SCHEMA, SCORE_SCHEMA } from '../src/analyze.mjs';
import { LlmError, forClaude, parseReply, validate } from '../src/llm/schema.mjs';

const fixture = (name) =>
  JSON.parse(JSON.parse(readFileSync(new URL(`./fixtures/ollama/${name}.json`, import.meta.url), 'utf8')).message.content);

test('recorded replies match their schemas', () => {
  assert.deepEqual(validate(EXTRACT_SCHEMA, fixture('ai-engineer-lumenfield.extract')), []);
  assert.deepEqual(validate(SCORE_SCHEMA, fixture('ai-engineer-lumenfield.score')), []);
});

test('nullable fields accept null and their own type only', () => {
  const reply = { ...fixture('ai-engineer-lumenfield.extract'), salary_min: null, location: null };
  assert.deepEqual(validate(EXTRACT_SCHEMA, reply), []);
  assert.deepEqual(validate(EXTRACT_SCHEMA, { ...reply, salary_min: '130k' }), ['$.salary_min: does not match any allowed shape']);
});

test('every kind of mistake is reported with its path', () => {
  const reply = fixture('ai-engineer-lumenfield.score');
  const { fit_score: _dropped, ...withoutScore } = reply;
  assert.deepEqual(validate(SCORE_SCHEMA, withoutScore), ['$.fit_score: missing']);
  assert.deepEqual(validate(SCORE_SCHEMA, { ...reply, fit_score: 150 }), ['$.fit_score: must be at most 100']);
  assert.deepEqual(validate(SCORE_SCHEMA, { ...reply, fit_score: 72.5 }), ['$.fit_score: expected integer, got number']);
  assert.deepEqual(validate(SCORE_SCHEMA, { ...reply, mood: 'great' }), ['$.mood: not allowed']);
  assert.deepEqual(validate(SCORE_SCHEMA, { ...reply, summary: '  ' }), ['$.summary: must have at least 1 characters']);

  const requirements = reply.requirements.map((r, i) => (i === 1 ? { ...r, status: 'sort of' } : r));
  assert.deepEqual(validate(SCORE_SCHEMA, { ...reply, requirements }), [
    '$.requirements[1].status: must be one of "met", "partly", "missing"',
  ]);
});

test('replies that are not JSON are reported, not thrown', () => {
  const { data, errors } = parseReply('Sure! Here is the JSON:', SCORE_SCHEMA);
  assert.equal(data, null);
  assert.match(errors[0], /^not valid JSON/);
});

test('limits Claude rejects are removed, property names are kept', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      minimum: { type: 'integer', minimum: 0, maximum: 9 },
      list: { type: 'array', items: { type: 'string', minLength: 1 } },
      maybe: { anyOf: [{ type: 'number', minimum: 1 }, { type: 'null' }] },
    },
  };
  assert.deepEqual(forClaude(schema), {
    type: 'object',
    additionalProperties: false,
    properties: {
      minimum: { type: 'integer' },
      list: { type: 'array', items: { type: 'string' } },
      maybe: { anyOf: [{ type: 'number' }, { type: 'null' }] },
    },
  });
  assert.doesNotMatch(JSON.stringify(forClaude(SCORE_SCHEMA)), /"(minimum|maximum|minLength)"/);
  assert.match(JSON.stringify(SCORE_SCHEMA), /"maximum"/, 'the original schema is not changed');
});

test('LlmError carries its kind and the raw reply', () => {
  const err = new LlmError('bad', { kind: 'invalid_reply', raw: '{}', details: ['x'] });
  assert.equal(err.name, 'LlmError');
  assert.equal(err.kind, 'invalid_reply');
  assert.equal(err.raw, '{}');
  assert.deepEqual(err.details, ['x']);
});
