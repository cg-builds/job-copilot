import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addJob, getJob, latestAnalysis, listInbox, listJobs, openDb, recordFetch, setInboxStatus } from '../src/db.mjs';
import { DEFAULT_EXAMPLES_DIR, loadProfile } from '../src/profile.mjs';
import { checkLimit, filterPosting, firstMatch, loadWatchlist, runSearch, summaryLines, validateWatchlist } from '../src/search.mjs';

const profile = loadProfile({ dataDir: DEFAULT_EXAMPLES_DIR });
const fixture = (path) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8');
const NOW = new Date('2026-10-20T12:00:00Z');
const hours = (h) => new Date(NOW.getTime() + h * 3600 * 1000);

const WATCHLIST = {
  companies: [
    { name: 'Lumenfield Labs', source: 'greenhouse', board: 'lumenfieldlabs' },
    { name: 'Cedar & Quill Agency', source: 'lever', board: 'cedarquill' },
    { name: 'No Such Co', source: 'greenhouse', board: 'nosuchboard' },
  ],
  searches: ['AI engineer'],
};

// Recorded source replies instead of the network.
function sources() {
  const fn = async (url) => {
    fn.urls.push(url);
    if (url.includes('/boards/lumenfieldlabs/')) return { status: 200, headers: {}, body: fixture('sources/greenhouse-lumenfieldlabs.json') };
    if (url.includes('/postings/cedarquill')) return { status: 200, headers: {}, body: fixture('sources/lever-cedarquill.json') };
    if (url.includes('/job-board/quarrystone')) return { status: 200, headers: {}, body: fixture('sources/ashby-quarrystone.json') };
    if (url.startsWith('https://remotive.com/')) return { status: 200, headers: {}, body: fixture('sources/remotive-search.json') };
    if (url.startsWith('https://api.adzuna.com/')) return { status: 200, headers: {}, body: fixture('sources/adzuna-search.json') };
    return { status: 404, headers: {}, body: '' };
  };
  fn.urls = [];
  return fn;
}

// Recorded local-model replies, picked by which fictional company the posting is from.
function model({ down = false } = {}) {
  const fn = async (url, init) => {
    if (down) throw new TypeError('fetch failed');
    const body = JSON.parse(init.body);
    const task = body.format.properties.fit_score ? 'score' : 'extract';
    const text = body.messages.at(-1).content;
    const name = /Lumenfield/.test(text) ? 'ai-engineer-lumenfield' : /Cedar & Quill/.test(text) ? 'wordpress-developer-cedar-quill' : 'fullstack-northwind-long';
    fn.calls.push(`${name}.${task}`);
    return new Response(fixture(`ollama/${name}.${task}.json`));
  };
  fn.calls = [];
  return fn;
}

function search(db, options = {}) {
  const sleeps = [];
  const run = runSearch({ db, profile, watchlist: WATCHLIST, get: sources(), env: {}, llmFetch: model(), now: () => NOW, sleep: async (ms) => sleeps.push(ms), ...options });
  return run.then((summary) => ({ summary, sleeps }));
}

test('keywords match whole words and simple plurals', () => {
  assert.equal(firstMatch('We build RAG pipelines', ['RAG']), 'RAG');
  assert.equal(firstMatch('object storage and drag and drop', ['RAG']), null);
  assert.equal(firstMatch('Experience with LLMs', ['LLM']), 'LLM');
  assert.equal(firstMatch('front-end work', ['front-end']), 'front-end');
  assert.equal(firstMatch('C++ and C#', ['c#']), 'c#');
});

test('dealbreakers are ignored inside benefits boilerplate', () => {
  const prefs = profile.preferences;
  const job = { title: 'WordPress Developer', text: 'Build WordPress sites.\n\nBenefits\n- Unpaid leave for volunteering' };
  assert.deepEqual(filterPosting(job, prefs), { keep: true });
  assert.deepEqual(filterPosting({ title: 'Intern', text: 'This WordPress role is unpaid.' }, prefs), { keep: false, reason: 'dealbreaker', phrase: 'unpaid' });
  assert.equal(filterPosting({ title: 'Barista', text: 'Make coffee.' }, prefs).reason, 'keywords');
  const noKeywords = { ...prefs, keywords: { ai: [], wordpress: [] } };
  assert.deepEqual(filterPosting({ title: 'Barista', text: 'Make coffee.' }, noKeywords), { keep: true });
  const aiOnly = { ...prefs, tracks: ['ai'] };
  assert.equal(filterPosting({ title: 'WordPress Developer', text: 'PHP and WordPress.' }, aiOnly).reason, 'keywords', 'only the chosen tracks count');
});

