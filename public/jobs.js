// Job views: add a job, the job list with follow-ups, one job's analysis and its tracker entry.
// Analyses run in the background on the server; this page polls once a second to show progress.
// Text is always added with textContent, never parsed as HTML.
import { createLetterCard } from './letter.js';
import { $, TRACK_NAMES, el, getJson, safeLink, sendJson } from './ui.js';

const STATUS_NAMES = {
  saved: 'Saved',
  applied: 'Applied',
  interviewing: 'Interviewing',
  offer: 'Offer',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
};
const CLOSED = new Set(['rejected', 'withdrawn']);
const REQUIREMENT_NAMES = { met: 'Met', partly: 'Partly', missing: 'Missing' };
const STAGES = {
  extract: 'Step 1 of 2: reading the posting',
  score: 'Step 2 of 2: scoring your fit against the resume',
};
const SOURCE_NAMES = { paste: 'pasted text', link: 'a link', greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby', ycombinator: 'Y Combinator', remotive: 'Remotive', himalayas: 'Himalayas', jobicy: 'Jobicy', remoteok: 'Remote OK', adzuna: 'Adzuna', linkedin: 'LinkedIn alert', indeed: 'Indeed alert' };
const POLL_MS = 1000;
const SLOW_SECONDS = 90;

// Bumped on every navigation, so polls for a page that is no longer shown stop.
let viewToken = 0;
// A one-time note for the next job page (for example "already added").
let notice = null;

function today() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function shortDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function jobTitle(job, analysis) {
  return job.title || analysis?.fields?.title || job.preview || `Job #${job.id}`;
}

function seconds(fromIso) {
  return Math.max(0, Math.round((Date.now() - new Date(fromIso).getTime()) / 1000));
}

// Ollama states, in plain words. Shown above every jobs view.
export async function checkModel() {
  const box = $('model-status');
  try {
    const s = await getJson('api/ollama');
    if (s.running && s.modelInstalled) {
      // Working, but perhaps not on the desktop PC: say what is used instead.
      box.textContent = s.notice ?? '';
      box.hidden = !s.notice;
      return s;
    }
    box.textContent = `${s.message} Jobs can still be added; analysis needs a model.`;
    box.hidden = false;
    return s;
  } catch (err) {
    box.textContent = `Could not check the local model: ${err.message}`;
    box.hidden = false;
    return null;
  }
}

// One fit scale for every screen: strong 70 and up, fair 45 to 69, weak under 45.
const FIT_BANDS = [
  { band: 'high', min: 70, name: 'Strong', range: '70+' },
  { band: 'mid', min: 45, name: 'Fair', range: '45 to 69' },
  { band: 'low', min: 0, name: 'Weak', range: 'under 45' },
];

export function fitBand(score) {
  return FIT_BANDS.find((b) => score >= b.min);
}

// A highlighter stroke as long as the score, with the number at its end, so the length and the
// figure always agree.
export function scoreBadge(score) {
  if (score === null || score === undefined) return el('span', { className: 'score none', textContent: 'Not analyzed' });
  const { band, name } = fitBand(score);
  const stroke = el('span', { className: 'stroke', ariaHidden: 'true' });
  stroke.style.setProperty('--fit', `${Math.max(0, Math.min(100, score))}%`);
  return el(
    'span',
    { className: `score ${band}`, title: `${name} fit: ${score} out of 100` },
    el('span', { className: 'track' }, stroke),
    el('span', { className: 'figure', textContent: String(score) }),
    el('span', { className: 'band', textContent: name }),
  );
}

// The key to the scale, with each swatch drawn the way the scores are.
export function fitLegend() {
  return el(
    'ul',
    { className: 'fit-legend', ariaLabel: 'Fit score key' },
    el('li', { textContent: 'Fit' }),
    ...FIT_BANDS.map((b) => el('li', {}, el('span', { className: `score ${b.band}`, ariaHidden: 'true' }), `${b.name} ${b.range}`)),
  );
}

// "$240k to $315k a year" from the extracted numbers; the posting's own words when the numbers are
// missing or the pay is not in dollars.
export function formatSalary(f) {
  const text = f.salary_text ?? null;
  const min = f.salary_min ?? null;
  const max = f.salary_max ?? null;
  if ((min === null && max === null) || (text && !/\$|USD/i.test(text))) return text;
  const money = (n) => {
    if (n < 1000) return `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
    const k = n / 1000;
    return `$${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  };
  const per = f.salary_period === 'hour' ? ' an hour' : f.salary_period === 'year' ? ' a year' : '';
  if (min !== null && max !== null) return min === max ? `${money(min)}${per}` : `${money(min)} to ${money(max)}${per}`;
  return min !== null ? `From ${money(min)}${per}` : `Up to ${money(max)}${per}`;
}

function followUpText(app, now) {
  if (!app?.followUpOn) return '';
  if (CLOSED.has(app.status)) return app.followUpOn;
  if (app.followUpOn === now) return 'Due today';
  if (app.followUpOn < now) return `Overdue (${app.followUpOn})`;
  return app.followUpOn;
}

// ---- Job list ----

export async function showJobs() {
  const token = ++viewToken;
  const message = $('jobs-message');
  let data;
  try {
    data = await getJson('api/jobs');
  } catch (err) {
    message.textContent = `Could not load the jobs: ${err.message}`;
    message.hidden = false;
    return;
  }
  if (token !== viewToken) return;
  const { jobs, today: now } = data;

  const due = jobs.filter((j) => j.followUpDue).sort((a, b) => a.application.followUpOn.localeCompare(b.application.followUpOn));
  $('follow-ups').hidden = due.length === 0;
  $('follow-up-list').replaceChildren(
    ...due.map((j) =>
      el(
        'li',
        {},
        el('span', { className: 'when', textContent: followUpText(j.application, now) }),
        ' ',
        el('a', { href: `#/job/${j.id}`, textContent: jobTitle(j) }),
        j.company ? ` at ${j.company}` : '',
        ` (${STATUS_NAMES[j.application.status]})`,
      ),
    ),
  );

  message.hidden = jobs.length > 0;
  message.replaceChildren('No jobs yet. ', el('a', { href: '#/add', textContent: 'Add one' }), ' by pasting a posting or a link.');
  // The page's status line: what needs doing first, then how much there is.
  const tracked = jobs.filter((j) => j.application).length;
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  $('jobs-status').textContent = jobs.length
    ? [due.length ? `${plural(due.length, 'follow-up', 'follow-ups')} due.` : '', `${plural(jobs.length, 'job', 'jobs')}, ${tracked} tracked.`].filter(Boolean).join(' ')
    : '';
  const table = $('jobs-table');
  table.hidden = jobs.length === 0;
  // Columns that are empty on every row are left out.
  table.classList.toggle('no-status', !jobs.some((j) => j.application));
  table.classList.toggle('no-follow', !jobs.some((j) => j.application?.followUpOn));
  $('jobs-legend').replaceChildren(...(jobs.some((j) => j.fitScore !== null && j.fitScore !== undefined) ? [fitLegend()] : []));
  $('jobs-body').replaceChildren(
    ...jobs.map((j) => {
      const meta = [j.company, j.track ? TRACK_NAMES[j.track] : null].filter(Boolean).join(' · ');
      return el(
        'tr',
        { className: j.followUpDue ? 'is-due' : '' },
        el('td', {}, scoreBadge(j.fitScore)),
        el(
          'td',
          {},
          el('a', { href: `#/job/${j.id}`, textContent: jobTitle(j) }),
          j.verdict ? el('span', { className: `verdict ${j.verdict}`, textContent: SCREEN_VERDICTS[j.verdict] ?? j.verdict }) : null,
          meta ? el('div', { className: 'muted meta', textContent: meta }) : null,
        ),
        el('td', { className: j.application ? 'col-status' : 'col-status muted', textContent: j.application ? STATUS_NAMES[j.application.status] : 'Not tracked' }),
        el('td', { className: 'col-follow follow', textContent: followUpText(j.application, now) }),
        el('td', { textContent: shortDate(j.createdAt) }),
      );
    }),
  );
  // Labels for the phone layout, where each row becomes a card.
  for (const row of $('jobs-body').rows) {
    row.cells[2].dataset.label = 'Status:';
    row.cells[3].dataset.label = 'Follow up:';
    row.cells[4].dataset.label = 'Added';
  }
}

// ---- Add a job ----

let addBound = false;

export function showAdd() {
  ++viewToken;
  if (addBound) return;
  addBound = true;
  $('add-form').addEventListener('submit', onAdd);
}

async function onAdd(event) {
  event.preventDefault();
  const url = $('add-url').value.trim();
  const text = $('add-text').value.trim();
  const message = $('add-message');
  const say = (t, kind = 'info') => {
    message.textContent = t;
    message.className = `message ${kind}`;
    message.hidden = false;
  };
  if (url && text) return say('Use either the link or the pasted text, not both.', 'error');
  if (!url && !text) return say('Paste a link or the posting text first.', 'error');

  const button = $('add-submit');
  button.disabled = true;
  say(url ? 'Fetching the posting (up to 15 seconds)...' : 'Saving the posting...');
  try {
    const { job, existing } = await sendJson('POST', 'api/jobs', url ? { url } : { text });
    if (existing) {
      notice = 'This posting was already in your list, so it was opened instead of being added again.';
    } else {
      try {
        await sendJson('POST', `api/jobs/${job.id}/analyze`, {});
      } catch (err) {
        notice = `The job was saved, but the analysis did not start: ${err.message}`;
      }
    }
    $('add-form').reset();
    message.hidden = true;
    location.hash = `#/job/${job.id}`;
  } catch (err) {
    say(err.message, 'error');
    if (err.body?.askForText) $('add-text').focus();
  } finally {
    button.disabled = false;
  }
}

// ---- One job ----

export async function showJob(id) {
  const token = ++viewToken;
  const box = $('job-content');
  box.replaceChildren(el('p', { className: 'muted', textContent: 'Loading...' }));
  let data;
  try {
    data = await getJson(`api/jobs/${id}`);
  } catch (err) {
    if (token === viewToken) {
      box.replaceChildren(el('p', { className: 'banner error', textContent: err.status === 404 ? 'There is no job with that number.' : `Could not load the job: ${err.message}` }));
    }
    return;
  }
  if (token !== viewToken) return;

  const page = {
    id,
    token,
    header: el('header', { className: 'job-head' }),
    fit: el('section', { className: 'card fit-panel', ariaLabel: 'Fit score and key facts', hidden: true }),
    run: el('div'),
    analysis: el('div'),
    posting: postingCard(data.job),
    analysisKey: null,
    following: false,
  };
  page.letter = createLetterCard({ jobId: id, onStart: () => refresh(page), onAnalyze: (button) => startAnalysis(page, button) });
  // The side panel comes first in the page, so on a phone the score and the tracker lead; on a
  // wide screen it sits in the right column and stays in view.
  page.side = el('aside', { className: 'job-side' }, page.fit, trackerCard(id, data.application));
  page.main = el('div', { className: 'job-main' }, screeningCard(data.screening), page.run, page.analysis, page.posting);
  const note = notice ? el('p', { className: 'banner', textContent: notice }) : null;
  notice = null;
  box.replaceChildren(...[note, page.header, el('div', { className: 'job-layout' }, page.side, page.main)].filter(Boolean));
  update(page, data);
  if (anyActive(data)) follow(page);
}

const isActive = (run) => run?.state === 'queued' || run?.state === 'running';
const anyActive = (data) => isActive(data.run) || isActive(data.letterRun);

// Redraws the parts that change while an analysis or a letter draft runs. The tracker form and the
// letter editor are never redrawn here, so typing in them is not lost.
function update(page, data) {
  renderHeader(page.header, data);
  renderRun(page, data);
  // Redrawn only when the analysis or its run changes, so its buttons come back after a run.
  const key = `${data.analysis?.id}:${data.run?.state}`;
  if (key !== page.analysisKey) {
    page.analysisKey = key;
    renderAnalysis(page, data.analysis);
  }
  page.letter.update(data);
  // Before a draft exists the letter card is a button and a sentence, and sits in the side panel;
  // the draft itself needs the reading column. Moving the node keeps any typing in it.
  const home = data.letter ? page.main : page.side;
  if (page.letter.node.parentNode !== home) {
    if (data.letter) page.posting.before(page.letter.node);
    else page.side.append(page.letter.node);
  }
}

// Reloads the job after starting a run, and follows it while anything is queued or running.
async function refresh(page) {
  const data = await getJson(`api/jobs/${page.id}`);
  if (page.token !== viewToken) return;
  update(page, data);
  if (anyActive(data)) follow(page);
}

function follow(page) {
  if (page.following) return;
  page.following = true;
  const tick = async () => {
    if (page.token !== viewToken) return;
    let data;
    try {
      data = await getJson(`api/jobs/${page.id}`);
    } catch {
      if (page.token !== viewToken) return;
      page.run.replaceChildren(
        el('section', { className: 'card banner error' }, el('p', { textContent: 'Lost contact with the app. Is it still running in the terminal? Trying again every 5 seconds.' })),
      );
      setTimeout(tick, 5000);
      return;
    }
    if (page.token !== viewToken) return;
    update(page, data);
    if (anyActive(data)) {
      setTimeout(tick, POLL_MS);
    } else {
      page.following = false;
      const modelDown = (run) => run?.state === 'failed' && ['unavailable', 'model_missing'].includes(run.error?.kind);
      if (modelDown(data.run) || modelDown(data.letterRun)) checkModel();
    }
  };
  setTimeout(tick, POLL_MS);
}

async function startAnalysis(page, button) {
  button.disabled = true;
  try {
    await sendJson('POST', `api/jobs/${page.id}/analyze`, {});
    await refresh(page);
  } catch (err) {
    button.disabled = false;
    button.after(el('p', { className: 'message error', textContent: `Could not start the analysis: ${err.message}` }));
  }
}

function analyzeButton(page, label) {
  const button = el('button', { type: 'button', textContent: label });
  button.addEventListener('click', () => startAnalysis(page, button));
  return button;
}

function renderHeader(box, { job, analysis }) {
  const f = analysis?.fields ?? {};
  const company = job.company || f.company;
  const location = job.location || f.location;
  const sources = job.sources.map((s) => SOURCE_NAMES[s.source] ?? s.source).join(', ');
  // Credits the sources ask for, linked to the posting on their site.
  const credits = job.sources
    .filter((s) => s.url && ['remotive', 'adzuna', 'himalayas', 'jobicy', 'remoteok'].includes(s.source))
    .flatMap((s) => (s.source === 'adzuna' ? [' Listed on Adzuna (', safeLink(s.url, 'Jobs by Adzuna'), ').'] : [' Listed via ', safeLink(s.url, SOURCE_NAMES[s.source]), '.']));
  box.replaceChildren(
    el('h2', { className: 'job-title', textContent: jobTitle(job, analysis) }),
    el('p', { className: 'company', hidden: !(company || location), textContent: [company, location].filter(Boolean).join(' · ') }),
    el(
      'p',
      { className: 'small muted' },
      `Added ${shortDate(job.createdAt)} from ${sources}.`,
      job.url ? ' ' : null,
      job.url ? safeLink(job.url, 'Open the original posting') : null,
      job.url && credits.length ? '.' : null,
      ...credits,
    ),
  );
}

function renderRun(page, { run, analysis }) {
  const box = page.run;
  if (!run || run.state === 'done') {
    box.replaceChildren(
      ...(analysis ? [] : [el('section', { className: 'card' }, el('h2', { textContent: 'Not analyzed yet' }), el('p', { textContent: 'The local model reads the posting and scores your fit. It takes about 25 seconds.' }), analyzeButton(page, 'Analyze'))]),
    );
    return;
  }
  if (isActive(run)) {
    const waiting = run.state === 'queued';
    const elapsed = seconds(waiting ? run.queuedAt : run.startedAt);
    box.replaceChildren(
      el(
        'section',
        { className: 'card progress-card', ariaBusy: 'true' },
        el('h2', { textContent: waiting ? 'Waiting for another analysis to finish' : 'Analyzing with the local model' }),
        el('progress', { ariaLabel: 'Analysis in progress' }),
        el('p', { role: 'status', textContent: `${waiting ? 'Queued' : (STAGES[run.stage] ?? 'Starting')}. ${elapsed} seconds so far; it usually takes about 25.` }),
        elapsed > SLOW_SECONDS
          ? el('p', { className: 'muted', textContent: 'Still working. The first run after Ollama starts can take a few minutes while the model loads into memory.' })
          : null,
      ),
    );
    return;
  }
  // failed
  const e = run.error ?? {};
  box.replaceChildren(
    el(
      'section',
      { className: 'card banner error', role: 'alert' },
      el('h2', { textContent: 'The analysis did not finish' }),
      el('p', { textContent: e.message ?? 'Unknown error.' }),
      e.details?.length ? el('ul', {}, ...e.details.slice(0, 8).map((d) => el('li', { textContent: d }))) : null,
      e.raw
        ? el('details', { open: true }, el('summary', { textContent: 'Raw model reply' }), el('pre', { className: 'raw', textContent: e.raw }))
        : null,
      analysis ? el('p', { className: 'muted', textContent: 'The analysis below is from an earlier run.' }) : null,
      analyzeButton(page, 'Try again'),
    ),
  );
}

function listOr(items, empty, toItem = (t) => el('li', { textContent: t })) {
  return items.length ? el('ul', {}, ...items.map(toItem)) : el('p', { className: 'muted', textContent: empty });
}

// The side panel: the score as a stroke at its true length on the shared scale, and the key facts.
function renderFit(box, a) {
  box.hidden = !a;
  if (!a) return box.replaceChildren();
  const f = a.fields;
  const fact = (term, value) => [
    el('dt', { textContent: term }),
    el('dd', { className: value ? '' : 'not-stated', textContent: value ?? 'Not stated' }),
  ];
  const { name } = fitBand(a.fitScore);
  box.replaceChildren(
    el('h2', { textContent: 'Fit' }),
    el('div', { className: 'fit-figure' }, scoreBadge(a.fitScore)),
    el('p', { className: 'fit-caption' }, el('span', { className: 'fit-band', textContent: `${name} fit` }), el('span', { className: 'muted', textContent: ' of 100' })),
    el(
      'dl',
      { className: 'facts' },
      ...fact('Salary', formatSalary(f)),
      ...fact('Remote', f.remote ? f.remote[0].toUpperCase() + f.remote.slice(1) : null),
      ...fact('Location', f.location ?? null),
      ...fact('Experience', f.years_experience !== null && f.years_experience !== undefined ? `${f.years_experience}+ years` : null),
      ...fact('Track', TRACK_NAMES[a.track] ?? a.track),
    ),
  );
}

function requirementItem(r) {
  return el(
    'li',
    { className: `req ${r.status}` },
    el('span', { className: `pill ${r.status}`, textContent: REQUIREMENT_NAMES[r.status] ?? r.status }),
    el('strong', { textContent: r.requirement }),
    // The quote's text sits in its own span so the highlighter pass wraps line by line.
    r.evidence ? el('blockquote', { className: r.evidenceFound ? 'quote' : 'quote not-found' }, el('span', { className: 'pass', textContent: r.evidence })) : null,
    r.evidence && !r.evidenceFound ? el('p', { className: 'warn-text small', textContent: 'This quote was not found in the resume.' }) : null,
    r.note ? el('p', { className: 'muted', textContent: r.note }) : null,
  );
}

function renderAnalysis(page, a) {
  renderFit(page.fit, a);
  const box = page.analysis;
  if (!a) return box.replaceChildren();
  const f = a.fields;
  const required = a.requirements.filter((r) => r.kind !== 'nice');
  const nice = a.requirements.filter((r) => r.kind === 'nice');
  const notFound = a.requirements.filter((r) => r.evidence && !r.evidenceFound);
  const trimmed = f.trimmed ?? { removed: [], truncated: false };
  const checks = f.checks ?? [];
  const models = f.models ?? {};
  const group = (title, items) => (items.length ? [el('h3', { textContent: title }), el('ul', { className: 'req-group' }, ...items.map(requirementItem))] : []);

  // Checks, trimming, missing quotes and the models used: kept together and closed, each shown
  // only when it has something to say.
  const details = el(
    'details',
    { className: 'analysis-details' },
    el('summary', { textContent: 'Analysis details' }),
    ...(checks.length ? [el('h3', { textContent: 'Please check' }), listOr(checks, '')] : []),
    ...(trimmed.removed.length || trimmed.truncated
      ? [
          el('h3', { textContent: 'Trimmed before sending to the model' }),
          trimmed.removed.length ? listOr(trimmed.removed, '') : null,
          trimmed.truncated ? el('p', { className: 'warn-text', textContent: 'The posting was also cut to fit the model, so the end of it was not read.' }) : null,
        ]
      : []),
    ...(notFound.length
      ? [
          el('h3', { textContent: 'Quotes not found in the resume' }),
          listOr(notFound, '', (r) => el('li', {}, el('q', { textContent: r.evidence }), el('span', { className: 'muted', textContent: ` for "${r.requirement}"` }))),
        ]
      : []),
    el('p', { className: 'small muted model-line' }, `Analyzed ${shortDate(a.createdAt)}. Extraction: ${models.extract ?? a.model}. Scoring: ${models.score ?? a.model}.`),
  );
  const again = analyzeButton(page, 'Analyze again');
  again.className = 'secondary';
  const tailor = el('a', { href: `#/resume/${page.id}`, className: 'button secondary', textContent: 'Tailor my resume to this job' });

  box.replaceChildren(
    el(
      'section',
      { className: 'card analysis' },
      el('h2', { textContent: 'Fit analysis' }),
      el('p', { className: 'summary', textContent: a.summary }),
      ...(a.requirements.length ? [...group('Required', required), ...group('Nice to have', nice)] : [el('h3', { textContent: 'Requirements' }), el('p', { className: 'muted', textContent: 'The posting lists no requirements.' })]),
      el('h3', { textContent: 'Gaps' }),
      a.gaps.length ? el('ul', { className: 'gaps' }, ...a.gaps.map((g) => el('li', { textContent: g }))) : el('p', { className: 'muted', textContent: 'No gaps listed.' }),
      details,
      el('div', { className: 'actions' }, again, tailor),
    ),
  );
}

function trackerCard(jobId, application) {
  const app = application ?? { status: 'saved', appliedOn: null, followUpOn: null, notes: '' };
  const id = (name) => `tracker-${name}`;
  const status = el('select', { id: id('status') }, ...Object.entries(STATUS_NAMES).map(([value, label]) => el('option', { value, textContent: label })));
  status.value = app.status;
  const appliedOn = el('input', { id: id('applied'), type: 'date', value: app.appliedOn ?? '' });
  const followUpOn = el('input', { id: id('follow-up'), type: 'date', value: app.followUpOn ?? '' });
  const notes = el('textarea', { id: id('notes'), rows: 4, maxLength: 10000, value: app.notes ?? '' });
  const message = el('p', { className: 'message', role: 'status', hidden: true });
  const due = el('p', { className: 'warn-text', hidden: true, textContent: 'This follow-up is due.' });
  const showDue = () => (due.hidden = !(followUpOn.value && followUpOn.value <= today() && !CLOSED.has(status.value)));
  showDue();

  status.addEventListener('change', () => {
    if (status.value === 'applied' && !appliedOn.value) appliedOn.value = today();
    showDue();
  });
  followUpOn.addEventListener('change', showDue);

  const button = el('button', { type: 'submit', textContent: 'Save' });
  const untracked = el('p', { className: 'muted small', hidden: Boolean(application), textContent: 'Not tracked yet. Saving adds this job to the tracker.' });
  const form = el(
    'form',
    { className: 'card tracker', noValidate: true },
    el('h2', { textContent: 'Tracker' }),
    untracked,
    el(
      'div',
      { className: 'tracker-grid' },
      el('div', { className: 'field-status' }, el('label', { htmlFor: id('status'), textContent: 'Status' }), status),
      el('div', {}, el('label', { htmlFor: id('applied'), textContent: 'Applied on' }), appliedOn),
      el('div', {}, el('label', { htmlFor: id('follow-up'), textContent: 'Follow up on' }), followUpOn),
    ),
    due,
    el('label', { htmlFor: id('notes'), textContent: 'Notes' }),
    notes,
    el('div', { className: 'actions' }, button),
    message,
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    button.disabled = true;
    try {
      await sendJson('PATCH', `api/jobs/${jobId}/application`, {
        status: status.value,
        appliedOn: appliedOn.value || null,
        followUpOn: followUpOn.value || null,
        notes: notes.value,
      });
      message.textContent = 'Saved.';
      message.className = 'message ok';
      untracked.hidden = true;
    } catch (err) {
      message.textContent = err.message;
      message.className = 'message error';
    } finally {
      message.hidden = false;
      button.disabled = false;
    }
  });
  return form;
}

function postingCard(job) {
  return el(
    'section',
    { className: 'card' },
    el('details', {}, el('summary', { textContent: 'Posting text as stored' }), el('pre', { className: 'posting', textContent: job.description })),
  );
}

const SCREEN_VERDICTS = { meets_all: 'Meets all', one_gap: 'One gap', drop: 'Screened out' };
const EXCLUDE_LABELS = {
  coding_main: 'Coding or SQL is the main daily work',
  clearance: 'Needs a security clearance',
  license: 'Needs a professional license',
  location: 'On-site or hybrid away from home',
  travel: 'Travel over 10%',
  seniority: 'Senior, Staff, Principal or Lead title',
  onsite_away: 'Workplace line says on-site or hybrid, away from home',
};

// The reading screen with its quotes: hard excludes, each duty (done with the resume line, or new),
// wish-list items missed, and anything the app could not confirm.
function screeningCard(s) {
  if (!s) return null;
  const quote = (text) => (text ? el('blockquote', { className: 'small muted', textContent: text }) : null);
  const list = (items) => el('ul', { className: 'screen-list' }, ...items);
  return el(
    'section',
    { className: 'card screening-card', ariaLabel: 'Screening' },
    el('h2', {}, 'Screening ', el('span', { className: `verdict ${s.verdict}`, textContent: SCREEN_VERDICTS[s.verdict] ?? s.verdict })),
    el('p', { textContent: s.reason }),
    s.excludes.length ? el('h3', { textContent: 'Hard excludes' }) : null,
    s.excludes.length ? list(s.excludes.map((e) => el('li', {}, EXCLUDE_LABELS[e.rule] ?? e.rule, quote(e.quote)))) : null,
    s.duties.length ? el('h3', { textContent: 'Duties' }) : null,
    s.duties.length
      ? list(
          s.duties.map((d) =>
            el('li', {}, el('mark', { className: `hl ${d.status === 'done' ? 'yes' : 'no'}`, textContent: d.duty }), d.status === 'done' ? ' (done)' : ' (new)', quote(d.postingQuote), d.resumeQuote ? el('p', { className: 'small', textContent: `Your resume: ${d.resumeQuote}` }) : null),
          ),
        )
      : null,
    s.wishlist.length ? el('h3', { textContent: 'Wish list missed' }) : null,
    s.wishlist.length ? list(s.wishlist.map((w) => el('li', {}, w.item, quote(w.quote)))) : null,
    s.checks.length ? el('details', { className: 'small muted' }, el('summary', { textContent: 'What the app could not confirm' }), list(s.checks.map((c) => el('li', { textContent: c })))) : null,
    el('p', { className: 'small muted', textContent: s.model === 'code' ? 'Checked in code before any model read it.' : s.model.startsWith('saved ') ? 'A saved reply: the demo makes no model call for screening.' : `Read by ${s.model}.` }),
  );
}

