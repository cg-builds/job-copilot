// "New matches": jobs found by auto-search, best fit first. CG keeps a match (it joins the job list)
// or dismisses it. Searches run in the background on the server; this view polls for progress.
// Text is always added with textContent, never parsed as HTML.
import { scoreBadge } from './jobs.js';
import { $, TRACK_NAMES, el, getJson, safeLink, sendJson } from './ui.js';

const POLL_MS = 1000;
const SOURCE_NAMES = { greenhouse: 'Greenhouse', lever: 'Lever', remotive: 'Remotive', adzuna: 'Adzuna', paste: 'pasted text', link: 'a link' };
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
    data = await getJson('/api/inbox');
  } catch (err) {
    if (mine === token) box.replaceChildren(el('p', { className: 'banner error', textContent: `Could not load the inbox: ${err.message}` }));
    return;
  }
  if (mine !== token || !location.hash.startsWith('#/inbox')) return;
  box.replaceChildren(searchCard(data), matchesCard(data.jobs));
  if (isActive(data.run)) setTimeout(() => mine === token && showInbox(), POLL_MS);
}

function searchCard({ run, canSearch, needsProfile, watchlist, sources }) {
  const message = el('p', { className: 'message', role: 'status', hidden: true });
  const button = el('button', { type: 'button', textContent: 'Search now', disabled: !canSearch || isActive(run) });
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await sendJson('POST', '/api/search', {});
      showInbox();
    } catch (err) {
      message.textContent = err.message;
      message.className = 'message error';
      message.hidden = false;
      button.disabled = false;
    }
  });

  const companies = watchlist.companies.map((c) => `${c.name} (${SOURCE_NAMES[c.source]})`).join(', ') || 'none';
  const terms = watchlist.searches.map((t) => `"${t}"`).join(', ') || 'none';
  const lastFetches = sources
    .filter((s) => s.enabled)
    .map((s) => `${s.name}: ${when(s.last)}${s.perDay ? ` (at most ${s.perDay} a day)` : ''}`)
    .join(' · ');

  return el(
    'section',
    { className: 'card' },
    el('div', { className: 'card-head' }, el('h2', { textContent: 'Search for new jobs' }), button),
    needsProfile ? el('p', { className: 'banner warn', textContent: needsProfile }) : null,
    el('p', { className: 'small', textContent: `Companies watched: ${companies}. Remote job searches: ${terms}.` }),
    watchlist.problems.length ? el('ul', { className: 'problems' }, ...watchlist.problems.map((p) => el('li', { textContent: p }))) : null,
    el('p', { className: 'small muted', textContent: `Last fetched: ${lastFetches}. Each search scores up to 10 new matches with the local model; the rest are scored next time.` }),
    runView(run),
    message,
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
    { className: 'search-summary', open: true },
    el('summary', { textContent: `Last search finished ${when(run.finishedAt)}` }),
    el('ul', {}, ...(run.lines ?? []).filter(Boolean).map((line) => el('li', { textContent: line }))),
  );
}

function matchesCard(jobs) {
  return el(
    'section',
    { className: 'card' },
    el('h2', { textContent: `New matches (${jobs.length})` }),
    jobs.length
      ? el('ul', { className: 'matches' }, ...jobs.map(matchItem))
      : el('p', { className: 'muted', textContent: 'No new matches. Run a search, or come back after the daily search.' }),
  );
}

function matchItem(job) {
  const meta = [job.company, job.location, job.track ? TRACK_NAMES[job.track] : null].filter(Boolean).join(' · ');
  const item = el('li', { className: 'match' });
  const act = (status, label, secondary) => {
    const b = el('button', { type: 'button', textContent: label, className: secondary ? 'secondary' : '' });
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await sendJson('PATCH', `/api/jobs/${job.id}/inbox`, { status });
        item.remove();
        showInbox();
      } catch (err) {
        b.disabled = false;
        item.append(el('p', { className: 'message error', textContent: err.message }));
      }
    });
    return b;
  };
  item.append(
    el('div', { className: 'match-score' }, scoreBadge(job.fitScore)),
    el(
      'div',
      { className: 'match-body' },
      el('a', { href: `#/job/${job.id}`, className: 'match-title', textContent: job.title || `Job #${job.id}` }),
      meta ? el('div', { className: 'muted small', textContent: meta }) : null,
      job.summary ? el('p', { className: 'small', textContent: job.summary }) : el('p', { className: 'small muted', textContent: 'Not scored yet. Open it to analyze now, or the next search scores it.' }),
      el('p', { className: 'small muted' }, 'Found ', ...joinNodes(job.sources.map(credit), ', '), '.'),
      el('div', { className: 'actions' }, act('kept', 'Keep', false), act('dismissed', 'Dismiss', true)),
    ),
  );
  return item;
}
