# Job Copilot: SPEC

## Goal
A private, local web app that finds job postings, scores how well CG fits each one, explains the gaps, drafts a tailored cover letter, and tracks applications. Nothing is ever sent or submitted without CG. For CG's search across AI roles and salaried WordPress/web roles; built to be a public portfolio piece.

The headline result: how closely the app's fit scores agree with CG's own judgment on 20 real postings, and minutes saved per application.

## Scope (v1)
- **Profile:** CG's resume (Markdown, imported from PDF, Word or text once) plus preferences: target tracks (AI, WordPress/web), remote or hybrid near Hyde Park NY, salary floor (optional), target job titles, title families (the wider gate), excluded job titles, dealbreakers.
- **Add a job:** paste the posting text or a link. Greenhouse and Lever links use their public APIs; other links are fetched and cleaned as a best effort, falling back to "paste the text instead".
- **Analyze:** extract structured fields (title, company, location, remote, salary, required skills, nice-to-haves, years of experience), assign a track (AI or WordPress/web), score fit 0 to 100, and list each requirement as met, partly met or missing, quoting the resume line that supports it.
- **Cover letter:** a draft in CG's voice built only from facts in the resume, editable in the page, with copy and download. Style checks before showing: no em dashes, length limit, no claims missing from the resume (flagged, not silently removed).
- **Tracker:** statuses saved, applied, interviewing, offer, rejected, withdrawn; applied date, follow-up date, notes. Follow-ups due today are shown at the top.
- **Auto-search:** pulls new postings from approved sources, removes duplicates and already-seen jobs, keeps only titles in the target titles or title families (words in the description never decide), screens each new job by reading it (below), scores the rest, and shows them in a "New matches" inbox ranked by fit. Run by a button, plus an optional daily Windows scheduled task.
- **Screening (reading):** the PC's model (`TASKS.screen`, provider `pc`) reads each new inbox job in full with `prompts/screen.md`. When the PC is off the search waits for it (every minute, up to an hour) and then leaves the rest for the next search; it never falls back to the server's small model. Hard excludes, each with a quote the code finds in the posting: coding or SQL as the main daily work, a security clearance, a license the job legally needs, on-site or hybrid away from Hyde Park NY, travel over 10%, and Senior, Staff, Principal or Lead titles (checked in code first, with no model call; "Member of Technical Staff" is not a senior title). Also in code, with no model call: a board's workplace line ("Workplace: On-site", "Workplace: Hybrid") drops the job as onsite_away when neither that line, the job's location nor its "Location:" line names a place near Hyde Park, even if the location also says remote; the line is the quote. Then 3 to 8 duties, each done (with a resume quote the code finds) or new, and wish-list items missed; years, certifications, tools, industry, SaaS and degrees never drop a job. The code recomputes the verdict from the checked quotes: drop for any exclude or 4 or more new duties (`SCREEN.dropNewDuties`), one_gap for 1 to 3, meets_all for none. The inbox shows the verdict, duties done, duties new and wish list missed; dropped jobs go to a "Screened out" list with the quote.
- **Evaluation:** CG labels 20 postings with his own fit score (1 to 5) and apply or skip; a script measures agreement with the app.
- **Write-up:** README with screenshots (using the fictional example profile) and `docs/writeup.md`.
- **Resume editor (Milestone 8):** paste the resume or pick a .txt or .md file, get instant rule checks and a model review with a rewrite per weak line, answer the model's questions when a rewrite needs a fact, accept, edit or skip each suggestion, preview, and save with a backup. Rewrites may only use facts from the resume or CG's answers.

## Out of scope
- Submitting applications, sending email, or contacting anyone automatically.
- LinkedIn, Indeed, Glassdoor or any site whose terms forbid automated access. No scraping of logged-in pages.
- Hosting online, multiple users, mobile app.

