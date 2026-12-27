// Auto-search: pulls postings from the approved sources, skips ones already seen, merges duplicates,
// filters by keywords and dealbreakers, adds the rest to the "New matches" inbox and scores a batch.
// Every source's rate limit is checked against the fetch log in the database before each request.
//
// npm run search [-- --no-score] [-- --max-score=5]
// npm run search -- --refilter   dismisses unscored inbox jobs the current preferences would skip, then stops
// npm run search -- --log-postings=FILE  writes every posting fetched, with its filter verdict, one JSON per line (for eval/screen.mjs)
// npm run search -- --recheck-seen   first forgets postings filtered out before, so this search checks them again
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyzePosting, inHybridArea, trimPosting } from './analyze.mjs';
import { screenPosting } from './screen.mjs';
import { boardsIn } from './boards.mjs';
import { DISCOVERY, SCREEN, SEARCH, SOURCES } from './config.mjs';
import {
  activeBoards,
  addDiscoveredBoard,
  addJob,
  addJobSource,
  boardMatched,
  countBoards,
  countUnscoredInbox,
  countUnscreenedInbox,
  dropBoard,
  dropStaleBoards,
  dedupeKey,
  fetchesSince,
  findDuplicateJob,
  forgetFilteredSeen,
  getJob,
  isoSecond,
  markSeen,
  openDb,
  recordFetch,
  saveAnalysis,
  saveScreening,
  setInboxStatus,
  unscoredInbox,
  unscoredInboxJobs,
  unscreenedInbox,
  wasSeen,
} from './db.mjs';
import { httpGet } from './fetch-posting.mjs';
import { pcReady } from './llm/index.mjs';
import { LlmError } from './llm/schema.mjs';
import { firstMatch, titleMatch } from './match.mjs';
import { DEFAULT_DATA_DIR, loadProfile } from './profile.mjs';
import { adzunaKeys, adzunaSearch } from './sources/adzuna.mjs';
import { ashbyBoard } from './sources/ashby.mjs';
import { alertKeys, emailAlertSearch } from './sources/email-alerts.mjs';
import { BOARD_NAME, greenhouseBoard } from './sources/greenhouse.mjs';
import { himalayasSearch } from './sources/himalayas.mjs';
import { jobicyLatest } from './sources/jobicy.mjs';
import { leverBoard } from './sources/lever.mjs';
import { remoteOkLatest } from './sources/remoteok.mjs';
import { remotiveSearch } from './sources/remotive.mjs';
import { YC_ROLES, ycJobPage, ycRolePage } from './sources/ycombinator.mjs';

export const SEARCH_NEEDS_PROFILE = 'Auto-search needs your own resume in data/resume.md: with the fictional example profile it would score real jobs against a fake resume.';

const MAX_COMPANIES = 50;
const MAX_SEARCHES = 10;
const MAX_TERM_CHARS = 60;
const BOARD_SOURCES = ['greenhouse', 'lever', 'ashby'];
const BOARD_FETCH = {
  greenhouse: (c, get) => greenhouseBoard(c.board, { get }).then((list) => list.map((p) => ({ ...p, company: p.company ?? c.name }))),
  lever: (c, get) => leverBoard(c.board, { company: c.name, get }),
  ashby: (c, get) => ashbyBoard(c.board, { company: c.name, get }),
};

// ---- Watchlist ----

// data/watchlist.json. There is no example watchlist: searching real sources with the fictional
// profile would score real jobs against a fake resume, and example mode's in-memory database would
// forget the fetch log that keeps the rate limits.
// Returns { companies: [{ name, source, board }], searches: [text], ycRoles: [role slug], apis: [source],
// discover: boolean, found, file, problems }.
export function loadWatchlist({ dataDir = DEFAULT_DATA_DIR } = {}) {
  const file = join(dataDir, 'watchlist.json');
  const label = 'data/watchlist.json';
  let text;
  try {
    text = readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return {
      companies: [],
      searches: [],
      ycRoles: [],
      apis: [],
      discover: false,
      found: false,
      file: label,
      problems: [`No ${label} yet. Copy examples/watchlist.starter.json to ${label} and edit it.`],
    };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { companies: [], searches: [], ycRoles: [], apis: [], discover: false, found: true, file: label, problems: [`${label} is not valid JSON (${err.message}).`] };
  }
  const checked = validateWatchlist(raw);
  return { ...checked, found: true, file: label, problems: checked.problems.map((p) => `${label}: ${p}`) };
}

