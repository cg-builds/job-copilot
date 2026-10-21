import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyzePosting, cleanQuote, inHybridArea, plain, quoteFound, trimPosting } from '../src/analyze.mjs';
import { addJob, latestAnalysis, openDb, saveAnalysis } from '../src/db.mjs';
import { DEFAULT_EXAMPLES_DIR, loadProfile } from '../src/profile.mjs';

const profile = loadProfile({ dataDir: DEFAULT_EXAMPLES_DIR });
const posting = (name) => readFileSync(new URL(`../examples/postings/${name}.md`, import.meta.url), 'utf8');
const recorded = (file) => JSON.parse(readFileSync(new URL(`./fixtures/ollama/${file}.json`, import.meta.url), 'utf8'));
const recordedData = (file) => JSON.parse(recorded(file).message.content);

// Answers Ollama requests with the recorded reply for each task. edit.extract / edit.score can
// change the recorded JSON first, to simulate a model mistake.
function replay(name, edit = {}) {
  const fn = async (url, init) => {
    const task = JSON.parse(init.body).format.properties.fit_score ? 'score' : 'extract';
    fn.calls.push(task);
    const reply = recorded(`${name}.${task}`);
    if (edit[task]) reply.message.content = JSON.stringify(edit[task](JSON.parse(reply.message.content)));
    return new Response(JSON.stringify(reply), { status: 200 });
  };
  fn.calls = [];
  return fn;
}

const analyze = (name, edit) => analyzePosting({ posting: posting(name), profile, fetch: replay(name, edit) });

test('boilerplate sections are trimmed, the job content is kept', () => {
  const { text, removed, truncated } = trimPosting(posting('fullstack-northwind-long'));
  assert.deepEqual(removed, ['Benefits', 'Perks', 'Equal Opportunity Employer', 'Reasonable accommodation', 'Applicant privacy notice']);
  assert.equal(truncated, false);
  assert.match(text, /Strong PHP and MySQL/);
  assert.match(text, /About us/);
  assert.doesNotMatch(text, /401\(k\)|without regard to|reasonable accommodation/i);
});

test('pay information survives trimming even inside a benefits section', () => {
  const text = 'Requirements\n- PHP\n\nBenefits and pay\n- Base salary $90,000 to $110,000\n\nPerks\n- Snacks';
  const trimmed = trimPosting(text);
  assert.match(trimmed.text, /\$90,000 to \$110,000/);
  assert.doesNotMatch(trimmed.text, /Snacks/);
  assert.deepEqual(trimmed.removed, ['Perks']);
});

test('very long postings are cut and flagged', () => {
  const trimmed = trimPosting(`Requirements\n${'- PHP and JavaScript\n'.repeat(50)}`, 200);
  assert.equal(trimmed.text.length, 200);
  assert.equal(trimmed.truncated, true);
});

test('quotes match despite bullets, Markdown and curly quotes', () => {
  const resume = '- **Back end:** PHP, MySQL\n### Senior Developer (2021 to present)\nI’m   careful';
  assert.equal(quoteFound('Back end: PHP, MySQL', resume), true);
  assert.equal(quoteFound('senior developer (2021 to present)', resume), true);
  assert.equal(quoteFound("I'm careful", resume), true);
  assert.equal(quoteFound('Python, Django', resume), false);
  assert.equal(quoteFound('', resume), false);
});

test('em dashes become commas in text CG reads', () => {
  assert.equal(plain('Not stated—cannot confirm'), 'Not stated, cannot confirm');
});

for (const name of ['ai-engineer-lumenfield', 'wordpress-developer-cedar-quill', 'fullstack-northwind-long']) {
  test(`recorded analysis of ${name} is complete and every quote checks out`, async () => {
    const fetch = replay(name);
    const a = await analyzePosting({ posting: posting(name), profile, fetch });
    const score = recordedData(`${name}.score`);

    assert.deepEqual(fetch.calls, ['extract', 'score']);
    assert.equal(a.fitScore, score.fit_score);
    assert.equal(a.requirements.length, score.requirements.length);
    assert.deepEqual(a.checks, []);
    for (const r of a.requirements.filter((r) => r.evidence)) assert.equal(r.evidenceFound, true, r.requirement);
    assert.doesNotMatch(JSON.stringify([a.summary, a.gaps]), /—/);
    assert.deepEqual(a.models, { extract: 'ollama/qwen3.8:27b', score: 'ollama/qwen3.8:27b' });
  });
}

test('the AI posting is tracked as AI with its stated salary', async () => {
  const a = await analyze('ai-engineer-lumenfield');
  assert.equal(a.track, 'ai');
  assert.equal(a.fields.salary_min, 130000);
  assert.equal(a.fields.salary_max, 155000);
  assert.equal(a.fields.salary_period, 'year');
  assert.equal(a.requirements.find((r) => r.requirement === 'Python').status, 'missing');
});

test('postings without pay or a clear location leave those fields empty', async () => {
  const a = await analyze('fullstack-northwind-long');
  assert.equal(a.track, 'wordpress');
  assert.equal(a.fields.location, null);
  assert.equal(a.fields.salary_text, null);
  assert.equal(a.fields.salary_min, null);
  assert.ok(a.trimmed.removed.includes('Benefits'));
});

test('a resume quote the model made up is flagged', async () => {
  const a = await analyze('ai-engineer-lumenfield', {
    score: (s) => ({
      ...s,
      requirements: s.requirements.map((r) => (r.requirement === 'Python' ? { ...r, status: 'met', evidence: 'Led a team of 12 Python engineers' } : r)),
    }),
  });
  const python = a.requirements.find((r) => r.requirement === 'Python');
  assert.equal(python.evidenceFound, false);
  assert.deepEqual(a.checks, ['"Python": the quoted resume line was not found in the resume.']);
});

