// Adzuna (official API, free developer key). Optional: only runs when ADZUNA_APP_ID and ADZUNA_APP_KEY
// are set in the environment. Results must be shown as "Jobs by Adzuna". The key is part of the
// request address, so that address is never logged or put in an error message.
// https://developer.adzuna.com/docs/search
import { SEARCH, SOURCES } from '../config.mjs';
import { FetchError, MAX_POSTING_TEXT, htmlToText, httpGet } from '../fetch-posting.mjs';

export function adzunaKeys(env = process.env) {
  const id = env.ADZUNA_APP_ID?.trim();
  const key = env.ADZUNA_APP_KEY?.trim();
  return id && key ? { id, key } : null;
}

export async function adzunaSearch(term, { env = process.env, get = httpGet } = {}) {
  const keys = adzunaKeys(env);
  if (!keys) throw new FetchError('Adzuna needs ADZUNA_APP_ID and ADZUNA_APP_KEY to be set.', 'no_key');
  const params = new URLSearchParams({ app_id: keys.id, app_key: keys.key, what: term, results_per_page: '20', 'content-type': 'application/json' });
  let res;
  try {
    res = await get(`https://api.adzuna.com/v1/api/jobs/${SOURCES.adzuna.country}/search/1?${params}`, { accept: 'application/json', maxBytes: SEARCH.maxBoardBytes, timeoutMs: SEARCH.timeoutMs });
  } catch (err) {
    throw new FetchError(`Could not reach Adzuna (${err.kind ?? 'network'}).`, err.kind ?? 'network');
  }
  if (res.status === 401 || res.status === 403) throw new FetchError(`Adzuna refused the key (${res.status}). Check ADZUNA_APP_ID and ADZUNA_APP_KEY.`, 'login');
  if (res.status === 429) throw new FetchError('Adzuna says too many requests (429). Try again later.', 'blocked');
  if (res.status !== 200) throw new FetchError(`Adzuna answered with an error (${res.status}).`, 'http');
  let data;
  try {
    data = JSON.parse(res.body);
  } catch {
    data = null;
  }
  if (!Array.isArray(data?.results)) throw new FetchError('Adzuna sent something other than a job list.', 'http');
  return data.results.filter((r) => r && r.id != null).map(adzunaToPosting);
}

const money = (n) => Math.round(n).toLocaleString('en-US');

export function adzunaToPosting(r) {
  const text = (v) => (typeof v === 'string' && v.trim() ? htmlToText(v).trim() : null);
  const title = text(r.title);
  const company = text(r.company?.display_name);
  const location = text(r.location?.display_name);
  // Adzuna guesses a salary when the posting has none; a guess is left out so it is never scored as fact.
  const predicted = String(r.salary_is_predicted) === '1';
  const salary =
    typeof r.salary_min === 'number' && typeof r.salary_max === 'number' && !predicted
      ? `Salary: ${money(r.salary_min)} to ${money(r.salary_max)} a year`
      : null;
  return {
    source: 'adzuna',
    externalId: String(r.id),
    url: typeof r.redirect_url === 'string' ? r.redirect_url : null,
    title,
    company,
    location,
    text: [[title, company, location && `Location: ${location}`].filter(Boolean).join('\n'), text(r.description), salary].filter(Boolean).join('\n\n').slice(0, MAX_POSTING_TEXT),
  };
}
