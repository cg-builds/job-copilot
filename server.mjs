// Starts the local web app at http://127.0.0.1:8090 (npm start). Never listens on other interfaces.
// npm start -- --example uses the fictional example profile and an in-memory database (for demos).
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzePosting } from './src/analyze.mjs';
import { DEMO, OLLAMA, OLLAMA_PC, SOURCES } from './src/config.mjs';
import {
  APPLICATION_STATUSES,
  INBOX_STATUSES,
  addJob,
  findJobBySource,
  getApplication,
  getJob,
  getLetter,
  lastFetch,
  latestAnalysis,
  latestLetter,
  listInbox,
  listJobs,
  openDb,
  saveAnalysis,
  saveApplication,
  saveLetter,
  schemaVersion,
  setInboxStatus,
  updateLetter,
  latestScreening,
  listScreenedOut,
} from './src/db.mjs';
import { MAX_LETTER_CHARS, draftLetter, recheckFlags } from './src/letter.mjs';
import { dropReason } from './src/screen.mjs';
import { SEARCH_NEEDS_PROFILE, hasSearches, loadWatchlist, runSearch, summaryLines } from './src/search.mjs';
import { adzunaKeys } from './src/sources/adzuna.mjs';
import { alertKeys } from './src/sources/email-alerts.mjs';
import { FetchError, MAX_POSTING_TEXT, describeLink, fetchPosting, httpGet } from './src/fetch-posting.mjs';
import { claudeAvailable } from './src/llm/index.mjs';
import { checkOllama } from './src/llm/ollama.mjs';
import { LlmError } from './src/llm/schema.mjs';
import { DEFAULT_EXAMPLES_DIR, PreferencesSaveError, ResumeSaveError, loadProfile, savePreferences, saveResume } from './src/profile.mjs';
import { checkResume, jobTarget, resumeProblem, reviewResume, reviseProblem, reviseSuggestions } from './src/resume-review.mjs';

export const HOST = '127.0.0.1';
export const PORT = 8090;
const PUBLIC_DIR = join(fileURLToPath(new URL('.', import.meta.url)), 'public');

// Write requests carry at most a pasted posting plus JSON overhead.
export const MAX_BODY_BYTES = 256 * 1024;
const MIN_PASTE_CHARS = 40;
const MAX_URL_CHARS = 2048;
const MAX_NOTES_CHARS = 10000;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// Requests whose Host header names anything else are refused, which blocks DNS rebinding.
const PUBLIC_HOSTS = (process.env.PUBLIC_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean);
const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', ...PUBLIC_HOSTS]);

const BASE_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function localDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// llmFetch, getPage, today, env and sleep are for tests: recorded model replies, recorded pages and
// source replies, a fixed date, no Adzuna key, no delays between source requests. The public demo
// (demo.mjs) uses them too, and searchOptions to search without scoring.
export function createApp({
  db,
  profileOptions = {},
  publicDir = PUBLIC_DIR,
  llmFetch,
  getPage = httpGet,
  today = () => localDate(),
  env = process.env,
  sleep,
  searchOptions = {},
}) {
  const ctx = { db, profileOptions, publicDir, llmFetch, getPage, today, env, sleep, searchOptions };
  ctx.runner = createRunner(ctx);
  const server = createServer(async (req, res) => {
    try {
      await handle(req, res, ctx);
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status === 413) res.setHeader('Connection', 'close');
        return sendJson(res, err.status, { error: err.message, ...err.extra });
      }
      console.error(err);
      if (res.headersSent) res.end();
      else sendJson(res, 500, { error: 'Something went wrong on the server. Details are in the terminal.' });
    }
  });
  server.runner = ctx.runner;
  return server;
}

