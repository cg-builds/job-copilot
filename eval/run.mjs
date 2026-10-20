// Agreement report: how closely the app's fit scores match CG's own judgment on labeled postings.
//
//   npm run eval                                 report from data/labels.json and the latest analyses
//   npm run eval -- --save=data/eval-before.json save this run's numbers (before tuning a prompt)
//   npm run eval -- --compare=data/eval-before.json  show before and after side by side
//   npm run eval -- --rescore                    analyze every labeled job again first (local model)
//   npm run eval -- --threshold=70               the app "applies" at this fit score or above
//   npm run eval -- --labels=FILE --db=FILE      other label or database files (default: data/)
//
// Labels (data/labels.json, format in eval/labels.example.json): CG's fit from 1 to 5 and apply or
// skip for each job. The app's 0 to 100 score becomes 1 to 5 as 1 + round(score / 25).
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzePosting } from '../src/analyze.mjs';
import { getJob, latestAnalysis, openDb, saveAnalysis } from '../src/db.mjs';
import { loadProfile } from '../src/profile.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
export const DEFAULT_LABELS = join(root, 'data', 'labels.json');
export const DEFAULT_THRESHOLD = 70;
export const TARGET_LABELS = 20;

// ---- Labels ----

// Returns { labels: [{ job, fit, decision, note }], problems }. Bad entries are reported and skipped.
export function validateLabels(raw) {
  const problems = [];
  const labels = [];
  const list = Array.isArray(raw?.labels) ? raw.labels : null;
  if (!list) return { labels, problems: ['must be an object with a "labels" list'] };
  for (const [i, l] of list.entries()) {
    const where = `labels[${i}]`;
    if (typeof l !== 'object' || l === null) problems.push(`${where} must be an object`);
    else if (!Number.isInteger(l.job) || l.job < 1) problems.push(`${where}: job must be the job's number in the app`);
    else if (!Number.isInteger(l.fit) || l.fit < 1 || l.fit > 5) problems.push(`${where}: fit must be a whole number from 1 to 5`);
    else if (l.decision !== 'apply' && l.decision !== 'skip') problems.push(`${where}: decision must be "apply" or "skip"`);
    else if (labels.some((x) => x.job === l.job)) problems.push(`${where}: job ${l.job} is labeled twice; the first label is used`);
    else labels.push({ job: l.job, fit: l.fit, decision: l.decision, note: typeof l.note === 'string' ? l.note : '' });
  }
  return { labels, problems };
}

export function loadLabels(file = DEFAULT_LABELS) {
  let text;
  try {
    text = readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    if (err.code === 'ENOENT') return { labels: [], problems: [`No labels file at ${file}. Copy eval/labels.example.json to data/labels.json and label your postings.`] };
    throw err;
  }
  try {
    return validateLabels(JSON.parse(text));
  } catch (err) {
    return { labels: [], problems: [`The labels file is not valid JSON (${err.message}).`] };
  }
}

// ---- Pairs and metrics ----

export const toFive = (score) => 1 + Math.round(score / 25);

// One row per label: CG's view next to the app's latest analysis. Rows without an analysis are kept
// (and counted as missing) so nothing is silently dropped.
export function pairUp(db, labels, threshold = DEFAULT_THRESHOLD) {
  return labels.map((l) => {
    const job = getJob(db, l.job);
    const a = job ? latestAnalysis(db, l.job) : null;
    return {
      job: l.job,
      title: job ? job.title || job.preview : null,
      found: Boolean(job),
      cgFit: l.fit,
      cgDecision: l.decision,
      appScore: a?.fitScore ?? null,
      appFit: a ? toFive(a.fitScore) : null,
      appDecision: a ? (a.fitScore >= threshold ? 'apply' : 'skip') : null,
      model: a?.model ?? null,
    };
  });
}

// Ranks with ties sharing their average rank (1-based).
function ranks(values) {
  const order = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const out = new Array(values.length);
  for (let i = 0; i < order.length; ) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) out[order[k][1]] = avg;
    i = j + 1;
  }
  return out;
}

// Spearman's rank correlation (Pearson on ranks, so ties are handled). null when it is undefined.
export function spearman(xs, ys) {
  if (xs.length !== ys.length || xs.length < 2) return null;
  const rx = ranks(xs);
  const ry = ranks(ys);
  const mean = (rx.length + 1) / 2;
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < rx.length; i++) {
    cov += (rx[i] - mean) * (ry[i] - mean);
    vx += (rx[i] - mean) ** 2;
    vy += (ry[i] - mean) ** 2;
  }
  return vx === 0 || vy === 0 ? null : cov / Math.sqrt(vx * vy);
}

