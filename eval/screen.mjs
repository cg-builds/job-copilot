// Screening eval: the reading screen (src/screen.mjs) against labeled postings.
//
//   node eval/screen.mjs                         screen every open label, then report
//   node eval/screen.mjs --log=FILE              also count which hand-sweep roles a search reached
//                                                (FILE from: npm run search -- --log-postings=FILE)
//   node eval/screen.mjs --old-score             also run the old fit score where a label has none
//   node eval/screen.mjs --report                report from saved results only, asking no model
//   node eval/screen.mjs --labels=FILE --results=FILE   other files (default: data/eval/)
//
// Labels (data/eval/screen-labels.json): { labels: [{ key, company, title, label, flag, status,
// where, text, trackerJob }] }, label one of meets_all, one_gap, drop. Each posting's text is saved
// in the label so the eval still runs after the role closes; closed labels are listed, not screened.
// Results are saved after every posting, so a stopped run picks up where it left off.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzePosting } from '../src/analyze.mjs';
import { dedupeKey, latestAnalysis, openDb } from '../src/db.mjs';
import { loadProfile } from '../src/profile.mjs';
import { VERDICTS, screenPosting } from '../src/screen.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
export const DEFAULT_SCREEN_LABELS = join(root, 'data', 'eval', 'screen-labels.json');
export const DEFAULT_SCREEN_RESULTS = join(root, 'data', 'eval', 'screen-results.json');
export const OLD_THRESHOLD = 70;

export function validateScreenLabels(raw) {
  const problems = [];
  const labels = [];
  const list = Array.isArray(raw?.labels) ? raw.labels : null;
  if (!list) return { labels, problems: ['must be an object with a "labels" list'] };
  for (const [i, l] of list.entries()) {
    const where = `labels[${i}]`;
    if (typeof l?.key !== 'string' || !l.key) problems.push(`${where}: key is missing`);
    else if (!VERDICTS.includes(l.label)) problems.push(`${where}: label must be one of ${VERDICTS.join(', ')}`);
    else if (l.status === 'open' && (typeof l.text !== 'string' || !l.text.trim())) problems.push(`${where}: an open label needs the posting text`);
    else if (labels.some((x) => x.key === l.key)) problems.push(`${where}: "${l.key}" is labeled twice; the first is used`);
    else labels.push(l);
  }
  return { labels, problems };
}

