// Screening by reading: the PC model reads the whole posting and the resume and reports hard
// excludes, the main duties (done or new) and wish-list items missed, each with a quote. The code
// then checks every quote and works out the verdict itself; the model's own verdict is kept only
// for comparison. The title's seniority is checked here first, so a Senior role is never sent.
//
// Try it: node src/screen.mjs <posting.md> [--example]
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanQuote, plain, quoteFound } from './analyze.mjs';
import { SCREEN } from './config.mjs';
import { loadPrompt, runTask } from './llm/index.mjs';
import { firstMatch } from './match.mjs';
import { DEFAULT_EXAMPLES_DIR, loadProfile } from './profile.mjs';

export const VERDICTS = ['meets_all', 'one_gap', 'drop'];
// The rules the model may name. onsite_away is checked only in code (onsiteAway below).
export const EXCLUDE_RULES = ['coding_main', 'clearance', 'license', 'location', 'travel', 'seniority'];
// Requirements that never drop a job: they go to the wish list whatever the model called them.
export const NEVER_DROP_KINDS = ['years', 'cert', 'tool', 'industry', 'saas', 'degree'];

export const EXCLUDE_NAMES = {
  coding_main: 'Coding or SQL is the main daily work',
  clearance: 'Needs a security clearance',
  license: 'Needs a professional license',
  location: `On-site or hybrid away from ${SCREEN.home}`,
  travel: `Travel over ${SCREEN.maxTravelPercent}%`,
  seniority: 'Senior, Staff, Principal or Lead title',
  onsite_away: `The workplace line says on-site or hybrid, away from ${SCREEN.home}`,
};

export const SCREEN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['excludes', 'duties', 'wishlist_missed', 'verdict', 'reason'],
  properties: {
    excludes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['rule', 'quote'],
        properties: { rule: { type: 'string', enum: EXCLUDE_RULES }, quote: { type: 'string', minLength: 1 } },
      },
    },
    duties: {
      type: 'array',
      minItems: 3,
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['duty', 'posting_quote', 'kind', 'status', 'resume_quote'],
        properties: {
          duty: { type: 'string', minLength: 1 },
          posting_quote: { type: 'string', minLength: 1 },
          kind: { type: 'string', enum: ['duty', ...NEVER_DROP_KINDS] },
          status: { type: 'string', enum: ['done', 'new'] },
          resume_quote: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        },
      },
    },
    wishlist_missed: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['item', 'quote'],
        properties: { item: { type: 'string', minLength: 1 }, quote: { type: 'string', minLength: 1 } },
      },
    },
    verdict: { type: 'string', enum: VERDICTS },
    reason: { type: 'string', minLength: 1 },
  },
};

// The seniority check on the title alone: the first word found from SCREEN.seniorTitles, or null.
// "Member of Technical Staff" is a level-free title, so it is taken out before the check.
export function seniorTitle(title) {
  return firstMatch(String(title ?? '').replace(/\bmembers? of (?:the )?technical staff\b/gi, ' '), SCREEN.seniorTitles);
}

// A board's workplace field ("Workplace: On-site", "Workplace type: Hybrid") that asks for an office
// away from home, even when the location line also says remote. Returns that line, or null. Near
// home means the line, the job's location or the posting's "Location:" line names a SCREEN.nearHome place.
const WORKPLACE_LINE = /^[ \t]*(?:workplace(?: type)?|work(?:place)? arrangement|work model|work type)[ \t]*:[ \t]*(?:on[- ]?site|in[- ]office|in[- ]person|hybrid)\b.*$/im;
export function onsiteAway({ text, location }) {
  const line = String(text ?? '').match(WORKPLACE_LINE)?.[0].trim();
  if (!line) return null;
  const listed = String(text ?? '').match(/^[ \t]*location[ \t]*:.*$/im)?.[0] ?? '';
  return nearHome(`${line}\n${location ?? ''}\n${listed}`) ? null : line;
}