test('hybrid or on-site postings are kept only inside the hybridNear area', () => {
  const prefs = profile.preferences; // hybridNear "Riverton, NY"
  const job = (location, text, source = 'greenhouse') => ({ source, title: 'WordPress Developer', location, text });
  assert.deepEqual(filterPosting(job('Austin, TX', 'Hybrid, 3 days a week in our office.'), prefs), { keep: false, reason: 'location', phrase: 'hybrid' });
  assert.deepEqual(filterPosting(job('Chicago, IL', 'This role is on-site.'), prefs), { keep: false, reason: 'location', phrase: 'on-site' });
  assert.deepEqual(filterPosting(job('New York, NY', 'Hybrid, 3 days a week in our office.'), prefs), { keep: true });
  assert.deepEqual(filterPosting(job('Poughkeepsie, NY', 'Onsite two days a week.'), prefs), { keep: true });
  assert.deepEqual(filterPosting(job('Austin, TX', 'Fully remote WordPress work.'), prefs), { keep: true }, 'no hybrid or on-site wording');
  assert.deepEqual(filterPosting(job('Remote, US', 'Remote, with an on-site team week each year.'), prefs), { keep: true });
  assert.deepEqual(filterPosting(job('USA', 'Hybrid teams welcome.', 'remotive'), prefs), { keep: true }, 'Remotive only lists remote jobs');
  assert.deepEqual(filterPosting(job(null, 'Hybrid role.'), prefs), { keep: true }, 'no location is left to the scorer');
  const noArea = { ...prefs, location: { ...prefs.location, hybridNear: null } };
  assert.deepEqual(filterPosting(job('Austin, TX', 'Hybrid role.'), noArea), { keep: true }, 'no rule without hybridNear');
});

test('remoteOnly keeps only postings whose location says remote', () => {
  const prefs = { ...profile.preferences, location: { ...profile.preferences.location, remoteOnly: true } };
  const job = (location, source = 'greenhouse') => ({ source, title: 'WordPress Developer', location, text: 'PHP and WordPress work.' });
  const out = { keep: false, reason: 'location', phrase: 'remote only' };
  assert.deepEqual(filterPosting(job('New York, NY'), prefs), out, 'inside the hybridNear area is still not remote');
  assert.deepEqual(filterPosting(job('Austin, TX | Chicago, IL'), prefs), out);
  for (const location of ['Remote - US', 'Austin, TX; US - Remote', 'Remote-Friendly | Austin, TX', 'Anywhere', 'United States', 'USA']) {
    assert.deepEqual(filterPosting(job(location), prefs), { keep: true }, location);
  }
  assert.deepEqual(filterPosting(job('Austin, TX', 'remotive'), prefs), { keep: true }, 'Remotive only lists remote jobs');
  assert.deepEqual(filterPosting(job(null), prefs), { keep: true }, 'no location is left to the scorer');
  assert.deepEqual(filterPosting(job('Austin, TX'), profile.preferences), { keep: true }, 'off by default');
});

test('Ashby boards are searched, and their on-site job outside the area is filtered', async () => {
  const db = openDb(':memory:');
  const watchlist = { companies: [{ name: 'Quarrystone Labs', source: 'ashby', board: 'quarrystone' }], searches: [] };
  const { summary } = await search(db, { watchlist, score: false });
  assert.deepEqual(summary.sources.map((s) => [s.source, s.status, s.found, s.added]), [['ashby', 'ok', 3, 2]]);
  assert.deepEqual(summary.filtered, { dealbreaker: 0, location: 1, keywords: 0 });
  assert.deepEqual(listInbox(db).map((j) => [j.title, j.company]).sort(), [
    ['Applied AI Engineer', 'Quarrystone Labs'],
    ['Solutions Architect, LLM Platform', 'Quarrystone Labs'],
  ]);
});