const norm = (t) => String(t ?? '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// The logged posting that is this label's role: the same posting link, the same company and title,
// or the same title with a company name that contains the other (a board's name for the company can
// be longer or shorter, or be the board's slug).
export function findInLog(label, logged) {
  const key = dedupeKey(label.company, label.title);
  const title = norm(label.title);
  const company = norm(label.company);
  const url = String(label.url ?? '').replace(/[?#].*$/, '').toLowerCase();
  const hits = logged.filter((p) => (url && String(p.url ?? '').replace(/[?#].*$/, '').toLowerCase() === url) || p.key === key || (norm(p.title) === title && company && (norm(p.company).includes(company) || company.includes(norm(p.company)))));
  return hits.find((p) => p.keep) ?? hits[0] ?? null;
}

// The report's numbers from labels and per-label results ({ verdict, reason, excludes, oldScore }).
export function screenReport(labels, results, logged = null) {
  const open = labels.filter((l) => l.status === 'open');
  const closed = labels.filter((l) => l.status !== 'open');
  const rows = open.map((l) => ({ label: l, result: results[l.key] ?? null }));
  const done = rows.filter((r) => r.result?.verdict);
  const agree = done.filter((r) => r.result.verdict === r.label.label);
  const flaggedDrops = done.filter((r) => r.label.flag && r.result.verdict === 'drop' && r.label.label !== 'drop');
  const disagree = done.filter((r) => r.result.verdict !== r.label.label && !flaggedDrops.includes(r));
  const byLabel = Object.fromEntries(VERDICTS.map((v) => [v, { labeled: 0, agree: 0 }]));
  for (const r of done) {
    byLabel[r.label.label].labeled++;
    if (r.result.verdict === r.label.label) byLabel[r.label.label].agree++;
  }
  const keep = (v) => v !== 'drop';
  const keepAgree = done.filter((r) => keep(r.result.verdict) === keep(r.label.label)).length;
  const scored = rows.filter((r) => Number.isFinite(r.result?.oldScore));
  const wanted = scored.filter((r) => r.label.label !== 'drop');
  const handSweep = open.filter((l) => l.where !== 'inbox');
  const found = logged ? handSweep.map((l) => ({ label: l, posting: findInLog(l, logged) })) : null;
  return {
    open: open.length,
    closed: closed.map((l) => l.key),
    screened: done.length,
    notScreened: rows.filter((r) => !r.result?.verdict).map((r) => r.label.key),
    agree: agree.length,
    keepAgree,
    byLabel,
    disagreements: disagree.map((r) => ({ key: r.label.key, label: r.label.label, verdict: r.result.verdict, reason: r.result.reason, excludes: r.result.excludes ?? [], newDuties: r.result.newDuties ?? [], newDutyQuotes: r.result.newDutyQuotes ?? [] })),
    flaggedDrops: flaggedDrops.map((r) => ({ key: r.label.key, label: r.label.label, flag: r.label.flag, reason: r.result.reason, excludes: r.result.excludes ?? [] })),
    oldScore: {
      scored: scored.length,
      under: scored.filter((r) => r.result.oldScore < OLD_THRESHOLD).length,
      wantedScored: wanted.length,
      wantedUnder: wanted.filter((r) => r.result.oldScore < OLD_THRESHOLD).map((r) => ({ key: r.label.key, label: r.label.label, score: r.result.oldScore })),
    },
    search: found && {
      handSweepOpen: handSweep.length,
      wantedOpen: handSweep.filter((l) => l.label !== 'drop').length,
      found: found.filter((f) => f.posting?.keep).map((f) => ({ key: f.label.key, label: f.label.label, source: f.posting.source })),
      filtered: found.filter((f) => f.posting && !f.posting.keep).map((f) => ({ key: f.label.key, label: f.label.label, source: f.posting.source, reason: f.posting.reason, phrase: f.posting.phrase })),
      missing: found.filter((f) => !f.posting).map((f) => ({ key: f.label.key, label: f.label.label, where: f.label.where })),
    },
  };
}

export function reportLines(r) {
  const out = ['Labels are Claude\'s calls from the Dec 25 hand sweeps and a Dec 26 inbox pick, not CG\'s.', ''];
  out.push(`Open labels: ${r.open}. Screened: ${r.screened}. Closed, not screened: ${r.closed.length} (${r.closed.join('; ') || 'none'}).`);
  if (r.notScreened.length) out.push(`Not screened yet: ${r.notScreened.join('; ')}.`);
  out.push(`Verdict agreement: ${r.agree} of ${r.screened}. Keep (meets_all or one_gap) or drop agreement: ${r.keepAgree} of ${r.screened}.`);
  for (const [v, n] of Object.entries(r.byLabel)) out.push(`  labeled ${v}: ${n.agree} of ${n.labeled} agree`);
  out.push('', `Disagreements (${r.disagreements.length}):`);
  for (const d of r.disagreements) {
    const why = d.excludes.length ? d.excludes.map((e) => `${e.rule}: "${e.quote}"`).join('; ') : d.newDuties.length ? `new duties: ${d.newDuties.map((n, i) => (d.newDutyQuotes[i] ? `${n} ("${d.newDutyQuotes[i]}")` : n)).join('; ')}` : d.reason;
    out.push(`  ${d.key}: labeled ${d.label}, screen says ${d.verdict}. ${why}`);
  }
  out.push('', `Flagged labels the screen dropped, counted apart (${r.flaggedDrops.length}):`);
  for (const d of r.flaggedDrops) out.push(`  ${d.key} (flag: ${d.flag}): ${d.excludes.map((e) => `${e.rule}: "${e.quote}"`).join('; ') || d.reason}`);
  out.push('', `Old fit score: ${r.oldScore.under} of ${r.oldScore.scored} scored labels under ${OLD_THRESHOLD}; of the ${r.oldScore.wantedScored} labeled meets_all or one_gap, ${r.oldScore.wantedUnder.length} under ${OLD_THRESHOLD}.`);
  for (const w of r.oldScore.wantedUnder) out.push(`  ${w.key} (${w.label}): ${w.score}`);
  if (r.search) {
    const wanted = r.search.found.filter((f) => f.label !== 'drop').length;
    out.push('', `Search: ${r.search.found.length} of ${r.search.handSweepOpen} still-open hand-sweep roles found and passed the filters; ${wanted} of the ${r.search.wantedOpen} labeled meets_all or one_gap.`);
    for (const f of r.search.filtered) out.push(`  filtered: ${f.key} [${f.label}] (${f.source}, ${f.reason}${f.phrase ? `: ${f.phrase}` : ''})`);
    for (const m of r.search.missing) out.push(`  not reached: ${m.key} [${m.label}] (${m.where})`);
  }
  return out;
}

const loadJson = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback);

if (import.meta.main) {
  const args = process.argv.slice(2);
  const arg = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const labelsFile = arg('labels') ?? DEFAULT_SCREEN_LABELS;
  const resultsFile = arg('results') ?? DEFAULT_SCREEN_RESULTS;
  const { labels, problems } = validateScreenLabels(loadJson(labelsFile, {}));
  for (const p of problems) console.log(`Note: ${p}`);
  const results = loadJson(resultsFile, {});
  const save = () => writeFileSync(resultsFile, `${JSON.stringify(results, null, 1)}\n`);
  try {
    if (!args.includes('--report')) {
      const profile = loadProfile();
      if (profile.source !== 'data') throw new Error('The screening eval needs your own resume in data/resume.md.');
      const db = openDb();
      for (const l of labels.filter((x) => x.status === 'open')) {
        const r = results[l.key] ?? {};
        if (!r.verdict) {
          const s = await screenPosting({ job: { title: l.title, company: l.company, description: l.text }, profile });
          Object.assign(r, { verdict: s.verdict, modelVerdict: s.modelVerdict, reason: s.reason, excludes: s.excludes, newDuties: s.duties.filter((d) => d.status === 'new').map((d) => d.duty), newDutyQuotes: s.duties.filter((d) => d.status === 'new').map((d) => d.postingQuote), doneDuties: s.duties.filter((d) => d.status === 'done').map((d) => d.duty), wishlist: s.wishlist.map((w) => w.item), model: s.model, at: new Date().toISOString() });
          console.log(`${l.key}: labeled ${l.label}, screen ${s.verdict}`);
        }
        if (!Number.isFinite(r.oldScore)) {
          const a = l.trackerJob ? latestAnalysis(db, Number(l.trackerJob)) : null;
          if (a) Object.assign(r, { oldScore: a.fitScore, oldFrom: `tracker job ${l.trackerJob}` });
          else if (args.includes('--old-score')) {
            const o = await analyzePosting({ posting: l.text, profile, provider: 'pc' });
            Object.assign(r, { oldScore: o.fitScore, oldFrom: `run ${new Date().toISOString().slice(0, 10)} on the PC` });
            console.log(`${l.key}: old fit score ${o.fitScore}`);
          }
        }
        results[l.key] = r;
        save();
      }
    }
    const logFile = arg('log');
    const logged = logFile ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : null;
    const report = screenReport(labels, results, logged);
    writeFileSync(resultsFile.replace(/\.json$/, '-report.json'), `${JSON.stringify(report, null, 1)}\n`);
    console.log(reportLines(report).join('\n'));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
