import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { SCHEMA_VERSION, addJob, openDb, saveAnalysis } from '../src/db.mjs';
import { DEFAULT_EXAMPLES_DIR } from '../src/profile.mjs';

let server;
let port;
let emptyData;

const TODAY = '2026-10-20';
const posting = (name) => readFileSync(new URL(`../examples/postings/${name}.md`, import.meta.url), 'utf8');
const fixture = (path) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8');

// The fake local model. mode: ok (recorded replies for model.posting), down, missing, invalid.
// While model.hold is a promise, chat replies wait for it (to catch a run in progress).
// model.editLetter can change the recorded letter JSON (to simulate an unsupported claim).
const model = { mode: 'ok', posting: 'fullstack-northwind-long', hold: null, editLetter: null };
async function llmFetch(url, init = {}) {
  if (model.mode === 'down') throw new TypeError('fetch failed');
  if (model.hold && url.endsWith('/api/chat')) await model.hold;
  if (url.endsWith('/api/tags')) {
    const models = model.mode === 'missing' ? [{ name: 'tiny:latest', model: 'tiny:latest' }] : [{ name: 'qwen3.8:27b', model: 'qwen3.8:27b' }];
    return new Response(JSON.stringify({ models }));
  }
  if (model.mode === 'missing') return new Response(JSON.stringify({ error: "model 'qwen3.8:27b' not found" }), { status: 404 });
  const { properties } = JSON.parse(init.body).format;
  const task = properties.claims ? 'letter' : properties.fit_score ? 'score' : 'extract';
  const reply = JSON.parse(fixture(`ollama/${model.posting}.${task}.json`));
  if (model.mode === 'invalid') reply.message.content = '{"title": ""}';
  else if (task === 'letter' && model.editLetter) reply.message.content = JSON.stringify(model.editLetter(JSON.parse(reply.message.content)));
  return new Response(JSON.stringify(reply));
}

// Recorded pages instead of the network.
const LEVER_URL = 'https://jobs.lever.co/harborlanefictional/0f1e2d3c-4b5a-4968-8776-655443322110';
const LEVER_API = 'https://api.lever.co/v0/postings/harborlanefictional/0f1e2d3c-4b5a-4968-8776-655443322110';
const LOGIN_URL = 'https://portal.example.com/jobs/9';
const pages = [];
async function getPage(url) {
  pages.push(url);
  if (url === LEVER_API) return { status: 200, headers: { 'content-type': 'application/json' }, body: fixture('links/lever-posting.json'), url };
  if (url === LOGIN_URL) return { status: 200, headers: { 'content-type': 'text/html' }, body: fixture('links/login-wall.html'), url };
  return { status: 404, headers: {}, body: '', url };
}

let db;

