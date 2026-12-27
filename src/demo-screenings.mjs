// Saved screenings for the public demo: fictional postings in examples/screening/ and replies in the
// model's own format (examples/screening/replies.json). Each reply goes through the same checks as a
// live one (settleScreening), and senior titles or far-off workplace lines are dropped in code
// (codeExclude), so a visitor sees real results without a model call.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_EXAMPLES_DIR } from './profile.mjs';
import { codeExclude, settleScreening } from './screen.mjs';

const DIR = join(DEFAULT_EXAMPLES_DIR, 'screening');
export const DEMO_SCREEN_MODEL = 'saved demo reply';

// [{ name, place: 'inbox' | 'tracker', expect, job: { title, company, location, description }, screening }]
export function demoScreenings(profile) {
  const { jobs } = JSON.parse(readFileSync(join(DIR, 'replies.json'), 'utf8'));
  return jobs.map((j) => {
    const description = readFileSync(join(DIR, `${j.posting}.md`), 'utf8');
    const job = { title: j.title ?? null, company: j.company ?? null, location: j.location ?? null, description };
    const coded = codeExclude(job);
    const screening = coded
      ? { verdict: 'drop', modelVerdict: null, excludes: [{ rule: coded.rule, quote: coded.quote }], duties: [], wishlist: [], reason: coded.reason, checks: [], model: 'code' }
      : { ...settleScreening(j.reply, { posting: description, resume: profile.resume, title: job.title }), model: DEMO_SCREEN_MODEL };
    return { name: j.posting.replace(/^.*\//, ''), place: j.place, expect: j.expect, job, screening };
  });
}
