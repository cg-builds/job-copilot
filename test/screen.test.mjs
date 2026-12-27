import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_EXAMPLES_DIR, loadProfile } from '../src/profile.mjs';
import { codeExclude, dropReason, onsiteAway, screenPosting, screenPrompt, seniorTitle, settleScreening } from '../src/screen.mjs';
import { OLLAMA_PC } from '../src/config.mjs';

const profile = loadProfile({ dataDir: DEFAULT_EXAMPLES_DIR });
const posting = readFileSync(new URL('../examples/postings/wordpress-developer-cedar-quill.md', import.meta.url), 'utf8');
const envelope = JSON.parse(readFileSync(new URL('./fixtures/ollama/screen-cedar-quill.json', import.meta.url), 'utf8'));
const reply = JSON.parse(envelope.message.content);
const settle = (r = reply, title = 'WordPress Developer') => settleScreening(r, { posting, resume: profile.resume, title });

test('every quote is checked, and the verdict comes from what holds up, not from the model', () => {
  const s = settle();
  assert.equal(s.modelVerdict, 'meets_all');
  assert.equal(s.verdict, 'drop', 'hybrid in Riverton is not near Hyde Park');
  assert.deepEqual(s.excludes, [{ rule: 'location', quote: 'Hybrid: Riverton, NY office two days a week' }]);
  assert.match(s.checks.join('\n'), /Travel over 10%: not counted, the quote gives no share of time for travel/);
  assert.match(s.checks.join('\n'), /Needs a security clearance: not counted, the quote is not in the posting/);

  assert.deepEqual(s.duties.map((d) => [d.duty, d.status]), [
    ['Build custom block themes', 'done'],
    ['Maintain WooCommerce stores', 'done'],
    ['Keep sites fast and accessible', 'done'],
    ['Mentor a junior developer', 'new'],
  ]);
  assert.equal(s.duties[0].resumeQuote, 'Built and maintained 30+ client sites on custom block themes', 'shown without the bullet');
  assert.match(s.checks.join('\n'), /"Mentor a junior developer": counted as new, the quoted resume line is not in the resume/);
  assert.match(s.checks.join('\n'), /"Run the agency's podcast": left out, the quoted line is not in the posting/);
  assert.deepEqual(s.wishlist.map((w) => w.item), ['Four years of WordPress', 'Headless WordPress'], 'years never count as a missing duty');
  assert.doesNotMatch(s.reason, /—/);
  assert.deepEqual(dropReason(s), { reason: 'On-site or hybrid away from Hyde Park, NY', quote: 'Hybrid: Riverton, NY office two days a week' });
});

test('without an exclude, 1 to 3 new duties are one gap and 4 are a drop', () => {
  const remote = { ...reply, excludes: [] };
  assert.equal(settle(remote).verdict, 'one_gap');
  const newOnes = (names) => ({ ...remote, duties: remote.duties.map((d) => (names.includes(d.duty) ? { ...d, status: 'new', resume_quote: null } : d)) });
  assert.equal(settle(newOnes(['Keep sites fast and accessible'])).verdict, 'one_gap', 'two new');
  assert.equal(settle(newOnes(['Keep sites fast and accessible', 'Maintain WooCommerce stores'])).verdict, 'one_gap', 'three new');
  const s = settle(newOnes(['Keep sites fast and accessible', 'Maintain WooCommerce stores', 'Build custom block themes']));
  assert.equal(s.verdict, 'drop', 'four new');
  assert.equal(dropReason(s).reason, '4 duties your resume does not show');
  const allDone = { ...remote, duties: remote.duties.filter((d) => d.duty !== 'Mentor a junior developer') };
  assert.equal(settle(allDone).verdict, 'meets_all');
});

