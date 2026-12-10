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
  `
  -- Milestone 4: when CG last changed a letter's text (null while it is still the model's draft),
  -- so the page can say the claim flags may be stale. updated_at also changes on confirmations.
  ALTER TABLE letters ADD COLUMN edited_at TEXT;
  `,
  `
  -- Ashby job boards join the sources. SQLite cannot change a CHECK, so job_sources is rebuilt.
  CREATE TABLE job_sources_new (
    id INTEGER PRIMARY KEY,
    job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    source TEXT NOT NULL
      CHECK (source IN ('paste', 'link', 'greenhouse', 'lever', 'ashby', 'remotive', 'adzuna')),
    external_id TEXT,
    url TEXT,
    found_at TEXT NOT NULL DEFAULT ${NOW},
    UNIQUE (source, external_id)
  );
  INSERT INTO job_sources_new SELECT id, job_id, source, external_id, url, found_at FROM job_sources;
  DROP TABLE job_sources;
  ALTER TABLE job_sources_new RENAME TO job_sources;
  CREATE INDEX job_sources_by_job ON job_sources (job_id);
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function openDb(file = DEFAULT_DB_PATH) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  // npm run search and the server can use the same file; wait briefly instead of failing on a lock.
  db.exec('PRAGMA busy_timeout = 5000');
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

// Stores a posting and where it came from. Returns the new job id. Auto-search passes a dedupeKey
// and inboxStatus 'new' so the job lands in the "New matches" inbox.
export function addJob(
  db,
  { description, title = null, company = null, location = null, url = null, source = 'paste', externalId = null, dedupeKey = null, inboxStatus = 'none' },
) {
  return inTransaction(db, () => {
    const jobId = Number(
      db
        .prepare('INSERT INTO jobs (title, company, location, url, description, dedupe_key, inbox_status) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(title, company, location, url, description, dedupeKey, inboxStatus).lastInsertRowid,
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

function letterFrom(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    model: row.model,
    body: row.body,
    flags: JSON.parse(row.flags_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    editedAt: row.edited_at,
  };
}

// Stores a new draft; earlier drafts stay in the table. Returns the new letter id.
export function saveLetter(db, jobId, { model, body, flags }) {
  return Number(
    db.prepare('INSERT INTO letters (job_id, model, body, flags_json) VALUES (?, ?, ?, ?)').run(jobId, model, body, JSON.stringify(flags)).lastInsertRowid,
  );
}

export function getLetter(db, letterId) {
  return letterFrom(db.prepare('SELECT * FROM letters WHERE id = ?').get(letterId));
}

// The draft the page shows: the newest one for the job, or null.
export function latestLetter(db, jobId) {
  return letterFrom(db.prepare('SELECT * FROM letters WHERE job_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(jobId));
}

// Saves CG's edits and flag changes. edited_at only moves when the text really changed.
export function updateLetter(db, letterId, { body, flags }) {
  db.prepare(
    `UPDATE letters SET body = ?, flags_json = ?, updated_at = ${NOW},
       edited_at = CASE WHEN body = ? THEN edited_at ELSE ${NOW} END
     WHERE id = ?`,
  ).run(body, JSON.stringify(flags), body, letterId);
  return getLetter(db, letterId);
}

// The tracker leaves these out of "follow-ups due": nothing to follow up on.
const CLOSED_STATUSES = new Set(['rejected', 'withdrawn']);

export function isFollowUpDue(application, today) {
  return Boolean(application?.followUpOn && application.followUpOn <= today && !CLOSED_STATUSES.has(application.status));
}

function firstLine(text) {
  const line = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
  return line.trim().slice(0, 120);
}

function applicationFrom(row) {
  if (!row || row.status == null) return null;
  return { status: row.status, appliedOn: row.applied_on, followUpOn: row.follow_up_on, notes: row.notes, updatedAt: row.updated_at };
}

// Jobs CG added or kept, newest first, with the latest fit score and tracker entry. Search results
// still in the inbox, and dismissed ones, are left out. today is YYYY-MM-DD.
export function listJobs(db, { today }) {
  const rows = db
    .prepare(
      `SELECT j.id, j.title, j.company, j.location, j.url, j.created_at, substr(j.description, 1, 400) AS start,
              a.fit_score, a.track, a.created_at AS analyzed_at,
              ap.status, ap.applied_on, ap.follow_up_on, ap.notes, ap.updated_at
       FROM jobs j
       LEFT JOIN analyses a ON a.id = (SELECT id FROM analyses WHERE job_id = j.id ORDER BY created_at DESC, id DESC LIMIT 1)
       LEFT JOIN applications ap ON ap.job_id = j.id
       WHERE j.inbox_status IN ('none', 'kept')
       ORDER BY j.created_at DESC, j.id DESC`,
    )
    .all();
  return rows.map((r) => {
    const application = applicationFrom(r);
    return {
      id: r.id,
      title: r.title,
      company: r.company,
      location: r.location,
      url: r.url,
      preview: firstLine(r.start),
      createdAt: r.created_at,
      fitScore: r.fit_score,
      track: r.track,
      analyzedAt: r.analyzed_at,
      application,
      followUpDue: isFollowUpDue(application, today),
    };
  });
}

// One job with its description and every source it came from, or null.
export function getJob(db, jobId) {
  const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!row) return null;
  const sources = db
    .prepare('SELECT source, external_id, url, found_at FROM job_sources WHERE job_id = ? ORDER BY id')
    .all(jobId)
    .map((s) => ({ source: s.source, externalId: s.external_id, url: s.url, foundAt: s.found_at }));
  return {
    id: row.id,
    title: row.title,
    company: row.company,
    location: row.location,
    url: row.url,
    inboxStatus: row.inbox_status,
    description: row.description,
    preview: firstLine(row.description),
    createdAt: row.created_at,
    sources,
  };
}

// ---- Auto-search: inbox, duplicates, already-seen postings and the fetch log ----

export const INBOX_STATUSES = ['new', 'kept', 'dismissed'];

// The same job from two sources: company and title, ignoring case and punctuation.
export function dedupeKey(company, title) {
  const norm = (t) => String(t ?? '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const c = norm(company);
  const t = norm(title);
  return c && t ? `${c}|${t}` : null;
}

// A stored job with the same company and title, including pasted ones (which have no key yet).
export function findDuplicateJob(db, key) {
  if (!key) return null;
  const hit = db.prepare('SELECT id FROM jobs WHERE dedupe_key = ?').get(key);
  if (hit) return hit.id;
  for (const row of db.prepare('SELECT id, title, company FROM jobs WHERE dedupe_key IS NULL AND title IS NOT NULL AND company IS NOT NULL').iterate()) {
    if (dedupeKey(row.company, row.title) === key) return row.id;
  }
  return null;
}

// Records one more place a job was found. Returns false when that source and id were already known.
export function addJobSource(db, jobId, { source, externalId = null, url = null }) {
  return db.prepare('INSERT OR IGNORE INTO job_sources (job_id, source, external_id, url) VALUES (?, ?, ?, ?)').run(jobId, source, externalId, url).changes > 0;
}

// Returns true the first time a source's posting is seen, false every time after.
export function markSeen(db, source, externalId) {
  return db.prepare('INSERT OR IGNORE INTO sources_seen (source, external_id) VALUES (?, ?)').run(source, String(externalId)).changes > 0;
}

// Times are stored like 2026-10-20T08:15:00Z so they compare as text.
export const isoSecond = (date) => date.toISOString().replace(/\.\d{3}Z$/, 'Z');

export function recordFetch(db, source, ok, at = new Date()) {
  db.prepare('INSERT INTO source_fetches (source, fetched_at, ok) VALUES (?, ?, ?)').run(source, isoSecond(at), ok ? 1 : 0);
}

// Fetch times for a source since a moment, oldest first.
export function fetchesSince(db, source, since) {
  return db.prepare('SELECT fetched_at FROM source_fetches WHERE source = ? AND fetched_at > ? ORDER BY fetched_at').all(source, isoSecond(since)).map((r) => r.fetched_at);
}

export function lastFetch(db, source) {
  return db.prepare('SELECT fetched_at, ok FROM source_fetches WHERE source = ? ORDER BY fetched_at DESC, id DESC LIMIT 1').get(source) ?? null;
}

// The "New matches" inbox: best fit first, unscored last, each with every source it came from.
export function listInbox(db) {
  const rows = db
    .prepare(
      `SELECT j.id, j.title, j.company, j.location, j.url, j.created_at, a.fit_score, a.track, a.summary, a.requirements_json,
              json_extract(a.fields_json, '$.remote') AS remote
       FROM jobs j
       LEFT JOIN analyses a ON a.id = (SELECT id FROM analyses WHERE job_id = j.id ORDER BY created_at DESC, id DESC LIMIT 1)
       WHERE j.inbox_status = 'new'
       ORDER BY a.fit_score IS NULL, a.fit_score DESC, j.created_at DESC, j.id DESC`,
    )
    .all();
  const sources = db.prepare('SELECT source, url FROM job_sources WHERE job_id = ? ORDER BY id');
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    company: r.company,
    location: r.location,
    url: r.url,
    createdAt: r.created_at,
    fitScore: r.fit_score,
    track: r.track,
    // 'remote', 'hybrid', 'onsite', or null when the posting does not say or it is not scored yet.
    remote: r.remote ?? null,
    summary: r.summary,
    // Each requirement's name, kind and verdict, for the why line; the quotes stay on the job page.
    requirements: r.requirements_json ? JSON.parse(r.requirements_json).map(({ requirement, kind, status }) => ({ requirement, kind, status })) : [],
    sources: sources.all(r.id).map((s) => ({ source: s.source, url: s.url })),
  }));
}

// Inbox jobs with no analysis yet, oldest first, for the next scoring batch.
export function unscoredInbox(db, limit) {
  return db
    .prepare(
      `SELECT id FROM jobs j WHERE inbox_status = 'new' AND NOT EXISTS (SELECT 1 FROM analyses a WHERE a.job_id = j.id)
       ORDER BY created_at, id LIMIT ?`,
    )
    .all(limit)
    .map((r) => r.id);
}

export function countUnscoredInbox(db) {
  return db.prepare("SELECT count(*) AS n FROM jobs j WHERE inbox_status = 'new' AND NOT EXISTS (SELECT 1 FROM analyses a WHERE a.job_id = j.id)").get().n;
}

export function setInboxStatus(db, jobId, status) {
  db.prepare('UPDATE jobs SET inbox_status = ? WHERE id = ?').run(status, jobId);
}

// The job already stored for this source and id (a Greenhouse job, a Lever posting, a link), or null.
export function findJobBySource(db, source, externalId) {
  if (externalId == null) return null;
  return db.prepare('SELECT job_id FROM job_sources WHERE source = ? AND external_id = ?').get(source, externalId)?.job_id ?? null;
}

export function getApplication(db, jobId) {
  return applicationFrom(db.prepare('SELECT * FROM applications WHERE job_id = ?').get(jobId));
}

// Creates or updates the tracker entry. changes holds any of status, appliedOn, followUpOn, notes;
// fields left out keep their value. Input is validated by the caller.
export function saveApplication(db, jobId, changes) {
  const current = getApplication(db, jobId) ?? { status: 'saved', appliedOn: null, followUpOn: null, notes: '' };
  const next = { ...current, ...changes };
  db.prepare(
    `INSERT INTO applications (job_id, status, applied_on, follow_up_on, notes) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (job_id) DO UPDATE SET status = excluded.status, applied_on = excluded.applied_on,
       follow_up_on = excluded.follow_up_on, notes = excluded.notes, updated_at = ${NOW}`,
  ).run(jobId, next.status, next.appliedOn, next.followUpOn, next.notes);
  return getApplication(db, jobId);
}
