// Public demo of Job Copilot. Start it with DEMO_MODE=1 node demo.mjs. Never reads data/.
//
// Every visitor gets a private copy of the app, kept apart by a random cookie: the fictional
// Jordan Avery profile from examples/, an in-memory database with the three example postings
// already analyzed, and a letter draft. Copies are thrown away after DEMO_RESET_MINUTES.
//
// - AI: only the server's small model, through the demo model gate (OLLAMA_URL), which caps
//   calls per visitor and per hour and runs one at a time. Never the desktop PC or Claude.
// - Search replays recorded replies from fictional job boards (test/fixtures/sources), without
//   scoring. Links are never fetched: the demo asks for pasted text instead.
// - Writes are capped per visitor per minute, and new copies per address per minute.
// - Screening shows saved results (src/demo-screenings.mjs): two tracked jobs, two new matches and
//   three fictional postings in Screened out, all checked by the real code, with no model call.
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.DEMO_MODE !== '1') {
  console.error('demo.mjs runs only with DEMO_MODE=1.');
  process.exit(1);
}

// The fictional job seeker lives in Riverton, NY: screening judges on-site work from there. Set
// before the app's modules load, since src/config.mjs reads it once.
process.env.SCREEN_HOME ||= 'Riverton, NY';
process.env.SCREEN_NEAR ||= 'Riverton';

const { createApp } = await import('./server.mjs');
const { analyzePosting } = await import('./src/analyze.mjs');
const { draftLetter } = await import('./src/letter.mjs');
const { addJob, dedupeKey, getJob, latestAnalysis, openDb, saveAnalysis, saveApplication, saveLetter, saveScreening } = await import('./src/db.mjs');
const { demoScreenings } = await import('./src/demo-screenings.mjs');
const { FetchError } = await import('./src/fetch-posting.mjs');
const { DEFAULT_EXAMPLES_DIR, loadProfile } = await import('./src/profile.mjs');

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const FIXTURES = join(ROOT, 'test', 'fixtures');
const PUBLIC_DIR = join(ROOT, 'public');

const HOST = process.env.BIND ?? '127.0.0.1';
const PORT = Number(process.env.PORT ?? 8791);
const RESET_MS = Number(process.env.DEMO_RESET_MINUTES ?? 60) * 60_000;
const MAX_VISITORS = Number(process.env.DEMO_MAX_VISITORS ?? 200);
const WRITES_PER_MINUTE = Number(process.env.DEMO_WRITES_PER_MINUTE ?? 30);
const NEW_PER_MINUTE = Number(process.env.DEMO_NEW_COPIES_PER_MINUTE ?? 10);
const COOKIE = 'jc_demo';
const COOKIE_PATH = process.env.DEMO_COOKIE_PATH ?? '/';
// Visitors are known to the model gate by a salted hash of their address, never the address itself.
const SALT = randomBytes(16);

const NO_LINKS = 'The public demo does not fetch links. Paste the text of the posting instead.';
const BANNER =
  '<p class="banner demo-banner">Public demo with a made-up job seeker (Jordan Avery) and sample jobs. ' +
  'Your changes are private to you and reset within an hour. AI runs on a small local model with a few requests per visitor; ' +
  'the real app uses a bigger model. <a href="https://cg-builds.com/tools/job-copilot/">About Job Copilot</a></p>';

// The fictional postings and their recorded model replies (the same ones the tests use).
const POSTINGS = ['ai-engineer-lumenfield', 'wordpress-developer-cedar-quill', 'fullstack-northwind-long'];
const WATCHLIST = {
  companies: [
    { name: 'Lumenfield Labs', source: 'greenhouse', board: 'lumenfieldlabs' },
    { name: 'Cedar & Quill Agency', source: 'lever', board: 'cedarquill' },
    { name: 'Quarrystone', source: 'ashby', board: 'quarrystone' },
  ],
  searches: ['AI engineer'],
};

const fixture = (path) => readFileSync(join(FIXTURES, path), 'utf8');

// Recorded model replies, picked by the posting the prompt is about and the task its schema asks for.
function recordedModel(name) {
  return async (url, init = {}) => {
    if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [] }));
    const { properties } = JSON.parse(init.body).format;
    const task = properties.claims ? 'letter' : properties.fit_score ? 'score' : 'extract';
    return new Response(fixture(`ollama/${name}.${task}.json`));
  };
}

// Search replays the fictional boards; every other address is refused, so the demo never fetches.
async function recordedPages(url) {
  if (url.includes('/boards/lumenfieldlabs/')) return { status: 200, headers: {}, body: fixture('sources/greenhouse-lumenfieldlabs.json'), url };
  if (url.includes('/postings/cedarquill')) return { status: 200, headers: {}, body: fixture('sources/lever-cedarquill.json'), url };
  if (url.includes('/job-board/quarrystone')) return { status: 200, headers: {}, body: fixture('sources/ashby-quarrystone.json'), url };
  if (url.startsWith('https://remotive.com/')) return { status: 200, headers: {}, body: fixture('sources/remotive-search.json'), url };
  throw new FetchError(NO_LINKS, 'blocked');
}

