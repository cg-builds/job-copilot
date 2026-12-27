import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APPLICATION_STATUSES,
  SCHEMA_VERSION,
  addJob as storeJob,
  findJobBySource,
  getApplication,
  getJob,
  isFollowUpDue,
  listJobs,
  migrate,
  openDb,
  saveApplication,
  schemaVersion,
  unscoredInbox,
} from '../src/db.mjs';

const TABLES = ['analyses', 'applications', 'discovered_boards', 'job_sources', 'jobs', 'letters', 'screenings', 'source_fetches', 'sources_seen'];

function tableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => r.name);
}

function addJob(db, description = 'Fictional posting') {
  return db.prepare('INSERT INTO jobs (description) VALUES (?)').run(description).lastInsertRowid;
}

test('a new database gets every table and the current schema version', () => {
  const db = openDb(':memory:');
  assert.deepEqual(tableNames(db), TABLES);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
});

test('migrating again is a no-op', () => {
  const db = openDb(':memory:');
  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.deepEqual(tableNames(db), TABLES);
});

test('a version 3 database keeps its job sources and then accepts Ashby', () => {
  const db = openDb(':memory:');
  db.exec(`
    DROP TABLE job_sources;
    CREATE TABLE job_sources (
      id INTEGER PRIMARY KEY,
      job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
      source TEXT NOT NULL CHECK (source IN ('paste', 'link', 'greenhouse', 'lever', 'remotive', 'adzuna')),
      external_id TEXT,
      url TEXT,
      found_at TEXT NOT NULL DEFAULT 'then',
      UNIQUE (source, external_id)
    );
    PRAGMA user_version = 3;
  `);
  const jobId = addJob(db);
  db.prepare("INSERT INTO job_sources (job_id, source, external_id, url) VALUES (?, 'lever', 'lv-1', 'https://example.com/1')").run(jobId);
  assert.throws(() => db.prepare("INSERT INTO job_sources (job_id, source) VALUES (?, 'ashby')").run(jobId), /CHECK/);

  migrate(db);
  assert.equal(schemaVersion(db), SCHEMA_VERSION);
  assert.deepEqual(tableNames(db), TABLES);
  const [kept] = db.prepare('SELECT job_id, source, external_id, url, found_at FROM job_sources').all();
  assert.deepEqual({ ...kept }, { job_id: jobId, source: 'lever', external_id: 'lv-1', url: 'https://example.com/1', found_at: 'then' });
  db.prepare("INSERT INTO job_sources (job_id, source, external_id) VALUES (?, 'ashby', 'ab-1')").run(jobId);
  db.prepare('DELETE FROM jobs WHERE id = ?').run(jobId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM job_sources').get().n, 0, 'deleting a job still removes its sources');
});

test('a database from a newer app version is refused', () => {
  const db = openDb(':memory:');
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  assert.throws(() => migrate(db), /only knows/);
});

test('a file database is created in a missing folder and keeps its data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'job-copilot-'));
  const file = join(dir, 'nested', 'test.sqlite');
  try {
    const db = openDb(file);
    addJob(db);
    db.close();
    const again = openDb(file);
    assert.equal(again.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 1);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('application statuses in the schema match APPLICATION_STATUSES', () => {
  const db = openDb(':memory:');
  const jobId = addJob(db);
  for (const status of APPLICATION_STATUSES) {
    db.prepare('INSERT OR REPLACE INTO applications (job_id, status) VALUES (?, ?)').run(jobId, status);
  }
  assert.throws(() => db.prepare('UPDATE applications SET status = ? WHERE job_id = ?').run('ghosted', jobId), /CHECK/);
});

test('fit scores outside 0 to 100 and invalid JSON are rejected', () => {
  const db = openDb(':memory:');
  const jobId = addJob(db);
  const insert = db.prepare(
    'INSERT INTO analyses (job_id, model, fit_score, fields_json, requirements_json) VALUES (?, ?, ?, ?, ?)',
  );
  insert.run(jobId, 'fixture-model', 72, '{}', '[]');
  assert.throws(() => insert.run(jobId, 'fixture-model', 101, '{}', '[]'), /CHECK/);
  assert.throws(() => insert.run(jobId, 'fixture-model', 50, 'not json', '[]'), /CHECK/);
});

test('one job can be recorded from two sources, but not twice from the same one', () => {
  const db = openDb(':memory:');
  const jobId = addJob(db);
  const insert = db.prepare('INSERT INTO job_sources (job_id, source, external_id) VALUES (?, ?, ?)');
  insert.run(jobId, 'greenhouse', 'gh-1');
  insert.run(jobId, 'remotive', 'rm-9');
  assert.throws(() => insert.run(jobId, 'greenhouse', 'gh-1'), /UNIQUE/);
});

test('deleting a job removes its sources, analyses, letters and tracker row', () => {
  const db = openDb(':memory:');
  const jobId = addJob(db);
  db.prepare('INSERT INTO job_sources (job_id, source) VALUES (?, ?)').run(jobId, 'paste');
  db.prepare(
    "INSERT INTO analyses (job_id, model, fields_json, requirements_json) VALUES (?, 'fixture-model', '{}', '[]')",
  ).run(jobId);
  db.prepare("INSERT INTO letters (job_id, model, body) VALUES (?, 'fixture-model', 'Dear team')").run(jobId);
  db.prepare('INSERT INTO applications (job_id) VALUES (?)').run(jobId);

  db.prepare('DELETE FROM jobs WHERE id = ?').run(jobId);
  for (const table of ['job_sources', 'analyses', 'letters', 'applications']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  }
});

test('foreign keys are enforced', () => {
  const db = openDb(':memory:');
  assert.throws(() => db.prepare('INSERT INTO applications (job_id) VALUES (999)').run(), /FOREIGN KEY/);
});

test('the job list shows the latest score for each job', () => {
  const db = openDb(':memory:');
  const scored = storeJob(db, { description: 'Fictional AI posting\nMore text', source: 'paste' });
  const plain = storeJob(db, { description: '\n\n  Fictional WordPress posting', source: 'link', url: 'https://example.com/job', externalId: 'https://example.com/job' });
  const analysis = (score, at) =>
    db
      .prepare("INSERT INTO analyses (job_id, model, track, fit_score, fields_json, requirements_json, created_at) VALUES (?, 'fixture-model', 'ai', ?, '{}', '[]', ?)")
      .run(scored, score, at);
  analysis(40, '2026-10-01T10:00:00Z');
  analysis(75, '2026-10-02T10:00:00Z');

  const jobs = listJobs(db, { today: '2026-10-20' });
  assert.deepEqual(jobs.map((j) => j.id), [plain, scored]);
  const [first, second] = jobs;
  assert.equal(second.fitScore, 75);
  assert.equal(second.track, 'ai');
  assert.equal(second.preview, 'Fictional AI posting');
  assert.equal(first.fitScore, null);
  assert.equal(first.preview, 'Fictional WordPress posting');
  assert.equal(first.application, null);
  assert.equal(first.followUpDue, false);
});

test('jobs are found again by source and id', () => {
  const db = openDb(':memory:');
  const id = storeJob(db, { description: 'Fictional', source: 'lever', externalId: 'acme/123', url: 'https://jobs.lever.co/acme/123' });
  assert.equal(findJobBySource(db, 'lever', 'acme/123'), id);
  assert.equal(findJobBySource(db, 'greenhouse', 'acme/123'), null);
  assert.equal(findJobBySource(db, 'paste', null), null);
  assert.deepEqual(getJob(db, id).sources.map((s) => [s.source, s.externalId]), [['lever', 'acme/123']]);
  assert.equal(getJob(db, 999), null);
});

test('tracker entries are created, then updated field by field', () => {
  const db = openDb(':memory:');
  const id = storeJob(db, { description: 'Fictional' });
  assert.equal(getApplication(db, id), null);
  assert.equal(saveApplication(db, id, { notes: 'Looks good' }).status, 'saved');
  const app = saveApplication(db, id, { status: 'applied', appliedOn: '2026-10-10' });
  assert.equal(app.notes, 'Looks good');
  assert.equal(app.appliedOn, '2026-10-10');
  assert.throws(() => saveApplication(db, id, { status: 'ghosted' }), /CHECK constraint/);
});

test('a follow-up is due on or after its date unless the job is closed', () => {
  const today = '2026-10-20';
  assert.equal(isFollowUpDue({ status: 'applied', followUpOn: '2026-10-20' }, today), true);
  assert.equal(isFollowUpDue({ status: 'saved', followUpOn: '2026-10-01' }, today), true);
  assert.equal(isFollowUpDue({ status: 'applied', followUpOn: '2026-10-21' }, today), false);
  assert.equal(isFollowUpDue({ status: 'applied', followUpOn: null }, today), false);
  assert.equal(isFollowUpDue({ status: 'rejected', followUpOn: '2026-10-01' }, today), false);
  assert.equal(isFollowUpDue({ status: 'withdrawn', followUpOn: '2026-10-01' }, today), false);
  assert.equal(isFollowUpDue(null, today), false);
});

test('unscoredInbox returns the newest unscored inbox jobs first', () => {
  const db = openDb(':memory:');
  const add = (createdAt, inbox = 'new') =>
    Number(db.prepare('INSERT INTO jobs (description, inbox_status, created_at) VALUES (?, ?, ?)').run('Fictional posting', inbox, createdAt).lastInsertRowid);
  const old = add('2026-01-01T00:00:00Z');
  const newest = add('2026-01-03T00:00:00Z');
  const middle = add('2026-01-02T00:00:00Z');
  const sameTimeLater = add('2026-01-03T00:00:00Z');
  add('2026-01-04T00:00:00Z', 'kept');
  assert.deepEqual(unscoredInbox(db, 10), [sameTimeLater, newest, middle, old]);
  assert.deepEqual(unscoredInbox(db, 2), [sameTimeLater, newest], 'the limit keeps the newest');
});

test('Y Combinator is an allowed job source', () => {
  const db = openDb(':memory:');
  const jobId = addJob(db);
  db.prepare("INSERT INTO job_sources (job_id, source, external_id) VALUES (?, 'ycombinator', '9001')").run(jobId);
  assert.throws(() => db.prepare("INSERT INTO job_sources (job_id, source) VALUES (?, 'workatastartup')").run(jobId), /CHECK/);
});
