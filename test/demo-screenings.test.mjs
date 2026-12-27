import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addJob, listJobs, openDb, saveScreening } from '../src/db.mjs';
import { demoScreenings } from '../src/demo-screenings.mjs';
import { DEFAULT_EXAMPLES_DIR, loadProfile } from '../src/profile.mjs';

const profile = loadProfile({ dataDir: DEFAULT_EXAMPLES_DIR });

test('every saved demo screening holds up under the real checks and gives the verdict it was written for', () => {
  const all = demoScreenings(profile);
  assert.equal(all.length, 7);
  for (const s of all) {
    assert.equal(s.screening.verdict, s.expect, s.name);
    assert.deepEqual(s.screening.checks, [], `${s.name}: every quote is found in the posting and the resume`);
    for (const d of s.screening.duties.filter((x) => x.status === 'done')) assert.ok(d.resumeQuote, `${s.name}: "${d.duty}" has its resume line`);
  }
  const drops = Object.fromEntries(all.filter((s) => s.expect === 'drop').map((s) => [s.name, s.screening.excludes[0]]));
  assert.deepEqual(drops, {
    'fernway-backend-engineer': { rule: 'coding_main', quote: 'Most of your day is writing Go services and SQL migrations for our payments ledger.' },
    'tidewater-senior-ai-solutions-engineer': { rule: 'seniority', quote: 'Senior AI Solutions Engineer' },
    'granite-peak-web-developer': { rule: 'onsite_away', quote: 'Workplace: On-site' },
  });
  const best = all.find((s) => s.name === 'brightloom-ai-solutions-engineer').screening;
  assert.equal(best.duties.length, 5);
  assert.deepEqual(best.wishlist.map((w) => w.item), ['Python', 'Education technology experience', 'Salesforce'], 'a tool the model listed as a duty moves to the wish list');
});

test('the jobs list carries each job\'s latest screening verdict', () => {
  const db = openDb(':memory:');
  const a = addJob(db, { description: 'One', title: 'One' });
  const b = addJob(db, { description: 'Two', title: 'Two' });
  saveScreening(db, a, { verdict: 'one_gap', modelVerdict: 'one_gap', excludes: [], duties: [], wishlist: [], reason: 'r', checks: [], model: 'm' });
  const jobs = Object.fromEntries(listJobs(db, { today: '2026-10-20' }).map((j) => [j.id, j.verdict]));
  assert.deepEqual(jobs, { [a]: 'one_gap', [b]: null });
});

// Starts the real demo server on a free port and reads one visitor's copy.
test('the demo shows saved screenings at once: verdicts on jobs and new matches, and a Screened out list with quotes', async (t) => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../demo.mjs', import.meta.url))], {
    env: { ...process.env, DEMO_MODE: '1', PORT: String(port), BIND: '127.0.0.1', OLLAMA_URL: 'http://127.0.0.1:9' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => String(d).includes('Job Copilot demo on') && resolve());
    child.on('exit', (code) => reject(new Error(`demo exited with ${code}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const first = await fetch(`${base}/api/inbox`);
  const cookie = first.headers.get('set-cookie').split(';')[0];
  const get = async (path) => (await fetch(`${base}${path}`, { headers: { cookie } })).json();

  const inbox = await get('/api/inbox');
  assert.deepEqual(inbox.jobs.map((j) => [j.title, j.screening.verdict]).sort(), [['AI Solutions Engineer', 'meets_all'], ['Implementation Specialist, Websites', 'one_gap']]);
  assert.deepEqual(
    inbox.screenedOut.map((j) => [j.title, j.quote]).sort(),
    [
      ['Backend Engineer, Ledger Services', 'Most of your day is writing Go services and SQL migrations for our payments ledger.'],
      ['Senior AI Solutions Engineer', 'Senior AI Solutions Engineer'],
      ['Web Developer', 'Workplace: On-site'],
    ],
  );
  assert.match(inbox.screenedOut.find((j) => j.title === 'Web Developer').reason, /away from Riverton, NY/, 'the fictional seeker\'s town, never the real one');

  assert.doesNotMatch(JSON.stringify(inbox), /Maplewick/, 'the demo never shows the default home');

  const { jobs } = await get('/api/jobs');
  assert.deepEqual(jobs.map((j) => j.verdict).sort(), ['meets_all', 'one_gap', null].sort());
  const detail = await get(`/api/jobs/${inbox.jobs.find((j) => j.title === 'AI Solutions Engineer').id}`);
  assert.equal(detail.screening.duties.filter((d) => d.status === 'done').length, 5);
  assert.equal(detail.screening.model, 'saved demo reply');
  assert.equal(detail.job.url, null, 'no link to a made-up original');
  assert.equal(inbox.jobs[0].screening.verdict, 'meets_all', 'the best match comes first');
});
