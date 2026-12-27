import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addJob, getJob, latestAnalysis, listInbox, listJobs, listScreenedOut, openDb, recordFetch, setInboxStatus } from '../src/db.mjs';
import { DEFAULT_EXAMPLES_DIR, loadProfile } from '../src/profile.mjs';
import { DISCOVERY, OLLAMA, OLLAMA_PC, SCREEN } from '../src/config.mjs';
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
  // Screening has its own tests below; here it is off unless a test turns it on.
  const run = runSearch({ db, profile, watchlist: WATCHLIST, get: sources(), env: {}, llmFetch: model(), now: () => NOW, sleep: async (ms) => sleeps.push(ms), screen: false, ...options });
  return run.then((summary) => ({ summary, sleeps }));
}

test('keywords match whole words and simple plurals', () => {
  assert.equal(firstMatch('We build RAG pipelines', ['RAG']), 'RAG');
  assert.equal(firstMatch('object storage and drag and drop', ['RAG']), null);
  assert.equal(firstMatch('Experience with LLMs', ['LLM']), 'LLM');
  assert.equal(firstMatch('front-end work', ['front-end']), 'front-end');
  assert.equal(firstMatch('C++ and C#', ['c#']), 'c#');
});

test('dealbreakers are ignored inside benefits boilerplate; the title-family gate replaces keywords', () => {
  const prefs = profile.preferences;
  const job = { title: 'WordPress Developer', text: 'Build WordPress sites.\n\nBenefits\n- Unpaid leave for volunteering' };
  assert.deepEqual(filterPosting(job, prefs), { keep: true });
  assert.deepEqual(filterPosting({ title: 'WordPress Developer', text: 'This role is unpaid.' }, prefs), { keep: false, reason: 'dealbreaker', phrase: 'unpaid' });
  assert.deepEqual(filterPosting({ title: 'Barista', text: 'WordPress, PHP, LLM and RAG.' }, prefs), { keep: false, reason: 'target', phrase: null }, 'words in the text never let a title through');
  assert.deepEqual(filterPosting({ title: 'Web Developer II', text: 'No keywords here.' }, prefs), { keep: true }, 'a title family is enough');
  const open = { ...prefs, titleFamilies: [], targetTitles: [] };
  assert.deepEqual(filterPosting({ title: 'Barista', text: 'Make coffee.' }, open), { keep: true }, 'with no titles at all, everything goes to the screen');
});

