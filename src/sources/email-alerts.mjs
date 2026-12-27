// LinkedIn and Indeed job alert emails, read from CG's own mailbox over IMAP (read-only).
// LinkedIn and Indeed do not allow automated reading of their sites, and Indeed ended its RSS feeds,
// so the app never fetches either site: it reads the alert emails they send to subscribers, which
// list each job's title, company, location and link. The job pages themselves are opened by CG.
//
// Optional: runs only when JOB_ALERTS_IMAP_USER and JOB_ALERTS_IMAP_PASSWORD are set (for Gmail and
// Google Workspace, an app password). JOB_ALERTS_IMAP_HOST defaults to imap.gmail.com and
// JOB_ALERTS_IMAP_FOLDER to INBOX. The password is never logged or put in an error message.
import { SOURCES } from '../config.mjs';
import { FetchError, MAX_POSTING_TEXT, htmlToText } from '../fetch-posting.mjs';
import { openImap } from './imap.mjs';

export const ALERT_SENDERS = ['jobalerts-noreply@linkedin.com', 'jobs-noreply@linkedin.com', 'indeed.com'];

export function alertKeys(env = process.env) {
  const user = env.JOB_ALERTS_IMAP_USER?.trim();
  const password = env.JOB_ALERTS_IMAP_PASSWORD?.trim();
  if (!user || !password) return null;
  return {
    user,
    password,
    host: env.JOB_ALERTS_IMAP_HOST?.trim() || SOURCES.alerts.host,
    folder: env.JOB_ALERTS_IMAP_FOLDER?.trim() || 'INBOX',
  };
}

// Postings from the alert emails of the last SOURCES.alerts.days days, newest emails first.
// openMail is injectable for tests.
export async function emailAlertSearch({ env = process.env, now = new Date(), openMail } = {}) {
  openMail ??= openImap;
  const keys = alertKeys(env);
  if (!keys) throw new FetchError('Email alerts need JOB_ALERTS_IMAP_USER and JOB_ALERTS_IMAP_PASSWORD to be set.', 'no_key');
  const { days, maxMessages } = SOURCES.alerts;
  let mail;
  try {
    mail = await openMail({ host: keys.host });
    await mail.login(keys.user, keys.password);
    await mail.examine(keys.folder);
    const uids = await mail.search(ALERT_SENDERS, new Date(now.getTime() - days * 24 * 3600 * 1000));
    const raw = await mail.fetch(uids.slice(-maxMessages));
    return postingsFromMessages(raw.toReversed());
  } catch (err) {
    if (err instanceof FetchError) throw err;
    throw new FetchError(err.kind === 'login' ? `The mail server refused the login for ${keys.user}. Check JOB_ALERTS_IMAP_PASSWORD (an app password for Gmail).` : err.message, err.kind ?? 'network');
  } finally {
    await mail?.logout().catch(() => {});
  }
}