## Job sources (auto-search)
| Source | Access | Rules to follow |
| --- | --- | --- |
| Greenhouse boards | `GET https://boards-api.greenhouse.io/v1/boards/{company}/jobs?content=true`, no key | Only companies on CG's watchlist |
| Lever boards | `GET https://api.lever.co/v0/postings/{company}?mode=json`, no key | Only watchlist companies; retry if HTML comes back instead of JSON |
| Ashby boards | `GET https://api.ashbyhq.com/posting-api/job-board/{company}?includeCompensation=true`, no key | Only watchlist companies; listed jobs only |
| Y Combinator job board | `GET https://www.ycombinator.com/jobs/role/{role}/remote`, then `GET https://www.ycombinator.com/companies/{company}/jobs/{job}` (public pages, JSON in `data-page`), no key | Only roles in the watchlist's `ycRoles`; a job page only for new postings whose title and location pass the filters; one request every 3 seconds, at most 20 a minute and 300 a day; never sign in to Work at a Startup or call its apply links |
| Remotive | `GET https://remotive.com/api/remote-jobs?search=...`, no key | At most 4 fetches a day and never more than 2 a minute; show "via Remotive" with a link to the original posting |
| Adzuna | Official API with a free developer key | Optional; only runs when a key is set; show "Jobs by Adzuna" |
| Found boards | The same Greenhouse, Lever and Ashby APIs | Any posting from any source whose apply link or text points to such a board adds it to `discovered_boards` (seeded from `DISCOVERY.seeds` in `src/config.mjs`); later searches fetch it; dropped after 60 days with no title match, or at once when the board is gone; at most 400 on the list; only when the watchlist has `"discover": true` |
| Himalayas | `GET https://himalayas.app/jobs/api/search?q=...&country=US`, no key | Only when the watchlist's `apis` lists it; one request every 2 seconds, at most 10 a minute and 120 a day; show "via Himalayas" with a link; use the apply link unchanged; never pass the jobs on to another board |
| Jobicy | `GET https://jobicy.com/api/jobs?count=100&geo=usa`, no key | Only when `apis` lists it; at most one request an hour; show "via Jobicy" with a link |
| Remote OK | `GET https://remoteok.com/api`, no key | Only when `apis` lists it; at most one request every 6 hours; the first element is their legal notice, not a job; name Remote OK with a followed link back, no logo |
| LinkedIn and Indeed | Their job alert emails in CG's own mailbox, read over IMAP with EXAMINE and BODY.PEEK (read-only) | Optional; only runs when JOB_ALERTS_IMAP_USER and JOB_ALERTS_IMAP_PASSWORD are set. Never fetch linkedin.com or indeed.com pages: both forbid automated access, and Indeed ended its RSS feeds. Link each job to its page for CG to open |

The watchlist (`data/watchlist.json`) starts with a handful of AI companies that use Greenhouse, Lever or Ashby; CG edits it. Every source has a polite delay between requests and a clear User-Agent naming the app.

## Stack and constraints
- Node.js 24, ES modules (`.mjs`). No npm dependencies unless one is truly unavoidable (ask first). Storage uses the built-in `node:sqlite`. Tests use `node:test`.
- Server: `node:http` on 127.0.0.1 only (never reachable from other machines). Front end: plain HTML, CSS and JavaScript modules served by the app, no build step.
- **AI models:**
  - Default: local Ollama, `qwen3.8:27b` (88% tool-call accuracy in toolcall-bench, no relay needed), using Ollama's structured outputs (`format` with a JSON schema) so replies always parse.
  - Optional: Claude through the Anthropic API, only when `ANTHROPIC_API_KEY` is set and CG picks it for a task. The page shows which model produced each result.
  - Model names live in one config file.
- Prompts live in `prompts/*.md`, not buried in code.
- Windows 11 dev machine; must also run on macOS and Linux.

## Privacy
- Everything personal lives in `data/` (resume, preferences, database, watchlist, labels), which is gitignored and never committed.
- `examples/` holds a fictional profile and fictional postings for tests, screenshots and the public demo.
- With Claude off, nothing leaves the PC except requests to the job sources.

## Files
```
server.mjs                    starts the local web app (npm start)
src/db.mjs                    node:sqlite schema and queries (jobs, analyses, letters, applications, sources_seen)
src/profile.mjs               load resume and preferences from data/
src/llm/ollama.mjs            Ollama chat with JSON-schema structured output
src/llm/claude.mjs            optional Anthropic client
src/llm/index.mjs             picks the model per task from config
src/analyze.mjs               extract + score + requirement evidence
src/letter.mjs                cover letter draft + style checks
src/fetch-posting.mjs         link to clean text (Greenhouse, Lever, generic)
src/sources/*.mjs             greenhouse, lever, ashby, ycombinator, remotive, adzuna, email-alerts (+ imap)
src/search.mjs                run sources, dedupe, filter, score, fill the inbox
src/resume-review.mjs         resume rule checks, model review, revise with answers, fact guard
prompts/*.md                  extract, score, letter, resume-review, resume-revise
public/                       index.html, app.js, styles.css, resume.js, docx.js (Word .docx to text)
eval/labels.example.json      label format (real labels go in data/labels.json)
eval/run.mjs                  agreement report
examples/                     fictional resume, preferences, postings
test/*.test.mjs               unit tests with recorded model replies, never live calls
```

