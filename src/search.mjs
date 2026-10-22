// Auto-search: pulls postings from the approved sources, skips ones already seen, merges duplicates,
// filters by keywords and dealbreakers, adds the rest to the "New matches" inbox and scores a batch.
// Every source's rate limit is checked against the fetch log in the database before each request.
//
// npm run search [-- --no-score] [-- --max-score=5]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyzePosting, inHybridArea, trimPosting } from './analyze.mjs';
import { SEARCH, SOURCES } from './config.mjs';
import {
  addJob,
  addJobSource,
  countUnscoredInbox,
  dedupeKey,
  fetchesSince,
  findDuplicateJob,
  getJob,
  isoSecond,
  markSeen,
  openDb,
  recordFetch,
  saveAnalysis,
  unscoredInbox,
} from './db.mjs';
import { httpGet } from './fetch-posting.mjs';
import { LlmError } from './llm/schema.mjs';
import { DEFAULT_DATA_DIR, loadProfile } from './profile.mjs';
import { adzunaKeys, adzunaSearch } from './sources/adzuna.mjs';
import { ashbyBoard } from './sources/ashby.mjs';
import { BOARD_NAME, greenhouseBoard } from './sources/greenhouse.mjs';
import { leverBoard } from './sources/lever.mjs';
import { remotiveSearch } from './sources/remotive.mjs';

export const SEARCH_NEEDS_PROFILE = 'Auto-search needs your own resume in data/resume.md: with the fictional example profile it would score real jobs against a fake resume.';

const MAX_COMPANIES = 50;
const MAX_SEARCHES = 10;
const MAX_TERM_CHARS = 60;
const BOARD_SOURCES = ['greenhouse', 'lever', 'ashby'];
const BOARD_FETCH = {
  greenhouse: (c, get) => greenhouseBoard(c.board, { get }),
  lever: (c, get) => leverBoard(c.board, { company: c.name, get }),
  ashby: (c, get) => ashbyBoard(c.board, { company: c.name, get }),
};

// ---- Watchlist ----

// data/watchlist.json. There is no example watchlist: searching real sources with the fictional
// profile would score real jobs against a fake resume, and example mode's in-memory database would
// forget the fetch log that keeps the rate limits.
// Returns { companies: [{ name, source, board }], searches: [text], found, file, problems }.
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
      found: false,
      file: label,
      problems: [`No ${label} yet. Copy examples/watchlist.starter.json to ${label} and edit it.`],
    };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { companies: [], searches: [], found: true, file: label, problems: [`${label} is not valid JSON (${err.message}).`] };
  }
  const checked = validateWatchlist(raw);
  return { ...checked, found: true, file: label, problems: checked.problems.map((p) => `${label}: ${p}`) };
}