before(async () => {
  emptyData = mkdtempSync(join(tmpdir(), 'job-copilot-server-'));
  db = openDb(':memory:');
  server = createApp({
    db,
    profileOptions: { dataDir: emptyData, examplesDir: DEFAULT_EXAMPLES_DIR },
    llmFetch,
    getPage,
    today: () => TODAY,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(emptyData, { recursive: true, force: true });
});

// Raw request so paths like /../ reach the server unchanged.
function get(path, { method = 'GET', host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('the home page is served with safety headers', async () => {
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^text\/html/);
  assert.match(res.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.match(res.body, /<title>Job Copilot<\/title>/);
});

test('the script and stylesheet are served with the right types', async () => {
  assert.match((await get('/app.js')).headers['content-type'], /^text\/javascript/);
  assert.match((await get('/styles.css')).headers['content-type'], /^text\/css/);
  assert.equal((await get('/fonts/archivo-latin-wght-normal.woff2')).headers['content-type'], 'font/woff2');
});

test('health reports the schema version', async () => {
  const res = await get('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true, schemaVersion: SCHEMA_VERSION });
});

test('the profile endpoint returns the example profile when data/ is empty', async () => {
  const res = await get('/api/profile');
  assert.equal(res.status, 200);
  const profile = JSON.parse(res.body);
  assert.equal(profile.source, 'example');
  assert.match(profile.resume, /Jordan Avery/);
  assert.deepEqual(profile.preferences.tracks, ['ai', 'wordpress']);
});

test('localhost is accepted as a host name', async () => {
  assert.equal((await get('/api/health', { host: `localhost:${port}` })).status, 200);
});

test('requests for another host name are refused', async () => {
  const res = await get('/api/profile', { host: `evil.example:${port}` });
  assert.equal(res.status, 403);
  assert.doesNotMatch(res.body, /Jordan/);
});

test('files outside public/ cannot be read', async () => {
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/..%2fserver.mjs', '/%2e%2e%5cserver.mjs']) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
    assert.doesNotMatch(res.body, /job-copilot|createApp/, path);
  }
});

test('unknown files, unknown types and bad encodings get clean errors', async () => {
  assert.equal((await get('/missing.js')).status, 404);
  assert.equal((await get('/index.txt')).status, 404);
  assert.equal((await get('/api/nothing')).status, 404);
  assert.equal((await get('/%E0%A4%A')).status, 400);
  assert.equal((await get('/a%00.js')).status, 400);
});

test('only GET and HEAD are allowed', async () => {
  const res = await get('/api/profile', { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.allow, 'GET, HEAD');
  const head = await get('/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
});

// ---- Milestone 3: write endpoints, jobs, analysis and tracker ----

// A JSON request that looks like it came from the app's own page unless the headers say otherwise.
// A header set to null is left out.
function call(method, path, body, headers = {}) {
  const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const all = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', ...headers };
  for (const [k, v] of Object.entries(all)) if (v === null) delete all[k];
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: all }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function getJson(path) {
  const res = await get(path);
  return { status: res.status, body: JSON.parse(res.body) };
}

async function addPasted(name = 'fullstack-northwind-long') {
  const res = await call('POST', '/api/jobs', { text: posting(name) });
  assert.equal(res.status, 201);
  return res.body.job.id;
}

test('write requests from other sites or without an origin are refused', async () => {
  const body = { text: posting('ai-engineer-lumenfield') };
  for (const headers of [
    { origin: null },
    { origin: 'http://evil.example' },
    { origin: `http://127.0.0.1:${port + 1}` },
    { origin: `https://127.0.0.1:${port}` },
    { origin: 'null' },
    { origin: null, referer: 'http://evil.example/page' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
  ]) {
    const res = await call('POST', '/api/jobs', body, headers);
    assert.equal(res.status, 403, JSON.stringify(headers));
  }
  assert.equal((await getJson('/api/jobs')).body.jobs.length, 0);

  const viaReferer = await call('POST', '/api/jobs', body, { origin: null, referer: `http://localhost:${port}/#/add`, 'sec-fetch-site': 'same-origin' });
  assert.equal(viaReferer.status, 201);
});

test('write requests must be JSON objects within the size limit', async () => {
  assert.equal((await call('POST', '/api/jobs', 'text=hello', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await call('POST', '/api/jobs', '{"text": "x"}', { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await call('POST', '/api/jobs', '{not json')).status, 400);
  assert.equal((await call('POST', '/api/jobs', '[1, 2]')).status, 400);
  const huge = await call('POST', '/api/jobs', { text: 'x'.repeat(300 * 1024) });
  assert.equal(huge.status, 413);
  assert.match(huge.body.error, /larger than 256 KB/);
  // Large enough that the client is still sending when the answer is ready: it must get the 413,
  // not a connection reset.
  assert.equal((await call('POST', '/api/jobs', { text: 'x'.repeat(4 * 1024 * 1024) })).status, 413);
});

test('adding a job validates its input', async () => {
  const cases = [
    [{}, /Paste the posting text or a link/],
    [{ text: '   ' }, /Paste the posting text or a link/],
    [{ text: 'Too short' }, /too short/],
    [{ text: 'x'.repeat(100001) }, /longer than 100,000/],
    [{ text: 42 }, /must be text/],
    [{ text: posting('ai-engineer-lumenfield'), url: LEVER_URL }, /not both/],
    [{ text: posting('ai-engineer-lumenfield'), title: 'Extra' }, /Unknown field: title/],
    [{ url: `https://example.com/${'a'.repeat(2050)}` }, /too long/],
  ];
  for (const [body, error] of cases) {
    const res = await call('POST', '/api/jobs', body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
    assert.match(res.body.error, error);
  }
});

test('only the listed methods are allowed on each route', async () => {
  const res = await call('PATCH', '/api/jobs', {});
  assert.equal(res.status, 405);
  assert.equal(res.headers.allow, 'GET, HEAD, POST');
  assert.equal((await call('GET', '/api/jobs/1/analyze')).status, 405);
  assert.equal((await call('POST', '/api/jobs/1/application', {})).headers.allow, 'PATCH');
});

test('a pasted job is analyzed in the background and its score shows in the list', async () => {
  model.mode = 'ok';
  model.posting = 'fullstack-northwind-long';
  const id = await addPasted();

  let list = (await getJson('/api/jobs')).body;
  assert.equal(list.today, TODAY);
  const listed = list.jobs.find((j) => j.id === id);
  assert.equal(listed.fitScore, null);
  assert.equal(listed.application, null);
  assert.ok(listed.preview.length > 0);

  let release;
  model.hold = new Promise((resolve) => (release = resolve));
  const started = await call('POST', `/api/jobs/${id}/analyze`, {});
  assert.equal(started.status, 202);
  assert.equal(started.body.run.state, 'queued');
  const running = (await getJson(`/api/jobs/${id}`)).body.run;
  assert.equal(running.state, 'running');
  assert.equal(running.stage, 'extract');
  const again = await call('POST', `/api/jobs/${id}/analyze`, {});
  assert.equal(again.status, 200, 'a second start while running joins the first');
  model.hold = null;
  release();
  await server.runner.idle();

  const detail = (await getJson(`/api/jobs/${id}`)).body;
  assert.equal(detail.run.state, 'done');
  assert.equal(detail.run.stage, 'score');
  assert.equal(detail.analysis.model, 'ollama/qwen3.8:27b');
  assert.deepEqual(detail.analysis.fields.models, { extract: 'ollama/qwen3.8:27b', score: 'ollama/qwen3.8:27b' });
  assert.equal(detail.analysis.fields.location, null, 'no location stated, none guessed');
  assert.equal(detail.analysis.fields.salary_text, null, 'no salary stated, none guessed');
  assert.ok(detail.analysis.fields.trimmed.removed.includes('Benefits'));
  assert.ok(detail.analysis.requirements.every((r) => 'evidenceFound' in r));
  assert.deepEqual(detail.job.sources.map((s) => s.source), ['paste']);
  assert.equal(detail.job.title, detail.analysis.fields.title);

  list = (await getJson('/api/jobs')).body;
  assert.equal(list.jobs.find((j) => j.id === id).fitScore, detail.analysis.fitScore);
  assert.equal(list.jobs.find((j) => j.id === id).track, 'wordpress');
});

test('a reply that fails validation twice is shown with the raw reply', async () => {
  model.mode = 'invalid';
  const id = await addPasted();
  await call('POST', `/api/jobs/${id}/analyze`, {});
  await server.runner.idle();
  const { run, analysis } = (await getJson(`/api/jobs/${id}`)).body;
  assert.equal(analysis, null);
  assert.equal(run.state, 'failed');
  assert.equal(run.error.kind, 'invalid_reply');
  assert.equal(run.error.raw, '{"title": ""}');
  assert.match(run.error.message, /after one retry/);
  assert.ok(run.error.details.length > 0);
});

test('Ollama not running or the model not pulled is explained, nothing crashes', async () => {
  model.mode = 'down';
  let status = (await getJson('/api/ollama')).body;
  assert.equal(status.running, false);
  assert.match(status.message, /Ollama is not running/);

  const id = await addPasted();
  await call('POST', `/api/jobs/${id}/analyze`, {});
  await server.runner.idle();
  let run = (await getJson(`/api/jobs/${id}`)).body.run;
  assert.equal(run.state, 'failed');
  assert.equal(run.error.kind, 'unavailable');
  assert.match(run.error.message, /Start Ollama/);

  model.mode = 'missing';
  status = (await getJson('/api/ollama')).body;
  assert.equal(status.running, true);
  assert.equal(status.modelInstalled, false);
  assert.match(status.message, /ollama pull qwen3\.8:27b/);
  await call('POST', `/api/jobs/${id}/analyze`, {});
  await server.runner.idle();
  run = (await getJson(`/api/jobs/${id}`)).body.run;
  assert.equal(run.error.kind, 'model_missing');

  model.mode = 'ok';
  assert.equal((await getJson('/api/ollama')).body.modelInstalled, true);
  assert.equal((await getJson('/api/health')).status, 200);
});

test('a Lever link is fetched once; adding it again opens the stored job', async () => {
  const first = await call('POST', '/api/jobs', { url: `${LEVER_URL}/apply` });
  assert.equal(first.status, 201);
  assert.equal(first.body.existing, false);
  assert.equal(first.body.job.title, 'WordPress Developer');
  assert.equal(first.body.job.location, 'Riverton, NY');
  assert.deepEqual(first.body.job.sources.map((s) => s.source), ['lever']);
  assert.match(first.body.job.description, /Salary range: 95,000 to 120,000 USD/);

  const fetched = pages.length;
  const second = await call('POST', '/api/jobs', { url: LEVER_URL });
  assert.equal(second.status, 200);
  assert.equal(second.body.existing, true);
  assert.equal(second.body.job.id, first.body.job.id);
  assert.equal(pages.length, fetched, 'no second fetch');
});

test('links that cannot be read ask for pasted text', async () => {
  const fetched = pages.length;
  const cases = [
    ['https://www.linkedin.com/jobs/view/123', 'forbidden_site'],
    ['http://127.0.0.1:8090/api/jobs', 'blocked_address'],
    ['http://169.254.169.254/latest/meta-data/', 'blocked_address'],
    ['file:///C:/Windows/win.ini', 'bad_url'],
  ];
  for (const [url, kind] of cases) {
    const res = await call('POST', '/api/jobs', { url });
    assert.equal(res.status, 422, url);
    assert.equal(res.body.kind, kind, url);
    assert.equal(res.body.askForText, true);
  }
  assert.equal(pages.length, fetched, 'none of these were fetched');

  const login = await call('POST', '/api/jobs', { url: LOGIN_URL });
  assert.equal(login.status, 422);
  assert.equal(login.body.kind, 'login');
  assert.match(login.body.error, /paste it instead/);
});

test('the tracker validates and saves status, dates and notes', async () => {
  const id = await addPasted('ai-engineer-lumenfield');
  const path = `/api/jobs/${id}/application`;
  const bad = [
    [{}, /Nothing to save/],
    [{ status: 'ghosted' }, /status must be one of/],
    [{ appliedOn: '2026-02-30' }, /Applied date must be a date/],
    [{ followUpOn: '20/10/2026' }, /Follow-up date must be a date/],
    [{ followUpOn: 20261020 }, /Follow-up date must be a date/],
    [{ notes: 5 }, /notes must be text/],
    [{ notes: 'x'.repeat(10001) }, /at most 10,000/],
    [{ status: 'applied', salary: 1 }, /Unknown field: salary/],
  ];
  for (const [body, error] of bad) {
    const res = await call('PATCH', path, body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
    assert.match(res.body.error, error);
  }
  assert.equal((await call('PATCH', '/api/jobs/99999/application', { status: 'applied' })).status, 404);
  assert.equal((await call('PATCH', path, { status: 'applied' }, { origin: 'http://evil.example' })).status, 403);

  const saved = await call('PATCH', path, { status: 'applied', appliedOn: '2026-10-10', followUpOn: '2026-10-17', notes: 'Sent through the careers page.' });
  assert.equal(saved.status, 200);
  const { updatedAt, ...app } = saved.body.application;
  assert.match(updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(app, { status: 'applied', appliedOn: '2026-10-10', followUpOn: '2026-10-17', notes: 'Sent through the careers page.' });

  const partial = await call('PATCH', path, { status: 'interviewing', followUpOn: null });
  assert.equal(partial.body.application.appliedOn, '2026-10-10', 'fields left out keep their value');
  assert.equal(partial.body.application.followUpOn, null);
  assert.equal((await getJson(`/api/jobs/${id}`)).body.application.status, 'interviewing');
});

test('follow-ups due today or earlier are flagged, closed jobs are not', async () => {
  const track = async (followUpOn, status = 'applied') => {
    const id = await addPasted('wordpress-developer-cedar-quill');
    await call('PATCH', `/api/jobs/${id}/application`, { status, followUpOn });
    return id;
  };
  const dueToday = await track(TODAY);
  const overdue = await track('2026-10-01', 'interviewing');
  const later = await track('2026-11-01');
  const rejected = await track('2026-10-01', 'rejected');
  const withdrawn = await track('2026-10-19', 'withdrawn');

  const { jobs } = (await getJson('/api/jobs')).body;
  const due = (id) => jobs.find((j) => j.id === id).followUpDue;
  assert.equal(due(dueToday), true);
  assert.equal(due(overdue), true);
  assert.equal(due(later), false);
  assert.equal(due(rejected), false);
  assert.equal(due(withdrawn), false);
});

test('unknown jobs get a clean 404', async () => {
  assert.equal((await getJson('/api/jobs/424242')).status, 404);
  assert.equal((await call('POST', '/api/jobs/424242/analyze', {})).status, 404);
  assert.equal((await get('/api/jobs/abc')).status, 404);
});

// ---- Milestone 4: cover letters ----

async function analyzed(name = 'fullstack-northwind-long') {
  model.mode = 'ok';
  model.posting = name;
  const id = await addPasted(name);
  await call('POST', `/api/jobs/${id}/analyze`, {});
  await server.runner.idle();
  return id;
}

async function drafted(name) {
  const id = await analyzed(name);
  assert.equal((await call('POST', `/api/jobs/${id}/letter`, {})).status, 202);
  await server.runner.idle();
  return { id, letter: (await getJson(`/api/jobs/${id}`)).body.letter };
}

test('a letter needs an analysis first, and says so', async () => {
  model.mode = 'ok';
  const id = await addPasted();
  const res = await call('POST', `/api/jobs/${id}/letter`, {});
  assert.equal(res.status, 409);
  assert.equal(res.body.needsAnalysis, true);
  assert.match(res.body.error, /not been analyzed yet/);
  assert.equal((await getJson(`/api/jobs/${id}`)).body.letterRun, null);
  assert.equal((await call('POST', '/api/jobs/424242/letter', {})).status, 404);
  assert.equal((await call('POST', `/api/jobs/${id}/letter`, { tone: 'formal' })).status, 400);
});

test('a draft queued while the analysis runs starts right after it', async () => {
  model.mode = 'ok';
  model.posting = 'ai-engineer-lumenfield';
  const id = await addPasted('ai-engineer-lumenfield');
  let release;
  model.hold = new Promise((resolve) => (release = resolve));
  await call('POST', `/api/jobs/${id}/analyze`, {});
  const queued = await call('POST', `/api/jobs/${id}/letter`, {});
  assert.equal(queued.status, 202);
  assert.equal(queued.body.run.state, 'queued');
  assert.equal((await call('POST', `/api/jobs/${id}/letter`, {})).status, 200, 'a second start joins the first');
  model.hold = null;
  release();
  await server.runner.idle();

  const { run, letterRun, letter, analysis } = (await getJson(`/api/jobs/${id}`)).body;
  assert.equal(run.state, 'done');
  assert.equal(letterRun.state, 'done');
  assert.equal(letterRun.stage, 'draft');
  assert.equal(letterRun.letterId, letter.id);
  assert.ok(analysis);
  assert.equal(letter.model, 'ollama/qwen3.8:27b');
  assert.match(letter.body, /^Dear .*Lumenfield/);
  assert.match(letter.body, /\nJordan Avery$/);
  assert.doesNotMatch(letter.body, /—/);
  assert.deepEqual(letter.flags, []);
  assert.equal(letter.editedAt, null);
});

test('redrafting keeps the earlier draft; the page gets the latest', async () => {
  const { id, letter: first } = await drafted('wordpress-developer-cedar-quill');
  await call('POST', `/api/jobs/${id}/letter`, {});
  await server.runner.idle();
  const latest = (await getJson(`/api/jobs/${id}`)).body.letter;
  assert.ok(latest.id > first.id);
  const rows = db.prepare('SELECT id FROM letters WHERE job_id = ? ORDER BY id').all(id).map((r) => r.id);
  assert.deepEqual(rows, [first.id, latest.id]);

  const stale = await call('PATCH', `/api/letters/${first.id}`, { body: 'Edited old draft' });
  assert.equal(stale.status, 409);
  assert.match(stale.body.error, /newer draft/);
  assert.equal(db.prepare('SELECT body FROM letters WHERE id = ?').get(first.id).body, first.body, 'nothing saved');
});

test('unsupported claims are flagged and can be confirmed; saving reruns the style checks', async () => {
  model.editLetter = (r) => ({
    ...r,
    paragraphs: [...r.paragraphs, 'I also ran a team of 9 engineers.'],
    claims: [...r.claims, { claim: 'I ran a team of 9 engineers', resume_quote: 'Ran a team of 9 engineers' }],
  });
  const { letter } = await drafted('ai-engineer-lumenfield');
  model.editLetter = null;
  assert.deepEqual(letter.flags.map((f) => [f.id, f.kind, f.confirmed]), [['c1', 'claim', false], ['n1', 'number', false]]);
  assert.match(letter.body, /I also ran a team of 9 engineers\./, 'flagged, not removed');

  const edited = `${letter.body.replace('I also ran a team of 9 engineers.', 'I am glad to learn — fast.')}\n\n${'more '.repeat(400)}`;
  const res = await call('PATCH', `/api/letters/${letter.id}`, { body: edited.replace(/\n/g, '\r\n'), confirmed: ['n1'] });
  assert.equal(res.status, 200);
  const saved = res.body.letter;
  assert.equal(saved.body, edited, 'line endings are stored as newlines');
  assert.ok(saved.editedAt);
  assert.deepEqual(saved.flags.map((f) => [f.id, f.confirmed]), [['c1', false], ['n1', true], ['s-em-dash', undefined], ['s-length', undefined]]);

  const fixed = await call('PATCH', `/api/letters/${letter.id}`, { body: letter.body.replace('I also ran a team of 9 engineers.', '') });
  assert.deepEqual(fixed.body.letter.flags.map((f) => [f.id, f.confirmed]), [['c1', false], ['n1', true]], 'claim flags stay; style flags clear');
  const unconfirm = await call('PATCH', `/api/letters/${letter.id}`, { confirmed: [] });
  assert.equal(unconfirm.body.letter.flags.find((f) => f.id === 'n1').confirmed, false);
});

test('saving a letter validates every input', async () => {
  const { letter } = await drafted('fullstack-northwind-long');
  const cases = [
    [{}, /Nothing to save/],
    [{ body: 'Hi', extra: 1 }, /Unknown field: extra/],
    [{ body: 42 }, /must be text/],
    [{ body: '   \n ' }, /empty/],
    [{ body: 'x'.repeat(10001) }, /at most 10,000 characters/],
    [{ body: 'Dear team,\u0000' }, /control characters/],
    [{ confirmed: 'n1' }, /flag ids/],
    [{ confirmed: ['nope'] }, /flag ids/],
    [{ confirmed: [1] }, /flag ids/],
  ];
  for (const [body, error] of cases) {
    const res = await call('PATCH', `/api/letters/${letter.id}`, body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
    assert.match(res.body.error, error);
  }
  assert.equal((await call('PATCH', '/api/letters/424242', { body: 'Hi' })).status, 404);
  assert.equal((await call('PATCH', `/api/letters/${letter.id}`, { body: 'Hi' }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await call('PATCH', `/api/letters/${letter.id}`, 'body=Hi', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await call('POST', `/api/letters/${letter.id}`, { body: 'Hi' })).status, 405);
  assert.equal((await call('GET', `/api/jobs/${letter.jobId}/letter`)).status, 405);
  const unchanged = db.prepare('SELECT body, edited_at FROM letters WHERE id = ?').get(letter.id);
  assert.deepEqual({ ...unchanged }, { body: letter.body, edited_at: null });
});

test('a letter reply that fails validation twice is shown with the raw reply', async () => {
  const id = await analyzed('fullstack-northwind-long');
  model.mode = 'invalid';
  await call('POST', `/api/jobs/${id}/letter`, {});
  await server.runner.idle();
  model.mode = 'ok';
  const { letterRun, letter } = (await getJson(`/api/jobs/${id}`)).body;
  assert.equal(letter, null);
  assert.equal(letterRun.state, 'failed');
  assert.equal(letterRun.error.kind, 'invalid_reply');
  assert.equal(letterRun.error.raw, '{"title": ""}');
  assert.ok(letterRun.error.details.length > 0);
});

// ---- Milestone 5: auto-search and the "New matches" inbox ----

test('the example profile never searches real sources', async () => {
  const inbox = (await getJson('/api/inbox')).body;
  assert.equal(inbox.canSearch, false);
  assert.match(inbox.needsProfile, /needs your own resume/);
  assert.deepEqual(inbox.jobs, []);
  const res = await call('POST', '/api/search', {});
  assert.equal(res.status, 409);
  assert.match(res.body.error, /needs your own resume/);
  assert.equal(pages.filter((u) => /greenhouse|lever|remotive|adzuna/.test(u) && !u.includes('harborlane')).length, 0);
});

test('a search runs in the background and fills the inbox; matches can be kept or dismissed', async () => {
  // A data folder with a copy of the fictional profile and a fictional watchlist (never data/).
  const dataDir = mkdtempSync(join(tmpdir(), 'job-copilot-search-'));
  copyFileSync(join(DEFAULT_EXAMPLES_DIR, 'resume.md'), join(dataDir, 'resume.md'));
  copyFileSync(join(DEFAULT_EXAMPLES_DIR, 'preferences.json'), join(dataDir, 'preferences.json'));
  writeFileSync(
    join(dataDir, 'watchlist.json'),
    JSON.stringify({ companies: [{ name: 'Lumenfield Labs', source: 'greenhouse', board: 'lumenfieldlabs' }, { name: 'Cedar & Quill Agency', source: 'lever', board: 'cedarquill' }], searches: ['AI engineer'] }),
  );
  const fetched = [];
  let release;
  const hold = new Promise((resolve) => (release = resolve));
  const sourcePages = async (url) => {
    fetched.push(url);
    await hold;
    if (url.includes('/boards/lumenfieldlabs/')) return { status: 200, headers: {}, body: fixture('sources/greenhouse-lumenfieldlabs.json'), url };
    if (url.includes('/postings/cedarquill')) return { status: 200, headers: {}, body: fixture('sources/lever-cedarquill.json'), url };
    if (url.startsWith('https://remotive.com/')) return { status: 200, headers: {}, body: fixture('sources/remotive-search.json'), url };
    return { status: 404, headers: {}, body: '', url };
  };
  const scoring = async (url, init) => {
    if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen3.8:27b', model: 'qwen3.8:27b' }] }));
    const body = JSON.parse(init.body);
    if (body.format.properties.duties) return new Response(fixture('ollama/screen-cedar-quill.json'));
    const task = body.format.properties.fit_score ? 'score' : 'extract';
    const text = body.messages.at(-1).content;
    const name = /Lumenfield/.test(text) ? 'ai-engineer-lumenfield' : /Cedar & Quill/.test(text) ? 'wordpress-developer-cedar-quill' : 'fullstack-northwind-long';
    return new Response(fixture(`ollama/${name}.${task}.json`));
  };
  const app = createApp({ db: openDb(':memory:'), profileOptions: { dataDir, examplesDir: DEFAULT_EXAMPLES_DIR }, llmFetch: scoring, getPage: sourcePages, env: {}, sleep: async () => {}, today: () => TODAY });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const at = app.address().port;
  const send = (method, path, body, headers = {}) =>
    new Promise((resolve, reject) => {
      const all = { host: `127.0.0.1:${at}`, origin: `http://127.0.0.1:${at}`, 'content-type': 'application/json', ...headers };
      const req = request({ host: '127.0.0.1', port: at, path, method, headers: all }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
      });
      req.on('error', reject);
      req.end(body === undefined ? '' : JSON.stringify(body));
    });

  try {
    let inbox = (await send('GET', '/api/inbox')).body;
    assert.equal(inbox.canSearch, true);
    assert.equal(inbox.watchlist.companies.length, 2);
    assert.deepEqual(inbox.sources.map((s) => [s.source, s.enabled]), [['greenhouse', true], ['lever', true], ['ashby', true], ['ycombinator', false], ['remotive', true], ['himalayas', false], ['jobicy', false], ['remoteok', false], ['adzuna', false], ['alerts', false]]);

    assert.equal((await send('POST', '/api/search', { force: true })).status, 400);
    assert.equal((await send('POST', '/api/search', {}, { origin: 'http://evil.example' })).status, 403);
    const started = await send('POST', '/api/search', {});
    assert.equal(started.status, 202);
    assert.equal((await send('POST', '/api/search', {})).status, 200, 'a second click joins the running search');
    assert.equal((await send('GET', '/api/inbox')).body.run.state, 'running');
    release();
    await app.runner.idle();

    inbox = (await send('GET', '/api/inbox')).body;
    assert.equal(inbox.run.state, 'done');
    assert.match(inbox.run.lines.join('\n'), /New in the inbox: 3\. Screened this run: 2 meet all, 0 one gap, 1 screened out\./);
    assert.match(inbox.run.lines.join('\n'), /Scored this run: 2\./, 'a screened-out job is not scored');
    assert.equal(inbox.jobs.length, 2);
    assert.ok(inbox.jobs.every((j) => j.screening?.verdict === 'meets_all'));
    assert.deepEqual(inbox.screenedOut.map((j) => [j.title, j.reason, j.quote]), [['WordPress Developer', 'The workplace line says on-site or hybrid, away from Hyde Park, NY', 'Workplace: hybrid']]);
    assert.ok(inbox.jobs.every((j) => typeof j.fitScore === 'number'));
    assert.ok(inbox.sources.find((s) => s.source === 'remotive').last, 'the fetch is logged for the rate limit');
    assert.equal(fetched.filter((u) => u.startsWith('https://remotive.com/')).length, 1);
    assert.equal((await send('GET', '/api/jobs')).body.jobs.length, 0, 'matches wait in the inbox');

    const [best, next] = inbox.jobs;
    for (const [body, error] of [[{}, /status must be one of/], [{ status: 'deleted' }, /status must be one of/], [{ status: 'kept', note: 'x' }, /Unknown field: note/]]) {
      const res = await send('PATCH', `/api/jobs/${best.id}/inbox`, body);
      assert.equal(res.status, 400);
      assert.match(res.body.error, error);
    }
    assert.equal((await send('PATCH', '/api/jobs/424242/inbox', { status: 'kept' })).status, 404);
    assert.equal((await send('PATCH', `/api/jobs/${best.id}/inbox`, { status: 'kept' })).body.job.inboxStatus, 'kept');
    assert.equal((await send('PATCH', `/api/jobs/${next.id}/inbox`, { status: 'dismissed' })).status, 200);

    inbox = (await send('GET', '/api/inbox')).body;
    assert.equal(inbox.jobs.length, 0);
    assert.deepEqual((await send('GET', '/api/jobs')).body.jobs.map((j) => j.id), [best.id], 'kept jobs join the job list');
  } finally {
    await new Promise((resolve) => app.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---- Milestone 8: resume editor ----

const weakResume = readFileSync(new URL('../examples/resume-weak.md', import.meta.url), 'utf8');

// The fake model for resume runs: the recorded resume-weak replies, from Ollama or (in the Messages
// API shape) from Claude. While resumeModel.hold is a promise, replies wait for it (to catch a run
// in progress). Every request body is kept in resumeModel.requests.
const resumeModel = { hold: null, requests: [] };
async function resumeFetch(url, init) {
  if (resumeModel.hold) await resumeModel.hold;
  const body = JSON.parse(init.body);
  resumeModel.requests.push({ url, body });
  if (url.startsWith('https://api.anthropic.com/')) {
    const text = JSON.parse(fixture('ollama/resume-weak.review.json')).message.content;
    return new Response(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  }
  return new Response(fixture(`ollama/resume-weak.${body.format.properties.rewrites ? 'revise' : 'review'}.json`));
}

// Runs fn against a separate app with its own empty data folder (so saving never changes the shared
// one) and, unless env says otherwise, no Claude key.
async function withResumeApp(fn, { env = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'job-copilot-resume-'));
  const db = openDb(':memory:');
  resumeModel.requests = [];
  const app = createApp({ db, profileOptions: { dataDir, examplesDir: DEFAULT_EXAMPLES_DIR }, llmFetch: resumeFetch, env, today: () => TODAY });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const at = app.address().port;
  const send = (method, path, body, headers = {}) =>
    new Promise((resolve, reject) => {
      const all = { host: `127.0.0.1:${at}`, origin: `http://127.0.0.1:${at}`, 'content-type': 'application/json', ...headers };
      for (const [k, v] of Object.entries(all)) if (v === null) delete all[k];
      const req = request({ host: '127.0.0.1', port: at, path, method, headers: all }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
      });
      req.on('error', reject);
      req.end(body === undefined ? '' : JSON.stringify(body));
    });
  try {
    await fn({ send, app, dataDir, db });
  } finally {
    resumeModel.hold = null;
    await app.runner.idle();
    await new Promise((resolve) => app.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('a resume review answers with the rule checks at once and finishes in the background', () =>
  withResumeApp(async ({ send, app }) => {
    assert.deepEqual((await send('GET', '/api/resume/review')).body, { review: null, revise: null, claudeAvailable: false });
    const started = await send('POST', '/api/resume/review', { text: weakResume });
    assert.equal(started.status, 202);
    assert.equal(started.body.issues.length, 23);
    assert.equal(started.body.issues[0].id, 'contact_phone');
    assert.equal(started.body.run.kind, 'resumeReview');

    await app.runner.idle();
    const { review, revise } = (await send('GET', '/api/resume/review')).body;
    assert.equal(review.state, 'done');
    assert.equal(review.result.suggestions.length, 7);
    assert.equal(review.result.model, 'ollama/qwen3.8:27b');
    assert.equal(review.input, undefined, 'the resume text is not kept on the run');
    assert.equal(revise, null);
  }));

test('resume review input is checked before anything runs', () =>
  withResumeApp(async ({ send }) => {
    const cases = [
      [{ text: '   ' }, /empty/],
      [{ text: 42 }, /must be text/],
      [{ text: weakResume, model: 'x' }, /Unknown field: model/],
      [{ text: weakResume, provider: 'gpt' }, /provider must be auto, ollama or claude/],
      [{ text: weakResume, provider: 'claude' }, /ANTHROPIC_API_KEY is not set/],
    ];
    for (const [body, error] of cases) {
      const res = await send('POST', '/api/resume/review', body);
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
      assert.match(res.body.error, error);
    }
    assert.equal((await send('POST', '/api/resume/review', { text: weakResume }, { origin: 'http://evil.example' })).status, 403);
    assert.deepEqual((await send('GET', '/api/resume/review')).body, { review: null, revise: null, claudeAvailable: false });
  }));

test('a second resume review while one is running is refused, not joined', () =>
  withResumeApp(async ({ send, app }) => {
    let release;
    resumeModel.hold = new Promise((resolve) => (release = resolve));
    assert.equal((await send('POST', '/api/resume/review', { text: weakResume })).status, 202);
    const again = await send('POST', '/api/resume/review', { text: `${weakResume}\n- Built 2 more sites` });
    assert.equal(again.status, 409);
    assert.match(again.body.error, /still running/);
    release();
    await app.runner.idle();
    assert.equal((await send('POST', '/api/resume/review', { text: weakResume })).status, 202, 'a new review can start once it is done');
  }));

test('opening the Resume tab reviews the saved resume at once, and opening it again reuses that review', () =>
  withResumeApp(async ({ send, app, dataDir }) => {
    const none = await send('POST', '/api/resume/review', { saved: true });
    assert.equal(none.status, 409, 'the example profile has no saved resume to fix');
    assert.equal(none.body.needsResume, true);
    assert.match(none.body.error, /no data\/resume\.md yet/);

    writeFileSync(join(dataDir, 'resume.md'), weakResume);
    let release;
    resumeModel.hold = new Promise((resolve) => (release = resolve));
    const first = await send('POST', '/api/resume/review', { saved: true, provider: 'ollama' });
    assert.equal(first.status, 202);
    assert.equal(first.body.text, weakResume, 'the page gets the text it shows above the suggestions');
    assert.equal(first.body.issues.length, 23);
    assert.match(first.body.run.textKey, /^[0-9a-f]{64}$/, 'a hash, never the resume text');

    const whileRunning = await send('POST', '/api/resume/review', { saved: true, provider: 'ollama' });
    assert.equal(whileRunning.status, 200, 'a reload while it runs joins the same review');
    assert.equal(whileRunning.body.run.queuedAt, first.body.run.queuedAt);
    release();
    await app.runner.idle();

    const afterwards = await send('POST', '/api/resume/review', { saved: true, provider: 'ollama' });
    assert.equal(afterwards.status, 200);
    assert.equal(afterwards.body.run.state, 'done');
    assert.equal(afterwards.body.run.result.suggestions.length, 7);
    assert.equal(resumeModel.requests.length, 1, 'the model ran once for all three opens');

    // A changed resume, or a pasted review of the same text, starts a new review.
    writeFileSync(join(dataDir, 'resume.md'), `${weakResume}\n- Built 2 more sites\n`);
    const changed = await send('POST', '/api/resume/review', { saved: true, provider: 'ollama' });
    assert.equal(changed.status, 202);
    await app.runner.idle();
    const pasted = await send('POST', '/api/resume/review', { text: weakResume });
    assert.equal(pasted.status, 202);
    assert.equal(pasted.body.text, undefined, 'pasted text is not sent back');
    await app.runner.idle();
    assert.equal(resumeModel.requests.length, 3);

    for (const [body, error] of [
      [{ saved: false }, /saved must be true/],
      [{ saved: true, text: weakResume }, /not both/],
    ]) {
      const res = await send('POST', '/api/resume/review', body);
      assert.equal(res.status, 400);
      assert.match(res.body.error, error);
    }
  }));

test('answers are checked, then the rewrite runs in the background and flags new numbers', () =>
  withResumeApp(async ({ send, app }) => {
    const items = [
      { id: 'r1', original: 'I am a hard working web developer who loves building websites and learning new things.', rewrite: 'Web developer with [number] years of experience', question: 'How many years?', answer: '6 years' },
      { id: 'r2', original: 'Responsible for building websites for clients', rewrite: 'Built [number] websites for Bright Harbor Agency clients', question: 'How many?', answer: 'about 40' },
    ];
    const bad = [
      [{ text: weakResume, items: [] }, /at least one/],
      [{ text: weakResume, items: [{ ...items[0], answer: ' ' }] }, /empty/],
      [{ text: '', items }, /empty/],
      [{ text: weakResume, items, extra: 1 }, /Unknown field: extra/],
    ];
    for (const [body, error] of bad) {
      const res = await send('POST', '/api/resume/revise', body);
      assert.equal(res.status, 400);
      assert.match(res.body.error, error);
    }

    const started = await send('POST', '/api/resume/revise', { text: weakResume, items });
    assert.equal(started.status, 202);
    assert.equal(started.body.run.kind, 'resumeRevise');
    await app.runner.idle();
    const { revise } = (await send('GET', '/api/resume/review')).body;
    assert.equal(revise.state, 'done');
    assert.deepEqual(revise.result.rewrites.map((r) => r.id), ['r1', 'r2']);
    assert.deepEqual(revise.result.rewrites[1].flags.map((f) => [f.kind, f.value]), [['number', '45']]);
  }));

test('saving the resume asks first on the example profile, then keeps a backup of every older version', () =>
  withResumeApp(async ({ send, dataDir }) => {
    const first = await send('PUT', '/api/resume', { text: weakResume });
    assert.equal(first.status, 409);
    assert.equal(first.body.needsConfirm, true);
    assert.match(first.body.error, /creates data\/resume\.md/);
    assert.deepEqual(readdirSync(dataDir), [], 'nothing is written before CG confirms');

    const created = await send('PUT', '/api/resume', { text: weakResume, createProfile: true });
    assert.equal(created.status, 200);
    assert.equal(created.body.backup, null);
    assert.equal(created.body.profile.source, 'data');
    assert.match(created.body.note, /made with the old resume/);

    const edited = weakResume.replace('- Responsible for building websites for clients', '- Built 40 websites for Bright Harbor Agency clients');
    const saved = await send('PUT', '/api/resume', { text: edited });
    assert.equal(saved.status, 200, 'once data/resume.md exists no confirmation is needed');
    assert.match(saved.body.backup, /^resume-history\/resume-\d{8}-\d{6}\.md$/);
    assert.equal(readFileSync(join(dataDir, ...saved.body.backup.split('/')), 'utf8'), weakResume);
    assert.match(saved.body.profile.resume, /Built 40 websites for Bright Harbor Agency clients/);
    assert.deepEqual(readdirSync(dataDir).sort(), ['resume-history', 'resume.md'], 'no temp file is left behind');

    const holes = await send('PUT', '/api/resume', { text: edited.replace('Built 40 websites', 'Built [number] websites') });
    assert.equal(holes.status, 400);
    assert.match(holes.body.error, /^Line 15 still has a placeholder/);
    assert.match(readFileSync(join(dataDir, 'resume.md'), 'utf8'), /Built 40 websites/, 'a refused save changes nothing');
  }));

test('resume saves are checked like every other write', () =>
  withResumeApp(async ({ send, dataDir }) => {
    const cases = [
      [{ text: weakResume, createProfile: 'yes' }, /createProfile must be true or false/],
      [{ text: weakResume, backup: false }, /Unknown field: backup/],
      [{ text: '', createProfile: true }, /empty/],
    ];
    for (const [body, error] of cases) {
      const res = await send('PUT', '/api/resume', body);
      assert.equal(res.status, 400);
      assert.match(res.body.error, error);
    }
    const huge = await send('PUT', '/api/resume', { text: 'x'.repeat(300 * 1024), createProfile: true });
    assert.equal(huge.status, 413);
    assert.equal((await send('PUT', '/api/resume', { text: weakResume, createProfile: true }, { origin: null, referer: null })).status, 403);
    assert.equal((await send('DELETE', '/api/resume')).status, 405);
    assert.deepEqual(readdirSync(dataDir), []);
  }));

test('preferences can be edited once the profile is your own, with a backup of the old file', () =>
  withResumeApp(async ({ send, dataDir }) => {
    const prefs = {
      tracks: ['ai'],
      location: { remote: true, remoteOnly: true, usOnly: true, hybridNear: 'Hyde Park, NY', maxCommuteMiles: null },
      salaryFloor: 120000,
      dealbreakers: ['unpaid'],
      targetTitles: ['AI Solutions Consultant'],
      titleFamilies: ['Customer Success'],
      excludeTitles: ['Account Executive'],
      keywords: { ai: ['LLM'], wordpress: [] },
      priorities: [],
    };
    const example = await send('PUT', '/api/preferences', { preferences: prefs });
    assert.equal(example.status, 409);
    assert.match(example.body.error, /Save your own resume first/);
    assert.deepEqual(readdirSync(dataDir), [], 'nothing is written while the example profile is shown');

    assert.equal((await send('PUT', '/api/resume', { text: weakResume, createProfile: true })).status, 200);
    const first = await send('PUT', '/api/preferences', { preferences: prefs });
    assert.equal(first.status, 200);
    assert.equal(first.body.backup, null);
    assert.deepEqual(first.body.profile.preferences, prefs);
    assert.equal(first.body.profile.preferencesFound, true);
    assert.match(first.body.note, /next search uses these preferences/);

    const second = await send('PUT', '/api/preferences', { preferences: { ...prefs, salaryFloor: 130000 } });
    assert.equal(second.status, 200);
    assert.match(second.body.backup, /^preferences-history\/preferences-\d{8}-\d{6}\.json$/);
    assert.equal(JSON.parse(readFileSync(join(dataDir, ...second.body.backup.split('/')), 'utf8')).salaryFloor, 120000);
    assert.equal(second.body.profile.preferences.salaryFloor, 130000);

    const cases = [
      [{ preferences: { ...prefs, salaryFloor: 'lots' } }, /salaryFloor must be a positive number/],
      [{ preferences: { ...prefs, colour: 'blue' } }, /unknown field "colour"/],
      [{ preferences: prefs, backup: false }, /Unknown field: backup/],
      [{}, /must be a JSON object/],
    ];
    for (const [body, error] of cases) {
      const res = await send('PUT', '/api/preferences', body);
      assert.equal(res.status, 400);
      assert.match(res.body.error, error);
    }
    assert.equal(JSON.parse(readFileSync(join(dataDir, 'preferences.json'), 'utf8')).salaryFloor, 130000, 'a refused save changes nothing');
    assert.equal((await send('PUT', '/api/preferences', { preferences: prefs }, { origin: null, referer: null })).status, 403);
    assert.equal((await send('GET', '/api/preferences')).status, 405);
  }));

// A fictional job with an analysis: Python missing, WordPress met, Docker partly met.
function analyzedJob(db) {
  const id = addJob(db, { description: posting('ai-engineer-lumenfield'), source: 'paste' });
  saveAnalysis(db, id, {
    fields: { title: 'AI Engineer', company: 'Lumenfield Labs', location: null },
    requirements: [
      { requirement: 'Python', kind: 'required', status: 'missing', evidence: null, note: '' },
      { requirement: 'WordPress', kind: 'required', status: 'met', evidence: 'WordPress', note: '' },
      { requirement: 'Docker', kind: 'nice', status: 'partly', evidence: null, note: '' },
    ],
    checks: [],
    trimmed: { removed: [], truncated: false },
    models: { extract: 'ollama/qwen3.8:27b', score: 'ollama/qwen3.8:27b' },
    track: 'ai',
    fitScore: 58,
    summary: 'Fictional summary.',
    gaps: [],
  });
  return id;
}

test('a resume review can be tailored to an analyzed job, and only to one', () =>
  withResumeApp(async ({ send, app, db }) => {
    const jobId = analyzedJob(db);
    const notAnalyzed = addJob(db, { description: posting('wordpress-developer-cedar-quill'), source: 'paste' });
    const cases = [
      [{ text: weakResume, jobId: 'x' }, 400, /jobId must be a job number/],
      [{ text: weakResume, jobId: 1.5 }, 400, /jobId must be a job number/],
      [{ text: weakResume, jobId: 424242 }, 404, /no job with that number/],
      [{ text: weakResume, jobId: notAnalyzed }, 409, /not been analyzed yet/],
    ];
    for (const [body, status, error] of cases) {
      const res = await send('POST', '/api/resume/review', body);
      assert.equal(res.status, status, JSON.stringify(body.jobId));
      assert.match(res.body.error, error);
    }
    assert.equal(resumeModel.requests.length, 0, 'nothing reached the model');

    assert.equal((await send('POST', '/api/resume/review', { text: weakResume, jobId, provider: 'ollama' })).status, 202);
    await app.runner.idle();
    const { review } = (await send('GET', '/api/resume/review')).body;
    assert.deepEqual(review.result.job, { id: jobId, title: 'AI Engineer', company: 'Lumenfield Labs' });
    const sent = resumeModel.requests[0].body.messages.at(-1).content;
    assert.match(sent, /Target job: AI Engineer at Lumenfield Labs\n.*\n- \[missing, required\] Python\n- \[partly, nice to have\] Docker$/);
  }));

test('with a Claude key the page is told it can offer Claude, and the review is sent without contact details', () =>
  withResumeApp(
    async ({ send, app }) => {
      assert.equal((await send('GET', '/api/resume/review')).body.claudeAvailable, true);
      assert.equal((await send('POST', '/api/resume/review', { text: weakResume, provider: 'claude' })).status, 202);
      await app.runner.idle();
      const { review } = (await send('GET', '/api/resume/review')).body;
      assert.equal(review.state, 'done');
      assert.equal(review.result.redacted, true);
      assert.equal(review.result.model, 'claude/claude-test');
      const [request] = resumeModel.requests;
      assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
      assert.ok(!JSON.stringify(request.body).includes('Sam Rivera') && !JSON.stringify(request.body).includes('sam.rivera@example.com'));
    },
    { env: { ANTHROPIC_API_KEY: 'test-key-not-real' } },
  ));