test('excluded titles are checked against the title only', () => {
  const prefs = { ...profile.preferences, excludeTitles: ['Account Executive', 'Product Manager'] };
  assert.deepEqual(filterPosting({ title: 'Senior Account Executives, East', text: 'Sell our LLM platform.' }, prefs), { keep: false, reason: 'title', phrase: 'Account Executive' });
  assert.deepEqual(filterPosting({ title: 'AI Solutions Architect', text: 'Work with product managers on LLM features.' }, prefs), { keep: true });
  assert.deepEqual(filterPosting({ title: 'AI Solutions Architect', text: 'LLM work.' }, { ...prefs, excludeTitles: undefined }), { keep: true }, 'older preference objects still work');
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
  assert.deepEqual(summary.filtered, { title: 0, target: 0, dealbreaker: 0, location: 1 });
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
  assert.deepEqual(summary.filtered, { title: 0, target: 3, dealbreaker: 0, location: 0 }, 'Account Executive, Office Coordinator and Bookkeeper are outside the title families');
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
  assert.match(lines, /Scored this run: 3\. Still unscored in the inbox: 0/);
  assert.match(lines, /Filtered out: 3 outside your target titles and title families, 0 by excluded job titles, 0 by dealbreakers, 0 by location\./);
  assert.match(lines, /New in the inbox: 3\. Screened this run: 0 meet all/);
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

test('onPosting hears every fetched posting with its filter verdict, seen before or not', async () => {
  const db = openDb(':memory:');
  const first = [];
  await search(db, { onPosting: (p, v) => first.push({ title: p.title, keep: v.keep }) });
  assert.equal(first.length, 7);
  assert.equal(first.filter((x) => x.keep).length, 4, 'the 3 inbox jobs and the duplicate merged into one of them');
  const second = [];
  await search(db, { now: () => hours(3), onPosting: (p, v) => second.push({ title: p.title, keep: v.keep }) });
  assert.deepEqual(second, first, 'seen postings are still reported');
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

// The YC source with CG-style targeting: target titles, excluded titles, remote and US only.
const YC_PROFILE = {
  ...profile,
  preferences: {
    ...profile.preferences,
    targetTitles: ['Solutions Engineer', 'Solutions Consultant', 'Sales Engineer', 'Implementation Specialist'],
    excludeTitles: ['Senior'],
    location: { ...profile.preferences.location, remoteOnly: true, usOnly: true },
  },
};
const YC_WATCHLIST = { companies: [], searches: [], ycRoles: ['sales-manager'] };

function ycPages() {
  const fn = async (url) => {
    fn.urls.push(url);
    if (url === 'https://www.ycombinator.com/jobs/role/sales-manager/remote') return { status: 200, headers: {}, url, body: fixture('sources/yc-role-sales.html') };
    if (url.includes('/companies/brightloom/jobs/aB1cD2e')) return { status: 200, headers: {}, url, body: fixture('sources/yc-job-brightloom.html') };
    return { status: 404, headers: {}, url, body: '' };
  };
  fn.urls = [];
  return fn;
}

test('Y Combinator listings get the same filters, and only passing new jobs have their page read', async () => {
  const db = openDb(':memory:');
  const get = ycPages();
  const { summary, sleeps } = await search(db, { profile: YC_PROFILE, watchlist: YC_WATCHLIST, get, score: false });
  assert.deepEqual(get.urls, [
    'https://www.ycombinator.com/jobs/role/sales-manager/remote',
    'https://www.ycombinator.com/companies/brightloom/jobs/aB1cD2e-solutions-engineer',
    'https://www.ycombinator.com/companies/kettle-works/jobs/zA1bC2d-implementation-specialist',
  ]);
  assert.deepEqual(sleeps, [3000, 3000], 'a polite pause before each job page');
  const [step] = summary.sources;
  assert.deepEqual([step.source, step.status, step.found, step.added], ['ycombinator', 'ok', 6, 1]);
  assert.match(step.message, /^Y Combinator Sales: 6 found, 1 job page read, 1 left for the next search \(Y Combinator has no page at .*kettle-works.* \(404\)\. The job may have closed\), 1 new in the inbox\.$/);
  assert.equal(summary.found, 6);
  assert.deepEqual(summary.filtered, { title: 1, target: 1, dealbreaker: 0, location: 2 });
  assert.deepEqual(listInbox(db).map((j) => [j.title, j.company]), [['Solutions Engineer', 'Brightloom']]);
  assert.match(getJob(db, summary.added[0]).description, /run discovery calls/, 'the inbox job has the full description');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM source_fetches WHERE source = 'ycombinator'").get().n, 3, 'every request is in the fetch log');

  const again = ycPages();
  const second = await search(db, { profile: YC_PROFILE, watchlist: YC_WATCHLIST, get: again, score: false, now: () => hours(1) });
  assert.deepEqual(again.urls.slice(1), ['https://www.ycombinator.com/companies/kettle-works/jobs/zA1bC2d-implementation-specialist'], 'only the unread job is tried again');
  assert.equal(second.summary.seen, 5);
  assert.equal(second.summary.added.length, 0);
});

test('Y Combinator job pages keep to the per-minute limit; jobs over it wait for the next search', async () => {
  const db = openDb(':memory:');
  for (let i = 0; i < 18; i++) recordFetch(db, 'ycombinator', true, new Date(NOW.getTime() - 10 * 1000));
  const get = ycPages();
  const { summary } = await search(db, { profile: YC_PROFILE, watchlist: YC_WATCHLIST, get, score: false });
  assert.equal(get.urls.length, 2, 'the listing and one job page, then the limit of 20 a minute');
  assert.match(summary.sources[0].message, /1 left for the next search \(Y Combinator Sales: skipped, 20 fetches in the last minute already \(limit 20\)\)/);
  assert.equal(checkLimit(db, 'ycombinator', hours(1)).ok, true);
});

test('the watchlist takes Y Combinator roles by their slug', () => {
  const checked = validateWatchlist({ ycRoles: ['sales-manager', 'support', 'sales-manager', 'sales', 7] });
  assert.deepEqual(checked.ycRoles, ['sales-manager', 'support']);
  assert.equal(checked.problems.length, 2);
  assert.match(checked.problems[0], /ycRoles: skipped "sales", it must be one of software-engineer, /);
  assert.deepEqual(validateWatchlist({ ycRoles: 'sales-manager' }).problems, ['ycRoles must be a list of role names']);
  assert.deepEqual(validateWatchlist({}).ycRoles, []);
});

// ---- Discovered boards, cross-company APIs and screening ----

const days = (d) => new Date(NOW.getTime() + d * 24 * 3600 * 1000);

// Himalayas answers with two jobs whose apply links name an Ashby and a Greenhouse board; the
// Ashby board "brightloom" answers with the fictional Quarrystone board; every other board is gone.
function apiPages({ brightloom = 'sources/ashby-quarrystone.json' } = {}) {
  const fn = async (url) => {
    fn.urls.push(url);
    if (url.startsWith('https://himalayas.app/')) return { status: 200, headers: {}, url, body: fixture('sources/himalayas-search.json') };
    if (url.startsWith('https://jobicy.com/')) return { status: 200, headers: {}, url, body: fixture('sources/jobicy-latest.json') };
    if (url === 'https://remoteok.com/api') return { status: 200, headers: {}, url, body: fixture('sources/remoteok-latest.json') };
    if (url.includes('/job-board/brightloom')) return { status: 200, headers: {}, url, body: fixture(brightloom) };
    return { status: 404, headers: {}, url, body: '' };
  };
  fn.urls = [];
  return fn;
}
const API_WATCHLIST = { companies: [], searches: ['Implementation Manager'], apis: ['himalayas', 'jobicy', 'remoteok'], discover: true };
const boardRows = (db) => db.prepare('SELECT source, board, origin, dropped_reason FROM discovered_boards ORDER BY source, board').all().map((r) => ({ ...r }));

test('apply links add boards that later searches fetch; seeds and boards that are gone get dropped', async () => {
  const db = openDb(':memory:');
  const get = apiPages();
  const saved = DISCOVERY.seeds.splice(0, Infinity, { source: 'ashby', board: 'fernway.ai' }, { source: 'lever', board: 'saltmarsh' }, { source: 'greenhouse', board: 'pinecrest' });
  let summary;
  try {
    ({ summary } = await search(db, { watchlist: API_WATCHLIST, get, score: false }));
  } finally {
    DISCOVERY.seeds.splice(0, Infinity, ...saved);
  }
  const seeds = get.urls.filter((u) => /api\.ashbyhq\.com|api\.lever\.co|boards-api\.greenhouse\.io/.test(u));
  assert.equal(seeds.length, 3, 'every seeded board is searched');
  assert.ok(seeds.includes('https://api.ashbyhq.com/posting-api/job-board/fernway.ai?includeCompensation=true'));
  assert.equal(summary.boards.dropped, 3, 'the fictional fetcher has none of them, so all are dropped as gone');
  assert.equal(summary.boards.discovered, 4, 'two Himalayas apply links, a Lever link in a Jobicy text, a Greenhouse apply link on Remote OK');
  const found = boardRows(db).filter((b) => !b.dropped_reason);
  assert.deepEqual(found.map((b) => `${b.source}/${b.board}`), ['ashby/brightloom', 'greenhouse/orchardnine', 'greenhouse/tidewell', 'lever/kettleworks']);
  assert.match(found[0].origin, /^himalayas: Implementation Manager/);
  assert.deepEqual(summary.sources.filter((s) => s.status === 'ok').map((s) => s.source), ['himalayas', 'jobicy', 'remoteok']);

  // The next search fetches the found boards; brightloom has a title-family match, the rest are gone.
  const again = apiPages();
  const second = await search(db, { watchlist: { ...API_WATCHLIST, apis: [] }, get: again, score: false, now: () => days(1) });
  assert.ok(again.urls.includes('https://api.ashbyhq.com/posting-api/job-board/brightloom?includeCompensation=true'));
  assert.equal(second.summary.boards.searched, 1);
  assert.equal(second.summary.sources.find((s) => s.label === 'brightloom (found board)')?.status ?? second.summary.sources.find((s) => /brightloom|Brightloom/.test(s.label)).status, 'ok');
  assert.deepEqual(boardRows(db).filter((b) => !b.dropped_reason).map((b) => b.board), ['brightloom', 'quarrystone'], 'its postings link to another Ashby board, which is found too');

  // 60 days with no title match: dropped before it is fetched again.
  const late = apiPages();
  const third = await search(db, { watchlist: { ...API_WATCHLIST, apis: [] }, get: late, score: false, now: () => days(62) });
  assert.equal(third.summary.boards.dropped, 2);
  assert.ok(!late.urls.some((u) => u.includes('brightloom')));
  assert.match(boardRows(db).find((b) => b.board === 'brightloom').dropped_reason, /no target-title posting in 60 days/);
  assert.match(summaryLines(third.summary).join('\n'), /Found boards: 0 searched, 0 new from apply links, 2 dropped; 0 on the list\./);
});

test('watchlist boards are not added again, and only gate-passing jobs from the APIs reach the inbox', async () => {
  const db = openDb(':memory:');
  const watchlist = { ...API_WATCHLIST, discover: true, companies: [{ name: 'Brightloom', source: 'ashby', board: 'brightloom' }] };
  const prefs = { ...profile, preferences: { ...profile.preferences, titleFamilies: ['Implementation', 'Customer Success', 'Solutions'], location: { ...profile.preferences.location, remoteOnly: true, usOnly: true } } };
  const { summary } = await search(db, { profile: prefs, watchlist, get: apiPages(), score: false });
  assert.ok(!boardRows(db).some((b) => b.board === 'brightloom'), 'the watchlist has it');
  assert.deepEqual(listInbox(db).map((j) => [j.sources[0].source, j.title]).sort(), [
    ['ashby', 'Solutions Architect, LLM Platform'],
    ['himalayas', 'Implementation Manager'],
    ['jobicy', 'Customer Success Manager'],
    ['remoteok', 'Solutions Engineer'],
  ]);
  assert.equal(summary.filtered.location, 1, 'the UK-only Himalayas job');
});

test('Jobicy waits an hour between requests and Remote OK six hours, across searches', async () => {
  const db = openDb(':memory:');
  const watchlist = { companies: [], searches: ['x'], apis: ['jobicy', 'remoteok'] };
  await search(db, { watchlist, get: apiPages(), score: false });
  const { summary } = await search(db, { watchlist, get: apiPages(), score: false, now: () => hours(0.5) });
  assert.match(summary.sources.find((s) => s.source === 'jobicy').message, /Jobicy newest US jobs: skipped, it was fetched less than 61 minutes ago\. Next allowed after 2026-10-20T13:01:00Z/);
  assert.equal(summary.sources.find((s) => s.source === 'remoteok').status, 'skipped');
  const later = await search(db, { watchlist, get: apiPages(), score: false, now: () => hours(2) });
  assert.equal(later.summary.sources.find((s) => s.source === 'jobicy').status, 'ok');
  assert.equal(later.summary.sources.find((s) => s.source === 'remoteok').status, 'skipped');
});

// The PC's Ollama: off until `upAfter` status checks have failed, then on with the screening reply.
function pcModel({ upAfter = 0, slow = () => false } = {}) {
  const fn = async (url, init) => {
    fn.urls.push(url);
    if (!url.startsWith(`${OLLAMA_PC.url}/`)) throw new Error(`only the PC may be asked, not ${url}`);
    if (init?.body && JSON.parse(init.body).model !== OLLAMA_PC.model) throw new Error(`only the PC model, never ${OLLAMA.model}`);
    if (url.endsWith('/api/tags')) {
      fn.checks++;
      if (fn.checks <= upAfter) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ models: [{ name: 'qwen3.8:27b' }] }));
    }
    if (fn.checks <= upAfter) throw new TypeError('fetch failed');
    fn.chats = (fn.chats ?? 0) + 1;
    if (slow(fn.chats)) throw new DOMException('The operation timed out.', 'TimeoutError');
    return new Response(fixture('ollama/screen-cedar-quill.json'));
  };
  fn.urls = [];
  fn.checks = 0;
  return fn;
}

test('screening waits for the PC instead of using the server model, and screened-out jobs leave the inbox', async () => {
  const db = openDb(':memory:');
  const llm = pcModel({ upAfter: 3 });
  const { summary, sleeps } = await search(db, { watchlist: { companies: WATCHLIST.companies.slice(0, 2), searches: [] }, llmFetch: llm, screen: true, score: false });
  assert.equal(sleeps.filter((ms) => ms === 60000).length, 3, 'three polls of a minute before the PC answered');
  assert.equal(summary.screened.meets_all + summary.screened.one_gap + summary.screened.drop, 2);
  assert.equal(summary.unscreened, 0);
  const out = listScreenedOut(db).find((j) => j.title === 'WordPress Developer');
  assert.ok(out, 'the hybrid job away from home is in Screened out, not the inbox');
  assert.deepEqual(out.screening.excludes, [{ rule: 'onsite_away', quote: 'Workplace: hybrid' }]);
  assert.equal(listInbox(db).some((j) => j.title === 'WordPress Developer'), false);
  assert.ok(llm.urls.every((u) => u.startsWith(`${OLLAMA_PC.url}/`)), 'only the PC was asked');
});

test('a PC that stays off stops screening after the longest wait; nothing else is asked', async () => {
  const db = openDb(':memory:');
  const llm = pcModel({ upAfter: 10000 });
  const { summary, sleeps } = await search(db, { llmFetch: llm, screen: true, score: false });
  assert.equal(sleeps.filter((ms) => ms === 60000).length, 60);
  assert.match(summary.screenProblems.join(' '), /did not answer for 60 minutes, so screening stopped\. The rest wait for the next search; no other model is used\./);
  assert.equal(summary.unscreened, 3);
  assert.equal(listInbox(db).length, 3, 'unscreened jobs stay in the inbox');
});

test('a screening that times out skips that job and goes on; three slow answers in a row stop the batch', async () => {
  const db = openDb(':memory:');
  const { summary } = await search(db, { llmFetch: pcModel({ slow: (n) => n === 1 }), screen: true, score: false });
  assert.equal(summary.screened.meets_all + summary.screened.one_gap + summary.screened.drop, 2, 'the two jobs after the slow one are screened');
  assert.equal(summary.unscreened, 1, 'the slow job waits for the next search');
  assert.match(summary.screenProblems.join(' '), /did not answer within \d+ seconds/);
  assert.doesNotMatch(summary.screenProblems.join(' '), /stopped/);

  // Two of the three jobs need the model (the hybrid one is dropped in code), so the limit is 2 here.
  const limit = SCREEN.maxTimeoutsInRow;
  SCREEN.maxTimeoutsInRow = 2;
  try {
    const db2 = openDb(':memory:');
    const stuck = await search(db2, { llmFetch: pcModel({ slow: () => true }), screen: true, score: false });
    assert.match(stuck.summary.screenProblems.join(' '), /Screening stopped after 2 slow answers in a row; the rest wait for the next search\./);
    assert.equal(stuck.summary.unscreened, 2);
  } finally {
    SCREEN.maxTimeoutsInRow = limit;
  }
});
