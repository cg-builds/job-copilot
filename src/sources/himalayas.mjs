// Himalayas remote jobs (public API, no key). Their rules: say the data is from Himalayas with a
// visible link, use applicationLink unchanged for applying, show the jobs only in apps you run and
// never pass them on to other boards, remove expired jobs. Search results are cached for an hour,
// so each term runs at most once an hour. Limits are enforced by src/search.mjs.
// https://himalayas.app/docs/remote-jobs-api
import { SEARCH } from '../config.mjs';
import { FetchError, MAX_POSTING_TEXT, htmlToText, httpGet } from '../fetch-posting.mjs';

export async function himalayasSearch(term, { get = httpGet } = {}) {
  const url = `https://himalayas.app/jobs/api/search?q=${encodeURIComponent(term)}&country=US&sort=recent`;
  const data = await getJson(get, url, 'Himalayas');
  if (!Array.isArray(data?.jobs)) throw new FetchError('Himalayas sent something other than a job list.', 'http');
  return data.jobs.filter((j) => j && (j.guid || j.applicationLink)).map(himalayasToPosting);
}

export function himalayasToPosting(j) {
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const title = text(j.title);
  const company = text(j.companyName);
  const places = Array.isArray(j.locationRestrictions) ? j.locationRestrictions.map((p) => (typeof p === 'string' ? p : p?.name)).filter(Boolean) : [];
  const location = `${places.length ? places.join(', ') : 'Worldwide'} (remote)`;
  const page = /^https?:\/\//.test(j.guid ?? '') ? j.guid : null;
  const applyUrl = /^https?:\/\//.test(j.applicationLink ?? '') ? j.applicationLink : null;
  const pay = j.minSalary || j.maxSalary ? `Salary: ${[j.minSalary, j.maxSalary].filter(Boolean).join(' to ')} ${j.currency ?? ''} ${j.salaryPeriod ? `a ${j.salaryPeriod}` : ''}`.replace(/\s+/g, ' ').trim() : null;
  const head = [title, company, `Location: ${location}`, text(j.employmentType) && `Type: ${text(j.employmentType)}`].filter(Boolean).join('\n');
  return {
    source: 'himalayas',
    externalId: String(j.guid ?? j.applicationLink),
    url: page ?? applyUrl,
    applyUrl,
    links: hrefs(j.description),
    title,
    company,
    location,
    text: [head, htmlToText(j.description ?? '').trim() || text(j.excerpt), pay].filter(Boolean).join('\n\n').slice(0, MAX_POSTING_TEXT),
  };
}

// The links in a description's HTML, so a board named only in an <a href> is still found.
export function hrefs(html) {
  return [...String(html ?? '').matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]).filter((u) => /^https?:\/\//i.test(u));
}

export async function getJson(get, url, name) {
  const res = await get(url, { accept: 'application/json', maxBytes: SEARCH.maxBoardBytes, timeoutMs: SEARCH.timeoutMs });
  if (res.status === 429) throw new FetchError(`${name} says too many requests (429). Try again later.`, 'blocked');
  if (res.status !== 200) throw new FetchError(`${name} answered with an error (${res.status}).`, 'http');
  try {
    return JSON.parse(res.body);
  } catch {
    throw new FetchError(`${name} sent something other than job data.`, 'http');
  }
}