test('a search fills the inbox: filters, merges duplicates, scores, and survives a missing board', async () => {
  const db = openDb(':memory:');
  const { summary, sleeps } = await search(db);

  assert.deepEqual(summary.sources.map((s) => [s.source, s.status]), [
    ['greenhouse', 'ok'],
    ['lever', 'ok'],
    ['greenhouse', 'failed'],
    ['remotive', 'ok'],
  ]);
  assert.match(summary.sources[2].message, /no job board called "nosuchboard"/);
  assert.equal(summary.found, 7);
  assert.equal(summary.duplicates, 1, 'the Lumenfield job is on Greenhouse and Remotive');
  assert.deepEqual(summary.filtered, { dealbreaker: 1, location: 0, keywords: 2 });
  assert.equal(summary.added.length, 3);
  assert.equal(summary.scored, 3);
  assert.equal(summary.unscored, 0);
  assert.deepEqual(sleeps, [1500], 'a polite pause between the two Greenhouse requests');

  const inbox = listInbox(db);
  assert.deepEqual(inbox.map((j) => j.title).sort(), ['AI Engineer, Applied LLM Products', 'Full Stack Web Developer', 'WordPress Developer']);
  const scores = inbox.map((j) => j.fitScore);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a), 'best fit first');
  const lumenfield = inbox.find((j) => j.company === 'Lumenfield Labs');
  assert.deepEqual(lumenfield.sources.map((s) => s.source), ['greenhouse', 'remotive'], 'one job, both sources');
  assert.equal(lumenfield.remote, 'remote', 'the remote field comes from the analysis, for the inbox filter');
  assert.equal(inbox.find((j) => j.title === 'WordPress Developer').remote, 'hybrid');
  for (const j of inbox) {
    assert.ok(j.requirements.length > 0, 'each scored match carries its requirements for the why line');
    for (const r of j.requirements) assert.deepEqual(Object.keys(r).sort(), ['kind', 'requirement', 'status'], 'names and verdicts only, no quotes');
  }
  assert.equal(listJobs(db, { today: '2026-10-20' }).length, 0, 'inbox matches are not in the job list yet');

  const lines = summaryLines(summary).join('\n');
  assert.match(lines, /New in the inbox: 3\. Scored this run: 3/);
  assert.match(lines, /Filtered out: 1 by dealbreakers, 0 hybrid or on-site outside your area, 2 with none of your keywords/);
});

test('postings already seen are never added or scored twice', async () => {
  const db = openDb(':memory:');
  await search(db);
  const llm = model();
  const { summary } = await search(db, { now: () => hours(3), llmFetch: llm });
  assert.equal(summary.found, 7);
  assert.equal(summary.seen, 7);
  assert.equal(summary.added.length, 0);
  assert.deepEqual(llm.calls, []);
  assert.equal(listInbox(db).length, 3);
});

test('Remotive gets at most 4 fetches a day and 2 a minute, and says when it may run again', async () => {
  const db = openDb(':memory:');
  for (const h of [-20, -10, -5, -1]) recordFetch(db, 'remotive', true, hours(h));
  let limit = checkLimit(db, 'remotive', NOW);
  assert.equal(limit.ok, false);
  assert.match(limit.message, /4 fetches in the last 24 hours already \(limit 4\)\. Next allowed after 2026-10-20T16:00:00Z/);
  assert.equal(checkLimit(db, 'remotive', hours(5)).ok, true, 'the oldest one has aged out');

  const fresh = openDb(':memory:');
  recordFetch(fresh, 'remotive', true, new Date(NOW.getTime() - 20 * 1000));
  recordFetch(fresh, 'remotive', true, new Date(NOW.getTime() - 10 * 1000));
  limit = checkLimit(fresh, 'remotive', NOW);
  assert.match(limit.message, /2 fetches in the last minute already \(limit 2\)/);

  const get = sources();
  const { summary } = await search(db, { get });
  assert.equal(summary.sources.find((s) => s.source === 'remotive').status, 'skipped');
  assert.ok(!get.urls.some((u) => u.startsWith('https://remotive.com/')), 'no request was sent');
  assert.equal(checkLimit(db, 'greenhouse', NOW).ok, true, 'Greenhouse has no daily cap');
});

test('two Remotive searches in one run wait more than 30 seconds between them; Adzuna runs only with a key', async () => {
  const db = openDb(':memory:');
  const get = sources();
  const watchlist = { companies: [], searches: ['AI engineer', 'WordPress'] };
  const { sleeps } = await search(db, { watchlist, get, env: { ADZUNA_APP_ID: 'fixture-id', ADZUNA_APP_KEY: 'fixture-secret' }, score: false });
  assert.deepEqual(sleeps, [31000, 2000]);
  assert.equal(get.urls.filter((u) => u.startsWith('https://remotive.com/')).length, 2);
  assert.equal(get.urls.filter((u) => u.startsWith('https://api.adzuna.com/')).length, 2);
  assert.ok(listInbox(db).some((j) => j.sources.some((s) => s.source === 'adzuna')));
});

