// Remote OK (public API, no key). Their rule: link back to the job's page on Remote OK with a
// followed link and name Remote OK as the source, or access is suspended; never use their logo.
// They publish no rate limit, so the app asks rarely. One request returns every current job; the
// first element is their legal notice. Limits are enforced by src/search.mjs.
// https://remoteok.com/api
import { FetchError, MAX_POSTING_TEXT, htmlToText, httpGet } from '../fetch-posting.mjs';
import { getJson, hrefs } from './himalayas.mjs';

export async function remoteOkLatest({ get = httpGet } = {}) {
  const data = await getJson(get, 'https://remoteok.com/api', 'Remote OK');
  if (!Array.isArray(data)) throw new FetchError('Remote OK sent something other than a job list.', 'http');
  return data.filter((j) => j && j.id != null && typeof j.url === 'string' && j.position).map(remoteOkToPosting);
}

export function remoteOkToPosting(j) {
  const text = (v) => (typeof v === 'string' && v.trim() ? htmlToText(v).trim() : null);
  const title = text(j.position);
  const company = text(j.company);
  const location = `${text(j.location) ?? 'Anywhere'} (remote)`;
  const pay = j.salary_min > 0 || j.salary_max > 0 ? `Salary: ${[j.salary_min, j.salary_max].filter((n) => n > 0).join(' to ')} USD a year` : null;
  const head = [title, company, `Location: ${location}`, Array.isArray(j.tags) && j.tags.length ? `Tags: ${j.tags.join(', ')}` : null].filter(Boolean).join('\n');
  return {
    source: 'remoteok',
    externalId: String(j.id),
    url: j.url,
    applyUrl: /^https?:\/\//.test(j.apply_url ?? '') ? j.apply_url : null,
    links: hrefs(j.description),
    title,
    company,
    location,
    text: [head, text(j.description), pay].filter(Boolean).join('\n\n').slice(0, MAX_POSTING_TEXT),
  };
}