const nearHome = (text) => Boolean(firstMatch(text, SCREEN.nearHome));

// The largest percentage in a quote ("up to 25% travel" gives 25), or null when it names none.
function topPercent(quote) {
  const shares = [...quote.matchAll(/(\d{1,3})\s*(?:%|percent)/gi)].map((m) => Number(m[1]));
  return shares.length ? Math.max(...shares) : null;
}

// Why an exclude does not hold up, or null when it does. The quote must be in the posting and say
// what the rule is about.
function excludeProblem(e, posting, title) {
  if (e.rule === 'seniority') return seniorTitle(title) ? null : 'the title has no seniority word';
  if (!quoteFound(e.quote, posting)) return 'the quote is not in the posting';
  if (e.rule === 'clearance' && !/clearance|top secret|ts\/sci|public trust/i.test(e.quote)) return 'the quote does not mention a clearance';
  if (e.rule === 'license' && !/licen[cs]|registered|bar admission|\bcpa\b|\bpe\b|series \d/i.test(e.quote)) return 'the quote does not mention a license';
  if (e.rule === 'travel') {
    const share = topPercent(e.quote);
    if (share === null) return 'the quote gives no share of time for travel';
    if (share <= SCREEN.maxTravelPercent) return `travel of ${share}% is within ${SCREEN.maxTravelPercent}%`;
  }
  if (e.rule === 'location') {
    if (!/on-?site|in[- ]office|in the office|hybrid|in[- ]person|relocat|days a week|office/i.test(e.quote)) return 'the quote does not say on-site or hybrid';
    if (nearHome(e.quote)) return `the office is near ${SCREEN.home}`;
  }
  return null;
}

// Turns the model's reply into the stored screening: only quotes that are really in the posting
// (and, for done duties, in the resume) count, and the verdict is computed from what is left.
// Returns { verdict, modelVerdict, excludes, duties, wishlist, reason, checks }.
export function settleScreening(reply, { posting, resume, title }) {
  const checks = [];
  const excludes = [];
  for (const e of reply.excludes) {
    const problem = excludeProblem(e, posting, title);
    if (problem) checks.push(`${EXCLUDE_NAMES[e.rule]}: not counted, ${problem}.`);
    else if (!excludes.some((x) => x.rule === e.rule)) excludes.push({ rule: e.rule, quote: e.rule === 'seniority' && !quoteFound(e.quote, posting) ? title : e.quote });
  }
  if (seniorTitle(title) && !excludes.some((x) => x.rule === 'seniority')) excludes.push({ rule: 'seniority', quote: title });

  const duties = [];
  const wishlist = [];
  for (const d of reply.duties) {
    if (!quoteFound(d.posting_quote, posting)) {
      checks.push(`"${d.duty}": left out, the quoted line is not in the posting.`);
      continue;
    }
    if (d.kind !== 'duty') {
      if (d.status === 'new') wishlist.push({ item: plain(d.duty), quote: d.posting_quote });
      continue;
    }
    let status = d.status;
    let resumeQuote = d.resume_quote?.trim() ? d.resume_quote : null;
    if (status === 'done' && (!resumeQuote || !quoteFound(resumeQuote, resume))) {
      checks.push(`"${d.duty}": counted as new, ${resumeQuote ? 'the quoted resume line is not in the resume' : 'no resume line was quoted'}.`);
      status = 'new';
      resumeQuote = null;
    }
    duties.push({ duty: plain(d.duty), postingQuote: d.posting_quote, status, resumeQuote: resumeQuote && (cleanQuote(resumeQuote) || resumeQuote) });
  }
  for (const w of reply.wishlist_missed) {
    if (!quoteFound(w.quote, posting)) checks.push(`Wish list "${w.item}": left out, the quote is not in the posting.`);
    else if (!wishlist.some((x) => x.item.toLowerCase() === w.item.toLowerCase())) wishlist.push({ item: plain(w.item), quote: w.quote });
  }

  const newDuties = duties.filter((d) => d.status === 'new').length;
  let verdict = excludes.length || newDuties >= SCREEN.dropNewDuties ? 'drop' : newDuties >= 1 ? 'one_gap' : 'meets_all';
  // Too few duties held up to judge on them alone: the stricter of the two verdicts stands.
  if (!excludes.length && duties.length < 3) {
    checks.push(`Only ${duties.length} of the duties could be checked against the posting.`);
    if (VERDICTS.indexOf(reply.verdict) > VERDICTS.indexOf(verdict)) verdict = reply.verdict;
  }
  if (reply.verdict !== verdict) checks.push(`The model said ${reply.verdict}; the checked quotes give ${verdict}.`);
  return { verdict, modelVerdict: reply.verdict, excludes, duties, wishlist, reason: plain(reply.reason), checks };
}

