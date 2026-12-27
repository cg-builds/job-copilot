// Resume editor engine: rule checks that need no model, a model review that suggests a rewrite for
// each weak line (with a question for CG when a rewrite needs a fact), a second pass that uses CG's
// answers, and a fact guard so no rewrite brings in a number or name the resume and answers lack.
// Rules come from the Harvard FAS resume guides and Indeed's resume advice (see SPEC.md, Milestone 8).
//
// Try it: node src/resume-review.mjs <resume.md> [--claude]
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanQuote, plain, quoteFound } from './analyze.mjs';
import { RESUME, TASKS } from './config.mjs';
import { countWords, numbersIn } from './letter.mjs';
import { claudeAvailable, loadPrompt, mayUseClaude, runTask } from './llm/index.mjs';

// job_keyword marks a suggestion that asks about a requirement of the target job.
export const REVIEW_RULES = ['action_verb', 'result', 'passive', 'pronoun', 'clarity', 'length', 'grammar', 'format', 'skills', 'job_keyword', 'other'];

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'suggestions'],
  properties: {
    summary: { type: 'string', minLength: 1 },
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['section', 'original', 'problem', 'rule', 'action', 'rewrite', 'question'],
        properties: {
          section: { type: 'string' },
          original: { type: 'string', minLength: 1 },
          problem: { type: 'string', minLength: 1 },
          rule: { type: 'string', enum: REVIEW_RULES },
          action: { type: 'string', enum: ['rewrite', 'remove'] },
          rewrite: { type: 'string' },
          question: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
        },
      },
    },
  },
};

export const REVISE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['rewrites'],
  properties: {
    rewrites: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'rewrite'],
        properties: {
          id: { type: 'string', minLength: 1 },
          rewrite: { type: 'string', minLength: 1 },
        },
      },
    },
  },
};

export const MAX_ANSWER_CHARS = 500;
// Answers that say the job seeker has not done it ("no", "never", "I haven't").
const NEGATIVE_ANSWER = /^\s*(?:no|nope|never|not|none|n\/a|i have not|i haven'?t|i've never|i have never)\b/i;
export const MAX_REVISE_ITEMS = 50;

// ---- Reading the resume ----

