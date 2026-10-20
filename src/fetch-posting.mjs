// Turns a job link into clean posting text. Greenhouse and Lever links use their public JSON APIs;
// any other page is fetched once and cleaned up as a best effort. Never fetches this computer or a
// private network, and every failure comes back as a FetchError that asks for pasted text instead.
import { lookup as dnsLookup } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

export const USER_AGENT = 'JobCopilot/0.1 (personal job search, local app)';
export const FETCH_TIMEOUT_MS = 15000;
export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
export const MAX_POSTING_TEXT = 100000;
const MAX_REDIRECTS = 5;
const MIN_TEXT_CHARS = 200;

export class FetchError extends Error {
  // kind: bad_url | blocked_address | forbidden_site | login | blocked | not_found | timeout |
  //       too_large | not_text | empty | network | http
  constructor(message, kind) {
    super(message);
    this.name = 'FetchError';
    this.kind = kind;
  }
}

const PASTE = 'Copy the posting text and paste it instead.';

// Addresses that are never fetched: this computer, private networks, link-local (cloud metadata),
// carrier NAT, documentation, multicast and reserved ranges.
const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) {
  PRIVATE.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  ['::', 96], // unspecified, loopback and IPv4-compatible
  ['100::', 64],
  ['2001::', 32], // Teredo
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
]) {
  PRIVATE.addSubnet(net, bits, 'ipv6');
}

// true when ip is a public internet address. IPv6 forms that embed an IPv4 address are judged by it.
export function isPublicAddress(ip) {
  const bare = String(ip).replace(/^\[|\]$/g, '');
  const version = isIP(bare);
  if (version === 4) return !PRIVATE.check(bare, 'ipv4');
  if (version !== 6) return false;
  let short;
  try {
    short = new URL(`http://[${bare}]/`).hostname.slice(1, -1);
  } catch {
    return false; // zone ids and other forms URL cannot parse
  }
  const embedded = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(short);
  if (embedded) {
    const [hi, lo] = [parseInt(embedded[1], 16), parseInt(embedded[2], 16)];
    return isPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return !PRIVATE.check(short, 'ipv6');
}

// Sites whose terms forbid automated access (AGENTS.md). Never fetched, even by redirect.
const FORBIDDEN_SITE = /(^|\.)(linkedin|indeed|glassdoor)\.[a-z]{2,}(\.[a-z]{2})?$|(^|\.)lnkd\.in$/;

// Parses and checks a link before anything is fetched. Returns a URL.
export function checkUrl(input, addressAllowed = isPublicAddress) {
  let url;
  try {
    url = input instanceof URL ? input : new URL(String(input).trim());
  } catch {
    throw new FetchError('That does not look like a web address. It should start with https://', 'bad_url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchError('Only http and https links can be fetched.', 'bad_url');
  }
  if (url.username || url.password) {
    throw new FetchError('Links with a user name or password in them are not fetched.', 'bad_url');
  }
  const host = url.hostname.toLowerCase();
  if (FORBIDDEN_SITE.test(host)) {
    throw new FetchError(`LinkedIn, Indeed and Glassdoor do not allow automated access. ${PASTE}`, 'forbidden_site');
  }
  const ip = host.replace(/^\[|\]$/g, '');
  const local = host === 'localhost' || host.endsWith('.localhost');
  if (local || (isIP(ip) && !addressAllowed(ip))) {
    throw new FetchError('That link points to this computer or a private network, which the app never fetches.', 'blocked_address');
  }
  url.hash = '';
  return url;
}

// A dns.lookup replacement for http.request: the address that is checked is the one connected to,
// so a host cannot pass the check and then resolve somewhere private.
export function safeLookup(addressAllowed = isPublicAddress, lookup = dnsLookup) {
  return (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      if (!addresses.length || addresses.some((a) => !addressAllowed(a.address))) {
        return callback(new FetchError('That link points to this computer or a private network, which the app never fetches.', 'blocked_address'));
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

const DECODERS = { gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress };

function requestOnce(url, { accept, lookup, signal, maxBytes }) {
  return new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(url, {
      method: 'GET',
      lookup,
      signal,
      headers: { 'user-agent': USER_AGENT, accept, 'accept-encoding': 'gzip, deflate, br' },
    });
    req.on('error', reject);
    req.on('response', (res) => {
      const base = { status: res.statusCode, headers: res.headers };
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        return resolve({ ...base, body: '' });
      }
      if (Number(res.headers['content-length']) > maxBytes) {
        req.destroy();
        return reject(tooLarge(maxBytes));
      }
      const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
      const decoder = DECODERS[encoding]?.();
      const stream = decoder ? res.pipe(decoder) : res;
      const chunks = [];
      let size = 0;
      stream.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          req.destroy();
          stream.destroy();
          reject(tooLarge(maxBytes));
        } else {
          chunks.push(chunk);
        }
      });
      stream.on('error', reject);
      res.on('error', reject);
      stream.on('end', () => resolve({ ...base, body: decodeBody(Buffer.concat(chunks), res.headers['content-type']) }));
    });
    req.end();
  });
}