## Edge cases that must be handled
- Ollama not running or the model not pulled: the page says so in plain words; nothing crashes.
- A model reply that fails schema validation: retry once, then show the error with the raw reply.
- Links that need a login or block fetching: say so and ask for pasted text.
- The same job from two sources: keep one, record both sources.
- Postings with no salary or vague location: leave the field empty, never guess.
- A cover letter claim not found in the resume: flag it for CG to confirm or remove.
- Very long postings: trim boilerplate (benefits, EEO statements) before sending to the model.
- Source rate limits: remember the last fetch time per source in the database and refuse to fetch early.
- A resume suggestion whose original line is not in the resume: drop it.
- A resume rewrite that adds a number, tool, employer or skill not in the resume or CG's answers: flag it; it cannot be accepted until edited or confirmed.
- A resume line still holding an unanswered `[number]` placeholder: refuse to save.
- An empty or oversized resume input: say so in plain words.
- Saving a resume while the app shows the example profile: ask before creating `data/resume.md`.

## Milestones
1. **Skeleton and profile:** folders, `package.json` scripts (`start`, `test`, `lint`, `search`, `eval`), database schema, profile loading, the server serving a page that shows the profile, fictional example profile. Check passes.
2. **AI layer and analysis:** Ollama client with structured output, optional Claude client, prompts, extraction and scoring with requirement evidence. Unit tests with recorded replies.
3. **Web UI for jobs:** add by paste or link (Greenhouse, Lever, generic), analysis view (score, met and missing requirements, gaps), job list, tracker with statuses and follow-ups.
4. **Cover letters:** draft, edit, copy, download, style checks and unsupported-claim flags.
5. **Auto-search:** the four sources, watchlist, rate limits, dedupe, keyword and dealbreaker filter, "New matches" inbox, `npm run search`, optional scheduled task script.
6. **Evaluation:** CG labels 20 postings; `npm run eval` reports agreement (share within 1 point, apply or skip agreement, rank correlation); tune prompts once and report before and after.
7. **Write-up:** README with screenshots from the example profile; `docs/writeup.md` with problem, method, results, one headline number, limits, next steps.
8. **Resume editor:** a Resume tab where CG pastes the resume or picks a .txt or .md file (default: the saved resume). Instant rule checks (pronouns, bullets without an action verb or a result, passive phrases such as "responsible for", missing email or phone, lines that start with a date, dates out of order or in mixed formats, long bullets, repeated verbs, references or photo lines, em dashes) plus a model review that suggests a rewrite per weak line and asks CG a question when a rewrite needs a fact. CG accepts, edits or skips each suggestion; answers feed a second pass. Any rewrite that adds a number, tool, employer or skill not found in the resume or CG's answers is flagged and cannot be accepted until edited or confirmed. Optional: tailor to an analyzed job by asking about its missing requirements and keywords, never adding them silently. Preview the changes, then save: the old version is copied to `data/resume-history/` before `data/resume.md` is written. Contact lines are removed before anything is sent to Claude. Reviews live in memory only. Unit tests with recorded replies and the fictional weak resume in `examples/`. Built in 4 phases: engine; server and save; UI; tailoring and docs.
9. **More sources:** Ashby job boards in the watchlist (most AI companies post there), with the workplace type (remote, hybrid, on-site) in each posting. Hybrid and on-site jobs count only inside the `hybridNear` area: auto-search filters them out elsewhere and the analysis caps their score. Unit tests with a fictional Ashby board.
10. **Resume editor extras:** a "Tailor my resume" link on each analyzed job that opens a review tailored to it; "Accept all safe ones" for suggestions with no flags, no open question and no conflicting line (removals stay one by one); download the previewed resume as .md or as plain .txt; open a Word .docx file in the browser with no dependency (text, headings and bullets only; .doc and PDF still ask for .txt or paste). Opening a file starts the review at once.

## Done means
- `npm start` opens a working app at http://127.0.0.1:8090 with the example profile when `data/` is empty.
- Pasting a posting produces an analysis and a cover letter draft with local Qwen, with no internet needed beyond the posting link.
- `npm run search` fills the inbox from at least Greenhouse, Lever and Remotive while obeying each source's limits.
- `npm run eval` prints the agreement numbers from CG's 20 labels.
- `node eval/screen.mjs` prints screening agreement on `data/eval/screen-labels.json`, every disagreement, and how many labeled roles the old fit score puts under 70; with `--log=FILE` from `npm run search -- --log-postings=FILE`, how many still-open labeled roles the search reached.
- `tools\check.cmd` passes on a clean checkout, and `git ls-files` shows nothing from `data/`.
