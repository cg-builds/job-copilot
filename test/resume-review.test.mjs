import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RESUME } from '../src/config.mjs';
import {
  applySuggestions,
  checkResume,
  factFlags,
  isActionVerb,
  jobTarget,
  parseResume,
  placeholdersIn,
  redactContact,
  resumeProblem,
  reviewResume,
  reviseProblem,
  reviseSuggestions,
} from '../src/resume-review.mjs';

const example = (name) => readFileSync(new URL(`../examples/${name}.md`, import.meta.url), 'utf8');
const weak = example('resume-weak');
const strong = example('resume');
// Handwritten replies in Ollama's reply shape (see the _note in each file).
const recorded = (file) => JSON.parse(readFileSync(new URL(`./fixtures/ollama/${file}.json`, import.meta.url), 'utf8'));

// Answers every Ollama request with one recorded reply and keeps the request bodies.
function replay(file) {
  const fn = async (url, init) => {
    if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen3.8:27b', model: 'qwen3.8:27b' }] }));
    fn.requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify(recorded(file)), { status: 200 });
  };
  fn.requests = [];
  return fn;
}

// Answers a Claude request with the content of a recorded Ollama reply, in the Messages API shape.
function claudeReplay(file) {
  const fn = async (url, init) => {
    if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen3.8:27b', model: 'qwen3.8:27b' }] }));
    fn.requests.push(JSON.parse(init.body));
    const text = recorded(file).message.content;
    return new Response(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
  };
  fn.requests = [];
  return fn;
}

// ---- Reading the resume ----

test('lines are sorted into headings, bullets and text, each with its section', () => {
  const lines = parseResume(weak);
  const at = (n) => lines[n - 1];
  assert.deepEqual([at(1).kind, at(1).level, at(1).section], ['heading', 1, '']);
  assert.equal(at(3).section, '', 'the contact line sits above the first section');
  assert.deepEqual([at(9).kind, at(9).section], ['text', 'Summary']);
  assert.deepEqual([at(15).kind, at(15).text, at(15).section], ['bullet', 'Responsible for building websites for clients', 'Experience']);
});

test('pasted plain text with capital headings and round bullets is read the same way', () => {
  const lines = parseResume('ALEX KIM\nalex@example.com\n\nWORK EXPERIENCE\n• Built 3 apps\n\nSKILLS\n• Python');
  assert.deepEqual(lines.filter((l) => l.kind === 'heading').map((l) => [l.text, l.level]), [['ALEX KIM', 1], ['WORK EXPERIENCE', 2], ['SKILLS', 2]]);
  assert.equal(lines[1].section, '', 'the contact line under the name is not in a section');
  assert.deepEqual(lines.filter((l) => l.kind === 'bullet').map((l) => [l.text, l.section]), [['Built 3 apps', 'WORK EXPERIENCE'], ['Python', 'SKILLS']]);
});

test('action verbs are recognized in base, past and present forms', () => {
  for (const w of ['Built', 'Led', 'Migrated', 'Manages', 'fixes', 'Cut']) assert.ok(isActionVerb(w), w);
  for (const w of ['Responsible', 'I', 'Duties', 'The', 'Web']) assert.ok(!isActionVerb(w), w);
});

// ---- Rule checks ----

test('every planted problem in the weak resume is found, and nothing else', () => {
  const ids = checkResume(weak).map((i) => i.id);
  assert.deepEqual(ids, [
    'contact_phone',
    'pronoun-9',
    'passive-15', 'result-15',
    'pronoun-16', 'passive-16', 'result-16',
    'dash-17', 'passive-17', 'result-17',
    'result-18',
    'repeated_verb-built',
    'result-19',
    'long_bullet-20', 'result-20',
    'date_format-22',
    'passive-24', 'result-24',
    'date_first-25',
    'date_order-27',
    'passive-29', 'result-29',
    'references-35',
  ]);
});

test('the strong example resume only gets the missing phone and one result tip', () => {
  const issues = checkResume(strong);
  assert.deepEqual(issues.map((i) => [i.id, i.severity]), [['contact_phone', 'fix'], ['result-32', 'tip']]);
});

test('em dashes, personal details and long resumes are flagged', () => {
  const resume = `# A B\na@example.com · 555 123 4567\n\n## Summary\n\nWeb developer — fast.\nDate of birth: 1990\n\n## Experience\n\n- ${'Built sites '.repeat(400)}`;
  const rules = checkResume(resume).map((i) => i.rule);
  for (const rule of ['em_dash', 'personal', 'length', 'long_bullet']) assert.ok(rules.includes(rule), rule);
  assert.ok(!rules.includes('contact_phone') && !rules.includes('contact_email'));
});

test('the repeated verb issue names every line that uses it', () => {
  const issue = checkResume(weak).find((i) => i.rule === 'repeated_verb');
  assert.deepEqual(issue.lines, [18, 19, 20]);
  assert.match(issue.message, /"Built" starts 3 bullets/);
});

test('date ranges between digits are not taken for dashes used as punctuation', () => {
  const rules = checkResume('# A\n\n## Experience\n\n### Dev, Shop (2016 - 2018)\n\n- Built 2 stores').map((i) => i.rule);
  assert.ok(!rules.includes('dash'));
});

// ---- Input checks ----

test('empty, oversized and binary input is refused in plain words', () => {
  assert.match(resumeProblem(''), /empty/);
  assert.match(resumeProblem(42), /must be text/);
  assert.match(resumeProblem('x'.repeat(RESUME.maxChars + 1)), /limit is/);
  assert.match(resumeProblem('PK\u0003\u0004word/document.xml'), /control characters/);
  assert.equal(resumeProblem(weak), null);
  assert.equal(resumeProblem(weak.replace(/\n/g, '\r\n')), null, 'Windows line endings are fine');
});

test('answers sent back are checked before any model call', () => {
  const item = { id: 'r1', original: 'a', rewrite: 'b [number]', question: 'How many?', answer: '6' };
  assert.equal(reviseProblem([item]), null);
  assert.match(reviseProblem([]), /at least one/);
  assert.match(reviseProblem([item, item]), /listed twice/);
  assert.match(reviseProblem([{ ...item, answer: '  ' }]), /empty/);
  assert.match(reviseProblem([{ ...item, answer: 'x'.repeat(501) }]), /longer than 500/);
  assert.match(reviseProblem([{ id: 'r1' }]), /needs id, original/);
});

// ---- Privacy ----

test('contact details are replaced before a resume goes to Claude', () => {
  const out = redactContact(strong);
  assert.deepEqual(out.split('\n').slice(0, 3), ['# [name]', '', 'Riverton, NY · [email] · [link]']);
  assert.ok(!out.includes('Jordan Avery') && !out.includes('@example.com'));
  assert.ok(out.includes('- Built and maintained 30+ client sites on custom block themes'), 'the body is unchanged');
  assert.equal(redactContact('# A Person\nCall 845-555-0134 or 12 Main Street'), '# [name]\nCall [phone] or [address]');
});

// ---- The fact guard ----

test('a rewrite may not bring in numbers or names the resume and answers do not have', () => {
  const flags = factFlags('Cut load time by 40% across 12 Shopify stores, using WooCommerce', [weak]);
  assert.deepEqual(flags.map((f) => [f.kind, f.value]), [['number', '40'], ['number', '12'], ['term', 'Shopify']]);
  assert.deepEqual(factFlags('Built 40 websites for Bright Harbor Agency clients', [weak, 'about 40']), []);
  assert.deepEqual(factFlags('Built [number] websites. Shipped them on time', [weak]), [], 'placeholders and sentence starts are skipped');
});

test('placeholders are found, but Markdown links are not placeholders', () => {
  assert.deepEqual(placeholdersIn('Built [number] sites, cut time by [percent] and [number] more'), ['[number]', '[percent]']);
  assert.deepEqual(placeholdersIn('See [my site](https://example.com)'), []);
  // Long ones a live Qwen run wrote, which the first, 30-character pattern missed.
  assert.deepEqual(placeholdersIn('Developed a plugin, including [search or retrieval feature if applicable]'), ['[search or retrieval feature if applicable]']);
  assert.deepEqual(placeholdersIn('Maintained the store ([TypeScript or other stack detail])'), ['[TypeScript or other stack detail]']);
  assert.deepEqual(factFlags('Optimized pages. [Model evaluation or structured testing experience]', [weak]), [], 'words inside a placeholder are not flagged');
});

// ---- Model review ----

test('the review keeps suggestions on real lines, drops made-up and contact lines, and flags new facts', async () => {
  const fetch = replay('resume-weak.review');
  const r = await reviewResume({ resume: weak, fetch });

  assert.equal(r.model, 'ollama/qwen3.8:27b');
  assert.equal(r.redacted, false);
  assert.equal(r.dropped, 2, 'the made-up "Managed a team of 5" line and the contact line');
  assert.deepEqual(r.suggestions.map((s) => [s.id, s.line, s.rule]), [
    ['r1', 9, 'pronoun'],
    ['r2', 15, 'passive'],
    ['r3', 16, 'result'],
    ['r4', 17, 'passive'],
    ['r5', 20, 'length'],
    ['r6', 25, 'format'],
    ['r7', 37, 'format'],
  ]);

  const [r1, r2, , r4, r5, r6, r7] = r.suggestions;
  assert.deepEqual([r7.action, r7.rewrite, r7.question, r7.flags], ['remove', '', null, []]);
  assert.ok(r.suggestions.slice(0, 6).every((s) => s.action === 'rewrite'));
  assert.deepEqual(r1.placeholders, ['[number]']);
  assert.equal(r1.question, 'How many years have you worked as a web developer?');
  assert.deepEqual(r1.flags, [], 'WordPress and WooCommerce are in the skills line');
  assert.equal(r2.original, 'Responsible for building websites for clients');
  assert.ok(!r4.rewrite.includes('—'));
  assert.deepEqual(r.notes, ['r4: the model used an em dash; replaced with a comma.']);
  assert.deepEqual(r5.flags.map((f) => f.value), ['Chrome', 'Safari', 'Outlook']);
  assert.deepEqual([r6.flags, r6.question, r6.placeholders], [[], null, []]);
  assert.equal(r.issues.length, checkResume(weak).length);

  const sent = fetch.requests[0];
  assert.equal(sent.think, true);
  assert.match(sent.messages[1].content, /Sam Rivera/, 'local Qwen sees the whole resume');
  assert.match(sent.messages[1].content, /line 15 \("Responsible for building websites for clients"\): "Responsible for" is passive/);
  assert.match(sent.messages[0].content, /expert resume editor/);
});

test('a live recorded Qwen review maps every suggestion to a real line', async () => {
  const r = await reviewResume({ resume: weak, fetch: replay('resume-weak.review.live') });
  assert.equal(r.dropped, 0);
  assert.deepEqual(r.suggestions.map((s) => s.line), [9, 15, 16, 17, 18, 19, 20, 22, 24, 25, 29, 37]);
  assert.deepEqual(r.suggestions.filter((s) => s.action === 'remove').map((s) => s.original), ['References available upon request']);
  for (const s of r.suggestions) {
    assert.equal(s.original, parseResume(weak)[s.line - 1].text, s.id);
    if (s.placeholders.length) assert.ok(s.question, `${s.id} has a placeholder, so it asks a question`);
    assert.ok(!s.rewrite.includes('—'), `${s.id} has no em dash`);
  }
});

// ---- Tailoring to a job ----

const LUMENFIELD = { id: 3, title: null, company: null };
const LUMENFIELD_ANALYSIS = {
  fields: { title: 'AI Engineer', company: 'Lumenfield Labs' },
  requirements: [
    { requirement: 'Python', kind: 'required', status: 'missing', evidence: null, note: '' },
    { requirement: 'WordPress', kind: 'required', status: 'met', evidence: 'WordPress', note: '' },
    { requirement: 'Docker', kind: 'nice', status: 'partly', evidence: null, note: '' },
  ],
};

// The handwritten review with one more suggestion, as a review tailored to that job would return it.
function replayTailored() {
  const fn = async (url, init) => {
    if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen3.8:27b', model: 'qwen3.8:27b' }] }));
    fn.requests.push(JSON.parse(init.body));
    const reply = recorded('resume-weak.review');
    const data = JSON.parse(reply.message.content);
    data.suggestions.push({
      section: 'Skills',
      original: 'HTML, CSS, JavaScript, PHP, WordPress, WooCommerce',
      problem: 'The job asks for Docker, which the resume does not show.',
      rule: 'job_keyword',
      action: 'rewrite',
      rewrite: 'HTML, CSS, JavaScript, PHP, WordPress, WooCommerce, [Docker experience]',
      question: 'The job asks for Docker. Have you used it? If so, how?',
    });
    reply.message.content = JSON.stringify(data);
    return new Response(JSON.stringify(reply), { status: 200 });
  };
  fn.requests = [];
  return fn;
}

test('a job target keeps only the requirements the resume does not fully show', () => {
  assert.deepEqual(jobTarget(LUMENFIELD, LUMENFIELD_ANALYSIS), {
    id: 3,
    title: 'AI Engineer',
    company: 'Lumenfield Labs',
    gaps: [
      { requirement: 'Python', kind: 'required', status: 'missing' },
      { requirement: 'Docker', kind: 'nice', status: 'partly' },
    ],
  });
  assert.deepEqual(jobTarget({ id: 4, title: 'Developer', company: null }, { fields: {}, requirements: [] }), { id: 4, title: 'Developer', company: null, gaps: [] });
});

test('a tailored review sends the job and its gaps, and marks the question for that job', async () => {
  const fetch = replayTailored();
  const r = await reviewResume({ resume: weak, fetch, target: jobTarget(LUMENFIELD, LUMENFIELD_ANALYSIS) });
  const sent = fetch.requests[0].messages[1].content;
  assert.match(sent, /Target job: AI Engineer at Lumenfield Labs\nRequirements the resume does not fully show yet \(ask about them, never add them\):\n- \[missing, required\] Python\n- \[partly, nice to have\] Docker$/);
  assert.deepEqual(r.job, { id: 3, title: 'AI Engineer', company: 'Lumenfield Labs' });
  const tailored = r.suggestions.at(-1);
  assert.deepEqual([tailored.rule, tailored.line, tailored.placeholders, tailored.flags], ['job_keyword', 33, ['[Docker experience]'], []]);

  const general = replay('resume-weak.review');
  assert.equal((await reviewResume({ resume: weak, fetch: general })).job, null);
  assert.ok(!general.requests[0].messages[1].content.includes('Target job'));
});

test('with Claude, contact details are removed from what is sent', async () => {
  const fetch = claudeReplay('resume-weak.review');
  const r = await reviewResume({ resume: weak, provider: 'claude', fetch, apiKey: 'test-key-not-real' });
  assert.equal(r.redacted, true);
  assert.equal(r.model, 'claude/claude-test');
  const sent = fetch.requests[0].messages[0].content;
  assert.ok(!sent.includes('Sam Rivera') && !sent.includes('sam.rivera@example.com'));
  assert.match(sent, /# \[name\]/);
  assert.equal(r.suggestions.length, 7, 'body lines still match after redaction');
});

test('a bad resume is refused before the model is called', async () => {
  const fetch = replay('resume-weak.review');
  await assert.rejects(reviewResume({ resume: '   ', fetch }), /empty/);
  assert.equal(fetch.requests.length, 0);
});

// ---- Second pass with answers ----

test('answers fill the placeholders, and a number that is not in the answer is flagged', async () => {
  const fetch = replay('resume-weak.revise');
  const items = [
    { id: 'r1', original: 'I am a hard working web developer who loves building websites and learning new things.', rewrite: 'Web developer with [number] years of experience building client websites in WordPress and WooCommerce.', question: 'How many years have you worked as a web developer?', answer: '6 years' },
    { id: 'r2', original: 'Responsible for building websites for clients', rewrite: 'Built [number] websites for Bright Harbor Agency clients', question: 'About how many client websites did you build?', answer: 'about 40' },
    { id: 'r3', original: 'I worked on making the sites faster', rewrite: 'Cut page load time on client sites by [percent]', question: 'By about how much did the sites get faster?', answer: 'not sure, maybe half' },
  ];
  const r = await reviseSuggestions({ resume: weak, items, fetch });

  assert.equal(fetch.requests[0].think, false);
  assert.match(fetch.requests[0].messages[1].content, /"answer": "about 40"/);
  assert.deepEqual(r.rewrites.map((w) => w.id), ['r1', 'r2', 'r3'], 'the extra r9 from the model is ignored');
  assert.deepEqual([r.rewrites[0].flags, r.rewrites[0].placeholders], [[], []]);
  assert.deepEqual(r.rewrites[1].flags.map((f) => [f.kind, f.value]), [['number', '45']]);
  assert.equal(r.rewrites[2].rewrite, items[2].rewrite, 'a line the model left out keeps the draft');
  assert.deepEqual(r.rewrites[2].flags.map((f) => f.kind), ['missing']);
  assert.deepEqual(r.rewrites[2].placeholders, ['[percent]']);
});

test('a "no" answer is not evidence, so a rewrite that adds the skill anyway is flagged', async () => {
  const items = [{ id: 'r1', original: 'HTML, CSS', rewrite: 'HTML, CSS, [Docker experience]', question: 'The job asks for Docker. Have you used it?', answer: 'No, I have not used Docker' }];
  const fetch = async () => {
    const reply = recorded('resume-weak.revise');
    reply.message.content = JSON.stringify({ rewrites: [{ id: 'r1', rewrite: 'HTML, CSS, Docker' }] });
    return new Response(JSON.stringify(reply), { status: 200 });
  };
  const no = await reviseSuggestions({ resume: weak, items, fetch });
  assert.deepEqual(no.rewrites[0].flags.map((f) => f.value), ['Docker']);
  const yes = await reviseSuggestions({ resume: weak, items: [{ ...items[0], answer: 'Yes, Docker for local WordPress sites' }], fetch });
  assert.deepEqual(yes.rewrites[0].flags, []);
});

test('the revise pass checks each fact against that item\'s own answer only', async () => {
  const items = [
    { id: 'r1', original: 'x', rewrite: 'Web developer with [number] years', question: 'Years?', answer: 'I have 45 sites' },
    { id: 'r2', original: 'y', rewrite: 'Built [number] websites', question: 'How many?', answer: 'about 40' },
  ];
  const r = await reviseSuggestions({ resume: weak, items, fetch: replay('resume-weak.revise') });
  assert.deepEqual(r.rewrites[0].flags.map((f) => f.value), ['6']);
  assert.deepEqual(r.rewrites[1].flags.map((f) => f.value), ['45'], 'the 45 in the other answer does not count');
});

// ---- Applying accepted edits ----

test('accepted edits replace their lines and keep bullet markers', () => {
  const { text, applied, problems } = applySuggestions(weak, [
    { id: 'r2', line: 15, original: 'Responsible for building websites for clients', text: 'Built 40 websites for Bright Harbor Agency clients' },
    { id: 'r1', line: 9, original: 'I am a hard working web developer who loves building websites and learning new things.', text: 'Web developer with 6 years of WordPress work.' },
  ]);
  assert.deepEqual([applied, problems], [['r2', 'r1'], []]);
  const rows = text.split('\n');
  assert.equal(rows[14], '- Built 40 websites for Bright Harbor Agency clients');
  assert.equal(rows[8], 'Web developer with 6 years of WordPress work.');
  assert.equal(rows.length, weak.split('\n').length);
});

test('a remove edit deletes its line and needs no new text', () => {
  const { text, applied, problems } = applySuggestions(weak, [{ id: 'r7', line: 37, original: 'References available upon request', remove: true }]);
  assert.deepEqual([applied, problems], [['r7'], []]);
  assert.ok(!text.includes('References available upon request'));
  assert.equal(text.split('\n').length, weak.split('\n').length - 1);
});

test('edits are found by their text when the line number moved, and bad edits are refused', () => {
  const moved = `\n\n${weak}`;
  const { text, applied, problems } = applySuggestions(moved, [
    { id: 'a', line: 15, original: 'Responsible for building websites for clients', text: 'Built websites for clients' },
    { id: 'b', line: 15, original: 'Responsible for building websites for clients', text: 'Built sites again' },
    { id: 'c', line: 9, original: 'Not in the resume', text: 'Anything' },
    { id: 'd', line: 16, original: 'I worked on making the sites faster', text: 'Cut load time by [percent]' },
    { id: 'e', line: 18, original: 'Built a booking plugin used by local businesses', text: '   ' },
  ]);
  assert.deepEqual(applied, ['a']);
  assert.equal(text.split('\n')[16], '- Built websites for clients');
  assert.deepEqual(problems.map((p) => [p.id, p.message]), [
    ['b', 'Line 17 was already changed by another suggestion.'],
    ['c', 'That line is no longer in the resume.'],
    ['d', 'Still has [percent]. Answer the question or edit the line first.'],
    ['e', 'The new line is empty.'],
  ]);
});