const ROUTES = [
  [/^\/api\/health$/, { GET: health }],
  [/^\/api\/profile$/, { GET: (req, res, ctx) => sendJson(res, 200, loadProfile(ctx.profileOptions)) }],
  [/^\/api\/preferences$/, { PUT: savePreferencesEdits }],
  [/^\/api\/ollama$/, { GET: ollamaStatus }],
  [/^\/api\/jobs$/, { GET: jobList, POST: createJob }],
  [/^\/api\/jobs\/(\d{1,12})$/, { GET: jobDetail }],
  [/^\/api\/jobs\/(\d{1,12})\/analyze$/, { POST: startAnalysis }],
  [/^\/api\/jobs\/(\d{1,12})\/application$/, { PATCH: updateApplication }],
  [/^\/api\/jobs\/(\d{1,12})\/letter$/, { POST: startLetter }],
  [/^\/api\/letters\/(\d{1,12})$/, { PATCH: saveLetterEdits }],
  [/^\/api\/inbox$/, { GET: inbox }],
  [/^\/api\/search$/, { POST: startSearch }],
  [/^\/api\/jobs\/(\d{1,12})\/inbox$/, { PATCH: updateInbox }],
  [/^\/api\/resume$/, { PUT: saveResumeEdits }],
  [/^\/api\/resume\/review$/, { GET: resumeRuns, POST: startResumeReview }],
  [/^\/api\/resume\/revise$/, { POST: startResumeRevise }],
];

async function handle(req, res, ctx) {
  if (!ALLOWED_HOSTNAMES.has(hostnameOf(req.headers.host))) {
    return sendJson(res, 403, { error: `This app only answers on ${HOST}.` });
  }

  const { pathname } = new URL(req.url, `http://${HOST}`);
  const route = ROUTES.find(([pattern]) => pattern.test(pathname));
  if (!route) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, ['GET', 'HEAD']);
    if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found.' });
    return serveStatic(res, pathname, ctx.publicDir);
  }

  const [pattern, methods] = route;
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const handler = methods[method];
  if (!handler) {
    const allowed = Object.keys(methods).flatMap((m) => (m === 'GET' ? ['GET', 'HEAD'] : [m]));
    return methodNotAllowed(res, allowed);
  }
  const params = pattern.exec(pathname).slice(1);
  if (method === 'GET') return handler(req, res, ctx, ...params);

  if (!sameOrigin(req)) throw new HttpError(403, 'Refused: this request did not come from the Job Copilot page.');
  const body = await readJsonBody(req);
  return handler(req, res, ctx, ...params, body);
}

function methodNotAllowed(res, allowed) {
  res.setHeader('Allow', allowed.join(', '));
  return sendJson(res, 405, { error: 'Method not allowed.' });
}

function hostnameOf(host = '') {
  const match = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(host);
  return match ? match[1].toLowerCase() : '';
}

// Write requests must come from this app's own page: same scheme, host and port.
function sameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;
  const source = req.headers.origin ?? req.headers.referer;
  if (!source) return false;
  let url;
  try {
    url = new URL(source);
  } catch {
    return false;
  }
  if (PUBLIC_HOSTS.includes(url.hostname)) return url.protocol === 'https:';
  return url.protocol === 'http:' && ALLOWED_HOSTNAMES.has(url.hostname) && Number(url.port || 80) === req.socket.localPort;
}

async function readJsonBody(req) {
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new HttpError(415, 'Send JSON with Content-Type: application/json.');
  // A body over the limit is still read to its end, and thrown away. Closing the connection with
  // unread data in it resets it, and the client then gets a reset instead of the 413 answer.
  const chunks = [];
  let size = 0;
  await new Promise((resolve, reject) => {
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on('end', resolve);
    req.on('error', reject);
    req.on('close', () => req.readableEnded || reject(new HttpError(400, 'The request was cut off before its end.')));
  });
  if (size > MAX_BODY_BYTES) throw new HttpError(413, `The request is larger than ${MAX_BODY_BYTES / 1024} KB.`);
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'The request body is not valid JSON.');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'The request body must be a JSON object.');
  return body;
}

function onlyKeys(body, allowed) {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length) throw new HttpError(400, `Unknown field: ${extra.join(', ')}.`);
}

function jobOr404(ctx, id) {
  const job = getJob(ctx.db, Number(id));
  if (!job) throw new HttpError(404, 'There is no job with that number.');
  return job;
}

function health(req, res, ctx) {
  sendJson(res, 200, { ok: true, schemaVersion: schemaVersion(ctx.db) });
}

