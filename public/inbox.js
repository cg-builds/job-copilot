// "New matches": jobs found by auto-search, best fit first. CG keeps a match (it joins the job list)
// or dismisses it. Searches run in the background on the server; this view polls for progress.
// Text is always added with textContent, never parsed as HTML.
import { scoreBadge } from './jobs.js';
import { $, TRACK_NAMES, el, getJson, safeLink, sendJson } from './ui.js';

const POLL_MS = 1000;
const PAGE_SIZE = 25;
const REMOTE_NAMES = { remote: 'Remote', hybrid: 'Hybrid', onsite: 'On site' };
const WIDE = '(min-width: 961px)';

// The list's sort, filters and length. Kept across reloads (after Keep, Dismiss or a search), so
// the list does not jump back to the top 25.
const view = { sort: 'score', track: '', remote: '', company: '', shown: PAGE_SIZE };
const SOURCE_NAMES = { greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby', ycombinator: 'Y Combinator', remotive: 'Remotive', himalayas: 'Himalayas', jobicy: 'Jobicy', remoteok: 'Remote OK', adzuna: 'Adzuna', linkedin: 'a LinkedIn alert', indeed: 'an Indeed alert', paste: 'pasted text', link: 'a link' };
const isActive = (run) => run?.state === 'queued' || run?.state === 'running';

let token = 0;

function when(iso) {
  if (!iso) return 'never';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// Each source's required credit, linked to the posting: "via Remotive", "Jobs by Adzuna".
function credit(s) {
  const link = (text) => (s.url ? safeLink(s.url, text) : text);
  if (s.source === 'remotive') return el('span', {}, 'via ', link('Remotive'));
  if (s.source === 'adzuna') return el('span', {}, 'on Adzuna (', link('Jobs by Adzuna'), ')');
  // Himalayas, Jobicy and Remote OK each ask to be named as the source with a link back.
  if (s.source === 'himalayas') return el('span', {}, 'via ', link('Himalayas'));
  if (s.source === 'jobicy') return el('span', {}, 'via ', link('Jobicy'));
  if (s.source === 'remoteok') return el('span', {}, 'via ', link('Remote OK'));
  return el('span', {}, 'on ', link(SOURCE_NAMES[s.source] ?? s.source));
}

function joinNodes(nodes, sep) {
  return nodes.flatMap((n, i) => (i ? [sep, n] : [n]));
}

export async function showInbox() {
  const mine = ++token;
  const box = $('inbox-content');
  if (!box.childElementCount) box.replaceChildren(el('p', { className: 'muted', textContent: 'Loading...' }));
  let data;
  try {
    data = await getJson('api/inbox');
  } catch (err) {
    if (mine === token) box.replaceChildren(el('p', { className: 'banner error', textContent: `Could not load the inbox: ${err.message}` }));
    return;
  }
  if (mine !== token || !location.hash.startsWith('#/inbox')) return;
  // The page head holds the title, the status line and "Search now". The search card comes first in
  // the page (on a phone it sits below the list); on a wide screen it is the right column.
  const { button, message } = searchControls(data);
  box.replaceChildren(
    el('div', { className: 'page-head' }, el('div', {}, el('h2', { className: 'page-title', textContent: 'New matches' }), el('p', { className: 'page-status', textContent: inboxStatus(data) })), button, message),
    el('div', { className: 'inbox-layout' }, el('aside', { className: 'inbox-side' }, searchCard(data)), el('div', { className: 'inbox-main' }, matchesCard(data.jobs), screenedOutCard(data.screenedOut ?? []))),
  );
  if (isActive(data.run)) setTimeout(() => mine === token && showInbox(), POLL_MS);
}

// "2 new matches. Last search Dec 10, 12:11 AM."
function inboxStatus({ jobs, run }) {
  const n = jobs.length;
  const found = n ? `${n} new ${n === 1 ? 'match' : 'matches'}.` : 'No new matches.';
  if (isActive(run)) return `${found} Searching now.`;
  return run?.finishedAt ? `${found} Last search ${when(run.finishedAt)}.` : found;
}

function searchControls({ run, canSearch }) {
  const message = el('p', { className: 'message', role: 'status', hidden: true });
  const button = el('button', { type: 'button', textContent: 'Search now', disabled: !canSearch || isActive(run) });
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await sendJson('POST', 'api/search', {});
      showInbox();
    } catch (err) {
      message.textContent = err.message;
      message.className = 'message error';
      message.hidden = false;
      button.disabled = false;
    }
  });
  return { button, message };
}