export function validateWatchlist(raw) {
  const problems = [];
  const companies = [];
  const searches = [];
  const ycRoles = [];
  const apis = [];
  let discover = false;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { companies, searches, ycRoles, apis, discover, problems: ['must be a JSON object'] };
  for (const key of Object.keys(raw)) if (!['companies', 'searches', 'ycRoles', 'apis', 'discover'].includes(key)) problems.push(`unknown field "${key}" was ignored`);

  if (raw.companies !== undefined && !Array.isArray(raw.companies)) problems.push('companies must be a list');
  for (const [i, c] of (Array.isArray(raw.companies) ? raw.companies : []).entries()) {
    const where = `companies[${i}]`;
    if (typeof c !== 'object' || c === null) {
      problems.push(`${where} must be an object with name, source and board`);
    } else if (!BOARD_SOURCES.includes(c.source)) {
      problems.push(`${where}: source must be "greenhouse", "lever" or "ashby"`);
    } else if (typeof c.board !== 'string' || !BOARD_NAME.test(c.board)) {
      problems.push(`${where}: board must be the name in the board's address, like "lumenfieldlabs"`);
    } else if (companies.length >= MAX_COMPANIES) {
      problems.push(`${where}: skipped, at most ${MAX_COMPANIES} companies`);
    } else {
      const name = typeof c.name === 'string' && c.name.trim() ? c.name.trim() : c.board;
      if (!companies.some((x) => x.source === c.source && x.board === c.board)) companies.push({ name, source: c.source, board: c.board });
    }
  }

  if (raw.searches !== undefined && !Array.isArray(raw.searches)) problems.push('searches must be a list of text');
  for (const term of Array.isArray(raw.searches) ? raw.searches : []) {
    if (typeof term !== 'string' || !term.trim() || term.trim().length > MAX_TERM_CHARS) problems.push(`searches: skipped an entry that is not text of 1 to ${MAX_TERM_CHARS} characters`);
    else if (searches.length >= MAX_SEARCHES) problems.push(`searches: skipped "${term.trim()}", at most ${MAX_SEARCHES}`);
    else if (!searches.includes(term.trim())) searches.push(term.trim());
  }

  // Y Combinator job board roles, by the slug in its addresses ("sales-manager" for
  // ycombinator.com/jobs/role/sales-manager/remote). Only their remote listings are read.
  if (raw.ycRoles !== undefined && !Array.isArray(raw.ycRoles)) problems.push('ycRoles must be a list of role names');
  for (const role of Array.isArray(raw.ycRoles) ? raw.ycRoles : []) {
    if (typeof role !== 'string' || !Object.hasOwn(YC_ROLES, role)) problems.push(`ycRoles: skipped ${JSON.stringify(role)}, it must be one of ${Object.keys(YC_ROLES).join(', ')}`);
    else if (!ycRoles.includes(role)) ycRoles.push(role);
  }

  // Cross-company job APIs: Himalayas runs each search term; Jobicy and Remote OK fetch their newest
  // jobs once and the filters do the rest.
  if (raw.apis !== undefined && !Array.isArray(raw.apis)) problems.push('apis must be a list');
  for (const api of Array.isArray(raw.apis) ? raw.apis : []) {
    if (!CROSS_APIS.includes(api)) problems.push(`apis: skipped ${JSON.stringify(api)}, it must be one of ${CROSS_APIS.join(', ')}`);
    else if (!apis.includes(api)) apis.push(api);
  }

  // true: search the boards found in apply links, and the seeded ones (src/config.mjs DISCOVERY).
  if (raw.discover !== undefined && typeof raw.discover !== 'boolean') problems.push('discover must be true or false');
  else discover = raw.discover === true;
  return { companies, searches, ycRoles, apis, discover, problems };
}

export const CROSS_APIS = ['himalayas', 'jobicy', 'remoteok'];