async function ollamaStatus(req, res, ctx) {
  if (DEMO) {
    // The public demo only has the server's model, behind the demo model gate.
    const local = await checkOllama({ url: OLLAMA.url, model: OLLAMA.model, fetch: ctx.llmFetch });
    const message = local.running ? local.message : "The demo's AI is offline right now. The sample jobs and everything else still work.";
    return sendJson(res, 200, { model: OLLAMA.model, running: local.running, modelInstalled: local.modelInstalled, message, notice: null, pc: null, server: local, claudeAvailable: false });
  }
  const [pc, local] = await Promise.all([
    checkOllama({ url: OLLAMA_PC.url, model: OLLAMA_PC.model, timeoutMs: OLLAMA_PC.checkMs, fetch: ctx.llmFetch }),
    checkOllama({ url: OLLAMA.url, model: OLLAMA.model, fetch: ctx.llmFetch }),
  ]);
  const pcReady = pc.running && pc.modelInstalled;
  const localReady = local.running && local.modelInstalled;
  const claude = claudeAvailable(ctx.env);
  // notice: shown on the page while the PC is unavailable but something else can do the work.
  let notice = null;
  if (!pcReady && (claude || localReady)) {
    notice = `${OLLAMA_PC.label}: ${pc.message} Until it is back, analysis uses ${claude ? `Claude${localReady ? `, then the server's ${OLLAMA.model}` : ''}` : `the server's smaller ${OLLAMA.model}, which is slower and less thorough`}.`;
  }
  sendJson(res, 200, {
    model: OLLAMA_PC.model,
    running: pc.running || local.running || claude,
    modelInstalled: pcReady || localReady || claude,
    message: pcReady ? pc.message : `${OLLAMA_PC.label}: ${pc.message} ${OLLAMA.label}: ${local.message}`,
    notice,
    pc,
    server: local,
    claudeAvailable: claude,
  });
}

function jobList(req, res, ctx) {
  const today = ctx.today();
  sendJson(res, 200, { today, jobs: listJobs(ctx.db, { today }) });
}

function jobDetail(req, res, ctx, id) {
  const job = jobOr404(ctx, id);
  sendJson(res, 200, {
    job,
    analysis: latestAnalysis(ctx.db, job.id),
    screening: latestScreening(ctx.db, job.id),
    application: getApplication(ctx.db, job.id),
    letter: latestLetter(ctx.db, job.id),
    run: ctx.runner.get('analyze', job.id),
    letterRun: ctx.runner.get('letter', job.id),
  });
}

// { text } stores a pasted posting; { url } fetches it first. The same link added twice opens
// the job already stored instead of making a copy.
async function createJob(req, res, ctx, body) {
  onlyKeys(body, ['text', 'url']);
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const url = typeof body.url === 'string' ? body.url.trim() : '';
  if ((body.text !== undefined && typeof body.text !== 'string') || (body.url !== undefined && typeof body.url !== 'string')) {
    throw new HttpError(400, 'text and url must be text.');
  }
  if (text && url) throw new HttpError(400, 'Send either a link or pasted text, not both.');
  if (!text && !url) throw new HttpError(400, 'Paste the posting text or a link to it.');

  if (text) {
    if (text.length < MIN_PASTE_CHARS) throw new HttpError(400, 'That is too short to be a job posting. Paste the whole posting.');
    if (text.length > MAX_POSTING_TEXT) throw new HttpError(400, `That is longer than ${MAX_POSTING_TEXT.toLocaleString('en-US')} characters. Paste just the posting.`);
    const id = addJob(ctx.db, { description: text, source: 'paste' });
    return sendJson(res, 201, { job: getJob(ctx.db, id), existing: false });
  }

  if (url.length > MAX_URL_CHARS) throw new HttpError(400, 'That link is too long.');
  try {
    const link = describeLink(url);
    const known = findJobBySource(ctx.db, link.source, link.externalId);
    if (known) return sendJson(res, 200, { job: getJob(ctx.db, known), existing: true });

    const posting = await fetchPosting(link.url, { get: ctx.getPage });
    const again = findJobBySource(ctx.db, posting.source, posting.externalId);
    if (again) return sendJson(res, 200, { job: getJob(ctx.db, again), existing: true });
    const id = addJob(ctx.db, {
      description: posting.text,
      title: posting.title,
      company: posting.company,
      location: posting.location,
      url: posting.url,
      source: posting.source,
      externalId: posting.externalId,
    });
    return sendJson(res, 201, { job: getJob(ctx.db, id), existing: false });
  } catch (err) {
    if (err instanceof FetchError) throw new HttpError(422, err.message, { kind: err.kind, askForText: true });
    throw err;
  }
}

