// Job analysis: trim boilerplate, extract structured fields, score fit with per-requirement evidence,
// then check the model's quotes against the posting and the resume so nothing is guessed silently.
//
// Try it: node src/analyze.mjs <posting.md> [--claude] [--example] [--no-save]
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addJob, openDb, saveAnalysis } from './db.mjs';
import { claudeAvailable, loadPrompt, runTask } from './llm/index.mjs';
import { firstMatch, titleMatch } from './match.mjs';
import { DEFAULT_EXAMPLES_DIR, loadProfile } from './profile.mjs';

// About 4,000 tokens: enough for any real posting once boilerplate is gone.
export const MAX_POSTING_CHARS = 16000;

const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const textList = { type: 'array', items: { type: 'string', minLength: 1 } };

export const EXTRACT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'title',
    'company',
    'location',
    'remote',
    'salary_text',
    'salary_min',
    'salary_max',
    'salary_period',
    'required_skills',
    'nice_to_haves',
    'years_experience',
    'track',
  ],
  properties: {
    title: { type: 'string', minLength: 1 },
    company: nullable({ type: 'string' }),
    location: nullable({ type: 'string' }),
    remote: nullable({ type: 'string', enum: ['remote', 'hybrid', 'onsite'] }),
    salary_text: nullable({ type: 'string' }),
    salary_min: nullable({ type: 'number', minimum: 0 }),
    salary_max: nullable({ type: 'number', minimum: 0 }),
    salary_period: nullable({ type: 'string', enum: ['year', 'hour'] }),
    required_skills: textList,
    nice_to_haves: textList,
    years_experience: nullable({ type: 'number', minimum: 0, maximum: 50 }),
    track: { type: 'string', enum: ['ai', 'wordpress'] },
  },
};

export const SCORE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['requirements', 'fit_score', 'summary', 'gaps'],
  properties: {
    requirements: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['requirement', 'kind', 'status', 'evidence', 'note'],
        properties: {
          requirement: { type: 'string', minLength: 1 },
          kind: { type: 'string', enum: ['required', 'nice'] },
          status: { type: 'string', enum: ['met', 'partly', 'missing'] },
          evidence: nullable({ type: 'string' }),
          note: { type: 'string' },
        },
      },
    },
    fit_score: { type: 'integer', minimum: 0, maximum: 100 },
    summary: { type: 'string', minLength: 1 },
    gaps: textList,
  },
};

// Sections and paragraphs that rarely help judge fit. Anything that mentions pay is always kept.
const BOILERPLATE_HEADING =
  /\b(benefits|perks|what we offer|equal (employment )?opportunit(y|ies)|eeo|accommodations?|privacy|e-verify|disclaimer)\b/i;
const BOILERPLATE_PARAGRAPH =
  /equal (employment )?opportunity|without regard to (race|age|sex)|reasonable accommodation|e-verify|protected veteran|applicant privacy/i;
const PAY =
  /\b(salary|compensation|pay range|base pay|wages?|per year|per hour|annually)\b|\$\s?\d[\d,.]*\s*k?\s*(to|-|–)\s*\$?\s?\d/i;