// True when the watchlist gives auto-search something to fetch.
export function hasSearches(watchlist) {
  return Boolean(watchlist.companies.length || watchlist.searches.length || watchlist.ycRoles?.length || watchlist.apis?.length || watchlist.discover);
}

// ---- Filters ----

export { firstMatch, titleMatch };

const WORKPLACE_WORDS = ['hybrid', 'on-site', 'onsite'];
const REMOTE_WORDS = ['remote', 'anywhere', 'worldwide', 'distributed', 'work from home'];
// A location that names only the country, which many boards use for remote US jobs.
const COUNTRY_ONLY = new Set(['united states', 'usa', 'us', 'u.s.', 'north america']);

// With remoteOnly, a stated location must say remote (or be just the country). Remotive only
// lists remote jobs, and postings with no location are left to the scorer.
function remoteOnlyMiss(posting, preferences) {
  if (!preferences.location.remoteOnly || posting.source === 'remotive') return false;
  const location = posting.location?.trim();
  if (!location || COUNTRY_ONLY.has(location.toLowerCase())) return false;
  return !firstMatch(location, REMOTE_WORDS);
}

// Places outside the US that job boards put in a location. With location.usOnly, a location that
// names one of these and nothing in the US ("Remote - Canada", "EMEA") is skipped. "Georgia" is
// left out on purpose: it is also a US state.
const OUTSIDE_US = [
  'canada', 'toronto', 'vancouver', 'montreal', 'mexico', 'brazil', 'colombia', 'argentina', 'chile', 'peru', 'latam', 'latin america',
  'uk', 'united kingdom', 'england', 'scotland', 'london', 'ireland', 'dublin', 'europe', 'emea', 'germany', 'berlin', 'munich',
  'france', 'paris', 'spain', 'madrid', 'barcelona', 'portugal', 'lisbon', 'netherlands', 'amsterdam', 'belgium', 'switzerland',
  'zurich', 'austria', 'italy', 'sweden', 'stockholm', 'norway', 'denmark', 'copenhagen', 'finland', 'poland', 'warsaw', 'czech',
  'prague', 'romania', 'ukraine', 'israel', 'tel aviv', 'turkey', 'uae', 'dubai', 'saudi arabia', 'egypt', 'nigeria', 'kenya',
  'south africa', 'india', 'bangalore', 'bengaluru', 'hyderabad', 'pune', 'apac', 'asia', 'japan', 'tokyo', 'korea', 'seoul',
  'china', 'hong kong', 'taiwan', 'singapore', 'philippines', 'vietnam', 'indonesia', 'malaysia', 'thailand', 'australia',
  'sydney', 'melbourne', 'new zealand',
];
const IN_US = ['united states', 'usa', 'us', 'u.s.', 'america', 'americas', 'north america'];
// "Atlanta, GA" or "Austin, TX": a city and a state code.
const US_STATE_CODE = /,\s*(A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY])\b/;

function outsideUs(posting, preferences) {
  const location = posting.location?.trim();
  if (!preferences.location.usOnly || !location) return null;
  const place = firstMatch(location, OUTSIDE_US);
  if (!place || firstMatch(location, IN_US) || US_STATE_CODE.test(location)) return null;
  return place;
}

// { keep: true } or { keep: false, reason, phrase }. excludeTitles phrases are checked against the
// title alone, so a role named in the description ("work with product managers") does not count.
// The title-family gate: with targetTitles or titleFamilies set, the job title must match one of
// them (reason 'target' when it does not). Words in the description never decide: the reading
// screen (src/screen.mjs) judges the work itself.
// Dealbreakers are checked without benefits and legal boilerplate, so "unpaid leave" in a benefits list does not reject a job.
// A posting that mentions hybrid or on-site work must be located in the hybridNear area. Remote
// locations, Remotive (remote jobs only) and postings with no location are left to the scorer.
export function filterPosting(posting, preferences) {
  const byTitle = titleVerdict(posting.title, preferences);
  if (!byTitle.keep) return byTitle;
  const body = `${posting.title ?? ''}\n${trimPosting(posting.text).text}`;
  const breaker = firstMatch(body, preferences.dealbreakers);
  if (breaker) return { keep: false, reason: 'dealbreaker', phrase: breaker };
  if (remoteOnlyMiss(posting, preferences)) return { keep: false, reason: 'location', phrase: 'remote only' };
  const abroad = outsideUs(posting, preferences);
  if (abroad) return { keep: false, reason: 'location', phrase: abroad };
  const workplace = firstMatch(body, WORKPLACE_WORDS);
  const remote = posting.source === 'remotive' || firstMatch(posting.location ?? '', ['remote']);
  if (workplace && !remote && inHybridArea(posting.location, preferences) === false) return { keep: false, reason: 'location', phrase: workplace };
  return { keep: true };
}