function searchCard({ run, needsProfile, watchlist, sources }) {
  const chips = (items) =>
    items.length ? el('ul', { className: 'chips' }, ...items.map((parts) => el('li', { className: 'chip' }, ...parts))) : el('p', { className: 'muted small', textContent: 'None' });
  const lastFetches = sources
    .filter((s) => s.enabled)
    .map((s) => `${s.name}: ${when(s.last)}${s.perDay ? ` (at most ${s.perDay} a day)` : ''}`)
    .join(' · ');
  const n = watchlist.companies.length;
  const m = watchlist.searches.length;

  return el(
    'section',
    { className: 'card search-card' },
    el('h2', { textContent: 'Searches' }),
    needsProfile ? el('p', { className: 'banner warn', textContent: needsProfile }) : null,
    el(
      'details',
      { className: 'watch', open: matchMedia(WIDE).matches },
      el('summary', { textContent: `Watching ${n} ${n === 1 ? 'company' : 'companies'} and ${m} remote ${m === 1 ? 'search' : 'searches'}` }),
      el('h3', { textContent: 'Companies' }),
      chips(watchlist.companies.map((c) => [c.name, el('span', { className: 'muted', textContent: SOURCE_NAMES[c.source] ?? c.source })])),
      el('h3', { textContent: 'Remote job searches' }),
      chips(watchlist.searches.map((t) => [t])),
      watchlist.ycRoles?.length ? el('h3', { textContent: 'Y Combinator roles (remote)' }) : null,
      watchlist.ycRoles?.length ? chips(watchlist.ycRoles.map((r) => [r])) : null,
    ),
    watchlist.problems.length ? el('ul', { className: 'problems' }, ...watchlist.problems.map((p) => el('li', { textContent: p }))) : null,
    el('p', { className: 'small muted fetched', textContent: `Last fetched: ${lastFetches}. Each search scores up to 50 matches right after fetching, newest first; any left over are scored next time.` }),
    runView(run),
  );
}

function runView(run) {
  if (!run) return null;
  if (isActive(run)) {
    return el(
      'div',
      { className: 'progress-card', ariaBusy: 'true' },
      el('progress', { ariaLabel: 'Search in progress' }),
      el('p', { role: 'status', textContent: run.state === 'queued' ? 'Waiting for the local model to finish another job.' : `${run.stage ?? 'Starting'}...` }),
    );
  }
  if (run.state === 'failed') {
    return el('div', { className: 'banner error', role: 'alert' }, el('p', { textContent: run.error?.message ?? 'The search failed.' }));
  }
  return el(
    'details',
    { className: 'search-summary', open: matchMedia(WIDE).matches },
    el('summary', { textContent: `Last search finished ${when(run.finishedAt)}` }),
    el('ul', {}, ...(run.lines ?? []).filter(Boolean).map((line) => el('li', { textContent: line }))),
  );
}

const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });

// A labelled select whose choices show how many matches each one holds.
function filterSelect(id, label, value, choices, onChange) {
  const select = el('select', { id }, ...choices.map(([v, text]) => el('option', { value: v, textContent: text })));
  select.value = choices.some(([v]) => v === value) ? value : '';
  select.addEventListener('change', () => onChange(select.value));
  return el('div', {}, el('label', { htmlFor: id, textContent: label }), select);
}

function countBy(jobs, key) {
  const counts = new Map();
  for (const j of jobs) counts.set(key(j), (counts.get(key(j)) ?? 0) + 1);
  return counts;
}