function isHeading(line) {
  const plain = line.replace(/[*_#]/g, '').trim();
  if (/^#{1,6}\s+\S/.test(line)) return true;
  if (plain.length === 0 || plain.length > 70) return false;
  if (/:$/.test(plain)) return true;
  return !/[.!?,;:]$/.test(plain) && /^[A-Z0-9]/.test(plain) && plain.split(/\s+/).length <= 8;
}

// Returns { text, removed: [section names], truncated }.
export function trimPosting(posting, maxChars = MAX_POSTING_CHARS) {
  const blocks = posting
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  const kept = [];
  const removed = new Set();
  let dropping = false;

  for (const block of blocks) {
    const first = block.split('\n')[0].replace(/[*_#]/g, '').trim();
    if (isHeading(first)) dropping = BOILERPLATE_HEADING.test(first);
    const boilerplate = dropping || BOILERPLATE_PARAGRAPH.test(block);
    if (boilerplate && !PAY.test(block)) {
      removed.add(dropping ? first.replace(/:$/, '') : 'Equal opportunity and legal text');
      continue;
    }
    kept.push(block);
  }

  let text = kept.length ? kept.join('\n\n') : posting.trim();
  const truncated = text.length > maxChars;
  if (truncated) text = text.slice(0, maxChars);
  return { text, removed: [...removed], truncated };
}

// Lowercase, plain quotes and dashes, no Markdown markers or bullets, single spaces.
function normalize(text) {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function quoteFound(quote, source) {
  const q = normalize(quote ?? '');
  return q.length >= 3 && normalize(source).includes(q);
}

// Hybrid and on-site jobs only count inside the area of preferences.location.hybridNear: its last
// part ("NY" in "Hyde Park, NY"), written as that name or one of the other names listed here.
const AREA_NAMES = { NY: ['NY', 'NYC', 'New York'] };
const OUT_OF_AREA_MAX_SCORE = 40;

export function hybridArea(preferences) {
  return preferences.location.hybridNear?.split(',').at(-1).trim() || null;
}

// true or false, or null when hybridNear is not set or there is no location to check.
export function inHybridArea(location, preferences) {
  const area = hybridArea(preferences);
  if (!area || !location) return null;
  const names = AREA_NAMES[area.toUpperCase()] ?? [area];
  return names.some((name) => new RegExp(`(^|[^\\p{L}])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'iu').test(location));
}

// A hybrid or on-site job outside the area is capped and its first gap says why. With no location
// stated, CG is asked to check it instead.
function applyAreaRule(fields, preferences, fitScore, gaps, checks) {
  if (!['hybrid', 'onsite'].includes(fields.remote)) return { fitScore, gaps };
  const kind = fields.remote === 'hybrid' ? 'Hybrid' : 'On-site';
  const inArea = inHybridArea(fields.location, preferences);
  if (inArea === null && hybridArea(preferences)) checks.push(`${kind} job with no location stated: check that it is in ${hybridArea(preferences)}.`);
  if (inArea !== false) return { fitScore, gaps };
  return { fitScore: Math.min(fitScore, OUT_OF_AREA_MAX_SCORE), gaps: [`${kind} job outside ${hybridArea(preferences)}`, ...gaps] };
}

// The score leans mainly on the job title (preferences.targetTitles), not on tool names in the
// posting. A title that matches a target lands between 50 and 100, with the model's score deciding
// where; any other title is capped below every match. An excluded title (Senior, Staff...) is capped
// lower still. With no target titles set, only the excluded-title cap applies.
export const TITLE_MISS_MAX_SCORE = 45;
export const EXCLUDED_TITLE_MAX_SCORE = 20;

export function applyTitleRule(title, preferences, fitScore, gaps) {
  const excluded = firstMatch(title ?? '', preferences.excludeTitles ?? []);
  if (excluded) return { fitScore: Math.min(fitScore, EXCLUDED_TITLE_MAX_SCORE), gaps: [`Job title says "${excluded}", which you skip`, ...gaps] };
  const targets = preferences.targetTitles ?? [];
  if (!targets.length) return { fitScore, gaps };
  if (titleMatch(title, targets)) return { fitScore: Math.round(50 + fitScore / 2), gaps };
  return { fitScore: Math.min(fitScore, TITLE_MISS_MAX_SCORE), gaps: ['Job title is not one of your target roles', ...gaps] };
}

// A posting whose stated top pay is under preferences.salaryFloor is capped and says so first.
// Hourly pay counts as 2,080 hours a year. A range that reaches the floor ($92K to $140K with a
// $100K floor) is not capped.
export const BELOW_FLOOR_MAX_SCORE = 40;
const HOURS_A_YEAR = 2080;

export function applySalaryRule(fields, preferences, fitScore, gaps) {
  const floor = preferences.salaryFloor;
  const top = fields.salary_max ?? fields.salary_min;
  if (!floor || top == null || !fields.salary_period) return { fitScore, gaps };
  const yearly = fields.salary_period === 'hour' ? top * HOURS_A_YEAR : top;
  if (yearly >= floor) return { fitScore, gaps };
  const k = (n) => `$${Math.round(n / 1000)}K`;
  return { fitScore: Math.min(fitScore, BELOW_FLOOR_MAX_SCORE), gaps: [`Pay tops out at ${k(yearly)} a year, under your ${k(floor)} floor`, ...gaps] };
}

// Salary must come from a sentence that is really in the posting; otherwise it is dropped.
function checkSalary(fields, postingText, checks) {
  const salary = { ...fields };
  const hasNumbers = salary.salary_min !== null || salary.salary_max !== null;
  if (salary.salary_text !== null && !quoteFound(salary.salary_text, postingText)) {
    checks.push('Salary removed: the quoted pay text is not in the posting.');
  } else if (salary.salary_text === null && hasNumbers) {
    checks.push('Salary removed: the model gave numbers without quoting the posting.');
  } else {
    return salary;
  }
  return { ...salary, salary_text: null, salary_min: null, salary_max: null, salary_period: null };
}

// CG's style: no em dashes in anything he reads. Quotes are left untouched so they stay verbatim.
export function plain(text) {
  return text.replace(/\s*—\s*/g, ', ');
}

// A resume quote as plain text for display: no bullet, heading or quote marker, bold, italics or code ticks.
// Underscores inside words (snake_case) are kept.
export function cleanQuote(quote) {
  return quote
    .replace(/^\s*(?:[-*+]|#+|>)\s+/, '')
    .replace(/[*`]/g, '')
    .replace(/(^|[^\p{L}\p{N}])_+|_+(?=[^\p{L}\p{N}]|$)/gu, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// Adds evidenceFound to each requirement and lists the claims CG should double check.
// The check runs on the model's raw quote (kept as evidenceRaw); evidence is the cleaned text to show.
function checkEvidence(requirements, resume, checks) {
  return requirements.map((r) => {
    const evidenceFound = r.evidence ? quoteFound(r.evidence, resume) : false;
    if (r.evidence && !evidenceFound) checks.push(`"${r.requirement}": the quoted resume line was not found in the resume.`);
    else if (r.status !== 'missing' && !r.evidence) checks.push(`"${r.requirement}": marked ${r.status} without a resume quote.`);
    const evidence = r.evidence ? cleanQuote(r.evidence) || r.evidence : r.evidence;
    return { ...r, evidence, evidenceRaw: r.evidence, note: plain(r.note), evidenceFound };
  });
}

function scoreRequest(profile, fields, postingText) {
  const reqs = [
    ...fields.required_skills.map((r) => `[required] ${r}`),
    ...fields.nice_to_haves.map((r) => `[nice] ${r}`),
  ];
  const where = [fields.location, fields.remote].filter(Boolean).join(', ') || 'not stated';
  const pay = fields.salary_text ?? 'not stated';
  return [
    `Resume:\n<resume>\n${profile.resume.trim()}\n</resume>`,
    `Preferences:\n<preferences>\n${JSON.stringify(profile.preferences, null, 2)}\n</preferences>`,
    `Job: ${fields.title}${fields.company ? ` at ${fields.company}` : ''}\nLocation: ${where}\nPay: ${pay}`,
    `Job posting (for context):\n<posting>\n${postingText}\n</posting>`,
    `Requirements to check (return one entry for each, in this order):\n${reqs.map((r, i) => `${i + 1}. ${r}`).join('\n') || '(none listed)'}`,
  ].join('\n\n');
}

// provider: 'ollama' or 'claude' to override config; fetch is for tests.
// onProgress(stage) is called with 'extract' and then 'score' so a page can show which step is running.
export async function analyzePosting({ posting, profile, provider, fetch, onProgress }) {
  const trimmed = trimPosting(posting);
  onProgress?.('extract');
  const extract = await runTask('extract', {
    system: loadPrompt('extract'),
    user: `Job posting:\n<posting>\n${trimmed.text}\n</posting>`,
    schema: EXTRACT_SCHEMA,
    provider,
    fetch,
  });

  const checks = [];
  const fields = checkSalary(extract.data, trimmed.text, checks);
  onProgress?.('score');
  const score = await runTask('score', {
    system: loadPrompt('score'),
    user: scoreRequest(profile, fields, trimmed.text),
    schema: SCORE_SCHEMA,
    provider,
    fetch,
  });

  const requirements = checkEvidence(score.data.requirements, profile.resume, checks);
  const area = applyAreaRule(fields, profile.preferences, score.data.fit_score, score.data.gaps.map(plain), checks);
  const pay = applySalaryRule(fields, profile.preferences, area.fitScore, area.gaps);
  const title = applyTitleRule(fields.title, profile.preferences, pay.fitScore, pay.gaps);
  return {
    fields,
    track: fields.track,
    fitScore: title.fitScore,
    summary: plain(score.data.summary),
    gaps: title.gaps,
    requirements,
    checks,
    trimmed: { removed: trimmed.removed, truncated: trimmed.truncated },
    models: { extract: extract.model, score: score.model },
  };
}

const STATUS_MARK = { met: '[met]    ', partly: '[partly] ', missing: '[missing]' };

function printAnalysis(a) {
  const f = a.fields;
  const pay = f.salary_text ?? 'not stated';
  console.log(`\n${f.title}${f.company ? ` at ${f.company}` : ''}`);
  console.log(`Location: ${[f.location, f.remote].filter(Boolean).join(', ') || 'not stated'} | Pay: ${pay}`);
  console.log(`Track: ${a.track} | Fit: ${a.fitScore}/100\n`);
  console.log(a.summary + '\n');
  for (const r of a.requirements) {
    const flag = r.evidence && !r.evidenceFound ? ' (quote not found in resume)' : '';
    console.log(`${STATUS_MARK[r.status]} ${r.kind === 'nice' ? '(nice) ' : ''}${r.requirement}${flag}`);
    if (r.evidence) console.log(`           "${r.evidence}"`);
  }
  if (a.gaps.length) console.log(`\nGaps: ${a.gaps.join('; ')}`);
  if (a.checks.length) console.log(`\nPlease check:\n- ${a.checks.join('\n- ')}`);
  if (a.trimmed.removed.length) console.log(`\nTrimmed before sending: ${a.trimmed.removed.join(', ')}`);
  if (a.trimmed.truncated) console.log(`Note: the posting was cut to ${MAX_POSTING_CHARS} characters.`);
  console.log(`Models: extract ${a.models.extract}, score ${a.models.score}`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) {
    console.error('Usage: node src/analyze.mjs <posting.md> [--claude] [--example] [--no-save]');
    process.exit(1);
  }
  if (args.includes('--claude') && !claudeAvailable()) {
    console.error('--claude needs ANTHROPIC_API_KEY to be set.');
    process.exit(1);
  }
  try {
    const posting = readFileSync(resolve(file), 'utf8');
    const profile = args.includes('--example') ? loadProfile({ dataDir: DEFAULT_EXAMPLES_DIR }) : loadProfile();
    const analysis = await analyzePosting({ posting, profile, provider: args.includes('--claude') ? 'claude' : undefined });
    printAnalysis(analysis);
    if (!args.includes('--no-save')) {
      const db = openDb();
      const jobId = addJob(db, { description: posting, source: 'paste' });
      saveAnalysis(db, jobId, analysis);
      console.log(`Saved as job #${jobId}.`);
    }
  } catch (err) {
    console.error(`\n${err.message}`);
    if (err.raw) console.error(`\nRaw model reply:\n${err.raw}`);
    process.exitCode = 1;
  }
}