// The checks that need only a title and a location: the title rules, remote only and US only. A
// listing that fails them is filtered out whatever its description says, so its page is not fetched.
export function listingVerdict(posting, preferences) {
  const byTitle = titleVerdict(posting.title, preferences);
  if (!byTitle.keep) return byTitle;
  if (remoteOnlyMiss(posting, preferences)) return { keep: false, reason: 'location', phrase: 'remote only' };
  const abroad = outsideUs(posting, preferences);
  if (abroad) return { keep: false, reason: 'location', phrase: abroad };
  return { keep: true };
}

// The titles that pass the gate: the target titles and the wider title families.
export const gateTitles = (preferences) => [...(preferences.targetTitles ?? []), ...(preferences.titleFamilies ?? [])];

// The job title checks alone: excludeTitles, then the title-family gate.
export function titleVerdict(title, preferences) {
  const excluded = firstMatch(title ?? '', preferences.excludeTitles ?? []);
  if (excluded) return { keep: false, reason: 'title', phrase: excluded };
  const gate = gateTitles(preferences);
  if (gate.length && !titleMatch(title, gate)) return { keep: false, reason: 'target', phrase: null };
  return { keep: true };
}

// ---- Rate limits ----

// { ok: true } or { ok: false, message } for one more request to a source at `now`.
// label (a board or search term) is named in the message.
export function checkLimit(db, source, now, label = '') {
  const rule = SOURCES[source];
  const name = label ? `${rule.name} ${label}` : rule.name;
  if (rule.perDay) {
    const day = fetchesSince(db, source, new Date(now.getTime() - 24 * 3600 * 1000));
    if (day.length >= rule.perDay) {
      const next = new Date(new Date(day[0]).getTime() + 24 * 3600 * 1000);
      return { ok: false, message: `${name}: skipped, ${day.length} fetches in the last 24 hours already (limit ${rule.perDay}). Next allowed after ${isoSecond(next)}.` };
    }
  }
  if (rule.minGapMs) {
    const recent = fetchesSince(db, source, new Date(now.getTime() - rule.minGapMs));
    if (recent.length) {
      const next = new Date(new Date(recent.at(-1)).getTime() + rule.minGapMs);
      return { ok: false, message: `${name}: skipped, it was fetched less than ${Math.round(rule.minGapMs / 60000)} minutes ago. Next allowed after ${isoSecond(next)}.` };
    }
  }
  if (rule.perMinute) {
    const minute = fetchesSince(db, source, new Date(now.getTime() - 60 * 1000));
    if (minute.length >= rule.perMinute) return { ok: false, message: `${name}: skipped, ${minute.length} fetches in the last minute already (limit ${rule.perMinute}).` };
  }
  return { ok: true };
}

// ---- One run ----

