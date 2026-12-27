# Job Copilot: STATUS

Last updated 2026-12-26.

## Live
- Runs on CG's own server; deploys on push to main.
- Sources: Greenhouse, Lever and Ashby watchlist boards; found boards (from apply links in any posting, seeded from `DISCOVERY.seeds`, dropped after 60 days with no title match); Y Combinator's public job pages; Remotive; Himalayas, Jobicy and Remote OK (opt in through the watchlist's `apis`); Adzuna with a key; LinkedIn and Indeed alert emails over read-only IMAP.
- Search gate: the job title only, against target titles plus title families. The body keyword rule is gone.
- Screening by reading on the desktop PC's model (`prompts/screen.md`, `src/screen.mjs`), with quoted hard excludes and duties done or new; the verdict is recomputed in code from the checked quotes. Drops go to "Screened out" in the inbox. If the PC is off the search waits up to an hour, then leaves the rest unscreened; a job that times out is skipped for the next search and screening goes on (3 slow answers in a row stop it); the server's small model is never used for it.
- Fit scoring and cover letters as before.

## Measuring
- `node eval/screen.mjs` against `data/eval/screen-labels.json`: labels are Claude's calls from the Dec 25 hand sweeps plus a Dec 26 pick of inbox jobs that break a hard exclude, not CG's. Results in `data/eval/screen-results.json` and `screen-results-report.json`.
- `npm run eval` against CG's own fit labels (`data/labels.json`) is still to be filled in by CG.

## Open
- CG to check the screening on real inbox jobs and relabel where Claude's calls are wrong.
- Found-board list growth: watch the count in the search summary; the cap is 400.