const BULLET = /^\s*(?:[-*+•▪◦●]|\d{1,2}[.)])\s+/;
const MD_HEADING = /^\s*(#{1,6})\s+/;
// Pasted plain text often marks sections with short lines in capitals, such as "WORK EXPERIENCE".
const CAPS_HEADING = /^[A-Z][A-Z &/]{2,40}$/;
const EXPERIENCE_LIKE = /experience|employment|work|career|leadership|activities|volunteer|projects?|internships?/i;

// One entry per line: { n (1-based), raw, kind (heading, bullet, text or blank), level, text, section }.
// text is the line without its Markdown markers. Lines above the first section heading (name and
// contact details) have section ''.
export function parseResume(resume) {
  let section = '';
  let first = true;
  return resume.replace(/\r\n?/g, '\n').split('\n').map((raw, i) => {
    const trimmed = raw.trim();
    const heading = MD_HEADING.exec(raw);
    let kind = 'text';
    let level = 0;
    if (!trimmed) kind = 'blank';
    else if (heading) [kind, level] = ['heading', heading[1].length];
    else if (BULLET.test(raw)) kind = 'bullet';
    // A name in capitals on the first line is the title, like "# Name" in Markdown.
    else if (CAPS_HEADING.test(trimmed) && trimmed.split(/\s+/).length <= 4) [kind, level] = ['heading', first ? 1 : 2];
    if (trimmed) first = false;
    const text = kind === 'bullet' ? cleanQuote(raw.replace(BULLET, '')) : cleanQuote(trimmed);
    if (kind === 'heading' && level === 2) section = text;
    return { n: i + 1, raw, kind, level, text, section };
  });
}

// ---- Rule checks (no model) ----

// Action verbs by Harvard's categories (leadership, communication, research, technical, teaching,
// quantitative, creative, helping, organizational), in their base form. Past tense ("-ed") is
// accepted too, plus the irregular past forms listed here.
const VERBS = new Set(
  `lead manage spearhead direct oversee supervise coordinate organize plan run chair head mentor coach train teach guide
  present draft write edit negotiate publish communicate author document translate advise consult partner collaborate
  analyze investigate survey research evaluate test measure assess review audit model prototype forecast budget calculate
  design build develop engineer program code implement optimize automate deploy migrate integrate configure maintain debug
  fix refactor ship launch create produce establish found introduce pioneer redesign rebuild rewrite modernize upgrade install
  reduce cut increase grow improve raise save streamline simplify standardize scale secure monitor accelerate boost lower
  shorten speed enable deliver achieve win earn expand convert resolve support serve host start set prepare compile process
  schedule track report update administer recruit hire onboard own drive facilitate moderate curate illustrate compose perform
  select source purchase sell handle answer`.split(/\s+/),
);
const IRREGULAR_PAST = new Set('led built wrote ran cut taught drove made won grew set began oversaw sold brought held kept chose gave took spoke found rebuilt rewrote undertook'.split(' '));

export function isActionVerb(word) {
  const w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (w.length < 2) return false;
  if (VERBS.has(w) || IRREGULAR_PAST.has(w)) return true;
  if (/ed$/.test(w) && w.length > 4) return true;
  return (/s$/.test(w) && VERBS.has(w.slice(0, -1))) || (/es$/.test(w) && VERBS.has(w.slice(0, -2)));
}

const PRONOUN = /(?<![\p{L}\p{N}])(I|[Mm]e|[Mm]y|[Mm]yself|[Ww]e|[Oo]urs?|us)(?![\p{L}\p{N}])/u;
const PASSIVE = /\b(responsible for|duties (?:included|include|were)|tasked with|in charge of|involved in|worked on|participated in|helped (?:with|to)|assisted (?:with|in))\b/i;
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const DATE = `(?:${MONTH}\\s+\\d{4}|\\d{1,2}\\/\\d{4}|\\d{4})`;
const DATE_RANGE = new RegExp(`(${DATE})\\s*(to|until|through|-|–|—)\\s*(${DATE}|present|current|now|today)`, 'i');
const DATE_FIRST = new RegExp(`^\\(?(?:${MONTH}\\s+\\d{4}|\\d{1,2}\\/\\d{2,4}|\\d{4})\\b`, 'i');
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const PHONE = /\+?\d[\d\s().-]{8,}\d/g;
const PERSONAL = /\b(date of birth|DOB|birth ?date|age\s*:|gender\s*:|marital status|nationality\s*:|religion\s*:|headshot)|!\[[^\]]*\]\(/i;
const REFERENCES = /^references\b|references (?:are )?available/i;
const SPACED_DASH = /(?<=[^\d\s])\s[-–]\s|\s[-–]\s(?=[^\d\s])/;

function hasPhone(text) {
  return (text.match(PHONE) ?? []).some((m) => m.replace(/\D/g, '').length >= 10);
}

function dateStyle(date) {
  if (/^\d{1,2}\//.test(date)) return 'numeric';
  return /^\d{4}$/.test(date) ? 'year' : 'month';
}

// Returns [{ id, rule, severity ('fix' or 'tip'), line, lines?, text, message }], in line order,
// with whole-resume issues (line null) first.
export function checkResume(resume) {
  const lines = parseResume(resume);
  const body = lines.filter((l) => l.section && l.kind !== 'blank');
  const general = [];
  const issues = [];
  const add = (rule, severity, line, message, extra = {}) =>
    issues.push({ id: `${rule}-${line.n}`, rule, severity, line: line.n, text: line.text, message, ...extra });

  if (!EMAIL.test(resume)) general.push({ id: 'contact_email', rule: 'contact_email', severity: 'fix', line: null, text: null, message: 'No email address found. Put it at the top with your phone number.' });
  if (!hasPhone(resume)) general.push({ id: 'contact_phone', rule: 'contact_phone', severity: 'fix', line: null, text: null, message: 'No phone number found. Put it at the top with your email.' });
  const words = countWords(lines.map((l) => l.text).join(' '));
  if (words > RESUME.maxWords) general.push({ id: 'length', rule: 'length', severity: 'tip', line: null, text: null, message: `${words} words. Most resumes fit on 1 to 2 pages, about 400 to ${RESUME.maxWords} words; cut what does not help for this kind of job.` });

  const verbs = new Map();
  const ranges = [];
  for (const line of body) {
    const raw = line.kind === 'bullet' ? line.raw.replace(BULLET, '') : line.raw;
    if (line.raw.includes('—')) add('em_dash', 'fix', line, 'Em dash. Use a comma, a period or parentheses instead.');
    else if (SPACED_DASH.test(raw)) add('dash', 'fix', line, 'Dash used as punctuation. Use a comma or parentheses instead.');
    if (PERSONAL.test(line.raw)) add('personal', 'fix', line, 'Personal details such as a photo, age or gender do not belong on a resume.');
    // One flag per references section: on its heading, or on the line when there is no heading.
    if (REFERENCES.test(line.text) && (line.kind === 'heading' || !/^references/i.test(line.section))) add('references', 'fix', line, 'Leave references off the resume; give them when an employer asks.');

    const range = DATE_RANGE.exec(line.text);
    if (range) ranges.push({ line, start: range[1], sep: /^(?:to|until|through)$/i.test(range[2]) ? 'to' : 'dash', end: range[3] });
    if (line.kind === 'heading') continue;

    if (DATE_FIRST.test(line.text)) add('date_first', 'fix', line, 'Starts with a date. Lead with what you did and put dates with the job title.');
    const pronoun = PRONOUN.exec(line.text);
    if (pronoun) add('pronoun', 'fix', line, `Uses "${pronoun[1]}". Resumes leave out personal pronouns: start with the action.`);
    const passive = PASSIVE.exec(line.text);
    if (passive) add('passive', 'fix', line, `"${passive[1]}" is passive. Say what you did, starting with an action verb.`);

    if (line.kind !== 'bullet') continue;
    const n = countWords(line.text);
    if (n > RESUME.maxBulletWords) add('long_bullet', 'fix', line, `${n} words. Keep a bullet to one or two lines, at most about ${RESUME.maxBulletWords} words.`);
    // Project bullets often start with a name and a colon ("Grant Helper: a small tool..."); those are fine.
    if (!EXPERIENCE_LIKE.test(line.section) || /^[^:]{1,40}:\s/.test(line.text)) continue;
    const first = line.text.split(/\s+/)[0];
    if (isActionVerb(first)) {
      const verb = first.toLowerCase().replace(/[^a-z]/g, '');
      verbs.set(verb, [...(verbs.get(verb) ?? []), line]);
    } else if (!pronoun && !passive) {
      add('action_verb', 'fix', line, `Starts with "${first}". Start with an action verb such as Built, Led or Cut.`);
    }
    if (!/\d/.test(line.text)) add('result', 'tip', line, 'No number or result. If you know the scale or the outcome (how many, how much, how fast), add it.');
  }

  for (const [verb, uses] of verbs) {
    if (uses.length < 3) continue;
    const word = uses[0].text.split(/\s+/)[0].replace(/[^\p{L}]/gu, '');
    add('repeated_verb', 'tip', uses[0], `"${word}" starts ${uses.length} bullets (lines ${uses.map((l) => l.n).join(', ')}). Vary the verbs.`, { lines: uses.map((l) => l.n), id: `repeated_verb-${verb}` });
  }

  const styles = new Set(ranges.flatMap((r) => [dateStyle(r.start), ...(/\d/.test(r.end) ? [dateStyle(r.end)] : [])]));
  const seps = new Set(ranges.map((r) => r.sep));
  if (styles.size > 1 || seps.size > 1) {
    const first = ranges.find((r) => dateStyle(r.start) !== dateStyle(ranges[0].start) || r.sep !== ranges[0].sep) ?? ranges[0];
    add('date_format', 'fix', first.line, 'Dates are written in more than one way. Pick one style (for example "2019 to 2021") and use it everywhere.', { lines: ranges.map((r) => r.line.n) });
  }
  const bySection = Map.groupBy(ranges, (r) => r.line.section);
  for (const list of bySection.values()) {
    for (let i = 1; i < list.length; i++) {
      const year = (r) => Number(/\d{4}/.exec(r.start)[0]);
      const oldestAbove = Math.min(...list.slice(0, i).map(year));
      if (year(list[i]) > oldestAbove) add('date_order', 'fix', list[i].line, `Starts in ${year(list[i])} but is listed below an entry from ${oldestAbove}. List entries newest first.`);
    }
  }

  issues.sort((a, b) => a.line - b.line);
  return [...general, ...issues];
}

// ---- Privacy: what Claude may see ----

const STREET = /\b\d{1,6}\s+(?:[A-Z][\w.]*\s+){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Lane|Ln|Drive|Dr|Boulevard|Blvd|Court|Ct|Way|Place|Pl)\b\.?/g;
const LINK = /\b(?:https?:\/\/)?(?:www\.)?[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}(?:\/\S*)?/gi;
export const REDACTION = /\[(?:name|email|phone|address|link)\]/;

// Name, email, phone, street address and the links in the contact lines, replaced by [name], [email],
// [phone], [address] and [link] (Harvard: remove personal information before using an AI tool).
export function redactContact(resume) {
  const lines = parseResume(resume);
  const name = lines.find((l) => l.kind === 'heading' && l.level === 1)?.text;
  const out = lines.map((l) => {
    let text = l.raw
      .replace(new RegExp(EMAIL.source, 'g'), '[email]')
      .replace(PHONE, (m) => (m.replace(/\D/g, '').length >= 10 ? '[phone]' : m))
      .replace(STREET, '[address]');
    if (!l.section) text = text.replace(LINK, '[link]');
    return text;
  });
  let text = out.join('\n');
  if (name && name.length >= 3) text = text.replaceAll(name, '[name]');
  return text;
}

// ---- The fact guard ----

// Placeholders the model leaves for CG to fill in, such as "[number]" or a longer
// "[search or retrieval feature if applicable]". Markdown links are not placeholders.
const PLACEHOLDER = /\[[a-z][a-z0-9 ,/'.+#()-]{1,60}\](?!\()/gi;

export function placeholdersIn(text) {
  return [...new Set(text.match(PLACEHOLDER) ?? [])];
}

function mentions(source, term) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu').test(source);
}

// Names a rewrite may not bring in on its own: words with a capital letter (tools, employers,
// products) or a symbol such as .js or C#. The first word of each sentence is skipped.
function termsIn(text) {
  const terms = [];
  const re = /[\p{L}\p{N}][\p{L}\p{N}.+#&'-]*[\p{L}\p{N}+#]/gu;
  let m;
  while ((m = re.exec(text))) {
    const before = text.slice(0, m.index);
    if (!before.trim() || /[.!?:;]\s*$/.test(before)) continue;
    const word = m[0].replace(/'s$/, '').replace(/\.$/, '');
    if (/\p{Lu}/u.test(word) || (/[.+#]/.test(word) && /\p{L}/u.test(word))) terms.push(word);
  }
  return [...new Set(terms)];
}

// Flags for a rewrite: numbers and names not found in any of the sources (the resume and CG's
// answers), and placeholders still waiting for an answer. Each flag is { kind, value, message }.
export function factFlags(rewrite, sources) {
  const source = sources.join('\n');
  const text = rewrite.replace(PLACEHOLDER, ' ');
  const known = numbersIn(source);
  const flags = [];
  for (const n of numbersIn(text)) {
    if (!known.has(n)) flags.push({ kind: 'number', value: n, message: `The number ${n} is not in your resume or your answers.` });
  }
  for (const t of termsIn(text)) {
    if (!/^\d/.test(t) && !mentions(source, t)) flags.push({ kind: 'term', value: t, message: `"${t}" is not in your resume or your answers.` });
  }
  return flags;
}

// The line a model quote points to: an exact match first, then the first line that contains it.
function findLine(lines, quote) {
  const candidates = lines.filter((l) => l.kind !== 'blank' && quoteFound(quote, l.raw));
  return candidates.find((l) => quoteFound(l.text, quote)) ?? candidates[0] ?? null;
}

// Plain text without em dashes; returns the text and whether any were replaced.
function noEmDash(text) {
  const out = plain(text.trim());
  return [out, out !== text.trim()];
}

// ---- Input checks ----

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

// A plain-words problem with a resume CG pasted or picked, or null when it can be reviewed.
export function resumeProblem(resume) {
  if (typeof resume !== 'string') return 'The resume must be text.';
  if (!resume.trim()) return 'The resume is empty. Paste it or pick a .txt or .md file.';
  if (resume.length > RESUME.maxChars) return `The resume is ${resume.length.toLocaleString('en-US')} characters; the limit is ${RESUME.maxChars.toLocaleString('en-US')}.`;
  if (CONTROL.test(resume.replace(/\r/g, ''))) return 'The resume contains control characters. Is it a text file? Word and PDF files need to be saved as .txt or pasted.';
  return null;
}

function providerFor(task, provider) {
  return provider ?? TASKS[task].provider;
}

// What the review needs from an analyzed job: its title and company, and the requirements the
// analysis found missing or only partly met. job is getJob(); analysis is latestAnalysis().
export function jobTarget(job, analysis) {
  const f = analysis?.fields ?? {};
  return {
    id: job.id,
    title: f.title || job.title || 'not stated',
    company: f.company || job.company || null,
    gaps: (analysis?.requirements ?? []).filter((r) => r.status !== 'met').map(({ requirement, kind, status }) => ({ requirement, kind, status })),
  };
}

function reviewRequest(sent, issues, target) {
  const hints = issues.map((i) => `- ${i.line ? `line ${i.line} ("${i.text}")` : 'whole resume'}: ${i.message}`);
  const parts = [`Resume:\n<resume>\n${sent.trim()}\n</resume>`, `Rule checks found by a program (hints only):\n${hints.join('\n') || '(none)'}`];
  if (target) {
    const gaps = target.gaps.map((g) => `- [${g.status}, ${g.kind === 'nice' ? 'nice to have' : 'required'}] ${g.requirement}`);
    parts.push(
      `Target job: ${target.title}${target.company ? ` at ${target.company}` : ''}\nRequirements the resume does not fully show yet (ask about them, never add them):\n${gaps.join('\n') || '(none: the resume already shows every requirement)'}`,
    );
  }
  return parts.join('\n\n');
}

// ---- Model review ----

// provider, fetch and apiKey are as in runTask; target, from jobTarget(), tailors the review to a
// job. Returns { issues, summary, suggestions, dropped, notes, model, redacted, job }. Each
// suggestion is { id, section, line, original, quote, problem, rule, action ('rewrite' or
// 'remove'), rewrite, question, placeholders, flags }; dropped counts suggestions whose line is not
// in the resume. A remove suggestion has an empty rewrite and no question. job is { id, title,
// company } of the target, or null.
export async function reviewResume({ resume, provider, fetch, apiKey, target }) {
  const problem = resumeProblem(resume);
  if (problem) throw new Error(problem);
  const text = resume.replace(/\r\n?/g, '\n');
  const issues = checkResume(text);
  const redacted = mayUseClaude(providerFor('resumeReview', provider), { apiKey });
  const sent = redacted ? redactContact(text) : text;

  const reply = await runTask('resumeReview', {
    system: loadPrompt('resume-review'),
    user: reviewRequest(sent, issues, target),
    schema: REVIEW_SCHEMA,
    provider,
    fetch,
    apiKey,
  });

  const lines = parseResume(text);
  const suggestions = [];
  const notes = [];
  let dropped = 0;
  for (const s of reply.data.suggestions) {
    const line = REDACTION.test(s.original) || !quoteFound(s.original, sent) ? null : findLine(lines, s.original);
    const remove = s.action === 'remove';
    const [rewrite, hadDash] = remove ? ['', false] : noEmDash(s.rewrite);
    if (!line || !line.section) {
      dropped++;
      continue;
    }
    // A rewrite that is empty or the same as the line suggests nothing.
    if (!remove && (!rewrite || (quoteFound(rewrite, line.text) && quoteFound(line.text, rewrite)))) continue;
    const id = `r${suggestions.length + 1}`;
    if (hadDash) notes.push(`${id}: the model used an em dash; replaced with a comma.`);
    suggestions.push({
      id,
      section: s.section || line.section,
      line: line.n,
      original: line.text,
      quote: s.original,
      problem: plain(s.problem),
      rule: s.rule,
      action: remove ? 'remove' : 'rewrite',
      rewrite,
      question: !remove && s.question ? plain(s.question) : null,
      placeholders: placeholdersIn(rewrite),
      flags: factFlags(rewrite, [text]),
    });
  }
  const job = target ? { id: target.id, title: target.title, company: target.company } : null;
  return { issues, summary: plain(reply.data.summary), suggestions, dropped, notes, model: reply.model, redacted, job };
}

// ---- Second pass with CG's answers ----

// A plain-words problem with the items CG sends back, or null. Each item is
// { id, original, rewrite, question, answer }.
export function reviseProblem(items) {
  if (!Array.isArray(items) || !items.length) return 'Answer at least one question first.';
  if (items.length > MAX_REVISE_ITEMS) return `At most ${MAX_REVISE_ITEMS} answers at a time.`;
  const ids = new Set();
  for (const item of items) {
    const fields = ['id', 'original', 'rewrite', 'question', 'answer'];
    if (typeof item !== 'object' || item === null || !fields.every((f) => typeof item[f] === 'string')) return 'Each answer needs id, original, rewrite, question and answer as text.';
    if (ids.has(item.id)) return `The suggestion ${item.id} is listed twice.`;
    ids.add(item.id);
    if (!item.answer.trim()) return `The answer for ${item.id} is empty. Answer it or skip that suggestion.`;
    if (item.answer.length > MAX_ANSWER_CHARS) return `The answer for ${item.id} is longer than ${MAX_ANSWER_CHARS} characters.`;
    if (CONTROL.test(item.answer)) return `The answer for ${item.id} contains control characters.`;
  }
  return null;
}

// Returns { rewrites: [{ id, rewrite, placeholders, flags }], notes, model }. A line the model left
// out keeps CG's draft and gets a "missing" flag. Facts are checked against the resume and that
// item's answer only.
export async function reviseSuggestions({ resume, items, provider, fetch, apiKey }) {
  const problem = resumeProblem(resume) ?? reviseProblem(items);
  if (problem) throw new Error(problem);
  const text = resume.replace(/\r\n?/g, '\n');
  const sent = mayUseClaude(providerFor('resumeRevise', provider), { apiKey }) ? redactContact(text) : text;
  const payload = items.map(({ id, original, rewrite, question, answer }) => ({ id, original, rewrite, question, answer: answer.trim() }));

  const reply = await runTask('resumeRevise', {
    system: loadPrompt('resume-revise'),
    user: `Resume:\n<resume>\n${sent.trim()}\n</resume>\n\nItems:\n${JSON.stringify(payload, null, 2)}`,
    schema: REVISE_SCHEMA,
    provider,
    fetch,
    apiKey,
  });

  const byId = new Map(reply.data.rewrites.map((r) => [r.id, r.rewrite]));
  const notes = [];
  const rewrites = payload.map((item) => {
    if (!byId.has(item.id)) {
      return { id: item.id, rewrite: item.rewrite, placeholders: placeholdersIn(item.rewrite), flags: [{ kind: 'missing', value: item.id, message: 'The model did not return this line. Edit it yourself or try again.' }] };
    }
    const [rewrite, hadDash] = noEmDash(byId.get(item.id));
    if (hadDash) notes.push(`${item.id}: the model used an em dash; replaced with a comma.`);
    // "No, I have not used Docker" names Docker but is no evidence for it, so a "no" answer is not a source.
    const sources = NEGATIVE_ANSWER.test(item.answer) ? [text] : [text, item.answer];
    return { id: item.id, rewrite, placeholders: placeholdersIn(rewrite), flags: factFlags(rewrite, sources) };
  });
  return { rewrites, notes, model: reply.model };
}

// ---- Applying accepted edits ----

function editProblem(text) {
  if (!text) return 'The new line is empty.';
  if (/\n/.test(text) || CONTROL.test(text)) return 'The new line must be a single line of text.';
  const holes = placeholdersIn(text);
  if (holes.length) return `Still has ${holes.join(', ')}. Answer the question or edit the line first.`;
  return null;
}

// edits: [{ id, line, original, text, remove }] where line and original come from a suggestion and
// text is what CG accepted; remove: true deletes the line instead. Each line keeps its indent and
// bullet marker. Returns { text, applied: [ids], problems: [{ id, message }] }; an edit with a
// problem is left out and the rest still apply.
export function applySuggestions(resume, edits) {
  const rows = resume.replace(/\r\n?/g, '\n').split('\n');
  const lines = parseResume(resume);
  const changed = new Set();
  const applied = [];
  const problems = [];

  for (const e of edits) {
    const text = typeof e.text === 'string' ? e.text.trim() : '';
    const atLine = lines[e.line - 1];
    const line = atLine && atLine.kind !== 'blank' && quoteFound(e.original, atLine.raw) ? atLine : findLine(lines, e.original ?? '');
    const problem =
      (e.remove === true ? null : editProblem(text)) ??
      (!line ? 'That line is no longer in the resume.' : changed.has(line.n) ? `Line ${line.n} was already changed by another suggestion.` : null);
    if (problem) {
      problems.push({ id: e.id, message: problem });
      continue;
    }

    const prefix = line.kind === 'bullet' ? BULLET.exec(line.raw)[0] : line.kind === 'heading' ? MD_HEADING.exec(line.raw)?.[0] ?? '' : /^\s*/.exec(line.raw)[0];
    rows[line.n - 1] = e.remove === true ? null : prefix + text;
    changed.add(line.n);
    applied.push(e.id);
  }
  return { text: rows.filter((r) => r !== null).join('\n'), applied, problems };
}

// ---- Command line ----

function printReview(r) {
  console.log(`\n${r.summary}\n`);
  if (r.issues.length) {
    console.log('Rule checks:');
    for (const i of r.issues) console.log(`  [${i.severity}] ${i.line ? `line ${i.line}: ` : ''}${i.message}`);
  }
  console.log(`\nSuggestions (${r.suggestions.length}):`);
  for (const s of r.suggestions) {
    console.log(`\n  ${s.id}, line ${s.line} (${s.rule}): ${s.problem}`);
    console.log(`    was: ${s.original}`);
    console.log(`    now: ${s.action === 'remove' ? '(remove this line)' : s.rewrite}`);
    if (s.question) console.log(`    question: ${s.question}`);
    for (const f of s.flags) console.log(`    check: ${f.message}`);
  }
  if (r.dropped) console.log(`\n${r.dropped} suggestion${r.dropped > 1 ? 's were' : ' was'} dropped: the quoted line is not in the resume.`);
  for (const n of r.notes) console.log(`Note: ${n}`);
  console.log(`\nModel: ${r.model}${r.redacted ? ' (contact details removed before sending)' : ''}`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) {
    console.error('Usage: node src/resume-review.mjs <resume.md> [--claude]');
    process.exit(1);
  }
  if (args.includes('--claude') && !claudeAvailable()) {
    console.error('--claude needs ANTHROPIC_API_KEY to be set.');
    process.exit(1);
  }
  try {
    const resume = readFileSync(resolve(file), 'utf8').replace(/^﻿/, '');
    printReview(await reviewResume({ resume, provider: args.includes('--claude') ? 'claude' : undefined }));
  } catch (err) {
    console.error(`\n${err.message}`);
    if (err.raw) console.error(`\nRaw model reply:\n${err.raw}`);
    process.exitCode = 1;
  }
}