// A fresh private copy: data folder with the example profile, seeded in-memory database.
async function newCopy(visitor) {
  const dataDir = mkdtempSync(join(tmpdir(), 'jc-demo-'));
  copyFileSync(join(DEFAULT_EXAMPLES_DIR, 'resume.md'), join(dataDir, 'resume.md'));
  copyFileSync(join(DEFAULT_EXAMPLES_DIR, 'preferences.json'), join(dataDir, 'preferences.json'));
  writeFileSync(join(dataDir, 'watchlist.json'), JSON.stringify(WATCHLIST, null, 2));
  const profileOptions = { dataDir, examplesDir: DEFAULT_EXAMPLES_DIR };
  const db = openDb(':memory:');

  const profile = loadProfile(profileOptions);
  const ids = {};
  for (const name of POSTINGS) {
    const id = addJob(db, { description: fixture(`../../examples/postings/${name}.md`), source: 'paste' });
    saveAnalysis(db, id, await analyzePosting({ posting: getJob(db, id).description, profile, fetch: recordedModel(name) }));
    ids[name] = id;
  }
  const letterJob = getJob(db, ids['wordpress-developer-cedar-quill']);
  saveLetter(db, letterJob.id, await draftLetter({ profile, job: letterJob, analysis: latestAnalysis(db, letterJob.id), fetch: recordedModel('wordpress-developer-cedar-quill') }));
  const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  saveApplication(db, letterJob.id, { status: 'applied', appliedOn: day(-6), followUpOn: day(1), notes: 'Sent through the careers page.' });
  saveApplication(db, ids['ai-engineer-lumenfield'], { status: 'saved', notes: '' });

  // Saved screenings: the tracked jobs get theirs; the rest arrive as new matches, and the dropped
  // ones land in Screened out with their quoted reason.
  for (const s of demoScreenings(profile)) {
    let id = ids[s.name];
    if (!id) {
      const { title, company, location, description } = s.job;
      // No link: the postings are made up, so there is no original to open.
      id = addJob(db, { description, title, company, location, source: 'ashby', externalId: `demo/${s.name}`, dedupeKey: dedupeKey(company, title), inboxStatus: 'new' });
    }
    saveScreening(db, id, s.screening);
  }

  const llmFetch = (url, init = {}) => fetch(url, { ...init, headers: { ...(init.headers ?? {}), 'x-demo-visitor': visitor.key } });
  const app = createApp({
    db,
    profileOptions,
    publicDir: PUBLIC_DIR,
    llmFetch,
    getPage: recordedPages,
    env: {},
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 400))),
    searchOptions: { score: false },
  });
  return { app, db, dataDir };
}

const visitors = new Map(); // cookie id -> { key, created, writes, copy: Promise }
const newCopies = new Map(); // address hash -> times a copy was made in the last minute

function drop(id) {
  const v = visitors.get(id);
  visitors.delete(id);
  v?.copy.then(({ db, dataDir }) => {
    try {
      db.close();
    } catch {}
    rmSync(dataDir, { recursive: true, force: true });
  }, () => {});
}

function sweep() {
  const now = Date.now();
  for (const [id, v] of visitors) if (now - v.created >= RESET_MS) drop(id);
  for (const [key, times] of newCopies) {
    const recent = times.filter((t) => now - t < 60_000);
    if (recent.length) newCopies.set(key, recent);
    else newCopies.delete(key);
  }
}
setInterval(sweep, 30_000).unref();

function address(req) {
  const ip = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress || '';
  return createHash('sha256').update(SALT).update(ip).digest('hex').slice(0, 16);
}

function cookieId(req) {
  const match = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{22})(?:;|$)`).exec(req.headers.cookie ?? '');
  return match ? match[1] : null;
}

function plain(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(text);
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
}

const page = readFileSync(join(PUBLIC_DIR, 'index.html'), 'utf8').replace('<main>', `<main>\n      ${BANNER}`);

const server = createServer(async (req, res) => {
  try {
    const key = address(req);
    let id = cookieId(req);
    let v = id && visitors.get(id);
    if (!v) {
      // A known-good id whose copy has expired keeps its id, so the page's parallel requests share one copy.
      const made = newCopies.get(key) ?? [];
      if (made.length >= NEW_PER_MINUTE) return plain(res, 429, 'Too many new demo sessions from this address. Wait a minute and reload.');
      newCopies.set(key, [...made, Date.now()]);
      if (visitors.size >= MAX_VISITORS) drop([...visitors.entries()].sort((a, b) => a[1].created - b[1].created)[0][0]);
      id ??= randomBytes(16).toString('base64url').slice(0, 22);
      v = { key, created: Date.now(), writes: [] };
      v.copy = newCopy(v);
      const made_id = id;
      v.copy.catch((err) => {
        console.error(err);
        if (visitors.get(made_id) === v) visitors.delete(made_id);
      });
      visitors.set(id, v);
    }
    v.key = key;
    res.setHeader('Set-Cookie', `${COOKIE}=${id}; Path=${COOKIE_PATH}; Max-Age=${Math.round(RESET_MS / 1000)}; HttpOnly; Secure; SameSite=Strict`);

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const now = Date.now();
      v.writes = v.writes.filter((t) => now - t < 60_000);
      if (v.writes.length >= WRITES_PER_MINUTE) return json(res, 429, { error: 'That is a lot of changes in a minute for the demo. Wait a moment and try again.' });
      v.writes.push(now);
    }

    const { pathname } = new URL(req.url, 'http://demo');
    if ((pathname === '/' || pathname === '/index.html') && req.method === 'GET') {
      // The app's own page, with the demo banner. Same headers as the app sends.
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
      });
      return res.end(page);
    }
    const { app } = await v.copy;
    app.emit('request', req, res);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) plain(res, 500, 'The demo hit a problem. Reload the page to start a fresh copy.');
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Job Copilot demo on http://${HOST}:${PORT} (private copies, reset after ${RESET_MS / 60_000} minutes)`);
});
