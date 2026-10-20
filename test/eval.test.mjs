import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { addJob, openDb, saveAnalysis } from '../src/db.mjs';
import { DEFAULT_THRESHOLD, loadLabels, metrics, pairUp, report, spearman, toFive, validateLabels } from '../eval/run.mjs';

const example = JSON.parse(readFileSync(new URL('../eval/labels.example.json', import.meta.url), 'utf8'));

// A fictional job with a stored analysis at the given fit score.
function scoredJob(db, title, fitScore) {
  const id = addJob(db, { description: `${title} posting (fictional)`, title });
  if (fitScore !== null) {
    saveAnalysis(db, id, {
      fields: { title, company: 'Fictional Co', location: null },
      track: 'ai',
      fitScore,
      summary: 'Fictional summary.',
      gaps: [],
      requirements: [],
      checks: [],
      trimmed: { removed: [], truncated: false },
      models: { extract: 'fixture-model', score: 'fixture-model' },
    });
  }
  return id;
}

test('the example label file is valid', () => {
  const { labels, problems } = validateLabels(example);
  assert.deepEqual(problems, []);
  assert.equal(labels.length, 3);
});

test('bad labels are reported and skipped, never guessed', () => {
  const { labels, problems } = validateLabels({
    labels: [
      { job: 1, fit: 4, decision: 'apply' },
      { job: 1, fit: 2, decision: 'skip' },
      { job: 2, fit: 6, decision: 'apply' },
      { job: 3, fit: 3, decision: 'maybe' },
      { job: 'four', fit: 3, decision: 'skip' },
      null,
    ],
  });
  assert.deepEqual(labels, [{ job: 1, fit: 4, decision: 'apply', note: '' }]);
  assert.equal(problems.length, 5);
  assert.match(problems.join('\n'), /labeled twice/);
  assert.deepEqual(validateLabels([]).problems, ['must be an object with a "labels" list']);
  assert.match(loadLabels('no/such/labels.json').problems[0], /Copy eval\/labels\.example\.json to data\/labels\.json/);
});

test('scores map to 1 to 5 and rank correlation handles ties', () => {
  assert.deepEqual([0, 12, 13, 37, 38, 62, 63, 87, 88, 100].map(toFive), [1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
  assert.equal(spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1);
  assert.equal(spearman([1, 2, 3, 4], [40, 30, 20, 10]), -1);
  assert.ok(Math.abs(spearman([1, 2, 2, 3], [10, 20, 30, 40]) - 0.9487) < 0.0001);
  assert.equal(spearman([3, 3, 3], [1, 2, 3]), null, 'undefined when one side never varies');
  assert.equal(spearman([1], [1]), null);
});

test('agreement is measured on labeled jobs with an analysis; missing ones are counted', () => {
  const db = openDb(':memory:');
  const ids = [
    scoredJob(db, 'Strong fit', 90), // app 5, apply
    scoredJob(db, 'Good fit', 72), // app 4, apply
    scoredJob(db, 'Middling', 55), // app 3, skip
    scoredJob(db, 'Poor fit', 20), // app 2, skip
    scoredJob(db, 'Not analyzed', null),
  ];
  const labels = [
    { job: ids[0], fit: 5, decision: 'apply' }, // exact, agree
    { job: ids[1], fit: 2, decision: 'skip' }, // off by 2, app applies but CG skips
    { job: ids[2], fit: 4, decision: 'apply' }, // within 1, app skips but CG applies
    { job: ids[3], fit: 1, decision: 'skip' }, // within 1, agree
    { job: ids[4], fit: 3, decision: 'skip' }, // no analysis
    { job: 999, fit: 3, decision: 'skip' }, // no such job
  ];
  const rows = pairUp(db, labels);
  assert.deepEqual(rows.map((r) => [r.appFit, r.appDecision]), [[5, 'apply'], [4, 'apply'], [3, 'skip'], [2, 'skip'], [null, null], [null, null]]);
  assert.equal(rows[5].found, false);

  const m = metrics(rows);
  assert.equal(m.labeled, 6);
  assert.equal(m.scored, 4);
  assert.equal(m.missing, 2);
  assert.equal(m.within1, 0.75);
  assert.equal(m.exact, 0.25);
  assert.equal(m.meanAbsDiff, 1);
  assert.equal(m.decisionAgreement, 0.5);
  assert.deepEqual(m.confusion, { bothApply: 1, bothSkip: 1, appApplyCgSkip: 1, appSkipCgApply: 1 });
  assert.ok(Math.abs(m.spearman - 0.8) < 1e-9, 'ranks [4,2,3,1] against [4,3,2,1]');

  const text = report(rows, m, { threshold: DEFAULT_THRESHOLD });
  assert.match(text, /6 labels so far; the evaluation plan calls for 20/);
  assert.match(text, /Compared: 4 of 6 labeled jobs \(2 without an analysis\)/);
  assert.match(text, /Within 1 point \(1 to 5 scale\)\s+75%/);
  assert.match(text, /Rank correlation \(Spearman\)\s+0\.80/);
  assert.match(text, /\(no such job\)/);
  assert.doesNotMatch(text, /—/);

  const compared = report(rows, m, { before: { ...m, within1: 0.5, spearman: 0.1 } });
  assert.match(compared, /Within 1 point \(1 to 5 scale\)\s+50%\s+75%/);
  assert.match(compared, /Rank correlation \(Spearman\)\s+0\.10\s+0\.80/);
});
