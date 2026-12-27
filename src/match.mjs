// Whole-word matching shared by the search filter and the scorer. A phrase never matches inside a
// longer word: "LLM" is not found in "enrollment" and "evals" is not found in "approvals".

const escape = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LETTER = '\\p{L}\\p{N}';

function phraseRegex(phrase) {
  return new RegExp(`(^|[^${LETTER}])${escape(phrase.trim())}s?($|[^${LETTER}])`, 'iu');
}

// The first phrase found as a whole word or phrase (case ignored, a plural "s" allowed), or null.
export function firstMatch(text, phrases) {
  for (const phrase of phrases) {
    if (phrase.trim() && phraseRegex(phrase).test(text)) return phrase;
  }
  return null;
}

const words = (phrase) => phrase.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
// "Solutions" and "Solution" count as the same word, so "Sr AI Solution Consultant" matches "AI Solutions Consultant".
const stem = (word) => (word.length > 3 && /s$/i.test(word) ? word.slice(0, -1) : word);

// Words that may sit anywhere in the title: "Implementation Consultant (AI)" is an AI Implementation role.
const ANYWHERE = new Set(['ai']);

// The first target title found in the job title, or null. The target's words must appear in order
// as one phrase (singular or plural), except "AI", which may be anywhere in the title.
// "Solutions Engineer" matches "Customer Solutions Engineer" and "Solutions Engineer, AI";
// "AI Implementation" matches "Implementation Consultant (AI)"; "Customer Engineer" does not
// match "Customer Support Engineer".
export function titleMatch(title, targets) {
  if (!title) return null;
  for (const target of targets) {
    const parts = words(target);
    const loose = parts.filter((w) => ANYWHERE.has(w.toLowerCase()));
    const phrase = parts.filter((w) => !ANYWHERE.has(w.toLowerCase()));
    if (!parts.length || !loose.every((w) => phraseRegex(w).test(title))) continue;
    if (!phrase.length) return target;
    const body = phrase.map((w) => `${escape(stem(w))}s?`).join(`[^${LETTER}]+`);
    if (new RegExp(`(^|[^${LETTER}])${body}($|[^${LETTER}])`, 'iu').test(title)) return target;
  }
  return null;
}
