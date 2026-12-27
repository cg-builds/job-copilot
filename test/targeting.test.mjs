// Title-first targeting, whole-word matching, the pay floor and the email alert source.
// Every company, job and address here is fictional.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { applySalaryRule, applyTitleRule } from '../src/analyze.mjs';
import { addJob, addJobSource, forgetFilteredSeen, getJob, markSeen, openDb, saveAnalysis, unscoredInbox } from '../src/db.mjs';
import { firstMatch, titleMatch } from '../src/match.mjs';
import { DEFAULT_EXAMPLES_DIR, loadProfile, validatePreferences } from '../src/profile.mjs';
import { filterPosting, refilterInbox, runSearch } from '../src/search.mjs';
import { alertKeys, emailAlertSearch, indeedPostings, linkedinPostings, parseMessage, postingsFromMessages } from '../src/sources/email-alerts.mjs';
import { openImap, readResponse } from '../src/sources/imap.mjs';

const TARGETS = ['AI Enablement', 'AI Solutions Consultant', 'AI Implementation', 'AI Adoption', 'Solutions Engineer', 'Sales Engineer'];
const EXCLUDE = ['Senior', 'Sr', 'Staff', 'Principal', 'Lead', 'Forward Deployed', 'PhD', 'clearance'];
const base = loadProfile({ dataDir: DEFAULT_EXAMPLES_DIR }).preferences;
const prefs = { ...base, tracks: ['ai'], targetTitles: TARGETS, excludeTitles: EXCLUDE, salaryFloor: 100000 };

test('keywords never match inside longer words', () => {
  assert.equal(firstMatch('Open enrollment for benefits starts in May', ['LLM']), null);
  assert.equal(firstMatch('Manager approvals are required', ['evals']), null);
  assert.equal(firstMatch('Run evals on each release', ['evals']), 'evals');
  assert.equal(firstMatch('Work with LLMs', ['LLM']), 'LLM');
  assert.equal(firstMatch('Mentor the team', ['men']), null);
});

test('target titles match as a phrase, singular or plural, with AI anywhere', () => {
  assert.equal(titleMatch('Customer Solutions Engineer', TARGETS), 'Solutions Engineer');
  assert.equal(titleMatch('Solutions Engineer, AI Platform', TARGETS), 'Solutions Engineer');
  assert.equal(titleMatch('Implementation Consultant (AI)', TARGETS), 'AI Implementation');
  assert.equal(titleMatch('AI Solution Consultant', TARGETS), 'AI Solutions Consultant');
  assert.equal(titleMatch('AI Enablement Specialist', TARGETS), 'AI Enablement');
  assert.equal(titleMatch('Software Engineer, LLM Platform', TARGETS), null);
  assert.equal(titleMatch('Sales Development Representative', TARGETS), null, 'every word of a target is needed');
  assert.equal(titleMatch('Customer Support Engineer', ['Customer Engineer']), null, 'the words must be one phrase');
  assert.equal(titleMatch('Engineer, Solutions', ['Solutions Engineer']), null, 'and in order');
  assert.equal(titleMatch('Enterprise Solution Engineer - East', ['Solutions Engineer']), 'Solutions Engineer');
  assert.equal(titleMatch('Solutions Engineer', ['AI Solutions Engineer']), null, 'AI is still needed somewhere');
  assert.equal(titleMatch('Claims Engineer', ['AI']), null, '"AI" is not found inside "Claims"');
  assert.equal(titleMatch(null, TARGETS), null);
});

test('with target titles, the title decides and the exclusions read the title only', () => {
  const job = (title, text = 'Help customers adopt our product.') => ({ source: 'greenhouse', title, location: 'Remote - US', text });
  assert.deepEqual(filterPosting(job('AI Enablement Specialist', 'Partner with our senior leadership and staff. A PhD is not needed.'), prefs), { keep: true });
  assert.deepEqual(filterPosting(job('Senior Solutions Engineer'), prefs), { keep: false, reason: 'title', phrase: 'Senior' });
  assert.deepEqual(filterPosting(job('Sr. AI Solutions Consultant'), prefs), { keep: false, reason: 'title', phrase: 'Sr' });
  assert.deepEqual(filterPosting(job('Forward Deployed Solutions Engineer'), prefs), { keep: false, reason: 'title', phrase: 'Forward Deployed' });
  assert.deepEqual(filterPosting(job('Machine Learning Engineer', 'LLM, RAG and agents all day.'), prefs), { keep: false, reason: 'target', phrase: null });
  assert.deepEqual(filterPosting(job('Solutions Engineer', 'No AI words at all.'), prefs), { keep: true }, 'keywords are not needed once the title matches');
  assert.equal(filterPosting(job('Team Lead, Support'), prefs).phrase, 'Lead');
  assert.deepEqual(filterPosting(job('Implementation Manager'), { ...prefs, titleFamilies: ['Implementation'] }), { keep: true }, 'a title family also passes the gate');
  assert.deepEqual(filterPosting(job('Leadership Program Coordinator'), { ...prefs, targetTitles: [], titleFamilies: [] }), { keep: true }, 'with no titles set, the screen decides');
});