test('the prompt states the same drop line as the code', () => {
  const p = screenPrompt();
  assert.match(p, /4 or more duties are new; "one_gap" when 1 to 3 duties are new/);
  assert.doesNotMatch(p, /\{\{/);
});

test('travel counts only over 10%, and an office near home is fine', () => {
  const text = `${posting}\nTravel up to 25% to client sites.\nTravel about 10% of the time.\nHybrid in our Poughkeepsie office, 2 days a week.`;
  const run = (excludes) => settleScreening({ ...reply, excludes }, { posting: text, resume: profile.resume, title: 'WordPress Developer' });
  assert.deepEqual(run([{ rule: 'travel', quote: 'Travel up to 25% to client sites.' }]).excludes.map((e) => e.rule), ['travel']);
  assert.deepEqual(run([{ rule: 'travel', quote: 'Travel about 10% of the time.' }]).excludes, []);
  assert.deepEqual(run([{ rule: 'location', quote: 'Hybrid in our Poughkeepsie office, 2 days a week.' }]).excludes, []);
});

test('too few checkable duties keep the stricter verdict', () => {
  const s = settle({ ...reply, excludes: [], verdict: 'one_gap', duties: reply.duties.slice(0, 2) });
  assert.equal(s.verdict, 'one_gap');
  assert.match(s.checks.join('\n'), /Only 2 of the duties could be checked/);
});

test('a senior title is dropped in code without asking the model', async () => {
  assert.equal(seniorTitle('Sr. Solutions Engineer'), 'Sr');
  assert.equal(seniorTitle('Leadership Coordinator'), null, 'whole words only');
  let asked = 0;
  const s = await screenPosting({ job: { title: 'Staff Implementation Manager', company: 'X', description: posting }, profile, fetch: async () => (asked++, new Response('{}')) });
  assert.equal(asked, 0);
  assert.equal(s.verdict, 'drop');
  assert.deepEqual(s.excludes, [{ rule: 'seniority', quote: 'Staff Implementation Manager' }]);
  assert.equal(s.model, 'code');
});

test('screening uses only the PC model, and says so when it is off', async () => {
  const calls = [];
  const up = async (url, init) => {
    calls.push(url);
    if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen3.8:27b' }] }));
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'qwen3.8:27b');
    assert.ok(body.format.properties.duties, 'the screening schema is sent');
    assert.match(body.messages[0].content, /within a daily commute of Hyde Park, NY/);
    assert.match(body.messages.at(-1).content, /Mentor a junior developer/, 'the whole posting is read');
    return new Response(JSON.stringify(envelope));
  };
  const s = await screenPosting({ job: { title: 'WordPress Developer', company: 'Cedar & Quill Agency', description: posting }, profile, fetch: up });
  assert.equal(s.verdict, 'drop');
  assert.equal(s.model, 'ollama/qwen3.8:27b');
  assert.ok(calls.every((u) => u.startsWith(`${OLLAMA_PC.url}/`)), 'never the server model');

  const down = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(screenPosting({ job: { title: 'WordPress Developer', description: posting }, profile, fetch: down }), { kind: 'unavailable' });
});

test('Member of Technical Staff is not a senior title; Staff on its own still is', () => {
  assert.equal(seniorTitle('Member of Technical Staff (Software Engineer, Privacy)'), null);
  assert.equal(seniorTitle('Members of the Technical Staff, Applied AI'), null);
  assert.equal(seniorTitle('Staff Solutions Engineer'), 'Staff');
  assert.equal(seniorTitle('Member of Technical Staff, Senior'), 'Senior');
});

test('a workplace line asking for an office away from home drops the job in code, even when the location says remote', async () => {
  const sierraLike = 'Solutions Engineer\nLocation: Riverton, OH; US - Remote; Lakeport, CA\nWorkplace: On-site\n\nYou will run demos.';
  assert.equal(onsiteAway({ text: sierraLike }), 'Workplace: On-site');
  assert.equal(onsiteAway({ text: 'Location: Remote\nWorkplace: Hybrid\nWork.' }), 'Workplace: Hybrid');
  assert.equal(onsiteAway({ text: 'Workplace type: In-office (Austin)' }), 'Workplace type: In-office (Austin)');
  assert.equal(onsiteAway({ text: 'Location: Poughkeepsie, NY\nWorkplace: Hybrid' }), null, 'near home is fine');
  assert.equal(onsiteAway({ text: 'Workplace: Hybrid', location: 'Kingston, NY' }), null, 'the job location counts too');
  assert.equal(onsiteAway({ text: 'Location: Remote\nWorkplace: Remote' }), null);
  assert.equal(onsiteAway({ text: 'We value a hybrid of skills. Lunch when working onsite.' }), null, 'only a workplace line counts, not prose');

  let asked = 0;
  const s = await screenPosting({ job: { title: 'Solutions Engineer', company: 'X', description: sierraLike }, profile, fetch: async () => (asked++, new Response('{}')) });
  assert.equal(asked, 0, 'no model call');
  assert.equal(s.verdict, 'drop');
  assert.deepEqual(s.excludes, [{ rule: 'onsite_away', quote: 'Workplace: On-site' }]);
  assert.match(dropReason(s).reason, /workplace line says on-site or hybrid, away from Hyde Park/);
  assert.equal(codeExclude({ title: 'Solutions Engineer', description: 'Location: Remote - US\nWorkplace: Remote' }), null);
});
