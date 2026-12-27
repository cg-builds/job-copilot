// The Resume tab: opening it reviews the saved resume straight away (or the box takes a pasted
// resume, or a .docx, .txt or .md file that is reviewed as soon as it opens), shows the rule checks
// at once, then the model's suggestions. CG
// accepts, edits or skips each one, answers the questions, previews the changes and saves. Reviews
// run in the background on the server and live in memory only; this view polls for progress. Text
// is always added with textContent, never parsed as HTML.
import { docxText } from './docx.js';
import { $, el, getJson, sendJson } from './ui.js';

// Matches RESUME.maxChars in src/config.mjs; the server's check is the one that counts.
const MAX_CHARS = 30000;
const MAX_ANSWER_CHARS = 500;
const POLL_MS = 1000;
const SLOW_SECONDS = 180;
const RULE_NAMES = {
  action_verb: 'Action verb',
  result: 'Result',
  passive: 'Passive',
  pronoun: 'Pronoun',
  clarity: 'Clarity',
  length: 'Length',
  grammar: 'Grammar',
  format: 'Format',
  skills: 'Skills',
  job_keyword: 'For this job',
  other: 'Other',
};
// The same placeholder rule as src/resume-review.mjs: "[number]" yes, a Markdown link no.
const PLACEHOLDER = /\[[a-z][a-z0-9 ,/'.+#()-]{1,60}\](?!\()/gi;
const BULLET = /^\s*(?:[-*+•▪◦●]|\d{1,2}[.)])\s+/;

const SAVED_ORIGIN = 'your saved resume (data/resume.md)';

const isActive = (run) => run?.state === 'queued' || run?.state === 'running';
const placeholdersIn = (text) => [...new Set(text.match(PLACEHOLDER) ?? [])];

function seconds(fromIso) {
  return Math.max(0, Math.round((Date.now() - new Date(fromIso).getTime()) / 1000));
}

// Kept while CG moves between tabs, so an unsaved review is not lost. A page reload starts fresh.
const state = {
  draft: '',
  origin: 'the text you pasted', // where the draft came from, for the line above the suggestions
  jobId: '', // the analyzed job to tailor to, or '' for a general review
  provider: 'auto',
  reviewProvider: 'auto', // the model choice of the current review; answers go to the same one
  reviewed: null, // the text the current review is for; the box is locked while it is set
  issues: [],
  reviewRun: null,
  reviseRun: null,
  summary: null,
  items: [], // one per suggestion, see makeItem
  saved: null,
};
let token = 0;
let following = 0; // the token of the poll loop that is running, or 0
let page = null;

window.addEventListener('beforeunload', (event) => {
  if (state.items.some((i) => i.decision === 'accepted') && !state.saved) event.preventDefault();
});

// jobId comes from #/resume/<id>, the "Tailor my resume to this job" link on an analyzed job.
export function showResume({ jobId } = {}) {
  token++;
  if (!page) page = buildPage();
  $('resume-content').replaceChildren(page.node);
  page.loadPickers();
  render();
  if (jobId && tailorTo(String(jobId))) return;
  if (isActive(state.reviewRun) || isActive(state.reviseRun)) follow();
  else if (state.reviewed === null && !state.draft.trim()) reviewSaved();
}

// Reviews the saved resume tailored to the job, unless that review is already on screen. Accepted
// changes that are not saved are only replaced after CG says so. Returns false when nothing starts.
function tailorTo(jobId) {
  if (state.reviewed !== null && state.jobId === jobId && state.origin === SAVED_ORIGIN && !state.saved) return false;
  const unsaved = state.reviewed !== null && state.items.some((i) => i.decision === 'accepted') && !state.saved;
  if (unsaved && !confirm('Tailoring to this job replaces the review on screen and the changes you accepted, which are not saved yet. Continue?')) {
    history.replaceState(null, '', '#/resume');
    return false;
  }
  reviewSaved(jobId, true);
  return true;
}

// Nothing reviewed and nothing typed yet: review data/resume.md at once, with no paste step. The
// server answers a review it already has for the same text, so a reload shows it again. replacing:
// CG asked for this review, so it takes the place of whatever is on screen.
async function reviewSaved(jobId = state.jobId, replacing = false) {
  page.say(replacing ? 'Tailoring your saved resume to the job.' : 'Opening your saved resume.', '');
  const body = { saved: true, provider: state.provider };
  if (jobId) body.jobId = Number(jobId);
  const mine = token;
  try {
    const { text, issues, run } = await sendJson('POST', 'api/resume/review', body);
    if (replacing ? mine !== token : state.reviewed !== null || state.draft.trim()) return; // CG started something else meanwhile
    clearReview();
    page.setText(text);
    Object.assign(state, { jobId, reviewed: text, origin: SAVED_ORIGIN, issues, reviewRun: run, reviewProvider: state.provider });
    takeReview(run);
    page.hush();
    render();
    follow();
  } catch (err) {
    if (err.body?.needsResume) page.say(err.message, '');
    else page.say(err.status === 409 ? err.message : `Could not review the saved resume: ${err.message}`);
    if (isActive(state.reviewRun) || isActive(state.reviseRun)) follow(); // the review on screen goes on
  }
}

// ---- The page ----

function buildPage() {
  const text = el('textarea', { id: 'resume-text', className: 'resume-text', rows: 18, maxLength: MAX_CHARS, spellcheck: true, value: state.draft });
  const counter = el('p', { className: 'small muted' });
  const file = el('input', { type: 'file', accept: '.docx,.txt,.md,.markdown,text/plain,text/markdown', hidden: true });
  const message = el('p', { className: 'message', role: 'status', hidden: true });
  const say = (t, kind = 'error') => Object.assign(message, { textContent: t, className: `message ${kind}`, hidden: false });

  const checkButton = el('button', { type: 'button', textContent: 'Check resume' });
  const savedButton = el('button', { type: 'button', className: 'secondary', textContent: 'Use my saved resume' });
  const fileButton = el('button', { type: 'button', className: 'secondary', textContent: 'Open a .docx, .txt or .md file' });
  const editButton = el('button', { type: 'button', className: 'secondary', textContent: 'Edit or use another resume', hidden: true });
  fileButton.addEventListener('click', () => file.click());

  // Tailoring and the model choice. Claude is offered only when the server has its key.
  const jobPick = el('select', { id: 'resume-job' }, el('option', { value: '', textContent: 'No job: a general review' }));
  const modelPick = el(
    'select',
    { id: 'resume-model' },
    el('option', { value: 'auto', textContent: 'Best available: desktop PC, then Claude, then the server (name and contact details removed first)' }),
    el('option', { value: 'ollama', textContent: 'Local only: desktop PC, then the server (nothing leaves home)' }),
    el('option', { value: 'claude', textContent: 'Claude only (name and contact details removed first)' }),
  );
  const modelField = el('div', { hidden: true }, el('label', { htmlFor: modelPick.id, textContent: 'Model' }), modelPick);
  const jobHint = el('p', { className: 'hint' });
  jobPick.addEventListener('change', () => (state.jobId = jobPick.value));
  modelPick.addEventListener('change', () => (state.provider = modelPick.value));
  const pickers = el(
    'div',
    { className: 'pickers' },
    el('div', {}, el('label', { htmlFor: jobPick.id, textContent: 'Tailor to a job (optional)' }), jobPick, jobHint),
    modelField,
  );

  async function loadPickers() {
    try {
      const [{ jobs }, { claudeAvailable }] = await Promise.all([getJson('api/jobs'), getJson('api/resume/review')]);
      const analyzed = jobs.filter((j) => j.fitScore !== null && j.fitScore !== undefined);
      jobPick.replaceChildren(
        jobPick.options[0],
        ...analyzed.map((j) => el('option', { value: String(j.id), textContent: `${j.title || j.preview || `Job #${j.id}`}${j.company ? `, ${j.company}` : ''} (fit ${j.fitScore})` })),
      );
      if (!analyzed.some((j) => String(j.id) === state.jobId)) state.jobId = '';
      jobPick.value = state.jobId;
      jobHint.textContent = analyzed.length
        ? 'The review then also asks about the requirements that job lists and your resume does not show yet.'
        : 'Analyze a job first to tailor the resume to it.';
      // The list arrives after the page is drawn; a review in progress keeps both pickers locked.
      jobPick.disabled = !analyzed.length || state.reviewed !== null;
      modelField.hidden = !claudeAvailable;
      if (!claudeAvailable) state.provider = 'auto';
      modelPick.value = state.provider;
      modelPick.disabled = state.reviewed !== null;
    } catch {
      jobHint.textContent = 'Could not load the job list.';
    }
  }

  const renderCounter = () => {
    counter.textContent = `${text.value.length.toLocaleString()} of ${MAX_CHARS.toLocaleString()} characters`;
  };
  text.addEventListener('input', () => {
    state.draft = text.value;
    if (state.origin !== 'the text you pasted') state.origin = 'your edited text';
    renderCounter();
  });

  savedButton.addEventListener('click', async () => {
    try {
      const profile = await getJson('api/profile');
      setText(profile.resume);
      state.origin = profile.source === 'example' ? 'the fictional example resume' : SAVED_ORIGIN;
      say(profile.source === 'example' ? 'Loaded the fictional example resume, because data/resume.md does not exist yet.' : 'Loaded your saved resume.', 'ok');
    } catch (err) {
      say(`Could not load the saved resume: ${err.message}`);
    }
  });

  file.addEventListener('change', async () => {
    const chosen = file.files[0];
    file.value = '';
    if (!chosen) return;
    if (/\.(doc|pdf|rtf|odt|pages)$/i.test(chosen.name)) {
      say('Only .docx, .txt and .md files can be read here. Save the resume as .docx or .txt from Word, or copy the text and paste it.');
      return;
    }
    const isDocx = /\.docx$/i.test(chosen.name);
    // A .docx is a ZIP; docxText has its own limits on the file and the text inside it.
    if (!isDocx && chosen.size > MAX_CHARS * 4) {
      say(`${chosen.name} is too large for a resume. The limit is ${MAX_CHARS.toLocaleString()} characters.`);
      return;
    }
    let content;
    try {
      content = isDocx ? await docxText(await chosen.arrayBuffer()) : (await chosen.text()).replace(/^﻿/, '');
    } catch (err) {
      say(`Could not open ${chosen.name}. ${err.message}`);
      return;
    }
    if (!isDocx && /[\u0000-\u0008\u000e-\u001f]/.test(content)) {
      say(`${chosen.name} does not look like a text file. Save the resume as .txt, or paste the text.`);
      return;
    }
    if (!content.trim()) {
      say(`${chosen.name} has no text in it.`);
      return;
    }
    if (content.length > MAX_CHARS) {
      say(`${chosen.name} is too long for a resume: ${content.length.toLocaleString()} characters, and the limit is ${MAX_CHARS.toLocaleString()}.`);
      return;
    }
    setText(content);
    state.origin = `the file ${chosen.name}`;
    say(`Opened ${chosen.name}. Checking it now.`, 'ok');
    startReview(checkButton, say);
  });

  checkButton.addEventListener('click', () => startReview(checkButton, say));
  editButton.addEventListener('click', () => {
    if (state.items.some((i) => i.decision !== 'pending' || i.answer) && !state.saved && !confirm('Editing the text clears this review and your choices. Continue?')) return;
    clearReview();
    render();
    text.focus();
  });

  function setText(value) {
    text.value = value.slice(0, MAX_CHARS);
    state.draft = text.value;
    renderCounter();
  }

  renderCounter();
  const intro = el('p', {
    className: 'muted measure',
    textContent:
      'Paste your resume or open a .docx, .txt or .md file. Rule checks show at once; the local model then suggests better lines and asks you when a line needs a fact. Nothing is saved until you press Save.',
  });
  // While a review is shown, the box folds away to one line so the suggestions come first.
  const reviewedNote = el('p', { className: 'muted measure', hidden: true });
  const showButton = el('button', { type: 'button', className: 'secondary', hidden: true });
  const editor = el('div', {}, el('label', { htmlFor: text.id, textContent: 'Resume text' }), text, counter);
  let textShown = false;
  showButton.addEventListener('click', () => {
    textShown = !textShown;
    lock(true);
  });

  function lock(locked) {
    if (!locked) textShown = false;
    text.readOnly = locked;
    if (jobPick.value !== state.jobId) jobPick.value = state.jobId;
    jobPick.disabled = locked || jobPick.options.length < 2;
    modelPick.disabled = locked;
    intro.hidden = pickers.hidden = locked;
    editor.hidden = locked && !textShown;
    reviewedNote.hidden = showButton.hidden = !locked;
    reviewedNote.textContent = `Reviewing ${state.origin}.`;
    showButton.textContent = textShown ? 'Hide the text' : 'Show the text';
    checkButton.hidden = locked;
    savedButton.hidden = locked;
    fileButton.hidden = locked;
    editButton.hidden = !locked;
    if (text.value !== state.draft) setText(state.draft);
  }

  const results = el('div');
  const node = el(
    'div',
    {},
    el(
      'section',
      { className: 'card' },
      el('h2', { textContent: 'Resume editor' }),
      intro,
      reviewedNote,
      editor,
      pickers,
      el('div', { className: 'actions' }, checkButton, savedButton, fileButton, file, showButton, editButton),
      message,
    ),
    results,
  );

  return { node, results, loadPickers, lock, setText, say, hush: () => (message.hidden = true) };
}

function clearReview() {
  Object.assign(state, { reviewed: null, issues: [], reviewRun: null, reviseRun: null, summary: null, items: [], saved: null });
  page.listCard = null;
  page.results.replaceChildren();
}

async function startReview(button, say) {
  const text = state.draft;
  if (!text.trim()) {
    say('Paste your resume first, or open a file.');
    return;
  }
  button.disabled = true;
  const body = { text, provider: state.provider };
  if (state.jobId) body.jobId = Number(state.jobId);
  try {
    const { issues, run } = await sendJson('POST', 'api/resume/review', body);
    clearReview();
    Object.assign(state, { reviewed: text, issues, reviewRun: run, reviewProvider: state.provider });
    page.hush();
    render();
    follow();
  } catch (err) {
    say(err.message);
  } finally {
    button.disabled = false;
  }
}

// Follows the review and the rewrite with answers while either is queued or running. A loop from
// an earlier visit to the tab stops by itself, so a new visit always gets its own.
function follow() {
  if (following === token) return;
  const mine = (following = token);
  const tick = async () => {
    if (mine !== token) return;
    let data;
    try {
      data = await getJson('api/resume/review');
    } catch {
      setTimeout(tick, 5000);
      return;
    }
    if (mine !== token) return;
    // Only runs this page started count; an older run from before a reload is ignored.
    if (data.review && state.reviewRun && data.review.queuedAt === state.reviewRun.queuedAt) takeReview(data.review);
    if (data.revise && state.reviseRun && data.revise.queuedAt === state.reviseRun.queuedAt) takeRevise(data.revise);
    render();
    if (isActive(state.reviewRun) || isActive(state.reviseRun)) setTimeout(tick, POLL_MS);
    else following = 0;
  };
  setTimeout(tick, POLL_MS);
}

// The suggestions are taken once, when the run is first seen done (which is at once when the
// server answers a review it already had).
function takeReview(run) {
  const firstTime = run.state === 'done' && state.summary === null;
  state.reviewRun = run;
  if (firstTime) {
    state.summary = run.result.summary;
    state.items = run.result.suggestions.map(makeItem);
  }
}

function takeRevise(run) {
  const firstTime = state.reviseRun.state !== 'done' && run.state === 'done';
  state.reviseRun = run;
  if (!firstTime) return;
  for (const r of run.result.rewrites) {
    const item = state.items.find((i) => i.s.id === r.id);
    if (!item) continue;
    Object.assign(item, { modelText: r.rewrite, text: r.rewrite, flags: r.flags, confirmed: new Set(), revised: true });
    if (item.decision === 'accepted') item.decision = 'pending';
    item.view?.refresh(true);
  }
}

// s is a suggestion from the server. text is what would go in the resume; it starts as the model's
// rewrite and CG can edit it. A flag blocks Accept until it is confirmed or CG edits the line.
function makeItem(s) {
  return { s, modelText: s.rewrite, text: s.rewrite, flags: s.flags, confirmed: new Set(), answer: '', decision: 'pending', revised: false, view: null };
}

// ---- Rendering ----

function render() {
  page.lock(state.reviewed !== null);
  if (state.reviewed === null) return;
  if (!page.layout) {
    page.side = el('aside', { className: 'resume-side' });
    page.main = el('div', { className: 'resume-main' });
    page.layout = el('div', { className: 'resume-layout' }, page.main, page.side);
  }
  if (!page.results.contains(page.layout)) page.results.replaceChildren(page.layout);
  renderMain();
  renderSide();
}

function progressCard(run, title, what, usually) {
  // A run is queued for a moment before it starts; only a longer wait means another task is ahead.
  const waiting = run.state === 'queued' && seconds(run.queuedAt) > 2;
  const elapsed = seconds(waiting ? run.queuedAt : run.startedAt ?? run.queuedAt);
  return el(
    'section',
    { className: 'card progress-card', ariaBusy: 'true' },
    el('h2', { textContent: waiting ? 'Waiting for the model to finish another task' : title }),
    el('progress', { ariaLabel: what }),
    el('p', { role: 'status', textContent: `${waiting ? 'Queued' : 'Working'}. ${elapsed} seconds so far; it usually takes ${usually}.` }),
    elapsed > SLOW_SECONDS ? el('p', { className: 'muted', textContent: 'Still working. If a model does not answer within 5 minutes, the next one is tried, and if none can, this stops and says so.' }) : null,
  );
}

function failedCard(run, title, retry) {
  const e = run.error ?? {};
  const button = el('button', { type: 'button', textContent: 'Try again' });
  button.addEventListener('click', () => retry(button));
  return el(
    'section',
    { className: 'card banner error', role: 'alert' },
    el('h2', { textContent: title }),
    el('p', { textContent: e.message ?? 'Unknown error.' }),
    e.details?.length ? el('ul', {}, ...e.details.slice(0, 8).map((d) => el('li', { textContent: d }))) : null,
    e.raw ? el('details', {}, el('summary', { textContent: 'Raw model reply' }), el('pre', { className: 'raw', textContent: e.raw })) : null,
    el('div', { className: 'actions' }, button),
  );
}

function renderMain() {
  const run = state.reviewRun;
  if (isActive(run)) {
    page.main.replaceChildren(progressCard(run, 'Reviewing your resume with the local model', 'Resume review in progress', '1 to 3 minutes'));
    page.listCard = null;
    return;
  }
  if (run?.state === 'failed') {
    page.main.replaceChildren(failedCard(run, 'The review did not finish', (button) => startReview(button, page.say)));
    page.listCard = null;
    return;
  }
  if (!page.listCard) page.listCard = suggestionsCard();
  page.main.replaceChildren(page.listCard.node);
  page.listCard.update();
}

function suggestionsCard() {
  const r = state.reviewRun.result;
  const status = el('div');
  const answersButton = el('button', { type: 'button', textContent: 'Rewrite with my answers' });
  const answersMessage = el('p', { className: 'message', role: 'status', hidden: true });
  answersButton.addEventListener('click', () => sendAnswers(answersButton, answersMessage));
  const acceptAllButton = el('button', { type: 'button', className: 'secondary' });
  acceptAllButton.addEventListener('click', acceptSafeOnes);
  const answersBar = el('div', { className: 'answers-bar' }, el('p', { className: 'small muted' }), el('div', { className: 'actions' }, answersButton), answersMessage);

  const list = el('ol', { className: 'suggestions' }, ...state.items.map((item) => (item.view ??= suggestionView(item)).node));
  const notes = [
    r.job ? `Tailored to ${r.job.title}${r.job.company ? ` at ${r.job.company}` : ''}: suggestions marked "For this job" ask about requirements your resume does not show yet.` : null,
    r.dropped ?`${r.dropped} suggestion${r.dropped > 1 ? 's were' : ' was'} left out because the quoted line is not in your resume.` : null,
    ...r.notes,
    `Reviewed by ${r.model}${r.redacted ? '; your name and contact details were removed before sending' : ''}.`,
  ].filter(Boolean);

  const node = el(
    'section',
    { className: 'card' },
    el('div', { className: 'card-head' }, el('h2', {}, 'Suggestions ', el('span', { className: 'count', textContent: String(state.items.length) }))),
    el('p', { className: 'measure', textContent: state.summary }),
    el('div', { className: 'actions' }, acceptAllButton),
    answersBar,
    status,
    state.items.length ? list : el('p', { className: 'muted', textContent: 'The model found no lines worth changing. Check the rule checks for anything left.' }),
    el('ul', { className: 'small muted notes' }, ...notes.map((n) => el('li', { textContent: n }))),
  );

  return {
    node,
    update() {
      const run = state.reviseRun;
      const asked = state.items.filter((i) => i.s.question && placeholdersIn(i.text).length);
      const answered = asked.filter((i) => i.answer.trim());
      answersBar.hidden = !asked.length && !isActive(run);
      answersBar.querySelector('p').textContent = asked.length
        ? `${answered.length} of ${asked.length} questions answered. The model rewrites those lines using only your answers; skip any you cannot answer.`
        : 'All questions are answered.';
      answersButton.disabled = !answered.length || isActive(run);
      const safe = safeOnes().length;
      acceptAllButton.textContent = `Accept all safe ones (${safe})`;
      acceptAllButton.parentNode.hidden = !safe;
      if (isActive(run)) status.replaceChildren(progressCard(run, 'Rewriting with your answers', 'Rewrite in progress', 'under a minute'));
      else if (run?.state === 'failed') status.replaceChildren(failedCard(run, 'The rewrite did not finish', (button) => sendAnswers(button, answersMessage)));
      else status.replaceChildren();
      for (const item of state.items) item.view.refresh(false);
    },
  };
}

async function sendAnswers(button, message) {
  const items = state.items
    .filter((i) => i.s.question && i.answer.trim() && placeholdersIn(i.text).length && i.decision !== 'skipped')
    .map((i) => ({ id: i.s.id, original: i.s.original, rewrite: i.text, question: i.s.question, answer: i.answer.trim() }));
  if (!items.length) return;
  button.disabled = true;
  try {
    ({ run: state.reviseRun } = await sendJson('POST', 'api/resume/revise', { text: state.reviewed, items, provider: state.reviewProvider }));
    message.hidden = true;
    render();
    follow();
  } catch (err) {
    Object.assign(message, { textContent: err.message, className: 'message error', hidden: false });
    button.disabled = false;
  }
}

// The suggestions "Accept all safe ones" would take, in list order: rewrites (never removals) with
// no flags and no placeholders that Accept would take now. Of two on one line, only the first.
function safeOnes() {
  const lines = new Set();
  return state.items.filter((i) => {
    const safe = i.decision === 'pending' && i.s.action === 'rewrite' && !i.flags.length && !placeholdersIn(i.text).length && blocker(i) === null && !lines.has(i.s.line);
    if (safe) lines.add(i.s.line);
    return safe;
  });
}

// Accepts them one at a time, asking blocker() again for each so the one-change-per-line rule
// still holds, then draws the list and the preview once. Each keeps its own Undo.
function acceptSafeOnes() {
  for (const item of safeOnes()) if (blocker(item) === null) item.decision = 'accepted';
  state.saved = null;
  page.listCard?.update();
  renderSide();
}

// Why Accept is not available yet, or null when it is.
function blocker(item) {
  if (item.s.action === 'remove') return null;
  if (!item.text.trim()) return 'The line is empty. Write it, or skip this suggestion.';
  const holes = placeholdersIn(item.text);
  if (holes.length) return `Still has ${holes.join(', ')}. Answer the question, or edit the line yourself.`;
  const edited = item.text.trim() !== item.modelText.trim();
  const open = item.flags.filter((f, n) => !item.confirmed.has(n));
  if (open.length && !edited) return 'Confirm each item to check, or edit the line.';
  const other = state.items.find((i) => i !== item && i.decision === 'accepted' && i.s.line === item.s.line);
  if (other) return `Line ${item.s.line} already has an accepted change.`;
  return null;
}

function suggestionView(item) {
  const { s } = item;
  const remove = s.action === 'remove';
  const statusPill = el('span', { className: 'pill' });
  // One resume line, but two rows tall so a long rewrite can be read whole. Line breaks become spaces.
  const line = el('textarea', { id: `edit-${s.id}`, className: 'line-edit', rows: 2, maxLength: 600, value: item.text, spellcheck: true });
  const answer = el('input', { type: 'text', id: `answer-${s.id}`, maxLength: MAX_ANSWER_CHARS, value: item.answer, autocomplete: 'off' });
  const questionBox = el('div', { className: 'question' });
  const flagsBox = el('ul', { className: 'flags' });
  const why = el('p', { className: 'small warn-text', role: 'status' });
  const accept = el('button', { type: 'button', textContent: remove ? 'Remove the line' : 'Accept' });
  const skip = el('button', { type: 'button', className: 'ghost', textContent: 'Skip' });
  const undo = el('button', { type: 'button', className: 'link', textContent: 'Undo' });

  line.addEventListener('input', () => {
    if (/[\r\n]/.test(line.value)) line.value = line.value.replace(/\s*[\r\n]+\s*/g, ' ');
    item.text = line.value;
    if (item.decision === 'accepted') item.decision = 'pending';
    state.saved = null;
    page.listCard?.update(); // the line may have become safe, or stopped being safe
    renderSide();
  });
  answer.addEventListener('input', () => {
    item.answer = answer.value;
    page.listCard?.update();
  });
  accept.addEventListener('click', () => decide('accepted'));
  skip.addEventListener('click', () => decide('skipped'));
  undo.addEventListener('click', () => decide('pending'));

  function decide(decision) {
    item.decision = decision;
    state.saved = null;
    page.listCard?.update();
    renderSide();
  }

  function renderFlags() {
    flagsBox.replaceChildren(
      ...item.flags.map((f, n) => {
        const box = el('input', { type: 'checkbox', id: `flag-${s.id}-${n}`, checked: item.confirmed.has(n) });
        box.addEventListener('change', () => {
          if (box.checked) item.confirmed.add(n);
          else item.confirmed.delete(n);
          refresh(false);
        });
        return el(
          'li',
          { className: 'flag' },
          el('span', { className: 'pill partly', textContent: f.kind === 'missing' ? 'Not rewritten' : 'Check' }),
          ' ',
          el('span', { textContent: f.message }),
          f.kind === 'missing' ? null : el('label', { className: 'confirm', htmlFor: box.id }, box, ' This is true'),
        );
      }),
    );
    flagsBox.hidden = !item.flags.length;
  }

  // fromModel: the text and flags came back from the rewrite with answers.
  function refresh(fromModel) {
    if (fromModel) {
      line.value = item.text;
      renderFlags();
    }
    const holes = placeholdersIn(item.text);
    questionBox.hidden = !(s.question && holes.length) || item.decision !== 'pending';
    const reason = item.decision === 'pending' ? blocker(item) : null;
    why.textContent = reason ?? '';
    why.hidden = !reason;
    accept.disabled = Boolean(reason);
    const names = { pending: ['To decide', ''], accepted: [remove ? 'Will be removed' : 'Accepted', 'met'], skipped: ['Skipped', 'muted-pill'] };
    const [label, kind] = names[item.decision];
    statusPill.textContent = label;
    statusPill.className = `pill ${kind}`;
    node.classList.toggle('is-done', item.decision !== 'pending');
    line.readOnly = item.decision !== 'pending';
    accept.hidden = skip.hidden = item.decision !== 'pending';
    undo.hidden = item.decision === 'pending';
  }

  questionBox.append(
    el('label', { htmlFor: answer.id, textContent: s.question ?? '' }),
    answer,
    el('p', { className: 'hint', textContent: 'Answer in your own words; numbers are copied exactly. Then press "Rewrite with my answers" above.' }),
  );

  const node = el(
    'li',
    { className: 'suggestion' },
    el(
      'div',
      { className: 'suggestion-head' },
      el('span', { className: `pill ${s.rule === 'job_keyword' ? 'for-job' : ''}`, textContent: RULE_NAMES[s.rule] ?? s.rule }),
      el('span', { className: 'small muted', textContent: `Line ${s.line}${s.section ? ` · ${s.section}` : ''}` }),
      statusPill,
    ),
    el('p', { textContent: s.problem }),
    el('p', { className: 'small muted was-label', textContent: 'Now in your resume' }),
    el('blockquote', { className: 'quote was' }, s.original),
    remove
      ? el('p', { className: 'small', textContent: 'Suggested: remove this line.' })
      : el('div', {}, el('label', { htmlFor: line.id, textContent: 'Suggested line (you can edit it)' }), line),
    questionBox,
    flagsBox,
    why,
    el('div', { className: 'actions' }, accept, skip, undo),
  );
  renderFlags();
  refresh(false);
  return { node, refresh };
}

// ---- Rule checks, preview and save ----

function renderSide() {
  if (!page.side) return;
  page.side.replaceChildren(saveCard(), checksCard());
}

function checksCard() {
  const fixes = state.issues.filter((i) => i.severity === 'fix');
  const tips = state.issues.filter((i) => i.severity === 'tip');
  const item = (i) =>
    el(
      'li',
      { className: 'check' },
      el('span', { className: `pill ${i.severity === 'fix' ? 'partly' : ''}`, textContent: i.line ? `Line ${i.line}` : 'Resume' }),
      el('div', {}, el('p', { textContent: i.message }), i.text ? el('p', { className: 'small muted clip', textContent: i.text }) : null),
    );
  return el(
    'section',
    { className: 'card checks' },
    el('h2', {}, 'Rule checks ', el('span', { className: 'count', textContent: String(state.issues.length) })),
    el('p', { className: 'small muted', textContent: 'From the Harvard and Indeed resume guides. Found without the model, on the text as it was checked.' }),
    state.issues.length ? null : el('p', { textContent: 'No rule problems found.' }),
    fixes.length ? el('h3', { textContent: `To fix (${fixes.length})` }) : null,
    fixes.length ? el('ul', { className: 'checks-list' }, ...fixes.map(item)) : null,
    tips.length ? el('details', {}, el('summary', { textContent: `Tips (${tips.length})` }), el('ul', { className: 'checks-list' }, ...tips.map(item))) : null,
  );
}

// The model reads lines without Markdown, so "**Front end:** HTML" comes back as "Front end: HTML".
// When the new line starts with the old line's bold label, the label keeps its bold.
function keepLabel(oldContent, text) {
  const bold = /^\*\*([^*]+?)\*\*\s*/.exec(oldContent);
  if (!bold) return text;
  const label = bold[1].replace(/:$/, '');
  const plainLabel = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*`, 'i');
  return plainLabel.test(text) ? bold[0] + text.replace(plainLabel, bold[1].endsWith(':') ? '' : ': ') : text;
}

// The reviewed text with the accepted lines changed or removed. Line numbers come from that same
// text, so each change lands where the review found it. Bullet markers and indents are kept. A
// section heading left with nothing under it (the References line removed, say) goes too.
// Returns { text, accepted, emptied: [heading text] }.
function applyAccepted() {
  const rows = state.reviewed.replace(/\r\n?/g, '\n').split('\n');
  const accepted = state.items.filter((i) => i.decision === 'accepted');
  for (const item of accepted) {
    const raw = rows[item.s.line - 1];
    if (raw === undefined || raw === null) continue;
    const prefix = (BULLET.exec(raw) ?? /^\s*#{1,6}\s+/.exec(raw) ?? /^\s*/.exec(raw))[0];
    rows[item.s.line - 1] = item.s.action === 'remove' ? null : prefix + keepLabel(raw.slice(prefix.length), item.text.trim());
  }

  const emptied = [];
  if (accepted.some((i) => i.s.action === 'remove')) {
    const kept = rows.filter((r) => r !== null);
    const heading = (r) => /^\s*#{1,2}\s+\S/.test(r);
    for (let i = 0; i < kept.length; i++) {
      if (!/^\s*##\s+\S/.test(kept[i])) continue;
      let next = i + 1;
      while (next < kept.length && !kept[next].trim()) next++;
      if (next === kept.length || heading(kept[next])) {
        emptied.push(kept[i].replace(/^\s*##\s+/, '').trim());
        kept.splice(i, next - i);
        i--;
      }
    }
    return { text: kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '\n'), accepted, emptied };
  }
  return { text: rows.join('\n'), accepted, emptied };
}

// The previewed resume as plain text for "Download .txt": heading hashes and ** and * emphasis go,
// a link becomes "text (url)" and every bullet becomes "- ". Numbered lines keep their numbers.
function plainText(md) {
  return md
    .split('\n')
    .map((line) => {
      if (/^\s*(\*{3,}|_{3,}|-{3,})\s*$/.test(line)) return '---';
      return line
        .replace(/^(\s*)#{1,6}\s+/, '$1')
        .replace(/^(\s*)[-*+•▪◦●]\s+/, '$1- ')
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1 ($2)')
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/\*(.+?)\*/g, '$1');
    })
    .join('\n');
}

// Saves text as a file on this PC with the browser's own download; nothing is sent anywhere.
function download(text, extension, say) {
  const pad = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const name = `resume-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.${extension}`;
  const type = extension === 'md' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8';
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = el('a', { href: url, download: name, hidden: true });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  say(state.saved ? `Downloaded ${name}.` : `Downloaded ${name}. It is not saved as your resume yet.`, 'ok');
}

function saveCard() {
  const { text, accepted, emptied } = applyAccepted();
  const pending = state.items.filter((i) => i.decision === 'pending').length;
  const message = el('p', { className: 'message', role: 'status', hidden: true });
  const say = (t, kind) => Object.assign(message, { textContent: t, className: `message ${kind}`, hidden: false });
  const save = el('button', { type: 'button', textContent: 'Save as my resume', disabled: !accepted.length });
  save.addEventListener('click', () => saveResume(text, save, say));
  const md = el('button', { type: 'button', className: 'secondary', textContent: 'Download .md' });
  const txt = el('button', { type: 'button', className: 'secondary', textContent: 'Download .txt' });
  md.addEventListener('click', () => download(text, 'md', say));
  txt.addEventListener('click', () => download(plainText(text), 'txt', say));

  const changes = accepted
    .sort((a, b) => a.s.line - b.s.line)
    .map((i) =>
      el(
        'li',
        {},
        el('p', { className: 'small muted', textContent: `Line ${i.s.line}` }),
        el('del', { textContent: i.s.original }),
        i.s.action === 'remove' ? el('p', { className: 'small muted', textContent: 'Removed.' }) : el('ins', { textContent: i.text.trim() }),
      ),
    );

  const node = el(
    'section',
    { className: 'card save' },
    el('h2', { textContent: 'Preview and save' }),
    el('p', {
      className: 'small muted',
      textContent: `${accepted.length} accepted, ${pending} still to decide. Only accepted lines change; everything else stays as it is.`,
    }),
    changes.length ? el('details', { open: changes.length <= 6 }, el('summary', { textContent: `Changes (${changes.length})` }), el('ol', { className: 'changes' }, ...changes)) : null,
    emptied.length ? el('p', { className: 'small muted', textContent: `The ${emptied.join(', ')} heading${emptied.length > 1 ? 's are' : ' is'} removed too, because nothing is left under ${emptied.length > 1 ? 'them' : 'it'}.` }) : null,
    el('div', { className: 'actions' }, save, md, txt),
    message,
    el('p', { className: 'small muted', textContent: 'Saving keeps a copy of the old resume in data/resume-history/. Downloads hold the preview as it is now, saved or not. Nothing is sent anywhere.' }),
  );
  if (state.saved) say(state.saved, 'ok');
  return node;
}

async function saveResume(text, button, say) {
  button.disabled = true;
  try {
    let saved;
    try {
      saved = await sendJson('PUT', 'api/resume', { text });
    } catch (err) {
      if (!err.body?.needsConfirm) throw err;
      if (!confirm(`${err.message}\n\nSave anyway?`)) {
        button.disabled = false;
        return;
      }
      saved = await sendJson('PUT', 'api/resume', { text, createProfile: true });
    }
    const where = saved.backup ? ` The old version is in data/${saved.backup}.` : '';
    state.saved = `Saved to data/resume.md.${where} ${saved.note}`;
    say(state.saved, 'ok');
  } catch (err) {
    say(err.message, 'error');
    button.disabled = false;
  }
}