test('lists typed with commas become separate phrases; numbers keep their commas', () => {
  const { preferences, problems } = validatePreferences({
    targetTitles: ['AI Enablement, AI Adoption', 'ai adoption'],
    excludeTitles: ['Senior, Staff, Principal, Lead, Forward Deployed, PhD, clearance'],
    dealbreakers: ['pay under $100,000', 'unpaid'],
    keywords: { ai: ['AI enablement, no-code'] },
    priorities: ['Mid-level, remote, client-facing roles first.'],
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(preferences.targetTitles, ['AI Enablement', 'AI Adoption'], 'repeats dropped, case ignored');
  assert.deepEqual(preferences.excludeTitles, ['Senior', 'Staff', 'Principal', 'Lead', 'Forward Deployed', 'PhD', 'clearance']);
  assert.deepEqual(preferences.dealbreakers, ['pay under $100,000', 'unpaid']);
  assert.deepEqual(preferences.keywords.ai, ['AI enablement', 'no-code']);
  assert.deepEqual(preferences.priorities, ['Mid-level, remote, client-facing roles first.'], 'priorities are sentences and stay whole');
});

test('the score leans on the job title', () => {
  assert.deepEqual(applyTitleRule('AI Solutions Consultant', prefs, 60, ['x']), { fitScore: 80, gaps: ['x'] });
  assert.deepEqual(applyTitleRule('AI Solutions Consultant', prefs, 20, []), { fitScore: 60, gaps: [] }, 'a matching title always beats a non-matching one');
  assert.deepEqual(applyTitleRule('ML Engineer, LLM Agents', prefs, 92, []), { fitScore: 45, gaps: ['Job title is not one of your target roles'] });
  assert.deepEqual(applyTitleRule('Staff Solutions Engineer', prefs, 90, []), { fitScore: 20, gaps: ['Job title says "Staff", which you skip'] });
  assert.deepEqual(applyTitleRule('ML Engineer', { ...prefs, targetTitles: [] }, 92, []), { fitScore: 92, gaps: [] }, 'no targets, no change');
});

test('pay under the floor is capped; a range that reaches it is not', () => {
  const fields = (min, max, period = 'year') => ({ salary_min: min, salary_max: max, salary_period: period });
  assert.deepEqual(applySalaryRule(fields(92000, 140000), prefs, 80, []), { fitScore: 80, gaps: [] });
  assert.deepEqual(applySalaryRule(fields(70000, 90000), prefs, 80, []), { fitScore: 40, gaps: ['Pay tops out at $90K a year, under your $100K floor'] });
  assert.deepEqual(applySalaryRule(fields(40, 45, 'hour'), prefs, 80, []).fitScore, 40, '$45 an hour is about $94K a year');
  assert.deepEqual(applySalaryRule(fields(50, 55, 'hour'), prefs, 80, []).fitScore, 80);
  assert.deepEqual(applySalaryRule(fields(null, null, null), prefs, 80, []).fitScore, 80, 'no pay stated, no change');
  assert.deepEqual(applySalaryRule(fields(70000, 90000), { ...prefs, salaryFloor: null }, 80, []).fitScore, 80);
});

test('scoring starts with target titles, and the inbox can be filtered again by title', () => {
  const db = openDb(':memory:');
  const add = (title) => addJob(db, { description: `${title} posting`, title, inboxStatus: 'new' });
  const eng = add('Machine Learning Engineer');
  const se = add('Solutions Engineer');
  const senior = add('Senior AI Enablement Manager');
  const newest = add('Backend Engineer');
  const first = (title) => Boolean(titleMatch(title, TARGETS));
  assert.deepEqual(unscoredInbox(db, 2, first), [senior, se]);
  assert.deepEqual(unscoredInbox(db, 10), [newest, senior, se, eng], 'without a rule, newest first as before');

  const scored = add('Data Engineer');
  saveAnalysis(db, scored, { fields: { title: null, company: null, location: null }, track: 'ai', fitScore: 10, summary: '', gaps: [], requirements: [], checks: [], models: { extract: 'm', score: 'm' } });
  const result = refilterInbox(db, prefs);
  assert.deepEqual(result, { checked: 4, dismissed: { target: 2, title: 1 } });
  assert.equal(getJob(db, se).inboxStatus, 'new');
  assert.equal(getJob(db, eng).inboxStatus, 'dismissed');
  assert.equal(getJob(db, senior).inboxStatus, 'dismissed');
  assert.equal(getJob(db, scored).inboxStatus, 'new', 'scored jobs are left alone');
});

// ---- Email alerts ----

// Quoted-printable: "=" and every non-ASCII byte as =XX, plus one soft line break.
// Quoted-printable: "=" and every non-ASCII byte as =XX, plus one soft line break.
const qp = (text) =>
  [...Buffer.from(text, 'utf8')]
    .map((b) => (b === 0x3d || b > 0x7e ? `=${b.toString(16).toUpperCase().padStart(2, '0')}` : String.fromCharCode(b)))
    .join('')
    .replace('Hi Jordan', 'Hi Jor=\r\ndan');

function linkedinEmail() {
  const plain = [
    'Hi Jordan,',
    'Fernhollow Health is hiring for a AI Enablement Specialist role. This is based on your alert for “AI Enablement”.',
    'AI Enablement Specialist',
    'Fernhollow Health',
    'United States (Remote)',
    '$95K/yr - $125K/yr',
    '',
    'This company is actively hiring',
    'View job: https://www.linkedin.com/comm/jobs/view/1000000001/?trackingId=abc%3D&refId=x',
    '',
    '---------------------------------------------------------',
    '',
    'Senior Solutions Engineer',
    'Brightquay Lending',
    'Austin, TX',
    'View job: https://www.linkedin.com/comm/jobs/view/1000000002/?trackingId=def',
    '',
    '---------------------------------------------------------',
    '',
    'See all jobs on LinkedIn: https://www.linkedin.com/comm/jobs/search-results/?keywords=AI',
  ].join('\r\n');
  return Buffer.from(
    [
      'From: LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>',
      'Subject: =?UTF-8?Q?AI_Enablement_Specialist_at_Fernhollow?=',
      'MIME-Version: 1.0',
      'Content-Type: multipart/alternative; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      qp(plain),
      '--b1',
      'Content-Type: text/html; charset=UTF-8',
      '',
      '<p>html version</p>',
      '--b1--',
      '',
    ].join('\r\n'),
    'latin1',
  );
}

function indeedEmail() {
  const html = `<table><tr><td><a href="https://www.indeed.com/rc/clk/dl?jk=0a1b2c3d4e5f6a7b&amp;from=ja">AI Solutions Consultant</a>
    <div>Tallowmere Staffing</div><div>Remote</div><div>$100,000 - $130,000 a year</div></td></tr>
    <tr><td><a href="https://www.indeed.com/rc/clk/dl?jk=0a1b2c3d4e5f6a7b&amp;from=ja">View job</a></td></tr></table>`;
  return Buffer.from(
    [
      'From: Indeed <donotreply@jobalert.indeed.com>',
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(html).toString('base64').replace(/(.{76})/g, '$1\r\n'),
      '',
    ].join('\r\n'),
    'latin1',
  );
}

test('LinkedIn alert emails become postings with clean links', () => {
  const msg = parseMessage(linkedinEmail());
  assert.equal(msg.headers.subject, 'AI Enablement Specialist at Fernhollow');
  const [first, second] = linkedinPostings(msg);
  assert.deepEqual(
    { title: first.title, company: first.company, location: first.location, url: first.url, externalId: first.externalId, source: first.source },
    { title: 'AI Enablement Specialist', company: 'Fernhollow Health', location: 'United States (Remote)', url: 'https://www.linkedin.com/jobs/view/1000000001/', externalId: '1000000001', source: 'linkedin' },
  );
  assert.match(first.text, /Pay: \$95K\/yr - \$125K\/yr/);
  assert.match(first.text, /LinkedIn job alert email/);
  assert.equal(second.title, 'Senior Solutions Engineer');
  assert.equal(second.company, 'Brightquay Lending');
});

test('Indeed alert emails become postings, once per job', () => {
  const postings = indeedPostings(parseMessage(indeedEmail()));
  assert.equal(postings.length, 1);
  assert.deepEqual(
    { title: postings[0].title, company: postings[0].company, location: postings[0].location, url: postings[0].url },
    { title: 'AI Solutions Consultant', company: 'Tallowmere Staffing', location: 'Remote', url: 'https://www.indeed.com/viewjob?jk=0a1b2c3d4e5f6a7b' },
  );
  assert.match(postings[0].text, /Pay: \$100,000 - \$130,000 a year/);
  const text = Buffer.from('From: alert@indeed.com\r\nContent-Type: text/plain\r\n\r\nAI Adoption Specialist\r\nQuillmark Mortgage - Remote\r\nhttps://www.indeed.com/viewjob?jk=1234567890abcdef\r\n');
  const [plain] = indeedPostings(parseMessage(text));
  assert.deepEqual([plain.title, plain.company, plain.location], ['AI Adoption Specialist', 'Quillmark Mortgage', 'Remote']);
  assert.equal(postingsFromMessages([indeedEmail(), indeedEmail()]).length, 1, 'the same job in two alerts counts once');
});

test('email alerts only run with a mailbox login, and never show the password', async () => {
  assert.equal(alertKeys({}), null);
  assert.deepEqual(alertKeys({ JOB_ALERTS_IMAP_USER: 'jordan@example.com', JOB_ALERTS_IMAP_PASSWORD: 'app pass' }), {
    user: 'jordan@example.com',
    password: 'app pass',
    host: 'imap.gmail.com',
    folder: 'INBOX',
  });
  const env = { JOB_ALERTS_IMAP_USER: 'jordan@example.com', JOB_ALERTS_IMAP_PASSWORD: 'hunter2-secret' };
  const openMail = async () => ({
    login: async () => {
      throw Object.assign(new Error('no'), { kind: 'login' });
    },
    logout: async () => {},
  });
  await assert.rejects(emailAlertSearch({ env, openMail }), (err) => /refused the login/.test(err.message) && !err.message.includes('hunter2'));
});

// A fake IMAP server: answers each tagged command from a script and records what was sent.
function fakeSocket(messages) {
  const sock = new EventEmitter();
  sock.sent = [];
  const reply = (text) => setImmediate(() => sock.emit('data', Buffer.isBuffer(text) ? text : Buffer.from(text, 'latin1')));
  sock.write = (line) => {
    sock.sent.push(line.trim());
    const [tag, ...rest] = line.trim().split(' ');
    const cmd = rest.join(' ');
    if (cmd.startsWith('LOGIN')) reply(`${tag} OK logged in\r\n`);
    else if (cmd.startsWith('EXAMINE')) reply(`* 3 EXISTS\r\n${tag} OK [READ-ONLY] done\r\n`);
    else if (cmd.startsWith('UID SEARCH')) reply(`* SEARCH ${messages.map((_, i) => i + 1).join(' ')}\r\n${tag} OK done\r\n`);
    else if (cmd.startsWith('UID FETCH')) {
      const parts = messages.flatMap((m, i) => [Buffer.from(`* ${i + 1} FETCH (UID ${i + 1} BODY[] {${m.length}}\r\n`), m, Buffer.from(')\r\n')]);
      const all = Buffer.concat([...parts, Buffer.from(`${tag} OK done\r\n`)]);
      // Sent in two pieces, as a real server might.
      reply(all.subarray(0, 50));
      setImmediate(() => reply(all.subarray(50)));
    } else if (cmd.startsWith('LOGOUT')) reply(`* BYE\r\n${tag} OK bye\r\n`);
  };
  sock.end = () => {};
  setImmediate(() => sock.emit('data', Buffer.from('* OK IMAP ready\r\n')));
  return sock;
}

test('the IMAP client reads alerts read-only and handles literals split across packets', async () => {
  assert.equal(readResponse(Buffer.from('* 1 FETCH (BODY[] {5}\r\nab'), 'J1'), null, 'waits for the whole literal');
  const done = readResponse(Buffer.from('* 1 FETCH (BODY[] {5}\r\nabcde)\r\nJ1 OK\r\n'), 'J1');
  assert.deepEqual(done.literals.map(String), ['abcde']);

  let sock;
  const openMail = (opts) => openImap({ ...opts, connect: () => (sock = fakeSocket([linkedinEmail(), indeedEmail()])) });
  const env = { JOB_ALERTS_IMAP_USER: 'jordan@example.com', JOB_ALERTS_IMAP_PASSWORD: 'pw"x' };
  const postings = await emailAlertSearch({ env, now: new Date('2026-12-14T12:00:00Z'), openMail });
  assert.deepEqual(postings.map((p) => [p.source, p.title]), [
    ['indeed', 'AI Solutions Consultant'],
    ['linkedin', 'AI Enablement Specialist'],
    ['linkedin', 'Senior Solutions Engineer'],
  ], 'newest email first');
  assert.equal(sock.sent[0], 'J1 LOGIN "jordan@example.com" "pw\\"x"');
  assert.equal(sock.sent[1], 'J2 EXAMINE "INBOX"', 'EXAMINE opens the folder read-only');
  assert.match(sock.sent[2], /^J3 UID SEARCH SINCE 7-Dec-2026 OR OR FROM "jobalerts-noreply@linkedin.com" FROM "jobs-noreply@linkedin.com" FROM "indeed.com"$/);
  assert.equal(sock.sent[3], 'J4 UID FETCH 1,2 (BODY.PEEK[])', 'PEEK leaves the emails unread');
  assert.ok(!sock.sent.some((c) => /STORE|EXPUNGE|COPY|MOVE|APPEND|DELETE/.test(c)), 'nothing in the mailbox is changed');
});

test('a search with email alerts adds only target titles to the inbox', async () => {
  const db = openDb(':memory:');
  const profile = { ...loadProfile({ dataDir: DEFAULT_EXAMPLES_DIR }), preferences: { ...prefs, location: { ...prefs.location, remoteOnly: true } } };
  const env = { JOB_ALERTS_IMAP_USER: 'jordan@example.com', JOB_ALERTS_IMAP_PASSWORD: 'pw' };
  const openMail = (opts) => openImap({ ...opts, connect: () => fakeSocket([linkedinEmail(), indeedEmail()]) });
  const summary = await runSearch({ db, profile, watchlist: { companies: [], searches: [] }, env, openMail, score: false, now: () => new Date('2026-12-14T12:00:00Z') });
  assert.deepEqual(summary.sources.map((s) => [s.source, s.status]), [['alerts', 'ok']]);
  assert.equal(summary.found, 3);
  assert.equal(summary.added.length, 2);
  assert.equal(summary.filtered.title, 1, 'the Senior role is skipped by its title');
  const titles = summary.added.map((id) => getJob(db, id).title).sort();
  assert.deepEqual(titles, ['AI Enablement Specialist', 'AI Solutions Consultant']);
});

test('postings filtered out before can be checked again; ones that became jobs stay seen', () => {
  const db = openDb(':memory:');
  const job = addJob(db, { description: 'x', title: 'Solutions Engineer', source: 'greenhouse', externalId: '1', inboxStatus: 'new' });
  markSeen(db, 'greenhouse', '1');
  markSeen(db, 'greenhouse', '2');
  markSeen(db, 'ashby', 'a');
  addJobSource(db, job, { source: 'ashby', externalId: 'a', url: null });
  assert.equal(forgetFilteredSeen(db), 1);
  assert.equal(markSeen(db, 'greenhouse', '2'), true, 'the filtered one is new again');
  assert.equal(markSeen(db, 'greenhouse', '1'), false);
  assert.equal(markSeen(db, 'ashby', 'a'), false, 'a merged duplicate stays seen');
});

test('US only skips jobs located only in other countries', () => {
  const us = { ...prefs, location: { ...prefs.location, remoteOnly: true, usOnly: true } };
  const job = (location) => ({ source: 'greenhouse', title: 'Solutions Engineer', location, text: 'Remote role.' });
  for (const location of ['Remote - Canada', 'Remote - Japan', 'Sweden (remote)', 'EMEA, Remote', 'Remote - Australia']) {
    assert.equal(filterPosting(job(location), us).reason, 'location', location);
  }
  for (const location of ['Remote - US', 'Remote - US or Canada', 'Colorado, USA, Remote', 'San Francisco; New York City (remote)', 'Atlanta, GA (remote)', 'Remote', null]) {
    assert.deepEqual(filterPosting(job(location), us), { keep: true }, String(location));
  }
  assert.deepEqual(filterPosting(job('Remote - Canada'), { ...us, location: { ...us.location, usOnly: false } }), { keep: true }, 'off unless set');
});
