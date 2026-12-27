// Jobicy remote jobs (public API, no key). Their rules: credit Jobicy as the source and keep its
// listing link, start an automated pass at most once an hour. One request a search: the newest
// 100 jobs open to the US, filtered here. Limits are enforced by src/search.mjs.
// https://github.com/Jobicy/remote-jobs-api
import { FetchError, MAX_POSTING_TEXT, htmlToText, httpGet } from '../fetch-posting.mjs';
import { getJson, hrefs } from './himalayas.mjs';

export const JOBICY_URL = 'https://jobicy.com/api/jobs?count=100&geo=usa';

export async function jobicyLatest({ get = httpGet } = {}) {
  const data = await getJson(get, JOBICY_URL, 'Jobicy');
  if (!Array.isArray(data?.jobs)) throw new FetchError('Jobicy sent something other than a job list.', 'http');
  return data.jobs.filter((j) => j && j.id != null && typeof j.url === 'string').map(jobicyToPosting);
}

export function jobicyToPosting(j) {
  const text = (v) => (typeof v === 'string' && v.trim() ? htmlToText(v).trim() : null);
  const title = text(j.jobTitle);
  const company = text(j.companyName);
  const location = `${text(j.jobGeo) ?? 'Anywhere'} (remote)`;
  const pay = j.salaryMin || j.salaryMax ? `Salary: ${[j.salaryMin, j.salaryMax].filter(Boolean).join(' to ')} ${j.salaryCurrency ?? ''} ${j.salaryPeriod ? `a ${j.salaryPeriod}` : ''}`.replace(/\s+/g, ' ').trim() : null;
  const type = Array.isArray(j.jobType) ? j.jobType.join(', ') : text(j.jobType);
  const head = [title, company, `Location: ${location}`, type && `Type: ${type}`, text(j.jobLevel) && `Level: ${text(j.jobLevel)}`].filter(Boolean).join('\n');
  return {
    source: 'jobicy',
    externalId: String(j.id),
    url: j.url,
    links: hrefs(j.jobDescription),
    title,
    company,
    location,
    text: [head, text(j.jobDescription) ?? text(j.jobExcerpt), pay].filter(Boolean).join('\n\n').slice(0, MAX_POSTING_TEXT),
  };
}
