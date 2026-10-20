import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APPLICATION_STATUSES, SCHEMA_VERSION, migrate, openDb, schemaVersion } from '../src/db.mjs';

const TABLES = ['analyses', 'applications', 'job_sources', 'jobs', 'letters', 'source_fetches', 'sources_seen'];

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