function tooLarge(maxBytes = MAX_PAGE_BYTES) {
  return new FetchError(`The page is bigger than ${maxBytes / 1024 / 1024} MB, more than a job posting should be. ${PASTE}`, 'too_large');
}

function decodeBody(buffer, contentType = '') {
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

// GET with redirects checked hop by hop, one overall timeout and a size cap.
// Returns { status, headers, body, url } where url is the final address.
export async function httpGet(input, { accept = '*/*', addressAllowed = isPublicAddress, lookup = dnsLookup, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_PAGE_BYTES } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const options = { accept, lookup: safeLookup(addressAllowed, lookup), signal, maxBytes };
  let url = checkUrl(input, addressAllowed);
  for (let hop = 0; ; hop++) {
    let res;
    try {
      res = await requestOnce(url, options);
    } catch (err) {
      if (err instanceof FetchError) throw err;
      if (signal.aborted) throw new FetchError(`${url.hostname} did not answer within ${timeoutMs / 1000} seconds. Try again later, or ${PASTE.toLowerCase()}`, 'timeout');
      throw new FetchError(`Could not reach ${url.hostname} (${err.code ?? err.message}). Check the link, or ${PASTE.toLowerCase()}`, 'network');
    }
    const location = res.headers.location;
    if (res.status >= 300 && res.status < 400 && location) {
      if (hop >= MAX_REDIRECTS) throw new FetchError(`The link redirected too many times. ${PASTE}`, 'blocked');
      url = checkUrl(new URL(location, url), addressAllowed);
      continue;
    }
    return { ...res, url: url.href };
  }
}

// Which API, if any, serves this link. Greenhouse and Lever single-job endpoints follow their docs:
// https://docs.greenhouse.io/job-board.html and https://github.com/lever/postings-api
export function describeLink(input) {
  const url = checkUrl(input);
  const host = url.hostname.toLowerCase();
  let m;
  // boards.greenhouse.io is the documented host. job-boards.greenhouse.io is not in the docs but is
  // what the API itself returns as absolute_url today, so it gets the same API with a page fallback.
  if ((host === 'boards.greenhouse.io' || host === 'job-boards.greenhouse.io') && (m = /^\/([\w-]+)\/jobs\/(\d+)\/?$/.exec(url.pathname))) {
    return {
      source: 'greenhouse',
      externalId: `${m[1]}/${m[2]}`,
      url: url.href,
      apiUrl: `https://boards-api.greenhouse.io/v1/boards/${m[1]}/jobs/${m[2]}?pay_transparency=true`,
    };
  }
  if ((host === 'jobs.lever.co' || host === 'jobs.eu.lever.co') && (m = /^\/([\w.-]+)\/([0-9a-f-]{36})(?:\/apply)?\/?$/i.exec(url.pathname))) {
    const api = host === 'jobs.eu.lever.co' ? 'api.eu.lever.co' : 'api.lever.co';
    return { source: 'lever', externalId: `${m[1]}/${m[2]}`, url: url.href, apiUrl: `https://${api}/v0/postings/${m[1]}/${m[2]}` };
  }
  return { source: 'link', externalId: url.href, url: url.href, apiUrl: null };
}

// Returns { source, externalId, url, title, company, location, text }.
export async function fetchPosting(input, { get = httpGet } = {}) {
  const link = describeLink(input);
  if (link.source === 'greenhouse') {
    const job = await getApiJson(get, link, { retryOnHtml: false });
    if (job) return { ...link, ...greenhouseToPosting(job) };
    return fetchPage(get, link.url); // 404 from the API: try the page itself
  }
  if (link.source === 'lever') {
    const posting = await getApiJson(get, link, { retryOnHtml: true });
    if (!posting) throw new FetchError(`Lever says this posting does not exist. It may have closed. If you can still see it, ${PASTE.toLowerCase()}`, 'not_found');
    return { ...link, ...leverToPosting(posting) };
  }
  return fetchPage(get, link.url);
}

// Returns the parsed JSON, or null on 404. Lever sometimes answers with HTML, so it gets one retry.
async function getApiJson(get, link, { retryOnHtml }) {
  const name = link.source === 'greenhouse' ? 'Greenhouse' : 'Lever';
  for (let attempt = 0; attempt < (retryOnHtml ? 2 : 1); attempt++) {
    const res = await get(link.apiUrl, { accept: 'application/json' });
    if (res.status === 404) return null;
    if (res.status !== 200) throw statusError(res.status, name);
    try {
      return JSON.parse(res.body);
    } catch {
      // not JSON; retry or fall through
    }
  }
  throw new FetchError(`${name} sent something other than job data. Try again later, or ${PASTE.toLowerCase()}`, 'http');
}

function statusError(status, site) {
  if (status === 401 || status === 403) return new FetchError(`${site} refused the request (${status}): the page needs a login or blocks automatic fetching. ${PASTE}`, 'login');
  if (status === 429) return new FetchError(`${site} says too many requests (429). Wait a while, or ${PASTE.toLowerCase()}`, 'blocked');
  if (status === 404 || status === 410) return new FetchError(`${site} says this page does not exist (${status}). The posting may have closed. If you can still see it, ${PASTE.toLowerCase()}`, 'not_found');
  return new FetchError(`${site} answered with an error (${status}). Try again later, or ${PASTE.toLowerCase()}`, 'http');
}

const money = (n) => Math.round(n).toLocaleString('en-US');

function lines(...parts) {
  return parts
    .flat()
    .filter((p) => typeof p === 'string' && p.trim())
    .join('\n\n')
    .slice(0, MAX_POSTING_TEXT);
}

export function greenhouseToPosting(job) {
  let html = decodeEntities(String(job.content ?? ''));
  if (!html.includes('<') && html.includes('&lt;')) html = decodeEntities(html); // double encoded
  const pay = (job.pay_input_ranges ?? []).map((r) =>
    lines(
      `${r.title ? `${r.title}: ` : 'Pay range: '}${money(r.min_cents / 100)} to ${money(r.max_cents / 100)} ${r.currency_type ?? ''}`.trim(),
      htmlToText(decodeEntities(String(r.blurb ?? ''))),
    ),
  );
  const location = job.location?.name?.trim() || null;
  return {
    title: job.title?.trim() || null,
    company: job.company_name?.trim() || null,
    location,
    text: lines([job.title, job.company_name, location && `Location: ${location}`].filter(Boolean).join('\n'), htmlToText(html), pay),
  };
}

export function leverToPosting(p) {
  const c = p.categories ?? {};
  const where = p.workplaceType && p.workplaceType !== 'unspecified' ? `Workplace: ${p.workplaceType}` : null;
  const s = p.salaryRange;
  const salary = s && (s.min || s.max) ? `Salary range: ${money(s.min ?? s.max)} to ${money(s.max ?? s.min)} ${s.currency ?? ''} ${String(s.interval ?? '').replace(/-/g, ' ')}`.replace(/\s+/g, ' ').trim() : null;
  const location = c.location?.trim() || null;
  return {
    title: p.text?.trim() || null,
    company: null,
    location,
    text: lines(
      [p.text, location && `Location: ${location}`, where, c.commitment && `Commitment: ${c.commitment}`].filter(Boolean).join('\n'),
      p.descriptionPlain ?? htmlToText(p.description ?? ''),
      (p.lists ?? []).map((l) => lines(l.text, htmlToText(l.content ?? ''))),
      p.additionalPlain ?? htmlToText(p.additional ?? ''),
      salary,
      p.salaryDescriptionPlain,
    ),
  };
}

const LOGIN_PATH = /\/(log-?in|sign-?in|signin|auth|sso|account\/login|session)(\/|$|\?)/i;
const BLOCK_PAGE = /captcha|cf-chl|are you a robot|verify you are (a )?human|access denied|unusual traffic/i;

async function fetchPage(get, url) {
  const res = await get(url, { accept: 'text/html,application/xhtml+xml,text/plain;q=0.9' });
  const host = new URL(res.url ?? url).hostname;
  if (res.status !== 200) throw statusError(res.status, host);
  if (LOGIN_PATH.test(new URL(res.url ?? url).pathname + new URL(res.url ?? url).search)) {
    throw new FetchError(`${host} sent the app to a login page, so the posting cannot be read automatically. ${PASTE}`, 'login');
  }
  const type = String(res.headers['content-type'] ?? 'text/html').split(';')[0].trim().toLowerCase();
  if (type === 'text/plain') return { source: 'link', externalId: url, url, title: null, company: null, location: null, text: checkText(res.body.trim(), host) };
  if (type !== 'text/html' && type !== 'application/xhtml+xml') {
    throw new FetchError(`The link is not a web page (it is ${type}). If it is a PDF or a document, open it and paste the text instead.`, 'not_text');
  }

  const html = res.body;
  const ld = jobPostingFromJsonLd(html);
  const pageTitle = htmlToText(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').trim() || null;
  const pageText = htmlToText(mainPart(html));
  if (/<input\b[^>]*type=["']?password/i.test(html) && pageText.length < 2000) {
    throw new FetchError(`${host} shows a login form instead of the posting. ${PASTE}`, 'login');
  }

  let text;
  if (ld && ld.body.length >= MIN_TEXT_CHARS) {
    text = lines([ld.title, ld.company, ld.location && `Location: ${ld.location}`, ld.remote].filter(Boolean).join('\n'), ld.body, ld.salary);
  } else {
    if (pageText.length < 2000 && BLOCK_PAGE.test(html)) {
      throw new FetchError(`${host} blocked automatic fetching (it showed a robot check or asked for JavaScript). ${PASTE}`, 'blocked');
    }
    text = lines(pageTitle && !pageText.startsWith(pageTitle) ? pageTitle : null, pageText);
  }
  return {
    source: 'link',
    externalId: url,
    url,
    title: ld?.title ?? pageTitle,
    company: ld?.company ?? null,
    location: ld?.location ?? null,
    text: checkText(text, host),
  };
}

function checkText(text, host) {
  if (text.length < MIN_TEXT_CHARS) {
    throw new FetchError(`The page on ${host} had almost no readable text. It probably builds the posting with JavaScript. ${PASTE}`, 'empty');
  }
  return text.slice(0, MAX_POSTING_TEXT);
}

// The page's main content when it marks one, otherwise the body.
function mainPart(html) {
  for (const tag of ['main', 'article', 'body']) {
    const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*)</${tag}>`, 'i').exec(html);
    if (m && (tag === 'body' || htmlToText(m[1]).length >= MIN_TEXT_CHARS)) return m[1];
  }
  return html;
}

// Many career pages describe the job in schema.org JobPosting data. Returns null when there is none.
export function jobPostingFromJsonLd(html) {
  const re = /<script\b[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    let data;
    try {
      data = JSON.parse(m[1].trim());
    } catch {
      continue;
    }
    const found = findJobPosting(data);
    if (found) return describeJsonLd(found);
  }
  return null;
}

function findJobPosting(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 5) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findJobPosting(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const type = [].concat(node['@type'] ?? []);
  if (type.includes('JobPosting')) return node;
  return findJobPosting(node['@graph'], depth + 1);
}

const str = (v) => (typeof v === 'string' && v.trim() ? decodeEntities(v.trim()) : null);

function describeJsonLd(job) {
  const places = [].concat(job.jobLocation ?? []).map((l) => {
    const a = l?.address ?? {};
    return typeof a === 'string' ? a : [a.addressLocality, a.addressRegion, a.addressCountry?.name ?? a.addressCountry].map(str).filter(Boolean).join(', ');
  });
  const pay = job.baseSalary?.value ?? {};
  const min = pay.minValue ?? pay.value;
  const max = pay.maxValue ?? pay.value;
  const salary =
    typeof min === 'number' && typeof max === 'number'
      ? `Salary: ${money(min)} to ${money(max)} ${str(job.baseSalary.currency) ?? ''} per ${str(pay.unitText)?.toLowerCase() ?? 'period'}`.replace(/\s+/g, ' ')
      : null;
  return {
    title: str(job.title),
    company: str(typeof job.hiringOrganization === 'string' ? job.hiringOrganization : job.hiringOrganization?.name),
    location: places.filter(Boolean).join('; ') || null,
    remote: String(job.jobLocationType ?? '').toUpperCase() === 'TELECOMMUTE' ? 'Remote' : null,
    salary,
    body: htmlToText(decodeEntities(String(job.description ?? ''))),
  };
}

const NAMED = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  times: '×',
};

export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (all, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return NAMED[e.toLowerCase()] ?? all;
  });
}

const DROP = /<(script|style|noscript|template|svg|iframe|head|nav|footer|aside|form|button|select)\b[\s\S]*?<\/\1\s*>/gi;
const BLOCK = /<\/?(p|div|section|article|header|main|ul|ol|table|tr|blockquote|pre|dl|dt|dd|figure|h[1-6])\b[^>]*>/gi;

// HTML to readable text: headings on their own paragraph, list items as "- ", no tags or scripts.
export function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/\s+/g, ' ') // line breaks in HTML source mean nothing
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(DROP, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '\n- ')
      .replace(/<\/h[1-6]\s*>/gi, '\n\n')
      .replace(/<h[1-6]\b[^>]*>/gi, '\n\n')
      .replace(BLOCK, '\n')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/ /g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((line, i, all) => line !== '-' && !(line === '' && all[i - 1] === ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
