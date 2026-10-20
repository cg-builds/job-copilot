// Lever postings (public, no key): every open posting for one company.
// https://github.com/lever/postings-api. Lever sometimes answers with HTML, so that gets one retry.
import { SEARCH } from '../config.mjs';
import { FetchError, httpGet, leverToPosting } from '../fetch-posting.mjs';
import { BOARD_NAME } from './greenhouse.mjs';

// company is the name from the watchlist; Lever's API does not include one.
export async function leverBoard(board, { company = null, get = httpGet } = {}) {
  if (!BOARD_NAME.test(board)) throw new FetchError(`"${board}" is not a valid Lever company name.`, 'invalid');
  const url = `https://api.lever.co/v0/postings/${board}?mode=json`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await get(url, { accept: 'application/json', maxBytes: SEARCH.maxBoardBytes, timeoutMs: SEARCH.timeoutMs });
    if (res.status === 404) throw new FetchError(`Lever has no company called "${board}". Check the name in the watchlist.`, 'not_found');
    if (res.status === 429) throw new FetchError('Lever says too many requests (429). Try again later.', 'blocked');
    if (res.status !== 200) throw new FetchError(`Lever answered with an error (${res.status}) for "${board}".`, 'http');
    let list;
    try {
      list = JSON.parse(res.body);
    } catch {
      continue; // HTML instead of JSON: retry once
    }
    if (!Array.isArray(list)) throw new FetchError(`Lever sent something other than a posting list for "${board}".`, 'http');
    return list
      .filter((p) => p && p.id)
      .map((p) => ({ source: 'lever', externalId: `${board}/${p.id}`, url: p.hostedUrl ?? null, ...leverToPosting(p), company }));
  }
  throw new FetchError(`Lever sent a web page instead of job data for "${board}", twice. Try again later.`, 'http');
}