export function metrics(rows) {
  const scored = rows.filter((r) => r.appScore !== null);
  const n = scored.length;
  const share = (count) => (n ? count / n : null);
  const confusion = { bothApply: 0, bothSkip: 0, appApplyCgSkip: 0, appSkipCgApply: 0 };
  for (const r of scored) {
    if (r.appDecision === 'apply') confusion[r.cgDecision === 'apply' ? 'bothApply' : 'appApplyCgSkip']++;
    else confusion[r.cgDecision === 'skip' ? 'bothSkip' : 'appSkipCgApply']++;
  }
  return {
    labeled: rows.length,
    scored: n,
    missing: rows.length - n,
    within1: share(scored.filter((r) => Math.abs(r.appFit - r.cgFit) <= 1).length),
    exact: share(scored.filter((r) => r.appFit === r.cgFit).length),
    meanAbsDiff: n ? scored.reduce((s, r) => s + Math.abs(r.appFit - r.cgFit), 0) / n : null,
    decisionAgreement: share(confusion.bothApply + confusion.bothSkip),
    confusion,
    spearman: spearman(scored.map((r) => r.cgFit), scored.map((r) => r.appScore)),
  };
}

// ---- Report ----

const pct = (x) => (x === null ? 'n/a' : `${Math.round(x * 100)}%`);
const num = (x, digits = 2) => (x === null ? 'n/a' : x.toFixed(digits));

const LINES = [
  ['Within 1 point (1 to 5 scale)', (m) => pct(m.within1)],
  ['Exact match (1 to 5 scale)', (m) => pct(m.exact)],
  ['Mean difference in points', (m) => num(m.meanAbsDiff)],
  ['Apply or skip agreement', (m) => pct(m.decisionAgreement)],
  ['Rank correlation (Spearman)', (m) => num(m.spearman)],
];

export function report(rows, m, { threshold = DEFAULT_THRESHOLD, before = null, problems = [] } = {}) {
  const out = [];
  for (const p of problems) out.push(`Note: ${p}`);
  if (m.labeled < TARGET_LABELS) out.push(`Note: ${m.labeled} labels so far; the evaluation plan calls for ${TARGET_LABELS}.`);
  if (out.length) out.push('');

  out.push('Job   CG fit  App score  App fit  CG      App');
  for (const r of rows) {
    const title = r.found ? (r.title ?? '').slice(0, 40) : '(no such job)';
    const app = r.appScore === null ? '  not analyzed yet' : `${String(r.appScore).padStart(9)}  ${String(r.appFit).padStart(7)}  ${r.cgDecision.padEnd(6)}  ${r.appDecision}`;
    out.push(`${String(r.job).padEnd(5)} ${String(r.cgFit).padStart(6)}  ${app}   ${title}`);
  }
  out.push('', `Compared: ${m.scored} of ${m.labeled} labeled jobs${m.missing ? ` (${m.missing} without an analysis)` : ''}. The app says apply at ${threshold} or above.`, '');

  if (before) {
    out.push(`${'Measure'.padEnd(32)}${'Before'.padStart(8)}${'After'.padStart(8)}`);
    for (const [label, f] of LINES) out.push(`${label.padEnd(32)}${f(before).padStart(8)}${f(m).padStart(8)}`);
  } else {
    for (const [label, f] of LINES) out.push(`${label.padEnd(32)}${f(m)}`);
  }
  const c = m.confusion;
  out.push('', `Apply or skip: both apply ${c.bothApply}, both skip ${c.bothSkip}, app apply but CG skip ${c.appApplyCgSkip}, app skip but CG apply ${c.appSkipCgApply}.`);
  return out.join('\n');
}

// ---- Command line ----

function option(args, name) {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    const threshold = Number(option(args, 'threshold') ?? DEFAULT_THRESHOLD);
    if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100) throw new Error('--threshold must be a whole number from 0 to 100.');
    const { labels, problems } = loadLabels(option(args, 'labels') ?? DEFAULT_LABELS);
    if (!labels.length) {
      console.log([...problems, 'No usable labels, so there is nothing to compare yet.'].join('\n'));
      process.exit(problems.length ? 1 : 0);
    }
    const db = openDb(option(args, 'db') ?? undefined);
    if (args.includes('--rescore')) {
      const profile = loadProfile();
      for (const [i, l] of labels.entries()) {
        const job = getJob(db, l.job);
        if (!job) continue;
        console.log(`Analyzing ${i + 1} of ${labels.length}: job ${l.job}`);
        saveAnalysis(db, job.id, await analyzePosting({ posting: job.description, profile }));
      }
    }
    const rows = pairUp(db, labels, threshold);
    const m = metrics(rows);
    const beforeFile = option(args, 'compare');
    const before = beforeFile ? JSON.parse(readFileSync(beforeFile, 'utf8')).metrics : null;
    console.log(report(rows, m, { threshold, before, problems }));
    const saveTo = option(args, 'save');
    if (saveTo) {
      writeFileSync(saveTo, JSON.stringify({ savedAt: new Date().toISOString(), threshold, metrics: m, rows }, null, 2) + '\n');
      console.log(`\nSaved to ${saveTo}.`);
    }
  } catch (err) {
    console.error(err.message);
    if (err.raw) console.error(`\nRaw model reply:\n${err.raw}`);
    process.exitCode = 1;
  }
}