export function validateWatchlist(raw) {
  const problems = [];
  const companies = [];
  const searches = [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { companies, searches, problems: ['must be a JSON object'] };
  for (const key of Object.keys(raw)) if (!['companies', 'searches'].includes(key)) problems.push(`unknown field "${key}" was ignored`);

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
  return { companies, searches, problems };
}

// ---- Filters ----

const escape = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The first phrase found as a whole word or phrase (case ignored, a plural "s" allowed), or null.
export function firstMatch(text, phrases) {
  for (const phrase of phrases) {
    if (new RegExp(`(^|[^\\p{L}\\p{N}])${escape(phrase)}s?($|[^\\p{L}\\p{N}])`, 'iu').test(text)) return phrase;
  }
  return null;
}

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

// { keep: true } or { keep: false, reason, phrase }. Dealbreakers are checked without benefits and
// legal boilerplate, so "unpaid leave" in a benefits list does not reject a job.
// A posting that mentions hybrid or on-site work must be located in the hybridNear area. Remote
// locations, Remotive (remote jobs only) and postings with no location are left to the scorer.
export function filterPosting(posting, preferences) {
  const body = `${posting.title ?? ''}\n${trimPosting(posting.text).text}`;
  const breaker = firstMatch(body, preferences.dealbreakers);
  if (breaker) return { keep: false, reason: 'dealbreaker', phrase: breaker };
  if (remoteOnlyMiss(posting, preferences)) return { keep: false, reason: 'location', phrase: 'remote only' };
  const workplace = firstMatch(body, WORKPLACE_WORDS);
  const remote = posting.source === 'remotive' || firstMatch(posting.location ?? '', ['remote']);
  if (workplace && !remote && inHybridArea(posting.location, preferences) === false) return { keep: false, reason: 'location', phrase: workplace };
  const keywords = preferences.tracks.flatMap((t) => preferences.keywords[t] ?? []);
  if (keywords.length && !firstMatch(body, keywords)) return { keep: false, reason: 'keywords', phrase: null };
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
  if (rule.perMinute) {
    const minute = fetchesSince(db, source, new Date(now.getTime() - 60 * 1000));
    if (minute.length >= rule.perMinute) return { ok: false, message: `${name}: skipped, ${minute.length} fetches in the last minute already (limit ${rule.perMinute}).` };
  }
  return { ok: true };
}

// ---- One run ----

// get: page fetcher (tests pass recorded replies). llmFetch: model fetch for scoring. now() and sleep()
// are injectable so tests run instantly. onProgress(text) reports what is happening.
// Returns a summary; nothing here throws for a single failing source or posting.
export async function runSearch({
  db,
  profile,
  watchlist,
  get = httpGet,
  env = process.env,
  llmFetch,
  now = () => new Date(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  maxScore = SEARCH.maxScorePerRun,
  score = true,
  onProgress = () => {},
}) {
  const summary = { sources: [], found: 0, seen: 0, duplicates: 0, filtered: { dealbreaker: 0, location: 0, keywords: 0 }, added: [], scored: 0, scoreProblems: [], unscored: 0 };

  const plan = [
    ...watchlist.companies.map((c) => ({
      source: c.source,
      label: c.name,
      fetch: () => BOARD_FETCH[c.source](c, get),
    })),
    ...watchlist.searches.map((term) => ({ source: 'remotive', label: `"${term}"`, fetch: () => remotiveSearch(term, { get }) })),
    ...(adzunaKeys(env) ? watchlist.searches.map((term) => ({ source: 'adzuna', label: `"${term}"`, fetch: () => adzunaSearch(term, { env, get }) })) : []),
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
      summary.sources.push({ source: step.source, label: step.label, status: 'failed', message: `${name} ${step.label}: ${err.message}` });
      continue;
    }
    const added = addPostings(db, postings, profile.preferences, summary);
    summary.sources.push({ source: step.source, label: step.label, status: 'ok', found: postings.length, added, message: `${name} ${step.label}: ${postings.length} found, ${added} new in the inbox.` });
  }

  if (score) await scoreBatch(db, profile, { llmFetch, maxScore, summary, onProgress });
  summary.unscored = countUnscoredInbox(db);
  return summary;
}

function addPostings(db, postings, preferences, summary) {
  let added = 0;
  for (const p of postings) {
    summary.found++;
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

// Scores the oldest unscored inbox jobs. Stops early when the local model is not available.
async function scoreBatch(db, profile, { llmFetch, maxScore, summary, onProgress }) {
  const ids = unscoredInbox(db, maxScore);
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

export function summaryLines(summary) {
  const lines = summary.sources.map((s) => s.message);
  const { filtered } = summary;
  lines.push(
    '',
    `Postings found: ${summary.found}. Already seen: ${summary.seen}. Duplicates merged: ${summary.duplicates}.`,
    `Filtered out: ${filtered.dealbreaker} by dealbreakers, ${filtered.location} hybrid or on-site outside your area, ${filtered.keywords} with none of your keywords.`,
    `New in the inbox: ${summary.added.length}. Scored this run: ${summary.scored}. Still unscored in the inbox: ${summary.unscored}.`,
    ...summary.scoreProblems,
  );
  return lines;
}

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
    if (profile.source !== 'data') {
      console.log(SEARCH_NEEDS_PROFILE);
    } else if (!watchlist.companies.length && !watchlist.searches.length) {
      console.log('Nothing to search: the watchlist has no companies and no search terms.');
    } else {
      const db = openDb();
      const summary = await runSearch({ db, profile, watchlist, maxScore, score: !args.includes('--no-score'), onProgress: (t) => console.log(t) });
      console.log(`\n${summaryLines(summary).join('\n')}`);
      console.log('\nOpen the app (npm start) and go to "New matches" to review them.');
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
