import assert from 'node:assert/strict';
import test from 'node:test';
import { findInLog, reportLines, screenReport, validateScreenLabels } from '../eval/screen.mjs';
import { dedupeKey } from '../src/db.mjs';

const label = (key, company, title, l, extra = {}) => ({ key, company, title, label: l, status: 'open', where: 'ashby:x', text: `${title}\nWork.`, flag: null, ...extra });
const LABELS = [
  label('a', 'Cedar Quill', 'Implementation Manager', 'meets_all'),
  label('b', 'Lumenfield', 'Solutions Consultant', 'one_gap'),
  label('c', 'Riverton', 'Sales Engineer', 'meets_all', { flag: 'office city, workshops' }),
  label('d', 'Quarrystone', 'Customer Success Engineer', 'drop', { where: 'inbox' }),
  label('e', 'Brightloom', 'AI Strategist', 'one_gap', { status: 'closed', text: '' }),
  label('f', 'Ashgrove', 'Onboarding Specialist', 'meets_all', { where: 'inbox' }),
];
const RESULTS = {
  a: { verdict: 'meets_all', oldScore: 64 },
  b: { verdict: 'drop', excludes: [{ rule: 'travel', quote: 'Travel 40%' }], oldScore: 72 },
  f: { verdict: 'one_gap', newDuties: ['Run workshops'], newDutyQuotes: ['You will run weekly workshops'] },
  c: { verdict: 'drop', excludes: [{ rule: 'location', quote: 'On-site in Riverton' }] },
  d: { verdict: 'drop', oldScore: 55 },
};

test('screen labels need a verdict, a key and, while open, the posting text', () => {
  const { labels, problems } = validateScreenLabels({ labels: [...LABELS, { key: 'f', label: 'maybe' }, label('a', 'X', 'Y', 'drop'), { ...label('g', 'X', 'Y', 'drop'), text: '' }] });
  assert.equal(labels.length, 6);
  assert.equal(problems.length, 3);
});

test('the report counts agreement, lists each disagreement and keeps flagged drops apart', () => {
  const r = screenReport(LABELS, RESULTS);
  assert.equal(r.open, 5);
  assert.deepEqual(r.closed, ['e']);
  assert.equal(r.agree, 2);
  assert.equal(r.keepAgree, 3, 'a and d; b and c were kept by the label and dropped by the screen');
  assert.deepEqual(r.disagreements.map((d) => d.key), ['b', 'f']);
  assert.deepEqual(r.flaggedDrops.map((d) => d.key), ['c']);
  assert.equal(r.oldScore.scored, 3);
  assert.equal(r.oldScore.under, 2);
  assert.deepEqual(r.oldScore.wantedUnder.map((w) => w.key), ['a']);
  const text = reportLines(r).join('\n');
  assert.match(text, /not CG's/);
  assert.match(text, /b: labeled one_gap, screen says drop\. travel: "Travel 40%"/);
  assert.match(text, /f: labeled meets_all, screen says one_gap\. new duties: Run workshops \("You will run weekly workshops"\)/);
});

test('the search count matches logged postings by company and title, and names the ones filtered or missed', () => {
  const log = [
    { source: 'ashby', company: 'Cedar Quill', title: 'Implementation Manager', key: dedupeKey('Cedar Quill', 'Implementation Manager'), keep: true },
    { source: 'lever', company: 'Lumenfield Inc.', title: 'Solutions Consultant', key: dedupeKey('Lumenfield Inc.', 'Solutions Consultant'), keep: false, reason: 'location', phrase: 'Toronto' },
  ];
  assert.equal(findInLog(LABELS[1], log).source, 'lever');
  const slugged = { ...LABELS[0], company: 'Supernal', url: 'https://jobs.example/infinity/1?src=x' };
  assert.equal(findInLog(slugged, [{ source: 'ashby', company: 'infinity', title: 'Implementation Manager - Supernal', url: 'https://jobs.example/infinity/1', keep: true }])?.source, 'ashby', 'the same link counts');
  const r = screenReport(LABELS, RESULTS, log).search;
  assert.equal(r.handSweepOpen, 3, 'inbox picks and closed roles are not hand-sweep roles to find');
  assert.deepEqual(r.found.map((f) => f.key), ['a']);
  assert.deepEqual(r.filtered.map((f) => f.key), ['b']);
  assert.deepEqual(r.missing.map((f) => f.key), ['c']);
  assert.equal(r.wantedOpen, 3);
});
