// Y Combinator's public job board (no key, no sign-in): the remote jobs listed for one role at
// https://www.ycombinator.com/jobs/role/{role}/remote, and each job's own public page for the full
// description. Both pages carry their data as JSON in the root element's data-page attribute.
// robots.txt allows /jobs and /companies/{slug}/jobs/{job}. Never call workatastartup.com or
// account.ycombinator.com: applying there needs a sign-in. Limits are enforced by src/search.mjs.
import { SEARCH } from '../config.mjs';
import { FetchError, MAX_POSTING_TEXT, decodeEntities, httpGet } from '../fetch-posting.mjs';

const ORIGIN = 'https://www.ycombinator.com';
const ACCEPT = 'text/html,application/xhtml+xml';

// The role slugs YC uses in its job board addresses, with the names its pages show.
export const YC_ROLES = {
  'software-engineer': 'Software Engineer',
  designer: 'Design',
  'product-manager': 'Product Manager',
  'recruiting-hr': 'Recruiting & HR',
  'sales-manager': 'Sales',
  marketing: 'Marketing',
  support: 'Support & Success',
  operations: 'Operations',
  science: 'Science',
};

const JOB_PATH = /^\/companies\/[\w.-]{1,100}\/jobs\/[\w-]{1,200}$/;

// Returns postings shaped like { source, externalId, url, title, company, location, text }. The
// listing has no description, so text holds only the listing's facts until ycJobPage() reads the job's page.
export async function ycRolePage(role, { get = httpGet } = {}) {
  if (!Object.hasOwn(YC_ROLES, role)) throw new FetchError(`"${role}" is not one of Y Combinator's job roles.`, 'invalid');
  const page = await getPage(get, `${ORIGIN}/jobs/role/${role}/remote`, role);
  if (!Array.isArray(page.props?.jobPostings)) throw new FetchError(`Y Combinator sent a page without a job list for "${role}".`, 'http');
  return page.props.jobPostings.filter((j) => j && j.id != null && typeof j.url === 'string' && JOB_PATH.test(j.url)).map(ycToPosting);
}

// Reads one job's public page and returns the posting with its full description.
export async function ycJobPage(posting, { get = httpGet } = {}) {
  const path = new URL(posting.url).pathname;
  if (!posting.url.startsWith(`${ORIGIN}/`) || !JOB_PATH.test(path)) throw new FetchError(`"${posting.url}" is not a Y Combinator job page.`, 'invalid');
  const page = await getPage(get, posting.url, path);
  const job = page.props?.job;
  if (!job || typeof job.description !== 'string' || !job.description.trim()) throw new FetchError(`Y Combinator's page for "${posting.title}" has no job description.`, 'http');
  return { ...ycToPosting({ ...job, companyOneLiner: job.companyOneLiner ?? page.props.company?.one_liner }), externalId: posting.externalId };
}

async function getPage(get, url, label) {
  const res = await get(url, { accept: ACCEPT, maxBytes: SEARCH.maxBoardBytes, timeoutMs: SEARCH.timeoutMs });
  if (res.status === 404 || res.status === 410) throw new FetchError(`Y Combinator has no page at ${url} (${res.status}). The job may have closed.`, 'not_found');
  if (res.status === 429) throw new FetchError('Y Combinator says too many requests (429). Try again later.', 'blocked');
  if (res.status !== 200) throw new FetchError(`Y Combinator answered with an error (${res.status}) for "${label}".`, 'http');
  const finalUrl = new URL(res.url ?? url);
  if (finalUrl.hostname !== 'www.ycombinator.com') throw new FetchError(`Y Combinator sent the app to ${finalUrl.hostname} (likely a sign-in page), so "${label}" was skipped.`, 'login');
  return dataPage(res.body, label);
}

// The JSON in <div data-page="...">, HTML entities decoded.
export function dataPage(html, label = 'the page') {
  const m = /\bdata-page="([^"]*)"/.exec(html ?? '');
  try {
    if (m) return JSON.parse(decodeEntities(m[1]));
  } catch {
    // fall through
  }
  throw new FetchError(`Y Combinator sent a page without job data for "${label}".`, 'http');
}

// "US", "GB / IE / Remote (GB; IE)": YC writes countries as two-letter codes. They are written out
// so the search filter's US-only and outside-US checks read them the way they read other boards.
const COUNTRIES = {
  US: 'US', CA: 'Canada', MX: 'Mexico', BR: 'Brazil', CO: 'Colombia', AR: 'Argentina', CL: 'Chile', PE: 'Peru', GB: 'United Kingdom',
  UK: 'United Kingdom', IE: 'Ireland', DE: 'Germany', FR: 'France', ES: 'Spain', PT: 'Portugal', NL: 'Netherlands', BE: 'Belgium',
  CH: 'Switzerland', AT: 'Austria', IT: 'Italy', SE: 'Sweden', NO: 'Norway', DK: 'Denmark', FI: 'Finland', PL: 'Poland', CZ: 'Czech Republic',
  RO: 'Romania', UA: 'Ukraine', IL: 'Israel', TR: 'Turkey', AE: 'UAE', SA: 'Saudi Arabia', EG: 'Egypt', NG: 'Nigeria', KE: 'Kenya',
  ZA: 'South Africa', IN: 'India', JP: 'Japan', KR: 'Korea', CN: 'China', HK: 'Hong Kong', TW: 'Taiwan', SG: 'Singapore', PH: 'Philippines',
  VN: 'Vietnam', ID: 'Indonesia', MY: 'Malaysia', TH: 'Thailand', AU: 'Australia', NZ: 'New Zealand',
};

// A code counts only where YC puts a country: alone, or last after a comma ("Austin, TX, US").
// "Austin, TX" keeps its state code.
export function ycLocation(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw.trim().replace(/(^|[/(;]\s*)([^/(;)]+?)(?=\s*(?:[/;)]|$))/g, (all, lead, place) => {
    const parts = place.split(',').map((p) => p.trim());
    const last = parts.at(-1);
    if (!/^[A-Z]{2}$/.test(last) || !COUNTRIES[last] || (parts.length === 2 && last !== 'US')) return all;
    parts[parts.length - 1] = COUNTRIES[last];
    return `${lead}${parts.join(', ')}`;
  });
}

export function ycToPosting(j) {
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const title = text(j.title);
  const company = text(j.companyName);
  const location = ycLocation(j.location);
  const head = [
    title,
    company && `${company}${text(j.companyOneLiner) ? ` (${text(j.companyOneLiner)})` : ''}`,
    location && `Location: ${location}`,
    text(j.type) && `Type: ${text(j.type)}`,
    text(j.minExperience) && `Experience: ${text(j.minExperience)}`,
    text(j.visa) && `Visa: ${text(j.visa)}`,
  ]
    .filter(Boolean)
    .join('\n');
  const pay = [text(j.salaryRange), text(j.equityRange) && `${text(j.equityRange)} equity`].filter(Boolean).join(', ');
  return {
    source: 'ycombinator',
    externalId: String(j.id),
    url: `${ORIGIN}${j.url}`,
    title,
    company,
    location,
    text: [head, markdownToText(j.description), pay && `Salary: ${pay}`].filter(Boolean).join('\n\n').slice(0, MAX_POSTING_TEXT),
  };
}

// YC descriptions are Markdown: keep the words, drop the markup.
function markdownToText(md) {
  if (typeof md !== 'string' || !md.trim()) return null;
  return md
    .replace(/\r\n?/g, '\n')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/^\s*[*+]\s+/gm, '- ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
