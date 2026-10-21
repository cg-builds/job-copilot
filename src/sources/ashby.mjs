// Ashby job boards (public, no key): every listed job for one company, with pay when shown.
// https://developers.ashbyhq.com/docs/public-job-posting-api
import { SEARCH } from '../config.mjs';
import { FetchError, MAX_POSTING_TEXT, htmlToText, httpGet } from '../fetch-posting.mjs';
import { BOARD_NAME } from './greenhouse.mjs';

const WORKPLACE = { Remote: 'Remote', Hybrid: 'Hybrid', OnSite: 'On-site' };

// company is the name from the watchlist; Ashby's API does not include one.
export async function ashbyBoard(board, { company = null, get = httpGet } = {}) {
  if (!BOARD_NAME.test(board)) throw new FetchError(`"${board}" is not a valid Ashby job board name.`, 'invalid');
  const res = await get(`https://api.ashbyhq.com/posting-api/job-board/${board}?includeCompensation=true`, {
    accept: 'application/json',
    maxBytes: SEARCH.maxBoardBytes,
    timeoutMs: SEARCH.timeoutMs,
  });
  if (res.status === 404) throw new FetchError(`Ashby has no job board called "${board}". Check the name in the watchlist.`, 'not_found');
  if (res.status === 429) throw new FetchError('Ashby says too many requests (429). Try again later.', 'blocked');
  if (res.status !== 200) throw new FetchError(`Ashby answered with an error (${res.status}) for "${board}".`, 'http');
  let data;
  try {
    data = JSON.parse(res.body);
  } catch {
    data = null;
  }
  if (!Array.isArray(data?.jobs)) throw new FetchError(`Ashby sent something other than a job list for "${board}".`, 'http');
  return data.jobs
    .filter((j) => j && j.id != null && j.isListed !== false)
    .map((j) => ({ source: 'ashby', externalId: `${board}/${j.id}`, url: typeof j.jobUrl === 'string' ? j.jobUrl : null, ...ashbyToPosting(j), company }));
}

// A remote job's location ends in "(remote)", so the search filter can tell it from a job that
// only mentions an office.
export function ashbyToPosting(j) {
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const title = text(j.title);
  const workplace = WORKPLACE[j.workplaceType] ?? null;
  const places = [j.location, ...(Array.isArray(j.secondaryLocations) ? j.secondaryLocations.map((s) => s?.location) : [])].map(text).filter(Boolean);
  const remote = workplace === 'Remote';
  const location = places.length ? `${places.join('; ')}${remote ? ' (remote)' : ''}` : remote ? 'Remote' : null;
  const pay = text(j.compensation?.scrapeableCompensationSalarySummary) ?? text(j.compensation?.compensationTierSummary);
  const head = [title, location && `Location: ${location}`, workplace && `Workplace: ${workplace}`, text(j.employmentType) && `Type: ${text(j.employmentType)}`].filter(Boolean).join('\n');
  return {
    title,
    location,
    text: [head, text(j.descriptionPlain) ?? htmlToText(j.descriptionHtml ?? '').trim(), pay && `Salary: ${pay}`].filter(Boolean).join('\n\n').slice(0, MAX_POSTING_TEXT),
  };
}