function matchesCard(jobs) {
  const list = el('ul', { className: 'matches' });
  const status = el('p', { className: 'muted', role: 'status' });
  const more = el('button', { type: 'button', className: 'ghost' });
  const empty = el('p', { className: 'muted', hidden: true });

  const tracks = countBy(jobs, (j) => j.track ?? '');
  const remotes = countBy(jobs, (j) => j.remote ?? '');
  const companies = countBy(jobs, (j) => j.company ?? '');
  const options = (counts, name) => [...counts].filter(([k]) => k).map(([k, c]) => [k, `${name(k)} (${c})`]);

  const set = (key) => (value) => {
    view[key] = value;
    view.shown = PAGE_SIZE;
    render();
  };
  const toolbar = el(
    'div',
    { className: 'toolbar' },
    filterSelect('inbox-sort', 'Sort', view.sort, [
      ['score', 'Best fit first'],
      ['low', 'Lowest fit first'],
      ['new', 'Newest first'],
    ], set('sort')),
    filterSelect('inbox-track', 'Track', view.track, [['', 'All tracks'], ...options(tracks, (k) => TRACK_NAMES[k] ?? k)], set('track')),
    filterSelect('inbox-remote', 'Remote', view.remote, [['', 'Any'], ...options(remotes, (k) => REMOTE_NAMES[k] ?? k)], set('remote')),
    filterSelect('inbox-company', 'Company', view.company, [['', 'All companies'], ...options(companies, (k) => k).sort((a, b) => byName(a[0], b[0]))], set('company')),
  );
  // A filter whose choice is gone (the last match from that company was dismissed) shows everything.
  for (const [key, counts] of [['track', tracks], ['remote', remotes], ['company', companies]]) if (view[key] && !counts.has(view[key])) view[key] = '';

  more.addEventListener('click', () => {
    view.shown += PAGE_SIZE;
    render();
  });

  function render() {
    const filtered = jobs.filter(
      (j) => (!view.track || j.track === view.track) && (!view.remote || j.remote === view.remote) && (!view.company || j.company === view.company),
    );
    // Unscored matches go last whichever way the scores are sorted.
    const score = (j) => j.fitScore ?? (view.sort === 'low' ? Infinity : -Infinity);
    const sorted = [...filtered].sort((a, b) =>
      view.sort === 'new' ? b.createdAt.localeCompare(a.createdAt) || b.id - a.id : view.sort === 'low' ? score(a) - score(b) : score(b) - score(a),
    );
    const shown = sorted.slice(0, view.shown);
    list.replaceChildren(...shown.map(matchItem));
    const all = filtered.length === jobs.length ? '' : ` (${jobs.length} in all)`;
    status.textContent = filtered.length ? `Showing ${shown.length} of ${filtered.length} ${filtered.length === 1 ? 'match' : 'matches'}${all}` : '';
    empty.hidden = filtered.length > 0;
    empty.textContent = 'No matches with these filters.';
    more.hidden = shown.length >= filtered.length;
    more.textContent = `Show ${Math.min(PAGE_SIZE, filtered.length - shown.length)} more`;
    requestAnimationFrame(() => fitSummaries(list));
  }

  if (!jobs.length) {
    return el(
      'section',
      { className: 'card' },
      el('p', { className: 'muted', textContent: 'Nothing new yet. Run a search, or come back after the daily search.' }),
    );
  }
  render();
  return el(
    'section',
    { className: 'card', ariaLabel: 'New matches' },
    toolbar,
    el('div', { className: 'list-status' }, status),
    list,
    empty,
    el('div', { className: 'actions' }, more),
  );
}

const VERDICT_NAMES = { meets_all: 'Meets all', one_gap: 'One gap' };

// The reading screen's result for one match: verdict, duties done, duties new, wish-list items missed.
function screeningView(s) {
  if (!s) return el('p', { className: 'small muted', textContent: 'Not screened yet: the next search reads it on the desktop PC.' });
  const row = (label, items, tone) =>
    items.length ? el('p', { className: 'why small' }, `${label}: `, ...joinNodes(items.map((t) => (tone ? el('mark', { className: `hl ${tone}`, textContent: t }) : t)), ', ')) : null;
  return el(
    'div',
    { className: 'screening' },
    el('span', { className: `verdict ${s.verdict}`, textContent: VERDICT_NAMES[s.verdict] ?? s.verdict }),
    row('Duties done', s.done, 'yes'),
    row('Duties new', s.new, 'no'),
    row('Wish list missed', s.wishlist, null),
  );
}