test('resume quotes are shown without Markdown, checked against the raw quote', async () => {
  const raw = 'Back end:** PHP, MySQL, REST APIs, Node.js';
  const a = await analyze('ai-engineer-lumenfield', {
    score: (s) => ({ ...s, requirements: s.requirements.map((r, i) => (i === 0 ? { ...r, status: 'met', evidence: raw } : r)) }),
  });
  const first = a.requirements[0];
  assert.equal(first.evidence, 'Back end: PHP, MySQL, REST APIs, Node.js');
  assert.equal(first.evidenceRaw, raw);
  assert.equal(first.evidenceFound, true);
  assert.deepEqual(a.checks, []);
});

test('cleanQuote drops bullets and emphasis but keeps snake_case', () => {
  assert.equal(cleanQuote('- **Tools:** Git, `WP-CLI`, _Docker_'), 'Tools: Git, WP-CLI, Docker');
  assert.equal(cleanQuote('* Wrote a wp_enqueue_script helper'), 'Wrote a wp_enqueue_script helper');
  assert.equal(cleanQuote('## Projects'), 'Projects');
});

test('a met requirement without a quote is flagged', async () => {
  const a = await analyze('wordpress-developer-cedar-quill', {
    score: (s) => ({ ...s, requirements: s.requirements.map((r, i) => (i === 0 ? { ...r, status: 'met', evidence: null } : r)) }),
  });
  assert.match(a.checks[0], /marked met without a resume quote/);
});

test('a salary that is not in the posting is dropped, never guessed', async () => {
  const guessed = await analyze('wordpress-developer-cedar-quill', {
    extract: (e) => ({ ...e, salary_text: '$95,000 per year', salary_min: 95000, salary_max: 95000, salary_period: 'year' }),
  });
  assert.equal(guessed.fields.salary_min, null);
  assert.deepEqual(guessed.checks, ['Salary removed: the quoted pay text is not in the posting.']);

  const unquoted = await analyze('wordpress-developer-cedar-quill', {
    extract: (e) => ({ ...e, salary_text: null, salary_min: 80000 }),
  });
  assert.equal(unquoted.fields.salary_min, null);
  assert.match(unquoted.checks[0], /without quoting the posting/);
});

test('the hybridNear area is matched by its state name, never inside other words', () => {
  const prefs = profile.preferences; // hybridNear "Riverton, NY"
  for (const place of ['Poughkeepsie, NY', 'New York City', 'NYC or remote', 'Brooklyn, New York']) assert.equal(inHybridArea(place, prefs), true, place);
  for (const place of ['Austin, TX', 'Sunnyvale, CA', 'York, PA', 'Remote']) assert.equal(inHybridArea(place, prefs), false, place);
  assert.equal(inHybridArea(null, prefs), null);
  assert.equal(inHybridArea('Austin, TX', { ...prefs, location: { ...prefs.location, hybridNear: null } }), null);
});

test('a hybrid or on-site job outside the hybridNear area is capped and says why', async () => {
  const recordedScore = recordedData('wordpress-developer-cedar-quill.score');
  const inArea = await analyze('wordpress-developer-cedar-quill');
  assert.equal(inArea.fitScore, recordedScore.fit_score, 'Riverton, NY is in the area');

  const hybrid = await analyze('wordpress-developer-cedar-quill', { extract: (e) => ({ ...e, location: 'Austin, TX' }) });
  assert.equal(hybrid.fitScore, 40);
  assert.equal(hybrid.gaps[0], 'Hybrid job outside NY');
  assert.deepEqual(hybrid.gaps.slice(1), recordedScore.gaps);

  const onsite = await analyze('wordpress-developer-cedar-quill', { extract: (e) => ({ ...e, location: 'Austin, TX', remote: 'onsite' }) });
  assert.equal(onsite.gaps[0], 'On-site job outside NY');

  const remote = await analyze('wordpress-developer-cedar-quill', { extract: (e) => ({ ...e, location: 'Austin, TX', remote: 'remote' }) });
  assert.equal(remote.fitScore, recordedScore.fit_score);

  const unknown = await analyze('wordpress-developer-cedar-quill', { extract: (e) => ({ ...e, location: null }) });
  assert.equal(unknown.fitScore, recordedScore.fit_score);
  assert.deepEqual(unknown.checks, ['Hybrid job with no location stated: check that it is in NY.']);
});

test('Ollama being down stops the analysis with a plain message', async () => {
  const down = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(analyzePosting({ posting: posting('ai-engineer-lumenfield'), profile, fetch: down }), {
    kind: 'unavailable',
    message: /Ollama is not running/,
  });
});

test('an analysis is saved with the job and read back', async () => {
  const db = openDb(':memory:');
  const text = posting('ai-engineer-lumenfield');
  const a = await analyze('ai-engineer-lumenfield');
  const jobId = addJob(db, { description: text });
  saveAnalysis(db, jobId, a);

  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  assert.equal(job.title, a.fields.title);
  assert.equal(job.company, 'Lumenfield Labs');
  assert.equal(db.prepare('SELECT source FROM job_sources WHERE job_id = ?').get(jobId).source, 'paste');

  const saved = latestAnalysis(db, jobId);
  assert.equal(saved.fitScore, a.fitScore);
  assert.equal(saved.track, 'ai');
  assert.equal(saved.model, 'ollama/qwen3.8:27b');
  assert.equal(saved.summary, a.summary);
  assert.deepEqual(saved.gaps, a.gaps);
  assert.deepEqual(saved.requirements, a.requirements);
  assert.equal(saved.fields.salary_max, 155000);
  assert.deepEqual(saved.fields.checks, []);
  assert.equal(latestAnalysis(db, 999), null);
});
