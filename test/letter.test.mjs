import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyzePosting } from '../src/analyze.mjs';
import { addJob, getLetter, latestLetter, openDb, saveLetter, updateLetter } from '../src/db.mjs';
import { LlmError } from '../src/llm/schema.mjs';
import { claimFlags, countWords, draftLetter, recheckFlags, resumeName, styleFlags } from '../src/letter.mjs';
import { DEFAULT_EXAMPLES_DIR, loadProfile } from '../src/profile.mjs';

const profile = loadProfile({ dataDir: DEFAULT_EXAMPLES_DIR });
const POSTINGS = ['ai-engineer-lumenfield', 'wordpress-developer-cedar-quill', 'fullstack-northwind-long'];
// What the recorded drafts really produced: the Northwind one joins "WCAG 2.1 AA" from the skills line
// to a quote from the experience line, and the number check catches it.
const EXPECTED_FLAGS = { 'fullstack-northwind-long': [['c1', 'claim', /number 2.1 is not in the resume line/]] };
const posting = (name) => readFileSync(new URL(`../examples/postings/${name}.md`, import.meta.url), 'utf8');
const recorded = (file) => JSON.parse(readFileSync(new URL(`./fixtures/ollama/${file}.json`, import.meta.url), 'utf8'));
const taskOf = (body) => (body.format.properties.claims ? 'letter' : body.format.properties.fit_score ? 'score' : 'extract');

// Answers Ollama requests with the recorded reply for each task. editLetter can change the recorded
// letter JSON first (to simulate a model mistake); every request body is kept in fn.requests.
function replay(name, { editLetter, raw } = {}) {
  const fn = async (url, init) => {
    if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen3.8:27b', model: 'qwen3.8:27b' }] }));
    const body = JSON.parse(init.body);
    const task = taskOf(body);
    fn.requests.push({ task, body });
    const reply = recorded(`${name}.${task}`);
    if (task === 'letter' && raw !== undefined) reply.message.content = raw;
    else if (task === 'letter' && editLetter) reply.message.content = JSON.stringify(editLetter(JSON.parse(reply.message.content)));
    return new Response(JSON.stringify(reply), { status: 200 });
  };
  fn.requests = [];
  return fn;
}

async function draft(name, options) {
  const job = { id: 1, title: null, company: null, description: posting(name) };
  const analysis = await analyzePosting({ posting: job.description, profile, fetch: replay(name) });
  const fetch = replay(name, options);
  const letter = await draftLetter({ profile, job, analysis, fetch });
  return { letter, analysis, fetch };
}

// ---- Checks that need no model ----

test('words are counted the way a reader would', () => {
  assert.equal(countWords('Dear team,\n\nI built 30+ sites.  -  Thanks!'), 7);
  assert.equal(countWords('   '), 0);
});

test('the signature name comes from the resume heading', () => {
  assert.equal(resumeName(profile.resume), 'Jordan Avery');
  assert.equal(resumeName('No heading here'), '');
});

test('em dashes, dashes used as punctuation and long letters are flagged', () => {
  assert.deepEqual(styleFlags('Dear team,\n\nI build well-tested sites (2018-2021).\n\nThanks'), []);
  const flags = styleFlags(`I ship sites — fast — and I care - a lot – really.\n\n${'word '.repeat(350)}`);
  assert.deepEqual(flags.map((f) => f.kind), ['em_dash', 'dash', 'length']);
  assert.match(flags[0].message, /^2 em dashes/);
  assert.match(flags[1].message, /^2 dashes used as punctuation/);
  assert.match(flags[2].message, /^360 words, over the 350 word limit by 10/);
  assert.ok(flags.every((f) => f.source === 'style'));
  assert.deepEqual(styleFlags('one two three', 2).map((f) => f.kind), ['length']);
});

test('claims whose resume line is missing, or whose numbers grow, are flagged', () => {
  const resume = profile.resume;
  const claims = [
    { claim: 'I built 30+ client sites', resume_quote: 'Built and maintained 30+ client sites on custom block themes' },
    { claim: 'I led a team of 9 developers', resume_quote: 'Led a team of 9 developers' },
    { claim: 'I built 40 client sites', resume_quote: 'Built and maintained 30+ client sites on custom block themes' },
  ];
  const body = 'I built 30+ client sites. I led a team of 9 developers. You have 250 customers. I built 40 client sites.';
  const flags = claimFlags(claims, { resume, posting: 'We serve 250 customers.', body });
  assert.deepEqual(
    flags.map((f) => [f.id, f.kind, f.claim ?? f.number]),
    [
      ['c1', 'claim', 'I led a team of 9 developers'],
      ['c2', 'claim', 'I built 40 client sites'],
      ['n1', 'number', '9'],
      ['n2', 'number', '40'],
    ],
  );
  assert.match(flags[0].message, /not in the resume/);
  assert.match(flags[1].message, /number 40 is not in the resume line/);
  assert.ok(flags.every((f) => f.source === 'draft' && f.confirmed === false));
});

test('saving keeps draft flags, redoes style checks, and confirmations can be given and taken back', () => {
  const flags = [
    { id: 'c1', source: 'draft', kind: 'claim', confirmed: false, claim: 'x', quote: 'y', message: 'm' },
    { id: 'd-em-dash', source: 'draft', kind: 'note', confirmed: true, message: 'n' },
    { id: 's-length', source: 'style', kind: 'length', message: 'old' },
  ];
  const confirmed = recheckFlags(flags, 'Short — letter', ['c1']);
  assert.deepEqual(confirmed.map((f) => [f.id, f.confirmed]), [['c1', true], ['d-em-dash', true], ['s-em-dash', undefined]]);
  const kept = recheckFlags(confirmed, 'Short letter');
  assert.deepEqual(kept.map((f) => [f.id, f.confirmed]), [['c1', true], ['d-em-dash', true]]);
  const takenBack = recheckFlags(kept, 'Short letter', []);
  assert.deepEqual(takenBack.map((f) => [f.id, f.confirmed]), [['c1', false], ['d-em-dash', true]]);
});