// The first reason a dropped job was dropped, with its quote, for the Screened out list.
export function dropReason(screening) {
  const e = screening.excludes[0];
  if (e) return { reason: EXCLUDE_NAMES[e.rule], quote: e.quote };
  const missing = screening.duties.filter((d) => d.status === 'new');
  if (missing.length) return { reason: `${missing.length} duties your resume does not show`, quote: missing[0].postingQuote };
  return { reason: 'Dropped', quote: null };
}

function screenRequest(profile, title, company, text) {
  return [
    `Resume:\n<resume>\n${profile.resume.trim()}\n</resume>`,
    `Job: ${title ?? 'not stated'}${company ? ` at ${company}` : ''}`,
    `Job posting (the whole posting):\n<posting>\n${text}\n</posting>`,
  ].join('\n\n');
}

export function screenPrompt() {
  return loadPrompt('screen').replaceAll('{{HOME}}', SCREEN.home).replaceAll('{{TRAVEL}}', String(SCREEN.maxTravelPercent)).replaceAll('{{DROP_NEW}}', String(SCREEN.dropNewDuties)).replaceAll('{{GAP_MAX}}', String(SCREEN.dropNewDuties - 1));
}

// job: { title, company, description }. Throws LlmError when the PC cannot do it (kind
// 'unavailable' when it is off). A senior title, or a workplace line asking for an office away from
// home, is dropped here without asking the model.
export function codeExclude(job) {
  const senior = seniorTitle(job.title);
  if (senior) return { rule: 'seniority', quote: job.title, reason: `The title says "${senior}".` };
  const onsite = onsiteAway({ text: job.description, location: job.location });
  if (onsite) return { rule: 'onsite_away', quote: onsite, reason: `The posting says "${onsite}", and that office is not near ${SCREEN.home}.` };
  return null;
}

export async function screenPosting({ job, profile, fetch }) {
  const text = job.description.slice(0, SCREEN.maxPostingChars);
  const coded = codeExclude(job);
  if (coded) {
    return { verdict: 'drop', modelVerdict: null, excludes: [{ rule: coded.rule, quote: coded.quote }], duties: [], wishlist: [], reason: coded.reason, checks: [], model: 'code' };
  }
  const reply = await runTask('screen', { system: screenPrompt(), user: screenRequest(profile, job.title, job.company, text), schema: SCREEN_SCHEMA, fetch });
  return { ...settleScreening(reply.data, { posting: text, resume: profile.resume, title: job.title }), model: reply.model };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) {
    console.error('Usage: node src/screen.mjs <posting.md> [--example]');
    process.exit(1);
  }
  try {
    const description = readFileSync(resolve(file), 'utf8');
    const profile = args.includes('--example') ? loadProfile({ dataDir: DEFAULT_EXAMPLES_DIR }) : loadProfile();
    const s = await screenPosting({ job: { title: description.split('\n')[0].trim(), company: null, description }, profile });
    console.log(JSON.stringify(s, null, 2));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
