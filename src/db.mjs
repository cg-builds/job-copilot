// node:sqlite storage: opens the database in data/ and keeps its schema up to date.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const DEFAULT_DB_PATH = join(root, 'data', 'job-copilot.sqlite');

export const APPLICATION_STATUSES = ['saved', 'applied', 'interviewing', 'offer', 'rejected', 'withdrawn'];

const NOW = `(strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))`;

// Each entry upgrades the schema by one version (PRAGMA user_version).
// Append new migrations; never edit one that has already run on a real database.
const MIGRATIONS = [
  `
  -- A posting, stored once even when several sources return it.
  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY,
    title TEXT,
    company TEXT,
    location TEXT,
    url TEXT,
    description TEXT NOT NULL,
    dedupe_key TEXT UNIQUE,
    inbox_status TEXT NOT NULL DEFAULT 'none'
      CHECK (inbox_status IN ('none', 'new', 'kept', 'dismissed')),
    created_at TEXT NOT NULL DEFAULT ${NOW}
  );

  -- Every place a job was found, so a duplicate keeps one job and records both sources.
  CREATE TABLE job_sources (
    id INTEGER PRIMARY KEY,
    job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    source TEXT NOT NULL
      CHECK (source IN ('paste', 'link', 'greenhouse', 'lever', 'remotive', 'adzuna')),
    external_id TEXT,
    url TEXT,
    found_at TEXT NOT NULL DEFAULT ${NOW},
    UNIQUE (source, external_id)
  );
  CREATE INDEX job_sources_by_job ON job_sources (job_id);

  -- Every posting a search source returned, kept or filtered out, so it is never scored twice.
  CREATE TABLE sources_seen (
    source TEXT NOT NULL,
    external_id TEXT NOT NULL,
    first_seen_at TEXT NOT NULL DEFAULT ${NOW},
    PRIMARY KEY (source, external_id)
  );

  -- One row per request to a job source; rate limits are checked against this log.
  CREATE TABLE source_fetches (
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL,
    fetched_at TEXT NOT NULL DEFAULT ${NOW},
    ok INTEGER NOT NULL CHECK (ok IN (0, 1))
  );
  CREATE INDEX source_fetches_by_source ON source_fetches (source, fetched_at);

  -- Extracted fields, track, fit score and per-requirement evidence from one model run.
  CREATE TABLE analyses (
    id INTEGER PRIMARY KEY,
    job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    track TEXT CHECK (track IN ('ai', 'wordpress')),
    fit_score INTEGER CHECK (fit_score BETWEEN 0 AND 100),
    fields_json TEXT NOT NULL CHECK (json_valid(fields_json)),
    requirements_json TEXT NOT NULL CHECK (json_valid(requirements_json)),
    created_at TEXT NOT NULL DEFAULT ${NOW}
  );
  CREATE INDEX analyses_by_job ON analyses (job_id, created_at);

  -- Cover letter drafts; flags_json lists claims not found in the resume.
  CREATE TABLE letters (
    id INTEGER PRIMARY KEY,
    job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    body TEXT NOT NULL,
    flags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(flags_json)),
    created_at TEXT NOT NULL DEFAULT ${NOW},
    updated_at TEXT NOT NULL DEFAULT ${NOW}
  );
  CREATE INDEX letters_by_job ON letters (job_id);

  -- Tracker: one row per job CG is acting on. Dates are YYYY-MM-DD.
  CREATE TABLE applications (
    job_id INTEGER PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'saved'
      CHECK (status IN ('saved', 'applied', 'interviewing', 'offer', 'rejected', 'withdrawn')),
    applied_on TEXT,
    follow_up_on TEXT,
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT ${NOW}
  );
  CREATE INDEX applications_by_follow_up ON applications (follow_up_on);
  `,
  `
  -- Milestone 2: the fit summary and gap list shown with each analysis.
  ALTER TABLE analyses ADD COLUMN summary TEXT NOT NULL DEFAULT '';
  ALTER TABLE analyses ADD COLUMN gaps_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(gaps_json));
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function openDb(file = DEFAULT_DB_PATH) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

export function schemaVersion(db) {
  return db.prepare('PRAGMA user_version').get().user_version;
}

export function migrate(db) {
  const current = schemaVersion(db);
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `The database uses schema v${current} but this app only knows v${SCHEMA_VERSION}. Update the app.`,
    );
  }
  for (let version = current; version < SCHEMA_VERSION; version++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[version]);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

function inTransaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Stores a posting and where it came from. Returns the new job id.
export function addJob(db, { description, title = null, company = null, location = null, url = null, source = 'paste', externalId = null }) {
  return inTransaction(db, () => {
    const jobId = Number(
      db
        .prepare('INSERT INTO jobs (title, company, location, url, description) VALUES (?, ?, ?, ?, ?)')
        .run(title, company, location, url, description).lastInsertRowid,
    );
    db.prepare('INSERT INTO job_sources (job_id, source, external_id, url) VALUES (?, ?, ?, ?)').run(jobId, source, externalId, url);
    return jobId;
  });
}

// Stores the result of analyzePosting() and fills in the job's title, company and location when
// they are still empty. Returns the new analysis id.
export function saveAnalysis(db, jobId, analysis) {
  const { fields, requirements, checks, trimmed, models } = analysis;
  const model = [...new Set([models.extract, models.score])].join(', ');
  return inTransaction(db, () => {
    const analysisId = Number(
      db
        .prepare(
          `INSERT INTO analyses (job_id, model, track, fit_score, fields_json, requirements_json, summary, gaps_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          jobId,
          model,
          analysis.track,
          analysis.fitScore,
          JSON.stringify({ ...fields, checks, trimmed, models }),
          JSON.stringify(requirements),
          analysis.summary,
          JSON.stringify(analysis.gaps),
        ).lastInsertRowid,
    );
    db.prepare(
      `UPDATE jobs SET title = COALESCE(title, ?), company = COALESCE(company, ?), location = COALESCE(location, ?)
       WHERE id = ?`,
    ).run(fields.title, fields.company, fields.location, jobId);
    return analysisId;
  });
}

export function latestAnalysis(db, jobId) {
  const row = db
    .prepare('SELECT * FROM analyses WHERE job_id = ? ORDER BY created_at DESC, id DESC LIMIT 1')
    .get(jobId);
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    model: row.model,
    track: row.track,
    fitScore: row.fit_score,
    summary: row.summary,
    fields: JSON.parse(row.fields_json),
    requirements: JSON.parse(row.requirements_json),
    gaps: JSON.parse(row.gaps_json),
    createdAt: row.created_at,
  };
}
