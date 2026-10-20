// Profile page: shows the resume and preferences the app will score jobs against.
// Text is always added with textContent, never parsed as HTML.

const $ = (id) => document.getElementById(id);
const TRACK_NAMES = { ai: 'AI', wordpress: 'WordPress/web' };

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

async function getJson(path) {
  const res = await fetch(path);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${path} answered ${res.status}`);
  return body;
}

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

function listOrNone(items) {
  return items.length ? items.join(', ') : 'None';
}

function renderPreferences(prefs) {
  const { location } = prefs;
  let where = location.remote ? 'Remote' : 'Not remote';
  if (location.hybridNear) {
    where += `; hybrid near ${location.hybridNear}`;
    if (location.maxCommuteMiles) where += ` (within ${location.maxCommuteMiles} miles)`;
  }
  const rows = [
    ['Tracks', prefs.tracks.map((t) => TRACK_NAMES[t] ?? t).join(', ')],
    ['Location', where],
    ['Salary floor', prefs.salaryFloor ? `$${prefs.salaryFloor.toLocaleString('en-US')} a year` : 'Not set'],
    ['Dealbreakers', listOrNone(prefs.dealbreakers)],
    ...Object.entries(prefs.keywords).map(([track, words]) => [
      `Keywords (${TRACK_NAMES[track] ?? track})`,
      listOrNone(words),
    ]),
  ];
  $('preferences').replaceChildren(
    ...rows.flatMap(([term, value]) => [el('dt', { textContent: term }), el('dd', { textContent: value })]),
  );
}

function showBanner(text, kind = 'info') {
  const banner = $('banner');
  banner.textContent = text;
  banner.className = `banner ${kind}`;
  banner.hidden = false;
}

async function main() {
  try {
    const health = await getJson('/api/health');
    $('status').textContent = `Database v${health.schemaVersion} ready`;
  } catch (err) {
    $('status').textContent = `Database problem: ${err.message}`;
  }

  try {
    const profile = await getJson('/api/profile');
    if (profile.source === 'example') {
      showBanner(
        'Showing the fictional example profile. Put your resume in data/resume.md and your preferences in data/preferences.json to use your own.',
      );
    } else if (!profile.preferencesFound) {
      showBanner('No data/preferences.json yet, so preferences are empty. Copy examples/preferences.json there and edit it.');
    }
    if (profile.problems.length) {
      $('problems').replaceChildren(...profile.problems.map((p) => el('li', { textContent: p })));
      $('problems').hidden = false;
    }
    renderPreferences(profile.preferences);
    $('resume').replaceChildren(renderMarkdown(profile.resume));
  } catch (err) {
    showBanner(`Could not load the profile: ${err.message}`, 'error');
  }
}

main();