// Every job in the messages, once each (the same job is often in several alerts).
export function postingsFromMessages(messages) {
  const out = [];
  const seen = new Set();
  for (const raw of messages) {
    const msg = parseMessage(raw);
    const from = (msg.headers.from ?? '').toLowerCase();
    const postings = from.includes('linkedin.com') ? linkedinPostings(msg) : from.includes('indeed.com') ? indeedPostings(msg) : [];
    for (const p of postings) {
      const key = `${p.source}:${p.externalId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(p);
    }
  }
  return out;
}

// ---- MIME ----

// { headers: { name: value }, text, html } with the first text/plain and text/html parts decoded.
export function parseMessage(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
  const out = { headers: {}, text: null, html: null };
  walk(buf, out, true);
  return out;
}

function splitHead(buf) {
  let at = buf.indexOf('\r\n\r\n');
  let gap = 4;
  if (at === -1) {
    at = buf.indexOf('\n\n');
    gap = 2;
  }
  if (at === -1) return { head: buf.toString('latin1'), body: Buffer.alloc(0) };
  return { head: buf.toString('latin1', 0, at), body: buf.subarray(at + gap) };
}

function parseHeaders(head) {
  const headers = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] ??= decodeWords(line.slice(i + 1).trim());
  }
  return headers;
}

// =?utf-8?Q?...?= and =?utf-8?B?...?= in headers.
function decodeWords(value) {
  return value.replace(/=\?([^?]+)\?([QqBb])\?([^?]*)\?=/g, (_, charset, enc, text) => {
    const bytes = enc.toUpperCase() === 'B' ? Buffer.from(text, 'base64') : qpBytes(text.replace(/_/g, ' '));
    return decode(bytes, charset);
  });
}

function qpBytes(text) {
  const soft = text.replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < soft.length; i++) {
    if (soft[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(soft.slice(i + 1, i + 3))) {
      bytes.push(parseInt(soft.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(soft.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function decode(bytes, charset = 'utf-8') {
  try {
    return new TextDecoder(charset.trim().toLowerCase() || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

const param = (header, name) => header?.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i'))?.slice(1).find(Boolean) ?? null;

function walk(buf, out, top) {
  const { head, body } = splitHead(buf);
  const headers = parseHeaders(head);
  if (top) out.headers = headers;
  const type = (headers['content-type'] ?? 'text/plain').toLowerCase();
  if (type.startsWith('multipart/')) {
    const boundary = param(headers['content-type'], 'boundary');
    if (!boundary) return;
    const text = body.toString('latin1');
    const marker = `--${boundary}`;
    const pieces = text.split(marker).slice(1);
    for (const piece of pieces) {
      if (piece.startsWith('--')) break;
      walk(Buffer.from(piece.replace(/^\r?\n/, ''), 'latin1'), out, false);
    }
    return;
  }
  if (!type.startsWith('text/plain') && !type.startsWith('text/html')) return;
  const encoding = (headers['content-transfer-encoding'] ?? '').toLowerCase();
  const raw = body.toString('latin1');
  const bytes = encoding === 'base64' ? Buffer.from(raw.replace(/\s+/g, ''), 'base64') : encoding === 'quoted-printable' ? qpBytes(raw) : Buffer.from(raw, 'latin1');
  const decoded = decode(bytes, param(headers['content-type'], 'charset') ?? 'utf-8');
  if (type.startsWith('text/plain')) out.text ??= decoded;
  else out.html ??= decoded;
}

// ---- LinkedIn ----

// Lines LinkedIn adds to a job card that are not the title, company or location.
const LINKEDIN_NOISE = [
  /^hi\b/i,
  /this is based on your alert/i,
  /is hiring for a/i,
  /actively (hiring|recruiting)/i,
  /early applicant/i,
  /easy apply/i,
  /^promoted$/i,
  /connections? work(s)? here/i,
  /alum(ni|nus|na) work/i,
  /^\d+ (applicants?|connections?|school)/i,
  /^your job alert/i,
  /^new jobs? match/i,
];

// The plain text part lists each job as title, company, location, a few badges and "View job: <link>",
// with dashed lines between jobs.
export function linkedinPostings(msg) {
  const text = msg.text ?? (msg.html ? htmlWithLinks(msg.html) : '');
  const postings = [];
  for (const block of text.split(/\n-{10,}\s*\n/)) {
    const link = block.match(/https:\/\/www\.linkedin\.com\/(?:comm\/)?jobs\/view\/(\d+)/);
    if (!link) continue;
    const before = block.slice(0, block.indexOf(link[0]));
    const lines = before
      .split(/\r?\n/)
      .map((l) => l.replace(/^view job:?/i, '').trim())
      .filter((l) => l && !/^https?:/i.test(l) && !LINKEDIN_NOISE.some((re) => re.test(l)));
    const pay = lines.filter((l) => /^\$\s?\d/.test(l));
    const [title, company, location] = lines.filter((l) => !pay.includes(l));
    if (!title) continue;
    postings.push(alertPosting('linkedin', link[1], `https://www.linkedin.com/jobs/view/${link[1]}/`, { title, company, location, pay: pay[0], from: 'a LinkedIn job alert email' }));
  }
  return postings;
}

// ---- Indeed ----

// Indeed alert emails link each job with a "jk" job key. The title is the link text in the HTML part;
// the company, location and pay are the next few lines of text.
export function indeedPostings(msg) {
  const postings = [];
  const seen = new Set();
  if (msg.html) {
    const anchor = /<a\b[^>]*href\s*=\s*"([^"]*[?&](?:amp;)?jk=([0-9a-f]{8,20})[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
    for (const m of msg.html.matchAll(anchor)) {
      const jk = m[2];
      const title = htmlToText(m[3]).replace(/\s+/g, ' ').trim();
      if (seen.has(jk) || !title || /^(apply|view|see|easily apply)/i.test(title)) continue;
      seen.add(jk);
      const after = htmlToText(msg.html.slice(m.index + m[0].length, m.index + m[0].length + 1500))
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const pay = after.slice(0, 4).find((l) => /\$\s?\d/.test(l));
      const [company, location] = after.filter((l) => l !== pay && !/^(new|easily apply|urgently hiring|responsive employer)$/i.test(l));
      postings.push(indeedPosting(jk, { title, company, location, pay }));
    }
    return postings;
  }
  const lines = (msg.text ?? '').split(/\r?\n/).map((l) => l.trim());
  for (const [i, line] of lines.entries()) {
    const jk = line.match(/[?&]jk=([0-9a-f]{8,20})/)?.[1];
    if (!jk || seen.has(jk)) continue;
    seen.add(jk);
    const above = [];
    for (let j = i - 1; j >= 0 && lines[j] && !/^https?:/i.test(lines[j]) && above.length < 5; j--) above.unshift(lines[j]);
    const pay = above.find((l) => /\$\s?\d/.test(l));
    const rest = above.filter((l) => l !== pay);
    const [title, companyLine] = rest;
    if (!title) continue;
    const [company, location] = (companyLine ?? '').split(/\s+-\s+/);
    postings.push(indeedPosting(jk, { title, company, location, pay }));
  }
  return postings;
}

const indeedPosting = (jk, fields) => alertPosting('indeed', jk, `https://www.indeed.com/viewjob?jk=${jk}`, { ...fields, from: 'an Indeed job alert email' });

// Keeps link addresses next to their text, so the LinkedIn parser can find them in an HTML-only email.
function htmlWithLinks(html) {
  return htmlToText(html.replace(/<a\b[^>]*href\s*=\s*"([^"]+)"[^>]*>/gi, '\nView job: $1\n'));
}

function alertPosting(source, externalId, url, { title, company, location, pay, from }) {
  const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const head = [clean(title), clean(company), clean(location) && `Location: ${clean(location)}`, clean(pay) && `Pay: ${clean(pay)}`].filter(Boolean).join('\n');
  return {
    source,
    externalId: String(externalId),
    url,
    title: clean(title),
    company: clean(company),
    location: clean(location),
    text: `${head}\n\nFound in ${from}, which lists only the title, company and location. Open the link for the full posting.`.slice(0, MAX_POSTING_TEXT),
  };
}
