// Discovered boards: any posting, from any source, whose apply link (or a link in its text) points to
// a Greenhouse, Lever or Ashby job board adds that company's board to a list that later searches
// fetch like watchlist companies. A board with no target-title posting for DISCOVERY.dropAfterDays
// is dropped, and so is one that no longer exists.
import { BOARD_NAME } from './sources/greenhouse.mjs';

const LINK = [
  // boards.greenhouse.io/acme, job-boards.greenhouse.io/acme/jobs/1, boards.greenhouse.io/embed/job_app?for=acme
  { source: 'greenhouse', re: /https?:\/\/(?:job-)?boards(?:\.eu)?\.greenhouse\.io\/embed\/job_(?:app|board)\?(?:[^\s"'<>]*&)?for=([A-Za-z0-9][\w.-]*)/gi, eu: /\.eu\./i },
  { source: 'greenhouse', re: /https?:\/\/(?:job-)?boards(?:\.eu)?\.greenhouse\.io\/(?!embed\b)([A-Za-z0-9][\w.-]*)/gi, eu: /\.eu\./i },
  // jobs.lever.co/acme/<id>. The EU Lever host has another API, so it is not used.
  { source: 'lever', re: /https?:\/\/jobs\.lever\.co\/([A-Za-z0-9][\w.-]*)/gi },
  // jobs.ashbyhq.com/acme or jobs.ashbyhq.com/acme.ai/<id>
  { source: 'ashby', re: /https?:\/\/jobs\.ashbyhq\.com\/([A-Za-z0-9][\w.%-]*)/gi },
];
const NOT_BOARDS = new Set(['embed', 'api', 'v1', 'jobs', 'job_app', 'job_board', 'static', 'assets']);

// Every board a posting links to: [{ source, board }], each once.
export function boardsIn(posting) {
  const text = [posting.applyUrl, posting.url, ...(posting.links ?? []), posting.text].filter((v) => typeof v === 'string').join('\n');
  const found = [];
  for (const { source, re, eu } of LINK) {
    for (const m of text.matchAll(re)) {
      if (eu?.test(m[0])) continue;
      let board;
      try {
        board = decodeURIComponent(m[1]).replace(/[.,;:)]+$/, '');
      } catch {
        continue;
      }
      if (!BOARD_NAME.test(board) || NOT_BOARDS.has(board.toLowerCase())) continue;
      if (!found.some((b) => b.source === source && b.board.toLowerCase() === board.toLowerCase())) found.push({ source, board });
    }
  }
  return found;
}
