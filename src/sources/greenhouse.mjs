// Greenhouse job boards (public, no key): every open job on one company's board, with descriptions.
// https://developers.greenhouse.io/job-board.html
import { SEARCH } from '../config.mjs';
import { FetchError, greenhouseToPosting, httpGet } from '../fetch-posting.mjs';

export const BOARD_NAME = /^[A-Za-z0-9][\w.-]{0,99}$/;

// Returns postings shaped like { source, externalId, url, title, company, location, text }.
export async function greenhouseBoard(board, { get = httpGet } = {}) {
  if (!BOARD_NAME.test(board)) throw new FetchError(`"${board}" is not a valid Greenhouse board name.`, 'invalid');
  const res = await get(`https://boards-api.greenhouse.io/v1/boards/${board}/jobs?content=true`, {
    accept: 'application/json',
    maxBytes: SEARCH.maxBoardBytes,
    timeoutMs: SEARCH.timeoutMs,
  });
  if (res.status === 404) throw new FetchError(`Greenhouse has no job board called "${board}". Check the name in the watchlist.`, 'not_found');
  if (res.status === 429) throw new FetchError('Greenhouse says too many requests (429). Try again later.', 'blocked');
  if (res.status !== 200) throw new FetchError(`Greenhouse answered with an error (${res.status}) for "${board}".`, 'http');
  let data;
  try {
    data = JSON.parse(res.body);
  } catch {
    data = null;
  }
  if (!Array.isArray(data?.jobs)) throw new FetchError(`Greenhouse sent something other than a job list for "${board}".`, 'http');
  return data.jobs
    .filter((job) => job && job.id != null)
    .map((job) => ({ source: 'greenhouse', externalId: `${board}/${job.id}`, url: job.absolute_url ?? null, ...greenhouseToPosting(job) }));
}