// ---- Drafts from recorded local-model replies ----

for (const name of POSTINGS) {
  test(`recorded letter for ${name} is checked against the resume`, async () => {
    const { letter, fetch } = await draft(name);
    const reply = JSON.parse(recorded(`${name}.letter`).message.content);

    assert.deepEqual(fetch.requests.map((r) => r.task), ['letter']);
    const sent = fetch.requests[0].body;
    assert.match(sent.messages[0].content, /only facts from their resume/);
    assert.match(sent.messages[1].content, /<resume>[\s\S]*Jordan Avery[\s\S]*<\/resume>/);
    assert.match(sent.messages[1].content, /Gaps \(do not claim these\)/);
    assert.equal(sent.think, true);

    assert.equal(letter.model, 'ollama/qwen3.8:27b');
    assert.ok(letter.body.startsWith(reply.greeting.trim()));
    assert.ok(letter.body.endsWith(`${reply.sign_off.trim()}\nJordan Avery`));
    for (const p of reply.paragraphs) assert.ok(letter.body.includes(p.trim()), 'no paragraph is dropped');
    assert.doesNotMatch(letter.body, /—/);
    assert.ok(reply.claims.length >= 3, 'the model lists its claims');
    const expected = EXPECTED_FLAGS[name] ?? [];
    assert.deepEqual(letter.flags.map((f) => [f.id, f.kind]), expected.map(([id, kind]) => [id, kind]), JSON.stringify(letter.flags));
    expected.forEach(([, , message], i) => assert.match(letter.flags[i].message, message));
    assert.ok(countWords(letter.body) <= 350);
  });
}

test('an unsupported claim and an em dash are flagged, never removed', async () => {
  const { letter } = await draft('ai-engineer-lumenfield', {
    editLetter: (r) => ({
      ...r,
      paragraphs: [...r.paragraphs.slice(0, -1), 'I also led a team of 9 engineers at Google — and loved it.', r.paragraphs.at(-1)],
      claims: [...r.claims, { claim: 'I led a team of 9 engineers at Google', resume_quote: 'Led 9 engineers at Google' }],
    }),
  });
  assert.match(letter.body, /I also led a team of 9 engineers at Google, and loved it\./, 'kept, with the em dash replaced');
  const byKind = Object.groupBy(letter.flags, (f) => f.kind);
  assert.equal(byKind.claim.length, 1);
  assert.equal(byKind.claim[0].claim, 'I led a team of 9 engineers at Google');
  assert.equal(byKind.claim[0].quote, 'Led 9 engineers at Google');
  assert.deepEqual(byKind.number.map((f) => f.number), ['9']);
  assert.match(byKind.note[0].message, /1 em dash; replaced with commas/);
  assert.equal(byKind.em_dash, undefined, 'the shown draft has no em dashes left');
});

test('a reply that fails validation twice raises an error with the raw reply', async () => {
  const name = 'ai-engineer-lumenfield';
  const job = { id: 1, title: null, company: null, description: posting(name) };
  const analysis = await analyzePosting({ posting: job.description, profile, fetch: replay(name) });
  const fetch = replay(name, { raw: '{"greeting": "Hi"}' });
  await assert.rejects(draftLetter({ profile, job, analysis, fetch }), (err) => {
    assert.ok(err instanceof LlmError);
    assert.equal(err.kind, 'invalid_reply');
    assert.equal(err.raw, '{"greeting": "Hi"}');
    return true;
  });
  assert.equal(fetch.requests.length, 4, 'one retry on the desktop PC, then one on the server');
});

// ---- Storage ----

test('redrafting keeps earlier letters; edits move edited_at and updated_at', () => {
  const db = openDb(':memory:');
  const jobId = addJob(db, { description: posting('ai-engineer-lumenfield') });
  const first = saveLetter(db, jobId, { model: 'ollama/qwen3.8:27b', body: 'Draft one', flags: [] });
  const second = saveLetter(db, jobId, { model: 'ollama/qwen3.8:27b', body: 'Draft two', flags: [{ id: 'c1', source: 'draft', kind: 'claim', confirmed: false }] });
  assert.equal(latestLetter(db, jobId).id, second);
  assert.equal(getLetter(db, first).body, 'Draft one', 'the earlier draft stays');
  assert.equal(db.prepare('SELECT count(*) AS n FROM letters WHERE job_id = ?').get(jobId).n, 2);

  const old = '2026-01-01T00:00:00Z';
  db.prepare('UPDATE letters SET created_at = ?, updated_at = ? WHERE id = ?').run(old, old, second);
  let letter = updateLetter(db, second, { body: 'Draft two', flags: [{ id: 'c1', source: 'draft', kind: 'claim', confirmed: true }] });
  assert.equal(letter.editedAt, null, 'confirming a flag is not an edit');
  assert.notEqual(letter.updatedAt, old);
  assert.equal(letter.flags[0].confirmed, true);

  letter = updateLetter(db, second, { body: 'Draft two, edited', flags: letter.flags });
  assert.equal(letter.body, 'Draft two, edited');
  assert.ok(letter.editedAt > old);
  assert.equal(letter.createdAt, old);
  assert.equal(letter.model, 'ollama/qwen3.8:27b');
});