function startAnalysis(req, res, ctx, id, body) {
  onlyKeys(body, []);
  const job = jobOr404(ctx, id);
  const { run, started } = ctx.runner.start('analyze', job.id);
  sendJson(res, started ? 202 : 200, { run });
}

// A draft needs an analysis to work from. One that is still running counts: the draft waits for it.
function startLetter(req, res, ctx, id, body) {
  onlyKeys(body, []);
  const job = jobOr404(ctx, id);
  if (!latestAnalysis(ctx.db, job.id) && !isActive(ctx.runner.get('analyze', job.id))) {
    throw new HttpError(409, 'This job has not been analyzed yet. Analyze it first; the letter is built from the analysis.', { needsAnalysis: true });
  }
  const { run, started } = ctx.runner.start('letter', job.id);
  sendJson(res, started ? 202 : 200, { run });
}

// Control characters other than tab and newline have no place in a letter.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

// { body?, confirmed? }: CG's edited text and the ids of draft flags CG has confirmed.
function saveLetterEdits(req, res, ctx, id, body) {
  onlyKeys(body, ['body', 'confirmed']);
  if (body.body === undefined && body.confirmed === undefined) throw new HttpError(400, 'Nothing to save.');
  const letter = getLetter(ctx.db, Number(id));
  if (!letter) throw new HttpError(404, 'There is no letter with that number.');

  let text = letter.body;
  if (body.body !== undefined) {
    if (typeof body.body !== 'string') throw new HttpError(400, 'body must be text.');
    text = body.body.replace(/\r\n?/g, '\n');
    if (!text.trim()) throw new HttpError(400, 'The letter is empty. Write something or redraft it.');
    if (text.length > MAX_LETTER_CHARS) throw new HttpError(400, `The letter can be at most ${MAX_LETTER_CHARS.toLocaleString('en-US')} characters.`);
    if (CONTROL.test(text)) throw new HttpError(400, 'The letter contains control characters. Remove them and save again.');
  }
  let confirmed;
  if (body.confirmed !== undefined) {
    const ids = new Set(letter.flags.filter((f) => f.source === 'draft').map((f) => f.id));
    const ok = Array.isArray(body.confirmed) && body.confirmed.length <= ids.size && body.confirmed.every((c) => typeof c === 'string' && ids.has(c));
    if (!ok) throw new HttpError(400, 'confirmed must list flag ids from this letter.');
    confirmed = body.confirmed;
  }
  if (latestLetter(ctx.db, letter.jobId).id !== letter.id) {
    throw new HttpError(409, 'A newer draft of this letter exists. Reload the page to see it; your text was not saved.');
  }
  sendJson(res, 200, { letter: updateLetter(ctx.db, letter.id, { body: text, flags: recheckFlags(letter.flags, text, confirmed) }) });
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function checkDate(value, field) {
  if (value === null || value === '') return null;
  const m = typeof value === 'string' ? DATE.exec(value) : null;
  const [y, mo, d] = m ? m.slice(1).map(Number) : [];
  const real = m && y >= 2000 && y <= 2100 && new Date(Date.UTC(y, mo - 1, d)).getUTCDate() === d && mo >= 1 && mo <= 12;
  if (!real) throw new HttpError(400, `${field} must be a date like 2026-10-20, or empty.`);
  return value;
}

function updateApplication(req, res, ctx, id, body) {
  onlyKeys(body, ['status', 'appliedOn', 'followUpOn', 'notes']);
  if (!Object.keys(body).length) throw new HttpError(400, 'Nothing to save.');
  const changes = {};
  if (body.status !== undefined) {
    if (!APPLICATION_STATUSES.includes(body.status)) throw new HttpError(400, `status must be one of ${APPLICATION_STATUSES.join(', ')}.`);
    changes.status = body.status;
  }
  if (body.appliedOn !== undefined) changes.appliedOn = checkDate(body.appliedOn, 'Applied date');
  if (body.followUpOn !== undefined) changes.followUpOn = checkDate(body.followUpOn, 'Follow-up date');
  if (body.notes !== undefined) {
    if (typeof body.notes !== 'string') throw new HttpError(400, 'notes must be text.');
    if (body.notes.length > MAX_NOTES_CHARS) throw new HttpError(400, `Notes can be at most ${MAX_NOTES_CHARS.toLocaleString('en-US')} characters.`);
    changes.notes = body.notes;
  }
  const job = jobOr404(ctx, id);
  sendJson(res, 200, { application: saveApplication(ctx.db, job.id, changes) });
}

// ---- Auto-search inbox ----

function sourceStatus(ctx, watchlist) {
  return Object.entries(SOURCES).map(([source, rule]) => ({
    source,
    name: rule.name,
    last: lastFetch(ctx.db, source)?.fetched_at ?? null,
    perDay: rule.perDay ?? null,
    enabled: source === 'adzuna' ? Boolean(adzunaKeys(ctx.env)) : source === 'alerts' ? Boolean(alertKeys(ctx.env)) : source === 'ycombinator' ? Boolean(watchlist.ycRoles.length) : ['himalayas', 'jobicy', 'remoteok'].includes(source) ? watchlist.apis.includes(source) : true,
  }));
}

function inbox(req, res, ctx) {
  const profile = loadProfile(ctx.profileOptions);
  const watchlist = loadWatchlist({ dataDir: ctx.profileOptions.dataDir });
  sendJson(res, 200, {
    jobs: listInbox(ctx.db),
    // Inbox jobs the reading screen dropped, each with its first reason and the posting's own words.
    screenedOut: listScreenedOut(ctx.db).map(({ screening, ...job }) => ({ ...job, ...dropReason(screening) })),
    run: ctx.runner.get('search', 0),
    canSearch: profile.source === 'data',
    needsProfile: profile.source === 'data' ? null : SEARCH_NEEDS_PROFILE,
    watchlist: { found: watchlist.found, companies: watchlist.companies, searches: watchlist.searches, ycRoles: watchlist.ycRoles, apis: watchlist.apis, discover: watchlist.discover, problems: watchlist.problems },
    sources: sourceStatus(ctx, watchlist),
  });
}

function startSearch(req, res, ctx, body) {
  onlyKeys(body, []);
  if (loadProfile(ctx.profileOptions).source !== 'data') throw new HttpError(409, SEARCH_NEEDS_PROFILE);
  const watchlist = loadWatchlist({ dataDir: ctx.profileOptions.dataDir });
  if (!hasSearches(watchlist)) {
    throw new HttpError(409, watchlist.found ? 'The watchlist has no companies, search terms or Y Combinator roles.' : watchlist.problems[0]);
  }
  const { run, started } = ctx.runner.start('search', 0);
  sendJson(res, started ? 202 : 200, { run });
}

// { status }: keep a match (it joins the job list), dismiss it, or put it back in the inbox.
function updateInbox(req, res, ctx, id, body) {
  onlyKeys(body, ['status']);
  if (!INBOX_STATUSES.includes(body.status)) throw new HttpError(400, `status must be one of ${INBOX_STATUSES.join(', ')}.`);
  const job = jobOr404(ctx, id);
  setInboxStatus(ctx.db, job.id, body.status);
  sendJson(res, 200, { job: getJob(ctx.db, job.id) });
}

// ---- Resume editor (Milestone 8). Reviews live in memory only: the saved resume is the result. ----

// provider is optional (auto, ollama or claude); Claude only when its key is set.
function resumeProvider(ctx, provider) {
  if (provider === undefined || provider === 'auto' || provider === 'ollama') return provider;
  if (provider !== 'claude') throw new HttpError(400, 'provider must be auto, ollama or claude.');
  if (!claudeAvailable(ctx.env)) throw new HttpError(400, 'Claude is off because ANTHROPIC_API_KEY is not set.');
  return provider;
}

// A queued or running review holds other text, so a second one is refused instead of joined.
function startResumeRun(ctx, kind, input) {
  if (isActive(ctx.runner.get(kind, 0))) {
    const what = kind === 'resumeReview' ? 'A resume review' : 'A rewrite with your answers';
    throw new HttpError(409, `${what} is still running. Wait for it to finish, then try again.`);
  }
  return ctx.runner.start(kind, 0, input).run;
}

// claudeAvailable tells the page whether to offer Claude as the model.
function resumeRuns(req, res, ctx) {
  sendJson(res, 200, { review: ctx.runner.get('resumeReview', 0), revise: ctx.runner.get('resumeRevise', 0), claudeAvailable: claudeAvailable(ctx.env) });
}

// The job a review is tailored to: it must exist and have an analysis to take the gaps from.
function resumeTarget(ctx, jobId) {
  if (jobId === undefined || jobId === null) return null;
  if (!Number.isSafeInteger(jobId) || jobId < 1) throw new HttpError(400, 'jobId must be a job number.');
  const job = jobOr404(ctx, jobId);
  const analysis = latestAnalysis(ctx.db, job.id);
  if (!analysis) throw new HttpError(409, 'This job has not been analyzed yet. Analyze it first; tailoring uses the requirements the analysis found missing.');
  return jobTarget(job, analysis);
}

// Which text, model and job a review is for, as a hash: the run keeps this, never the resume text.
function reviewKey(text, provider, jobId) {
  return createHash('sha256').update(JSON.stringify([text.replace(/\r\n?/g, '\n'), provider ?? null, jobId ?? null])).digest('hex');
}

// { text, provider?, jobId? } or { saved: true, provider?, jobId? }: the rule checks come back at
// once; the model review runs in the background, tailored to the job when jobId is given.
// saved: true reviews data/resume.md and answers with its text too, so opening the Resume tab goes
// straight to the suggestions. A review of that same text, model and job that is running or done
// is answered again instead of starting over, so a reload or a second visit does not wait again.
function startResumeReview(req, res, ctx, body) {
  onlyKeys(body, ['text', 'saved', 'provider', 'jobId']);
  if (body.saved !== undefined && body.saved !== true) throw new HttpError(400, 'saved must be true or left out.');
  if (body.saved && body.text !== undefined) throw new HttpError(400, 'Send text or saved: true, not both.');
  let text = body.text;
  if (body.saved) {
    const profile = loadProfile(ctx.profileOptions);
    if (profile.source !== 'data') {
      throw new HttpError(409, 'There is no data/resume.md yet. Paste your resume or open a file, then save it to make it yours.', { needsResume: true });
    }
    text = profile.resume;
  }
  const problem = resumeProblem(text);
  if (problem) throw new HttpError(400, problem);
  const provider = resumeProvider(ctx, body.provider);
  const target = resumeTarget(ctx, body.jobId);
  const issues = checkResume(text.replace(/\r\n?/g, '\n'));
  const key = reviewKey(text, provider, body.jobId);
  const current = ctx.runner.get('resumeReview', 0);
  if (body.saved && current && current.state !== 'failed' && current.textKey === key) {
    return sendJson(res, 200, { text, issues, run: current });
  }
  const run = startResumeRun(ctx, 'resumeReview', { text, provider, target });
  run.textKey = key;
  sendJson(res, 202, body.saved ? { text, issues, run } : { issues, run });
}

// { text, items, provider? }: items are the suggestions CG answered (see reviseProblem).
function startResumeRevise(req, res, ctx, body) {
  onlyKeys(body, ['text', 'items', 'provider']);
  const problem = resumeProblem(body.text) ?? reviseProblem(body.items);
  if (problem) throw new HttpError(400, problem);
  const provider = resumeProvider(ctx, body.provider);
  const run = startResumeRun(ctx, 'resumeRevise', { text: body.text, items: body.items, provider });
  sendJson(res, 202, { run });
}

const STALE_SCORES = 'Fit scores for jobs you already analyzed were made with the old resume. Analyze a job again to update its score.';

// { text, createProfile? }: saves the edited resume to data/resume.md after copying the old one.
// While the app shows the example profile, saving needs createProfile: true, because it creates
// data/resume.md and the app then uses CG's own profile.
function saveResumeEdits(req, res, ctx, body) {
  onlyKeys(body, ['text', 'createProfile']);
  if (body.createProfile !== undefined && typeof body.createProfile !== 'boolean') throw new HttpError(400, 'createProfile must be true or false.');
  if (loadProfile(ctx.profileOptions).source === 'example' && body.createProfile !== true) {
    throw new HttpError(409, 'The app is showing the fictional example profile. Saving creates data/resume.md, and the app then uses your own profile instead of the example.', { needsConfirm: true });
  }
  let saved;
  try {
    saved = saveResume(body.text, { dataDir: ctx.profileOptions.dataDir });
  } catch (err) {
    if (err instanceof ResumeSaveError) throw new HttpError(400, err.message);
    throw err;
  }
  sendJson(res, 200, { profile: loadProfile(ctx.profileOptions), backup: saved.backup, note: STALE_SCORES });
}

const STALE_PREFERENCES = 'The next search uses these preferences. Fit scores for jobs you already analyzed were made with the old ones. Analyze a job again to update its score.';

// { preferences }: checks and saves data/preferences.json after copying the old one.
function savePreferencesEdits(req, res, ctx, body) {
  onlyKeys(body, ['preferences']);
  if (loadProfile(ctx.profileOptions).source === 'example') {
    throw new HttpError(409, 'The app is showing the fictional example profile. Save your own resume first, then your preferences.');
  }
  let saved;
  try {
    saved = savePreferences(body.preferences, { dataDir: ctx.profileOptions.dataDir });
  } catch (err) {
    if (err instanceof PreferencesSaveError) throw new HttpError(400, err.message);
    throw err;
  }
  sendJson(res, 200, { profile: loadProfile(ctx.profileOptions), backup: saved.backup, note: STALE_PREFERENCES });
}

const isActive = (run) => run?.state === 'queued' || run?.state === 'running';

// What each kind of background run does. run.stage is shown on the page while it runs.
const TASK_RUNS = {
  async search(ctx, id, run) {
    const profile = loadProfile(ctx.profileOptions);
    run.summary = await runSearch({
      db: ctx.db,
      profile,
      watchlist: loadWatchlist({ dataDir: ctx.profileOptions.dataDir }),
      get: ctx.getPage,
      env: ctx.env,
      llmFetch: ctx.llmFetch,
      ...(ctx.sleep ? { sleep: ctx.sleep } : {}),
      onProgress: (text) => (run.stage = text),
      ...ctx.searchOptions,
    });
    run.lines = summaryLines(run.summary);
  },
  async analyze(ctx, jobId, run) {
    const job = getJob(ctx.db, jobId);
    const analysis = await analyzePosting({
      posting: job.description,
      profile: loadProfile(ctx.profileOptions),
      fetch: ctx.llmFetch,
      onProgress: (stage) => (run.stage = stage),
    });
    run.analysisId = saveAnalysis(ctx.db, job.id, analysis);
  },
  async letter(ctx, jobId, run) {
    const job = getJob(ctx.db, jobId);
    const analysis = latestAnalysis(ctx.db, job.id);
    if (!analysis) {
      throw new LlmError('There is no analysis to build the letter from (the analysis did not finish). Analyze the job, then draft again.', { kind: 'no_analysis' });
    }
    run.stage = 'draft';
    const letter = await draftLetter({ profile: loadProfile(ctx.profileOptions), job, analysis, fetch: ctx.llmFetch });
    run.letterId = saveLetter(ctx.db, job.id, letter);
  },
  async resumeReview(ctx, id, run, { text, provider, target }) {
    run.stage = 'review';
    run.result = await reviewResume({ resume: text, provider, target, fetch: ctx.llmFetch, apiKey: ctx.env.ANTHROPIC_API_KEY });
  },
  async resumeRevise(ctx, id, run, { text, items, provider }) {
    run.stage = 'revise';
    run.result = await reviseSuggestions({ resume: text, items, provider, fetch: ctx.llmFetch, apiKey: ctx.env.ANTHROPIC_API_KEY });
  },
};

// Runs analyses, letter drafts, searches and resume reviews in the background, one at a time (the local model handles one
// request at a time anyway). The page polls the job to follow progress, so no request waits on the model.
function createRunner(ctx) {
  const runs = new Map();
  let queue = Promise.resolve();

  async function execute(kind, id, run, input) {
    run.state = 'running';
    run.startedAt = new Date().toISOString();
    try {
      await TASK_RUNS[kind](ctx, id, run, input);
      run.state = 'done';
    } catch (err) {
      run.state = 'failed';
      if (err instanceof LlmError) {
        run.error = { message: err.message, kind: err.kind, raw: err.raw, details: err.details };
      } else {
        console.error(err);
        const what = { letter: 'The letter draft', search: 'The search', analyze: 'The analysis', resumeReview: 'The resume review', resumeRevise: 'The rewrite with your answers' }[kind];
        run.error = { message: `${what} failed on the server. Details are in the terminal.`, kind: 'server', raw: null, details: [] };
      }
    }
    run.finishedAt = new Date().toISOString();
  }

  return {
    get: (kind, id) => runs.get(`${kind}:${id}`) ?? null,
    // kind is analyze or letter (id is the job), or search, resumeReview or resumeRevise (id is 0).
    // A run already queued or running for the same kind and id is reused. input is handed to the
    // task as it is and never put on the run, which the page reads.
    start(kind, id, input) {
      const key = `${kind}:${id}`;
      const current = runs.get(key);
      if (isActive(current)) return { run: current, started: false };
      const run = { kind, state: 'queued', stage: null, queuedAt: new Date().toISOString(), startedAt: null, finishedAt: null, error: null, analysisId: null, letterId: null };
      runs.set(key, run);
      queue = queue.then(() => execute(kind, id, run, input));
      return { run, started: true };
    },
    // Resolves when every queued run has finished (for tests).
    idle: () => queue,
  };
}

async function serveStatic(res, pathname, publicDir) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return sendText(res, 400, 'Bad request');
  }
  if (decoded.includes('\0')) return sendText(res, 400, 'Bad request');

  const file = resolve(publicDir, '.' + (decoded.endsWith('/') ? decoded + 'index.html' : decoded));
  const rel = relative(publicDir, file);
  const type = TYPES[extname(file).toLowerCase()];
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || !type) {
    return sendText(res, 404, 'Not found');
  }

  let body;
  try {
    body = await readFile(file);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EISDIR') return sendText(res, 404, 'Not found');
    throw err;
  }
  send(res, 200, type, body);
}

function send(res, status, type, body) {
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  res.end(res.req.method === 'HEAD' ? undefined : body);
}

function sendJson(res, status, value) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value));
}

function sendText(res, status, text) {
  send(res, status, 'text/plain; charset=utf-8', text);
}

if (import.meta.main) {
  const example = process.argv.includes('--example');
  let db;
  try {
    db = openDb(example ? ':memory:' : undefined);
  } catch (err) {
    console.error(`Could not open the database: ${err.message}`);
    process.exit(1);
  }
  // In example mode the data directory is a new empty folder, so data/ is never read and the
  // fictional profile in examples/ is used.
  const profileOptions = example ? { dataDir: mkdtempSync(join(tmpdir(), 'job-copilot-example-')), examplesDir: DEFAULT_EXAMPLES_DIR } : {};
  const server = createApp({ db, profileOptions });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Close the other program using it (maybe another copy of Job Copilot) and try again.`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log(`Job Copilot is running at http://${HOST}:${PORT} (press Ctrl+C to stop)`);
    if (example) console.log('Example mode: fictional example profile, in-memory database. Nothing is saved.');
  });
}