// Jobs the reading screen dropped, each with its reason and the posting's own words. They can be
// put back in the inbox (Keep) or dismissed like any match.
function screenedOutCard(jobs) {
  if (!jobs.length) return null;
  const item = (job) => {
    const li = el('li', { className: 'match screened-out' });
    const act = (status, label) => {
      const b = el('button', { type: 'button', className: 'link', textContent: label });
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          await sendJson('PATCH', `api/jobs/${job.id}/inbox`, { status });
          li.remove();
          showInbox();
        } catch (err) {
          b.disabled = false;
          li.append(el('p', { className: 'message error', textContent: err.message }));
        }
      });
      return b;
    };
    li.append(
      el(
        'div',
        { className: 'match-body' },
        el('a', { href: `#/job/${job.id}`, className: 'match-title', textContent: job.title || `Job #${job.id}` }),
        el('div', { className: 'muted', textContent: [job.company, job.location].filter(Boolean).join(' · ') }),
        el('p', { className: 'small', textContent: job.reason }),
        job.quote ? el('blockquote', { className: 'small muted', textContent: job.quote }) : null,
      ),
      el('div', { className: 'actions' }, act('kept', 'Keep anyway'), act('dismissed', 'Dismiss')),
    );
    return li;
  };
  return el(
    'details',
    { className: 'card screened-out-card' },
    el('summary', { textContent: `Screened out (${jobs.length})` }),
    el('p', { className: 'small muted', textContent: 'Each of these has a hard exclude or too many duties your resume does not show. The reason is quoted from the posting.' }),
    el('ul', { className: 'matches' }, ...jobs.map(item)),
  );
}

// Explanations are cut to two lines; "more" opens the ones that were really cut.
function fitSummaries(list) {
  for (const p of list.querySelectorAll('.summary-text:not(.folded)')) {
    const toggle = p.nextElementSibling;
    if (toggle?.classList.contains('more-toggle')) toggle.hidden = !p.classList.contains('open') && p.scrollHeight <= p.clientHeight + 1;
  }
}

// "Covers PHP and MySQL, REST APIs; gap: automated testing": up to two met requirements marked
// in yellow and the first missing one in pink, required ones first. Null when nothing is scored.
function whyLine(requirements) {
  const rank = (r) => (r.kind === 'required' ? 0 : 1);
  const pick = (status) => requirements.filter((r) => r.status === status).sort((a, b) => rank(a) - rank(b));
  const met = pick('met').slice(0, 2);
  const gap = pick('missing')[0];
  if (!met.length && !gap) return null;
  const mark = (r, tone) => el('mark', { className: `hl ${tone}`, textContent: r.requirement });
  return el(
    'p',
    { className: 'why' },
    ...(met.length ? ['Covers ', ...joinNodes(met.map((r) => mark(r, 'yes')), ', ')] : []),
    ...(gap ? [met.length ? '; gap: ' : 'Gap: ', mark(gap, 'no')] : []),
  );
}

function matchItem(job) {
  const meta = [job.company, job.location, job.track ? TRACK_NAMES[job.track] : null].filter(Boolean).join(' · ');
  const item = el('li', { className: 'match' });
  const act = (status, label, secondary) => {
    const b = el('button', { type: 'button', textContent: label, className: secondary ? 'link' : 'ghost' });
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await sendJson('PATCH', `api/jobs/${job.id}/inbox`, { status });
        item.remove();
        showInbox();
      } catch (err) {
        b.disabled = false;
        item.append(el('p', { className: 'message error', textContent: err.message }));
      }
    });
    return b;
  };
  let summary = el('p', { className: 'muted', textContent: 'Not scored yet. Open it to analyze now, or the next search scores it.' });
  let toggle = null;
  const why = whyLine(job.requirements ?? []);
  if (job.summary) {
    summary = el('p', { className: why ? 'summary-text folded' : 'summary-text', id: `summary-${job.id}`, textContent: job.summary, hidden: Boolean(why) });
    toggle = el('button', { type: 'button', className: 'link more-toggle', textContent: 'more', hidden: !why, ariaExpanded: 'false' });
    toggle.setAttribute('aria-controls', summary.id);
    toggle.addEventListener('click', () => {
      let open;
      if (why) {
        summary.hidden = !summary.hidden;
        open = !summary.hidden;
      } else {
        open = summary.classList.toggle('open');
      }
      toggle.textContent = open ? 'less' : 'more';
      toggle.ariaExpanded = String(open);
    });
  }
  item.append(
    el('div', { className: 'match-score' }, scoreBadge(job.fitScore)),
    el(
      'div',
      { className: 'match-body' },
      el('a', { href: `#/job/${job.id}`, className: 'match-title', textContent: job.title || `Job #${job.id}` }),
      meta ? el('div', { className: 'muted', textContent: meta }) : null,
      screeningView(job.screening),
      why,
      summary,
      toggle,
      el('p', { className: 'small muted' }, 'Found ', ...joinNodes(job.sources.map(credit), ', '), '.'),
    ),
    el('div', { className: 'actions' }, act('kept', 'Keep', false), act('dismissed', 'Dismiss', true)),
  );
  return item;
}
