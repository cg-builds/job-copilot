// Remotive remote jobs (public, no key). Their rules: at most 4 fetches a day, never more than 2 a
// minute, and show "via Remotive" with a link to the posting. Limits are enforced by src/search.mjs.
// https://github.com/remotive-com/remote-jobs-api
import { SEARCH } from '../config.mjs';
import { FetchError, MAX_POSTING_TEXT, htmlToText, httpGet } from '../fetch-posting.mjs';

export async function remotiveSearch(term, { get = httpGet } = {}) {
  const url = `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(term)}`;
  const res = await get(url, { accept: 'application/json', maxBytes: SEARCH.maxBoardBytes, timeoutMs: SEARCH.timeoutMs });
  if (res.status === 429) throw new FetchError('Remotive says too many requests (429). Wait until tomorrow.', 'blocked');
  if (res.status !== 200) throw new FetchError(`Remotive answered with an error (${res.status}).`, 'http');
  let data;
  try {
    data = JSON.parse(res.body);
  } catch {
    data = null;
  }
  if (!Array.isArray(data?.jobs)) throw new FetchError('Remotive sent something other than a job list.', 'http');
  return data.jobs.filter((j) => j && j.id != null).map(remotiveToPosting);
}

export function remotiveToPosting(j) {
  const text = (v) => (typeof v === 'string' && v.trim() ? htmlToText(v).trim() : null);
  const title = text(j.title);
  const company = text(j.company_name);
  const location = text(j.candidate_required_location);
  const head = [title, company, location && `Location: ${location} (remote)`, text(j.job_type) && `Type: ${text(j.job_type)}`].filter(Boolean).join('\n');
  const salary = text(j.salary) && `Salary: ${text(j.salary)}`;
  return {
    source: 'remotive',
    externalId: String(j.id),
    url: typeof j.url === 'string' ? j.url : null,
    title,
    company,
    location,
    text: [head, text(j.description), salary].filter(Boolean).join('\n\n').slice(0, MAX_POSTING_TEXT),
  };
}
