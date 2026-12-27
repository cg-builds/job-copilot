// Page entry: the router for the views, plus the profile view (the resume and preferences the
// app scores jobs against). Text is always added with textContent, never parsed as HTML.
import { showInbox } from './inbox.js';
import { showAdd, showJob, showJobs, checkModel } from './jobs.js';
import { showResume } from './resume.js';
import { $, TRACK_NAMES, el, getJson, sendJson } from './ui.js';

// Inline Markdown: **bold**, *italic*, `code` and [text](url) shown as "text (url)".
function inline(text) {
  const source = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1 ($2)');
  const re = /\*\*(.+?)\*\*|\*(.+?)\*|`([^`]+)`/g;
  const parts = [];
  let last = 0;
  let m;
  while ((m = re.exec(source))) {
    if (m.index > last) parts.push(source.slice(last, m.index));
    if (m[1] !== undefined) parts.push(el('strong', { textContent: m[1] }));
    else if (m[2] !== undefined) parts.push(el('em', { textContent: m[2] }));
    else parts.push(el('code', { textContent: m[3] }));
    last = re.lastIndex;
  }
  if (last < source.length) parts.push(source.slice(last));
  return parts;
}

// Block Markdown: headings, bullet lists, rules and paragraphs. Enough for a resume.
function renderMarkdown(md) {
  const frag = document.createDocumentFragment();
  let para = [];
  let list = null;
  const endPara = () => {
    if (para.length) frag.append(el('p', {}, ...inline(para.join(' '))));
    para = [];
  };

  for (const raw of md.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    let m;
    if (!line) {
      endPara();
      list = null;
    } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      endPara();
      list = null;
      frag.append(el('hr'));
    } else if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) {
      endPara();
      list = null;
      // The page already uses h1 and h2, so resume headings start at h3.
      frag.append(el(`h${Math.min(6, m[1].length + 2)}`, {}, ...inline(m[2])));
    } else if ((m = /^[-*+]\s+(.*)$/.exec(line))) {
      endPara();
      if (!list) frag.append((list = el('ul')));
      list.append(el('li', {}, ...inline(m[1])));
    } else {
      list = null;
      para.push(line);
    }
  }
  endPara();
  return frag;
}

// Long lists are cut short here; Edit preferences shows every item.
const LIST_PREVIEW = 12;
function listOrNone(items, joiner = ', ') {
  if (!items.length) return 'None';
  const more = items.length - LIST_PREVIEW;
  return more > 0 ? `${items.slice(0, LIST_PREVIEW).join(joiner)}${joiner}and ${more} more` : items.join(joiner);
}

function renderPreferences(prefs) {
  const { location } = prefs;
  let where = location.remote ? (location.remoteOnly ? 'Remote only' : 'Remote') : 'Not remote';
  if (location.usOnly) where += ', US only';
  if (location.hybridNear) {
    where += `; hybrid near ${location.hybridNear}`;
    if (location.maxCommuteMiles) where += ` (within ${location.maxCommuteMiles} miles)`;
  }
  const rows = [
    ['Tracks', prefs.tracks.map((t) => TRACK_NAMES[t] ?? t).join(', ')],
    ['Location', where],
    ['Salary floor', prefs.salaryFloor ? `$${prefs.salaryFloor.toLocaleString('en-US')} a year` : 'Not set'],
    ['Target job titles', listOrNone(prefs.targetTitles ?? [])],
    ['Title families', listOrNone(prefs.titleFamilies ?? [])],
    ['Skipped job titles', listOrNone(prefs.excludeTitles)],
    ['Dealbreakers', listOrNone(prefs.dealbreakers)],
    ['Priorities', prefs.priorities.length ? `${prefs.priorities.length} set; Edit preferences shows them` : 'None'],
  ];
  $('preferences').replaceChildren(
    ...rows.flatMap(([term, value]) => [el('dt', { textContent: term }), el('dd', { textContent: value })]),
  );
}

// ---- Editing the profile. Each card swaps its read view for a form and back. ----

let profile = null; // the last profile from the server

function setStatus(id, text, kind = 'info') {
  const box = $(id);
  box.textContent = text;
  box.className = kind === 'error' ? 'hint error-text' : 'hint';
  box.hidden = !text;
}

// Back to the read view, with the card in sight again (a long form leaves the page scrolled down).
function closeForm(next, form) {
  showProfile(next);
  form.closest('.card').scrollIntoView({ block: 'start' });
}

// One item per line; blank lines are dropped.
const linesOf = (text) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

// '' means not set. "100K", "$100,000" and "100000" all mean 100000. Text that is not a number is
// sent as it is, so the server refuses it with a clear message instead of JSON turning NaN into null
// (which would clear the setting).
function numberOrNull(input) {
  const text = input.value.trim().replace(/[$,\s]/g, '');
  if (!text) return null;
  const thousands = /^\d+(\.\d+)?k$/i.test(text);
  const value = thousands ? Math.round(Number(text.slice(0, -1)) * 1000) : Number(text);
  return Number.isNaN(value) ? input.value.trim() : value;
}

function field(labelText, control, hint) {
  return el(
    'div',
    {},
    el('label', { htmlFor: control.id, textContent: labelText }),
    control,
    hint ? el('p', { className: 'hint', textContent: hint }) : null,
  );
}

function checkbox(id, labelText, checked) {
  const box = el('input', { type: 'checkbox', id, checked });
  return { box, row: el('label', { className: 'check-row', htmlFor: id }, box, labelText) };
}

function listBox(id, items, rows = 6) {
  return el('textarea', { id, rows, value: items.join('\n'), spellcheck: false });
}

function editPreferences() {
  const prefs = profile.preferences;
  const form = $('preferences-form');
  const tracks = Object.keys(TRACK_NAMES).map((t) => ({ track: t, ...checkbox(`pref-track-${t}`, TRACK_NAMES[t], prefs.tracks.includes(t)) }));
  const remote = checkbox('pref-remote', 'Remote jobs are fine', prefs.location.remote);
  const remoteOnly = checkbox('pref-remote-only', 'Remote only (skip hybrid and on-site jobs)', prefs.location.remoteOnly);
  const usOnly = checkbox('pref-us-only', 'US only (skip jobs located only in other countries)', prefs.location.usOnly ?? false);
  const hybridNear = el('input', { id: 'pref-hybrid', value: prefs.location.hybridNear ?? '', placeholder: 'Maplewick, NY' });
  const commute = el('input', { id: 'pref-commute', inputMode: 'numeric', value: prefs.location.maxCommuteMiles ?? '' });
  const salary = el('input', { id: 'pref-salary', inputMode: 'numeric', value: prefs.salaryFloor ?? '', placeholder: '100K' });
  const dealbreakers = listBox('pref-dealbreakers', prefs.dealbreakers);
  const targetTitles = listBox('pref-targets', prefs.targetTitles ?? [], 8);
  const titleFamilies = listBox('pref-families', prefs.titleFamilies ?? [], 8);
  const excludeTitles = listBox('pref-exclude', prefs.excludeTitles);
  const priorities = listBox('pref-priorities', prefs.priorities, 8);
  const save = el('button', { type: 'submit', textContent: 'Save preferences' });
  const cancel = el('button', { type: 'button', className: 'ghost', textContent: 'Cancel' });

  form.replaceChildren(
    el('p', { className: 'form-label', textContent: 'Tracks' }),
    ...tracks.map((t) => t.row),
    el('p', { className: 'form-label', textContent: 'Location' }),
    remote.row,
    remoteOnly.row,
    usOnly.row,
    el(
      'div',
      { className: 'form-pair' },
      field('Hybrid near', hybridNear, 'Town and state. Hybrid and on-site jobs elsewhere score lower.'),
      field('Longest commute in miles', commute, 'Leave empty for no limit.'),
    ),
    field('Salary floor (yearly)', salary, 'Type 100K or 100000. A job whose stated top pay is under it scores low; a range that reaches it is fine. Leave empty for no floor.'),
    field('Target job titles', targetTitles, 'One title per line. A found job whose title contains one, word for word (AI may be anywhere in the title), passes the search and the score leans on it.'),
    field('Title families', titleFamilies, 'One role family per line, such as Implementation or Customer Success. A found job whose title contains one also passes the search, and the reading screen then judges the work. Leave both lists empty to let every title through.'),
    field('Skipped job titles', excludeTitles, 'One phrase per line, checked against the job title only, such as Senior or Staff.'),
    field('Dealbreakers', dealbreakers, 'One phrase per line, checked against the whole posting. A posting that contains one is skipped.'),
    field('Priorities', priorities, 'One sentence per line, most important first. The scorer reads these.'),
    el('div', { className: 'actions' }, save, cancel),
  );

  form.onsubmit = async (event) => {
    event.preventDefault();
    const value = {
      tracks: tracks.filter((t) => t.box.checked).map((t) => t.track),
      location: {
        remote: remote.box.checked,
        remoteOnly: remoteOnly.box.checked,
        usOnly: usOnly.box.checked,
        hybridNear: hybridNear.value.trim() || null,
        maxCommuteMiles: numberOrNull(commute),
      },
      salaryFloor: numberOrNull(salary),
      dealbreakers: linesOf(dealbreakers.value),
      targetTitles: linesOf(targetTitles.value),
      titleFamilies: linesOf(titleFamilies.value),
      excludeTitles: linesOf(excludeTitles.value),
      // Keywords no longer filter the search; they are kept as they are.
      keywords: prefs.keywords,
      priorities: linesOf(priorities.value),
    };
    if (!value.tracks.length) return setStatus('preferences-status', 'Pick at least one track.', 'error');
    save.disabled = true;
    try {
      const saved = await sendJson('PUT', 'api/preferences', { preferences: value });
      closeForm(saved.profile, form);
      setStatus('preferences-status', `Saved.${saved.backup ? ` The old file is in data/${saved.backup}.` : ''} ${saved.note}`);
    } catch (err) {
      setStatus('preferences-status', err.message, 'error');
      save.disabled = false;
    }
  };
  cancel.onclick = () => closeForm(profile, form);

  setStatus('preferences-status', '');
  $('preferences').hidden = true;
  $('edit-preferences').hidden = true;
  form.hidden = false;
}

function editResume() {
  const form = $('resume-form');
  const text = el('textarea', { id: 'resume-text', rows: 30, value: profile.resume, className: 'resume-editor' });
  const save = el('button', { type: 'submit', textContent: 'Save resume' });
  const cancel = el('button', { type: 'button', className: 'ghost', textContent: 'Cancel' });
  form.replaceChildren(
    field('Resume (Markdown)', text, 'Use # for headings and - for bullets. The old version is kept in data/resume-history/.'),
    el('div', { className: 'actions' }, save, cancel),
  );

  const send = (createProfile) => sendJson('PUT', 'api/resume', createProfile ? { text: text.value, createProfile } : { text: text.value });
  form.onsubmit = async (event) => {
    event.preventDefault();
    save.disabled = true;
    try {
      let saved;
      try {
        saved = await send(false);
      } catch (err) {
        if (!err.body?.needsConfirm || !window.confirm(`${err.message}\n\nSave it as your own resume?`)) throw err;
        saved = await send(true);
      }
      closeForm(saved.profile, form);
      setStatus('resume-status', `Saved.${saved.backup ? ` The old version is in data/${saved.backup}.` : ''} ${saved.note}`);
    } catch (err) {
      setStatus('resume-status', err.message, 'error');
      save.disabled = false;
    }
  };
  cancel.onclick = () => closeForm(profile, form);

  setStatus('resume-status', '');
  $('resume').hidden = true;
  $('edit-resume').hidden = true;
  form.hidden = false;
  text.focus();
}

function showBanner(text, kind = 'info') {
  const banner = $('banner');
  banner.textContent = text;
  banner.className = `banner ${kind}`;
  banner.hidden = false;
}

const VIEWS = ['jobs', 'inbox', 'add', 'job', 'resume', 'profile'];

// #/jobs (default), #/inbox, #/add, #/job/12, #/resume, #/resume/12 (tailored to job 12), #/profile
function route() {
  const [, name = 'jobs', id] = /^#\/(\w+)(?:\/(\d+))?/.exec(location.hash) ?? [];
  const view = VIEWS.includes(name) && (name !== 'job' || id) ? name : 'jobs';
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== view;
  for (const link of document.querySelectorAll('.nav a')) {
    link.classList.toggle('current', link.getAttribute('href') === `#/${view}`);
  }
  if (view === 'jobs') showJobs();
  else if (view === 'inbox') showInbox();
  else if (view === 'add') showAdd();
  else if (view === 'job') showJob(Number(id));
  else if (view === 'resume') showResume({ jobId: id });
  // The resume can be saved from the Resume tab, so the profile is read again each time it is shown.
  else if (view === 'profile') loadProfile();
  if (view !== 'profile') checkModel();
}