// get: page fetcher (tests pass recorded replies). openMail: IMAP opener for email alerts (tests pass a fake).
// llmFetch: model fetch for screening and scoring. now() and sleep() are injectable so tests run
// instantly. onProgress(text) reports what is happening. screen and score turn the model steps on
// or off (screen follows score unless given).
// Returns a summary; nothing here throws for a single failing source or posting.
export async function runSearch({
  db,
  profile,
  watchlist,
  get = httpGet,
  openMail,
  env = process.env,
  llmFetch,
  now = () => new Date(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  maxScore = SEARCH.maxScorePerRun,
  maxScreen = SCREEN.maxPerRun,
  score = true,
  screen = score,
  onProgress = () => {},
  onPosting = null,
}) {
  const summary = {
    sources: [],
    found: 0,
    seen: 0,
    duplicates: 0,
    filtered: { title: 0, target: 0, dealbreaker: 0, location: 0 },
    added: [],
    boards: { searched: 0, discovered: 0, dropped: 0, active: 0 },
    screened: { meets_all: 0, one_gap: 0, drop: 0 },
    screenProblems: [],
    unscreened: 0,
    scored: 0,
    scoreProblems: [],
    unscored: 0,
  };
  const preferences = profile.preferences;
  const discover = Boolean(watchlist.discover);
  const apis = watchlist.apis ?? [];
  const watched = new Set(watchlist.companies.map((c) => `${c.source}/${c.board.toLowerCase()}`));

  let found = [];
  if (discover) {
    for (const seed of DISCOVERY.seeds) addDiscoveredBoard(db, { ...seed, origin: 'seed', at: now() });
    summary.boards.dropped += dropStaleBoards(db, new Date(now().getTime() - DISCOVERY.dropAfterDays * 24 * 3600 * 1000), `no target-title posting in ${DISCOVERY.dropAfterDays} days`, now());
    found = activeBoards(db, DISCOVERY.maxBoards).filter((b) => !watched.has(`${b.source}/${b.board.toLowerCase()}`));
  }

  const plan = [
    ...watchlist.companies.map((c) => ({ source: c.source, label: c.name, fetch: () => BOARD_FETCH[c.source](c, get) })),
    ...found.map((b) => ({
      source: b.source,
      label: `${b.name ?? b.board} (found board)`,
      board: b,
      fetch: () => BOARD_FETCH[b.source]({ name: b.name ?? b.board, source: b.source, board: b.board }, get),
    })),
    ...(watchlist.ycRoles ?? []).map((role) => ({ source: 'ycombinator', label: YC_ROLES[role], fetch: () => ycRolePage(role, { get }), readPage: (p) => ycJobPage(p, { get }) })),
    ...watchlist.searches.map((term) => ({ source: 'remotive', label: `"${term}"`, fetch: () => remotiveSearch(term, { get }) })),
    ...(apis.includes('himalayas') ? watchlist.searches.map((term) => ({ source: 'himalayas', label: `"${term}"`, fetch: () => himalayasSearch(term, { get }) })) : []),
    ...(apis.includes('jobicy') ? [{ source: 'jobicy', label: 'newest US jobs', fetch: () => jobicyLatest({ get }) }] : []),
    ...(apis.includes('remoteok') ? [{ source: 'remoteok', label: 'all current jobs', fetch: () => remoteOkLatest({ get }) }] : []),
    ...(adzunaKeys(env) ? watchlist.searches.map((term) => ({ source: 'adzuna', label: `"${term}"`, fetch: () => adzunaSearch(term, { env, get }) })) : []),
    ...(alertKeys(env) ? [{ source: 'alerts', label: 'from LinkedIn and Indeed', fetch: () => emailAlertSearch({ env, now: now(), openMail }) }] : []),
  ];

  const lastRequest = {};
  for (const [i, step] of plan.entries()) {
    const name = SOURCES[step.source].name;
    onProgress(`Fetching ${name} ${step.label} (${i + 1} of ${plan.length})`);
    // The limit is checked for when the request really goes out, after the polite pause, so the
    // pause counts toward the per-minute window and a skipped step never waits for nothing.
    const wait = lastRequest[step.source] ? SOURCES[step.source].delayMs : 0;
    const limit = checkLimit(db, step.source, new Date(now().getTime() + wait), step.label);
    if (!limit.ok) {
      summary.sources.push({ source: step.source, label: step.label, status: 'skipped', message: limit.message });
      continue;
    }
    if (wait) await sleep(wait);
    lastRequest[step.source] = true;

    let postings;
    try {
      postings = await step.fetch();
      recordFetch(db, step.source, true, now());
    } catch (err) {
      recordFetch(db, step.source, false, now());
      if (step.board && err.kind === 'not_found') {
        dropBoard(db, step.board.source, step.board.board, 'the board no longer exists', now());
        summary.boards.dropped++;
      }
      summary.sources.push({ source: step.source, label: step.label, status: 'failed', message: `${name} ${step.label}: ${err.message}` });
      continue;
    }
    if (step.board) {
      summary.boards.searched++;
      if (postings.some((p) => titleVerdict(p.title, preferences).keep)) boardMatched(db, step.board.source, step.board.board, now());
    }
    if (discover) summary.boards.discovered += discoverBoards(db, postings, watched, now());
    const count = postings.length;
    let pages = null;
    if (step.readPage) {
      pages = await readJobPages(db, postings, preferences, { step, now, sleep });
      postings = pages.postings;
    }
    const added = addPostings(db, postings, preferences, summary, onPosting);
    summary.found += count - postings.length;
    const read = pages ? `, ${pages.read} job ${pages.read === 1 ? 'page' : 'pages'} read${pages.left ? `, ${pages.left} left for the next search (${pages.why.join('; ')})` : ''}` : '';
    summary.sources.push({ source: step.source, label: step.label, status: 'ok', found: count, added, message: `${name} ${step.label}: ${count} found${read}, ${added} new in the inbox.` });
  }
  summary.boards.active = countBoards(db).active;

  if (screen) await screenBatch(db, profile, { llmFetch, maxScreen, summary, onProgress, sleep });
  summary.unscreened = countUnscreenedInbox(db);
  if (score) await scoreBatch(db, profile, { llmFetch, maxScore, summary, onProgress });
  summary.unscored = countUnscoredInbox(db);
  return summary;
}

// Any posting, whatever its title, whose apply link or text points to a Greenhouse, Lever or Ashby
// board adds that board, unless the watchlist has it already. Returns how many boards are new.
function discoverBoards(db, postings, watched, at) {
  let added = 0;
  for (const p of postings) {
    for (const b of boardsIn(p)) {
      if (b.source === p.source && p.externalId?.toLowerCase().startsWith(`${b.board.toLowerCase()}/`)) continue; // its own board
      if (watched.has(`${b.source}/${b.board.toLowerCase()}`)) continue;
      if (addDiscoveredBoard(db, { ...b, name: p.company ?? null, origin: `${p.source}: ${p.title ?? p.externalId}`.slice(0, 200), at })) added++;
    }
  }
  return added;
}

// A listing without the description (Y Combinator) needs each job's own page before it can be filtered
// and scored. Pages are read only for postings not seen before that pass listingVerdict(); the rest go
// on as they are and get counted and filtered like any posting. Every page request waits the source's
// delay, is checked against its limits and is logged in the fetch log. A posting whose page could not
// be read is left out without being marked seen, so the next search tries it again.
async function readJobPages(db, postings, preferences, { step, now, sleep }) {
  const rule = SOURCES[step.source];
  const result = { postings: [], read: 0, left: 0, why: [] };
  const why = (text) => {
    const message = text.replace(/\.$/, '');
    result.left++;
    if (!result.why.includes(message)) result.why.push(message);
  };
  for (const p of postings) {
    if (wasSeen(db, p.source, p.externalId) || !listingVerdict(p, preferences).keep) {
      result.postings.push(p);
      continue;
    }
    const limit = checkLimit(db, step.source, new Date(now().getTime() + rule.delayMs), step.label);
    if (!limit.ok) {
      why(limit.message);
      continue;
    }
    await sleep(rule.delayMs);
    try {
      const full = await step.readPage(p);
      recordFetch(db, step.source, true, now());
      result.postings.push(full);
      result.read++;
    } catch (err) {
      recordFetch(db, step.source, false, now());
      why(err.message);
    }
  }
  return result;
}

// onPosting(posting, verdict), when given, hears every posting fetched, seen before or not, with what
// the filters make of it. The screening eval uses it to tell which labeled roles a search reaches.
function addPostings(db, postings, preferences, summary, onPosting) {
  let added = 0;
  for (const p of postings) {
    summary.found++;
    onPosting?.(p, filterPosting(p, preferences));
    if (!markSeen(db, p.source, p.externalId)) {
      summary.seen++;
      continue;
    }
    const key = dedupeKey(p.company, p.title);
    const duplicate = findDuplicateJob(db, key);
    if (duplicate) {
      addJobSource(db, duplicate, { source: p.source, externalId: p.externalId, url: p.url });
      summary.duplicates++;
      continue;
    }
    const verdict = filterPosting(p, preferences);
    if (!verdict.keep) {
      summary.filtered[verdict.reason]++;
      continue;
    }
    const id = addJob(db, {
      description: p.text,
      title: p.title,
      company: p.company,
      location: p.location,
      url: p.url,
      source: p.source,
      externalId: p.externalId,
      dedupeKey: key,
      inboxStatus: 'new',
    });
    summary.added.push(id);
    added++;
  }
  return added;
}

const targetFirst = (preferences) => {
  const targets = preferences.targetTitles ?? [];
  return targets.length ? (title) => Boolean(titleMatch(title, targets)) : null;
};

// Screens the inbox jobs not screened yet with the PC's model: target titles first, then newest.
// When the PC is off it waits (checking every SCREEN.pollMs, at most SCREEN.maxWaitMs) and never
// falls back to another model; what is left waits for the next search.
async function screenBatch(db, profile, { llmFetch, maxScreen, summary, onProgress, sleep }) {
  const ids = unscreenedInbox(db, maxScreen, targetFirst(profile.preferences));
  let waited = 0;
  let timeouts = 0;
  for (const [i, id] of ids.entries()) {
    const job = getJob(db, id);
    for (;;) {
      onProgress(`Screening ${i + 1} of ${ids.length} with the desktop PC's model`);
      try {
        const screening = await screenPosting({ job, profile, fetch: llmFetch });
        saveScreening(db, id, screening);
        summary.screened[screening.verdict]++;
        if (screening.model !== 'code') timeouts = 0; // a drop made in code says nothing about the PC
        break;
      } catch (err) {
        if (!(err instanceof LlmError)) throw err;
        if (err.kind === 'unavailable') {
          let up = false;
          while (!up && waited < SCREEN.maxWaitMs) {
            onProgress(`Waiting for the desktop PC to screen ${ids.length - i} ${ids.length - i === 1 ? 'match' : 'matches'}; it is not answering`);
            await sleep(SCREEN.pollMs);
            waited += SCREEN.pollMs;
            up = await pcReady(llmFetch);
          }
          if (up) continue;
          summary.screenProblems.push(`The desktop PC did not answer for ${Math.round(waited / 60000)} minutes, so screening stopped. The rest wait for the next search; no other model is used.`);
          return;
        }
        summary.screenProblems.push(`Job #${id}${job.title ? ` (${job.title})` : ''}: ${err.message}`);
        // A slow answer skips that job (it stays unscreened for the next search) and screening goes on;
        // only a missing model, or SCREEN.maxTimeoutsInRow slow answers in a row, stops the batch.
        timeouts = err.kind === 'timeout' ? timeouts + 1 : 0;
        if (err.kind === 'model_missing' || timeouts >= SCREEN.maxTimeoutsInRow) {
          summary.screenProblems.push(`Screening stopped${timeouts ? ` after ${timeouts} slow answers in a row` : ''}; the rest wait for the next search.`);
          return;
        }
        break;
      }
    }
  }
}

// Scores the unscored inbox jobs (not the ones screening dropped) whose title matches a target title
// first, then the rest; newest first within each group, so the ones this run just added go first.
// Stops early when the local model is not available.
async function scoreBatch(db, profile, { llmFetch, maxScore, summary, onProgress }) {
  const ids = unscoredInbox(db, maxScore, targetFirst(profile.preferences));
  for (const [i, id] of ids.entries()) {
    onProgress(`Scoring ${i + 1} of ${ids.length} with the local model`);
    const job = getJob(db, id);
    try {
      const analysis = await analyzePosting({ posting: job.description, profile, fetch: llmFetch });
      saveAnalysis(db, id, analysis);
      summary.scored++;
    } catch (err) {
      if (!(err instanceof LlmError)) throw err;
      summary.scoreProblems.push(`Job #${id}${job.title ? ` (${job.title})` : ''}: ${err.message}`);
      if (['unavailable', 'model_missing', 'timeout'].includes(err.kind)) {
        summary.scoreProblems.push('Scoring stopped; the remaining matches stay in the inbox unscored.');
        return;
      }
    }
  }
}

// Checks the unscored "New matches" again with the current excluded titles, title-family gate and
// US-only setting, and dismisses the ones that no longer pass, so model time goes to jobs that fit.
// Dealbreakers and the other location rules are not checked again. Dismissed jobs stay in the database.
// Returns { checked, dismissed: { reason: count } }.
export function refilterInbox(db, preferences) {
  const result = { checked: 0, dismissed: {} };
  for (const job of unscoredInboxJobs(db)) {
    result.checked++;
    const abroad = outsideUs(job, preferences);
    const verdict = abroad ? { keep: false, reason: 'location' } : titleVerdict(job.title, preferences);
    if (verdict.keep) continue;
    setInboxStatus(db, job.id, 'dismissed');
    result.dismissed[verdict.reason] = (result.dismissed[verdict.reason] ?? 0) + 1;
  }
  return result;
}

export function summaryLines(summary) {
  const lines = summary.sources.map((s) => s.message);
  const { filtered, boards, screened } = summary;
  lines.push(
    '',
    `Postings found: ${summary.found}. Already seen: ${summary.seen}. Duplicates merged: ${summary.duplicates}.`,
    `Filtered out: ${filtered.target ?? 0} outside your target titles and title families, ${filtered.title ?? 0} by excluded job titles, ${filtered.dealbreaker} by dealbreakers, ${filtered.location} by location.`,
    `Found boards: ${boards.searched} searched, ${boards.discovered} new from apply links, ${boards.dropped} dropped; ${boards.active} on the list.`,
    `New in the inbox: ${summary.added.length}. Screened this run: ${screened.meets_all} meet all, ${screened.one_gap} one gap, ${screened.drop} screened out. Waiting to be screened: ${summary.unscreened}.`,
    ...summary.screenProblems,
    `Scored this run: ${summary.scored}. Still unscored in the inbox: ${summary.unscored}.`,
    ...summary.scoreProblems,
  );
  return lines;
}

const REFILTER_REASONS = { target: 'outside the target titles and title families', title: 'with an excluded job title', location: 'located outside the US' };

if (import.meta.main) {
  const args = process.argv.slice(2);
  const maxArg = args.find((a) => a.startsWith('--max-score='));
  const maxScore = maxArg ? Number(maxArg.split('=')[1]) : SEARCH.maxScorePerRun;
  if (!Number.isInteger(maxScore) || maxScore < 0 || maxScore > 100) {
    console.error('--max-score must be a whole number from 0 to 100.');
    process.exit(1);
  }
  try {
    const profile = loadProfile();
    const watchlist = loadWatchlist();
    for (const p of [...profile.problems, ...watchlist.problems]) console.log(`Note: ${p}`);
    if (args.includes('--refilter')) {
      const result = refilterInbox(openDb(), profile.preferences);
      const parts = Object.entries(result.dismissed).map(([reason, n]) => `${n} ${REFILTER_REASONS[reason] ?? reason}`);
      console.log(`Checked ${result.checked} unscored inbox jobs. Dismissed ${parts.length ? parts.join(', ') : 'none'}.`);
    } else if (profile.source !== 'data') {
      console.log(SEARCH_NEEDS_PROFILE);
    } else if (!hasSearches(watchlist)) {
      console.log('Nothing to search: the watchlist has no companies, search terms or Y Combinator roles.');
    } else {
      const db = openDb();
      if (args.includes('--recheck-seen')) console.log(`Checking ${forgetFilteredSeen(db)} postings that were filtered out before again.`);
      const logArg = args.find((a) => a.startsWith('--log-postings='));
      const logged = [];
      const onPosting = logArg ? (p, v) => logged.push({ source: p.source, company: p.company, title: p.title, location: p.location, url: p.url, key: dedupeKey(p.company, p.title), keep: v.keep, reason: v.reason ?? null, phrase: v.phrase ?? null }) : null;
      const summary = await runSearch({ db, profile, watchlist, maxScore, score: !args.includes('--no-score'), onProgress: (t) => console.log(t), onPosting });
      if (logArg) writeFileSync(logArg.slice('--log-postings='.length), `${logged.map((l) => JSON.stringify(l)).join('\n')}\n`);
      console.log(`\n${summaryLines(summary).join('\n')}`);
      console.log('\nOpen the app (npm start) and go to "New matches" to review them.');
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