test('with a real clock all 4 Remotive searches go out, and a skipped term is named', async () => {
  const db = openDb(':memory:');
  const get = sources();
  let clock = NOW.getTime();
  const watchlist = { companies: [], searches: ['AI engineer', 'LLM', 'WordPress', 'agentic AI', 'WooCommerce'] };
  const now = () => new Date(clock);
  const sleep = async (ms) => {
    clock += ms;
  };
  const { summary } = await search(db, { watchlist, get, now, sleep, score: false });
  assert.deepEqual(
    summary.sources.map((s) => s.status),
    ['ok', 'ok', 'ok', 'ok', 'skipped'],
  );
  assert.equal(get.urls.filter((u) => u.startsWith('https://remotive.com/')).length, 4);
  assert.match(summary.sources[4].message, /^Remotive "WooCommerce": skipped, 4 fetches in the last 24 hours already/);
  assert.equal(clock - NOW.getTime(), 3 * 31000, 'three pauses, none for the skipped term');
});

test('each run scores a batch; the rest wait, and a stopped model leaves them unscored', async () => {
  const db = openDb(':memory:');
  let { summary } = await search(db, { maxScore: 1 });
  assert.equal(summary.scored, 1);
  assert.equal(summary.unscored, 2);
  ({ summary } = await search(db, { now: () => hours(1), maxScore: 1, llmFetch: model({ down: true }) }));
  assert.equal(summary.scored, 0);
  assert.equal(summary.unscored, 2);
  assert.match(summary.scoreProblems.join(' '), /Scoring stopped/);
  ({ summary } = await search(db, { now: () => hours(2), maxScore: 5 }));
  assert.equal(summary.scored, 2, 'leftovers from earlier runs are scored');
  assert.equal(summary.unscored, 0);
});

test('a job pasted earlier is recognised when a source finds it, and kept or dismissed jobs leave the inbox', async () => {
  const db = openDb(':memory:');
  const pasted = addJob(db, { description: 'pasted text', title: 'WordPress Developer', company: 'Cedar & Quill Agency' });
  await search(db, { score: false });
  assert.deepEqual(getJob(db, pasted).sources.map((s) => s.source), ['paste', 'lever']);
  assert.equal(listInbox(db).length, 2);
  assert.equal(latestAnalysis(db, pasted), null);

  const [first, second] = listInbox(db);
  setInboxStatus(db, first.id, 'kept');
  setInboxStatus(db, second.id, 'dismissed');
  assert.equal(listInbox(db).length, 0);
  assert.deepEqual(listJobs(db, { today: '2026-10-20' }).map((j) => j.id).sort(), [pasted, first.id].sort());
});

test('the watchlist is read from data/ and checked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'job-copilot-watchlist-'));
  try {
    let w = loadWatchlist({ dataDir: dir });
    assert.equal(w.found, false);
    assert.match(w.problems[0], /Copy examples\/watchlist\.starter\.json to data\/watchlist\.json/);

    writeFileSync(join(dir, 'watchlist.json'), '{ not json');
    assert.match(loadWatchlist({ dataDir: dir }).problems[0], /not valid JSON/);

    writeFileSync(join(dir, 'watchlist.json'), JSON.stringify(WATCHLIST));
    w = loadWatchlist({ dataDir: dir });
    assert.deepEqual(w.companies, WATCHLIST.companies);
    assert.deepEqual(w.problems, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const checked = validateWatchlist({
    companies: [
      { name: 'Good', source: 'greenhouse', board: 'good' },
      { name: 'Good again', source: 'greenhouse', board: 'good' },
      { name: 'On Ashby', source: 'ashby', board: 'onashby' },
      { source: 'workday', board: 'x' },
      { source: 'lever', board: '../etc/passwd' },
      'text',
    ],
    searches: ['AI engineer', '', 'x'.repeat(61), 'AI engineer'],
    extra: true,
  });
  assert.deepEqual(checked.companies, [
    { name: 'Good', source: 'greenhouse', board: 'good' },
    { name: 'On Ashby', source: 'ashby', board: 'onashby' },
  ]);
  assert.deepEqual(checked.searches, ['AI engineer']);
  assert.equal(checked.problems.length, 6);
  assert.match(checked.problems.join('\n'), /unknown field "extra"/);
  assert.match(checked.problems.join('\n'), /source must be "greenhouse", "lever" or "ashby"/);
  assert.deepEqual(validateWatchlist([]).problems, ['must be a JSON object']);
});
