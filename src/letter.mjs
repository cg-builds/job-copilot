// Cover letter drafts: built only from the resume, the preferences and the job's latest analysis.
// Every factual claim comes back with the resume line that supports it, and is checked here.
// Nothing the model wrote is removed: unsupported claims and style problems become flags for CG.
import { LETTER_MAX_WORDS } from './config.mjs';
import { plain, quoteFound, trimPosting } from './analyze.mjs';
import { loadPrompt, runTask } from './llm/index.mjs';

// A hard cap on what the page may save; the word limit itself is only a style flag.
export const MAX_LETTER_CHARS = 10000;

export const LETTER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['greeting', 'paragraphs', 'sign_off', 'claims'],
  properties: {
    greeting: { type: 'string', minLength: 1 },
    paragraphs: { type: 'array', items: { type: 'string', minLength: 1 } },
    sign_off: { type: 'string', minLength: 1 },
    claims: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['claim', 'resume_quote'],
        properties: {
          claim: { type: 'string', minLength: 1 },
          resume_quote: { type: 'string', minLength: 1 },
        },
      },
    },
  },
};

export function countWords(text) {
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

// Numbers as written ("30+", "4.1", "1,200"), without thousands separators so "1,200" equals "1200".
export function numbersIn(text) {
  return new Set((text.match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) => n.replace(/,(?=\d{3}\b)/g, '')));
}

// Checks that need no model; they run on every draft and every save. Returns flags with source "style".
export function styleFlags(body, maxWords = LETTER_MAX_WORDS) {
  const flags = [];
  const emDashes = (body.match(/—/g) ?? []).length;
  if (emDashes) flags.push({ id: 's-em-dash', source: 'style', kind: 'em_dash', message: `${emDashes} em dash${emDashes > 1 ? 'es' : ''} in the letter. Use a comma, a period or parentheses instead.` });
  const spaced = (body.match(/[^\S\n][-–][^\S\n]/g) ?? []).length;
  if (spaced) flags.push({ id: 's-dash', source: 'style', kind: 'dash', message: `${spaced} dash${spaced > 1 ? 'es' : ''} used as punctuation (" - " or " – "). Use a comma or parentheses instead.` });
  const words = countWords(body);
  if (words > maxWords) flags.push({ id: 's-length', source: 'style', kind: 'length', message: `${words} words, over the ${maxWords} word limit by ${words - maxWords}.` });
  return flags;
}

// Claim checks on a model reply. Returns flags with source "draft"; CG can confirm each one.
export function claimFlags(claims, { resume, posting, body }) {
  const flags = [];
  const add = (kind, fields) => flags.push({ id: `${kind[0]}${flags.filter((f) => f.kind === kind).length + 1}`, source: 'draft', kind, confirmed: false, ...fields });

  for (const c of claims) {
    const claim = plain(c.claim);
    if (!quoteFound(c.resume_quote, resume)) {
      add('claim', { claim, quote: c.resume_quote, message: 'The resume line given for this claim is not in the resume.' });
      continue;
    }
    const quoted = numbersIn(c.resume_quote);
    const extra = [...numbersIn(claim)].filter((n) => !quoted.has(n));
    if (extra.length) add('claim', { claim, quote: c.resume_quote, message: `The number ${extra.join(', ')} is not in the resume line given for it.` });
  }

  // A safety net for facts the model left out of its claims list: every number in the letter must
  // appear in the resume or in the posting (for example the company's own figures).
  const known = new Set([...numbersIn(resume), ...numbersIn(posting)]);
  for (const n of numbersIn(body)) {
    if (!known.has(n)) add('number', { number: n, message: `The number ${n} appears in the letter but not in the resume or the posting.` });
  }
  return flags;
}

// After CG edits the letter: draft flags are kept, style flags are redone. confirmedIds, when given,
// is the full list of draft flags CG has confirmed (unticking one takes the confirmation back).
export function recheckFlags(flags, body, confirmedIds) {
  const confirmed = confirmedIds && new Set(confirmedIds);
  const kept = flags
    .filter((f) => f.source === 'draft')
    .map((f) => (confirmed && f.kind !== 'note' ? { ...f, confirmed: confirmed.has(f.id) } : f));
  return [...kept, ...styleFlags(body)];
}

// The name for the signature: the resume's first "# Name" heading, so the model cannot get it wrong.
export function resumeName(resume) {
  return /^#\s+(.+?)\s*$/m.exec(resume)?.[1] ?? '';
}

function letterRequest(profile, job, analysis, postingText) {
  const f = analysis.fields;
  const title = f.title || job.title || 'not stated';
  const company = f.company || job.company || 'not stated';
  const reqs = analysis.requirements.map((r) => {
    const line = r.evidence && r.evidenceFound ? ` (resume line: "${r.evidence}")` : '';
    return `- [${r.status}] ${r.requirement}${line}`;
  });
  return [
    `Resume:\n<resume>\n${profile.resume.trim()}\n</resume>`,
    `Preferences (for context only; never mention salary or dealbreakers):\n<preferences>\n${JSON.stringify(profile.preferences, null, 2)}\n</preferences>`,
    `Job: ${title}\nCompany: ${company}`,
    `Analysis of the fit:\nSummary: ${analysis.summary}\nRequirements:\n${reqs.join('\n') || '(none listed)'}\nGaps (do not claim these): ${analysis.gaps.join('; ') || 'none'}`,
    `Job posting:\n<posting>\n${postingText}\n</posting>`,
  ].join('\n\n');
}

// job is getJob(); analysis is latestAnalysis(). provider and fetch are as in runTask.
// Returns { body, flags, model }.
export async function draftLetter({ profile, job, analysis, provider, fetch }) {
  const posting = trimPosting(job.description).text;
  const reply = await runTask('letter', {
    system: loadPrompt('letter'),
    user: letterRequest(profile, job, analysis, posting),
    schema: LETTER_SCHEMA,
    provider,
    fetch,
  });
  const { greeting, paragraphs, sign_off: signOff, claims } = reply.data;

  // CG never wants em dashes: the model's own are turned into commas, and that is noted.
  const parts = [greeting, ...paragraphs, signOff].map((p) => p.trim());
  const replaced = parts.reduce((n, p) => n + (p.match(/—/g) ?? []).length, 0);
  const [hello, ...rest] = parts.map(plain);
  const bye = rest.pop();
  const name = resumeName(profile.resume);
  const body = [hello, ...rest, name ? `${bye}\n${name}` : bye].join('\n\n');

  const flags = [
    ...claimFlags(claims, { resume: profile.resume, posting, body }),
    ...styleFlags(body),
  ];
  if (replaced) flags.push({ id: 'd-em-dash', source: 'draft', kind: 'note', confirmed: true, message: `The model used ${replaced} em dash${replaced > 1 ? 'es' : ''}; replaced with commas.` });
  return { body, flags, model: reply.model };
}