async function main() {
  window.addEventListener('hashchange', route);
  route();

  // The header says nothing while the database is fine, and names the problem when it is not.
  try {
    await getJson('api/health');
  } catch (err) {
    $('status').textContent = `Database problem: ${err.message}`;
    $('status').hidden = false;
  }
  if (!location.hash.startsWith('#/profile')) await loadProfile();
}

async function loadProfile() {
  try {
    showProfile(await getJson('api/profile'));
    setStatus('preferences-status', '');
    setStatus('resume-status', '');
  } catch (err) {
    showBanner(`Could not load the profile: ${err.message}`, 'error');
  }
}

// Draws the read view of both cards and closes any open form.
function showProfile(next) {
  profile = next;
  $('banner').hidden = true;
  $('problems').hidden = true;
  if (profile.source === 'example') {
    showBanner('Showing the fictional example profile. Use Edit resume on the Profile page to save your own, then edit your preferences.');
  } else if (!profile.preferencesFound) {
    showBanner('No preferences saved yet, so they are empty. Use Edit preferences on the Profile page to set them.');
  }
  if (profile.problems.length) {
    $('problems').replaceChildren(...profile.problems.map((p) => el('li', { textContent: p })));
    $('problems').hidden = false;
  }
  renderPreferences(profile.preferences);
  $('resume').replaceChildren(renderMarkdown(profile.resume));
  for (const id of ['preferences', 'resume', 'edit-preferences', 'edit-resume']) $(id).hidden = false;
  $('edit-preferences').disabled = profile.source === 'example';
  $('edit-preferences').title = profile.source === 'example' ? 'Save your own resume first.' : '';
  for (const id of ['preferences-form', 'resume-form']) $(id).hidden = true;
}

$('edit-preferences').addEventListener('click', editPreferences);
$('edit-resume').addEventListener('click', editResume);

main();
