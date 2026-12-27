# Job Copilot

**See it and try the demo:** [cg-builds.com/tools/job-copilot](https://cg-builds.com/tools/job-copilot/)

Job Copilot is a private job search helper that runs on your own computer. It reads the whole job posting and asks one question: can you do this job day to day?

Most job tools score you against the requirements list, and so did the first version of this one. A requirements list is mostly years, degrees and tool names, and counting them talks you out of jobs you could do. Job Copilot reads for the work instead:

- **Duties you've done, with the resume line that shows it.** The model lists the 3 to 8 main duties of the job. For each one it marks done or new, and for done it copies one line from your resume. The code checks that the line really is in your resume; a duty whose quote is not found counts as new.
- **Duties that would be new.** Listed plainly, each with the posting line that states it.
- **A wish list that never drops a job.** Years of experience, certifications, named tools, industries, SaaS background and degrees go on a wish list of items your resume does not show. They are shown, never counted against you.
- **Hard excludes quoted from the posting.** Only real dealbreakers drop a job: coding or SQL as the main daily work, a security clearance, a license the job legally needs, on-site or hybrid work away from home, travel over 10%, and a Senior, Staff, Principal or Lead title. Each one needs a quote the code finds in the posting. The title check and the board's "Workplace: On-site" or "Workplace: Hybrid" line are checked in plain code before the model is asked.
- **The verdict is worked out in code.** From the checked quotes: any exclude or 4 or more new duties is a drop, 1 to 3 new duties is one gap, none is meets all. The model's own verdict is not trusted.
- **A local model.** The reading runs on Ollama on your own machine (`qwen3.8:27b` by default), so the posting and your resume never leave it.

The app also finds postings on job boards that allow automated access, scores fit against your resume, drafts cover letters and tracks applications. Every quote, claim and number a model returns is checked against the resume or the posting by ordinary code, and the whole app runs on Node.js built-ins with zero npm dependencies.

The app never submits an application, sends email or contacts anyone. With Claude left off, the only outbound requests are reads from job boards, posting links you paste and, when you turn it on, a read-only look at the LinkedIn and Indeed job alert emails in your own mailbox.

## Demo

<a href="docs/media/dec26/job-copilot-reel.mp4"><img src="docs/media/dec26/job-copilot-cover.png" width="270" alt="Job Copilot 30-second reel: can I actually do this job?"></a>

**30-second reel:** [docs/media/dec26/job-copilot-reel.mp4](docs/media/dec26/job-copilot-reel.mp4) (1080x1920, captions, no sound), recorded from the public demo with its made-up job seeker.

| | |
| --- | --- |
| ![Jobs list with the screening verdict on each job](docs/media/dec26/screenshots/01-jobs.png) | ![A job's screening: duties done with resume lines, duties that would be new, wish list missed](docs/media/dec26/screenshots/02-screening.png) |
| ![A job that meets all duties](docs/media/dec26/screenshots/03-meets-all.png) | ![Requirements that go on the wish list instead of dropping the job](docs/media/dec26/screenshots/04-requirements.png) |
| ![New matches with the verdict on each](docs/media/dec26/screenshots/05-new-matches.png) | ![Screened out list, each job with the quote that dropped it](docs/media/dec26/screenshots/06-screened-out.png) |

**Try it:** a public demo runs at [cg-builds.com/tools/job-copilot/try](https://cg-builds.com/tools/job-copilot/try/). It is `demo.mjs` (start it with `DEMO_MODE=1 node demo.mjs`): each visitor gets a private copy with the fictional profile and the example jobs already analyzed, reset after an hour. It never reads `data/`, uses only a small model through a gate that limits requests per visitor and per hour, replays the recorded job boards for search, and asks for pasted text instead of fetching links. Claude is off in the demo. Screening is shown from saved results (`examples/screening/`, checked by the same code as a live screen), so a visitor sees verdicts, a full screening and the Screened out list without a model call.

The reel, screenshots and demo use the fictional example profile (Jordan Avery) from `examples/` and fictional postings. An older one-minute explainer of the fit score, cover letter and resume review is in [docs/media/job-copilot-explainer.mp4](docs/media/job-copilot-explainer.mp4).

## Results

| Metric | Result | Conditions | Source |
| --- | --- | --- | --- |
| Keep or drop matched a separate review | 46 of 48 roles | 48 real postings (Dec 2026) labeled meets all, one gap or drop; screened with `qwen3.8:27b` on a desktop GPU; the on-site workplace check applied in code to the saved replies | `eval/screen.mjs` |
| Exact verdict matched (meets all, one gap or drop) | 35 of 48 roles | Same run | `eval/screen.mjs` |
| Good roles the old requirement score put under 70 | 13 of 28 | The fit score this app used before screening, on the same labeled roles that the review kept | `eval/screen.mjs --old-score` |
| Unit tests passing | 250 of 250 | `npm test` on Node v24.24.0 (node:24-slim on Linux); recorded model replies and fictional data, no network | `test/*.test.mjs` |

**About the labels:** the review labels were Claude's calls from reading each posting by hand against my resume, not my own judgment. They are a separate careful read to check the screening against, not ground truth. The labels and results quote real postings and my resume, so they stay in `data/` and are not in this repository; `eval/screen.mjs` runs the same measurement on your own labels.

**What changed after the first run:** dropping a job at 2 new duties threw out 5 good roles, so the line moved to 4. The model also missed some "Workplace: On-site" lines, so that check moved into code.

The fit score (`npm run eval`, `eval/run.mjs`) has its own eval against your own 1 to 5 labels in `data/labels.json`; no fit score results are published yet.

## Sources

Every source has a polite delay between requests, a User-Agent naming the app, and limits counted from a log in SQLite, so they hold across restarts.

| Source | How | Limits and terms |
| --- | --- | --- |
| Greenhouse boards | `boards-api.greenhouse.io/v1/boards/{company}/jobs?content=true`, no key | Only watchlist companies and found boards |
| Lever boards | `api.lever.co/v0/postings/{company}?mode=json`, no key | Only watchlist companies and found boards |
| Ashby boards | `api.ashbyhq.com/posting-api/job-board/{company}`, no key | Only watchlist companies and found boards; listed jobs only |
| Found boards | The same Greenhouse, Lever and Ashby APIs | With `"discover": true`, a posting from any source whose apply link or text points to such a board adds it; later searches fetch it; dropped after 60 days with no title match, or at once when the board is gone; at most 400 |
| Y Combinator job board | Public pages at `ycombinator.com/jobs/role/{role}/remote` and each job's page, no key | Only roles in the watchlist's `ycRoles`; a job page only for new postings that pass the filters; one request every 3 seconds, at most 20 a minute and 300 a day; never signs in or follows apply links |
| Remotive | `remotive.com/api/remote-jobs?search=...`, no key | At most 4 fetches a day and 2 a minute; "via Remotive" with a link to the original |
| Himalayas | `himalayas.app/jobs/api/search?q=...&country=US`, no key | Only when `apis` lists it; one request every 2 seconds, at most 10 a minute and 120 a day; "via Himalayas" with a link; apply link used unchanged |
| Jobicy | `jobicy.com/api/jobs?count=100&geo=usa`, no key | Only when `apis` lists it; at most one request an hour; "via Jobicy" with a link |
| Remote OK | `remoteok.com/api`, no key | Only when `apis` lists it; at most one request every 6 hours; named with a followed link back |
| Adzuna | Official API with a free developer key | Optional; only runs when a key is set; "Jobs by Adzuna" |
| LinkedIn and Indeed alerts | Their job alert emails in your own mailbox, read over IMAP with EXAMINE and BODY.PEEK (read-only) | Optional; only when `JOB_ALERTS_IMAP_USER` and `JOB_ALERTS_IMAP_PASSWORD` are set. The app never fetches linkedin.com or indeed.com pages, which forbid automated access |

## Tech stack

- **Runtime:** Node.js, `"engines": { "node": ">=24" }` in `package.json`. ES modules (`"type": "module"`).
- **Languages:** JavaScript (`.mjs` on the server, plain `.js` modules in the browser), HTML, CSS. Prompts are Markdown files in `prompts/`. Windows helper scripts are `.cmd` and `.ps1`.
- **Frameworks and libraries:** none. `package.json` has no `dependencies` or `devDependencies` and there is no lockfile. The code uses Node built-ins: `node:http` and `node:https`, `node:sqlite`, `node:test`, `node:dns`, `node:net`, `node:tls`, `node:zlib`, `node:crypto`. Hand-written parts: a JSON schema validator (`src/llm/schema.mjs`), an HTML to text cleaner (`src/fetch-posting.mjs`), a small read-only IMAP client (`src/sources/imap.mjs`) and a Word `.docx` reader that uses the browser's `DecompressionStream` (`public/docx.js`). The Archivo font ships in `public/fonts/` under the OFL.
- **Storage:** one SQLite file, `data/job-copilot.sqlite`, through `node:sqlite` (`DatabaseSync`), with 7 append-only migrations tracked in `PRAGMA user_version` (`src/db.mjs`). Personal files live in `data/`, which git ignores.
- **Models and providers (`src/config.mjs`):** each task tries, in order, the big model (`OLLAMA_PC`: `qwen3.8:27b`, `num_ctx` 16384, at `OLLAMA_PC_URL`), then Claude when `ANTHROPIC_API_KEY` is set, then a small model (`OLLAMA`: `qwen3:4b` at `OLLAMA_URL`). Screening uses the big model only and waits for it rather than fall back. Ollama replies use its `format` field for JSON-schema output (`src/llm/ollama.mjs`). Claude goes through the Messages API over plain `fetch` with no SDK (`src/llm/claude.mjs`).
- **Testing and tooling:** `node:test` with recorded model replies and fictional data (`test/`, `test/fixtures/`). `tools/lint.mjs` syntax-checks every `.mjs` file with `node --check`. `tools/check.cmd` runs lint and tests and prints `CHECK: PASS` or `CHECK: FAIL`.

## Architecture and data flow

One Node.js process serves the page in `public/` on 127.0.0.1:8090 and a small JSON API from a route table in `server.mjs`. Every request passes a Host check; every write must also be same-origin JSON under 256 KB. Model work (screening, analysis, cover letter, resume review, auto-search) goes on an in-memory queue that runs one job at a time, and the page polls the run state.

Auto-search fetches watchlist boards, found boards and search terms through the rate limits, drops postings it has seen, merges duplicates, and keeps only jobs whose title matches your target titles or title families (words in the description never decide). Each new job is then screened by reading (`src/screen.mjs`, `prompts/screen.md`); dropped jobs go to "Screened out" with the quote, where "Keep anyway" brings one back. The rest are scored, up to 50 a run, newest first.

| Step | Component | Files | Input | Output |
| --- | --- | --- | --- | --- |
| 1 | Page | `public/index.html`, `public/app.js`, `public/jobs.js`, `public/inbox.js`, `public/letter.js`, `public/resume.js`, `public/docx.js`, `public/ui.js` | Pasted posting or link, tracker edits, resume text or file | Same-origin JSON requests; polls run state |
| 2 | Request guard and routes | `server.mjs` (`handle`, `ROUTES`, `sameOrigin`, `readJsonBody`) | HTTP request | Handler call, or a JSON error |
| 3 | Sources | `src/search.mjs`, `src/sources/*.mjs`, `src/boards.mjs`, `src/match.mjs` | Watchlist, found boards | New postings past the title gate and filters |
| 4 | Screening | `src/screen.mjs` (`codeExclude`, `onsiteAway`, `settleScreening`), `prompts/screen.md` | Whole posting, resume | Verdict, excludes with quotes, duties done or new, wish list |
| 5 | Fit, letters, resume | `src/analyze.mjs`, `src/letter.mjs`, `src/resume-review.mjs` | Posting, profile, analysis | Prompts for the model |
| 6 | Model call | `src/llm/index.mjs`, `src/llm/ollama.mjs`, `src/llm/claude.mjs`, `src/llm/schema.mjs` | System prompt, user text, JSON schema | Schema-valid JSON and the model name, or an `LlmError` with the raw reply |
| 7 | Checks in code | `src/screen.mjs`, `src/analyze.mjs` (`quoteFound`, `checkEvidence`), `src/letter.mjs` (`claimFlags`, `styleFlags`), `src/resume-review.mjs` (`factFlags`) | Model JSON, resume, posting | Checked quotes, verdict, flags |
| 8 | Storage | `src/db.mjs`, `src/profile.mjs` | Screenings, analyses, letters, tracker rows, fetch log, found boards | `data/job-copilot.sqlite`, `data/resume.md`, `data/resume-history/` |

```mermaid
flowchart LR
  page["1 Page<br/>public/"] -- "same-origin JSON" --> guard["2 Guard and routes<br/>server.mjs"]
  guard --> sources["3 Sources and title gate<br/>search.mjs"]
  sources --> screen["4 Screening<br/>screen.mjs"]
  screen --> core["5 Fit, letters, resume"]
  screen --> llm["6 runTask<br/>src/llm/"]
  core --> llm
  llm --> ollama["Ollama, local"]
  llm -.-> claude["Claude, optional"]
  screen --> checks["7 Checks in code"]
  core --> checks
  checks --> db[("8 Storage<br/>node:sqlite, data/")]
  guard --> db
```

**Patterns in the code:**

- **The model reads, code decides:** `src/screen.mjs`. Quotes from the model are matched against the normalized posting and resume, unmatched ones are dropped, and the verdict is recomputed from what is left. Rules that should never vary (seniority words in the title, the workplace line) run in code with no model call.
- **One gateway for model calls with a single retry:** `src/llm/index.mjs`. `runTask` validates every reply against its schema, sends one retry that lists the mistakes, and then throws an error that carries the raw reply.
- **Persistent rate limits:** `src/search.mjs` (`checkLimit`) with `source_fetches` in `src/db.mjs`. Per-day, per-minute and minimum-gap limits are counted from that log before each request.
- **Append-only migrations:** `src/db.mjs` (`MIGRATIONS`). The schema version is the number of migrations that have run.
- **SSRF guard at connect time:** `src/fetch-posting.mjs` (`checkUrl`, `safeLookup`). The DNS lookup refuses private, loopback, link-local and reserved addresses, and every redirect is checked again.
- **Injected I/O for tests:** `createApp` in `server.mjs` and `search` in `src/search.mjs` take their model fetch, page fetch, environment, clock and sleep functions as arguments, so tests pass recorded replies and skip real delays.

More detail is in [docs/architecture.md](docs/architecture.md).

## Quickstart

### Prerequisites

- Node.js 24.2 or newer.
- [Ollama](https://ollama.com/) with the model pulled:

  ```bash
  ollama pull qwen3.8:27b
  ```

  If the big model runs on another machine, set `OLLAMA_PC_URL` to that machine's Ollama (for example `http://gpu-pc:11434`). Unset, it is this machine's Ollama. The small fallback model is `qwen3:4b` (`ollama pull qwen3:4b`).

There is nothing to install: the project has no npm dependencies. In Windows PowerShell, if `npm` is blocked by the script execution policy, use `npm.cmd` in place of `npm`.

### Try it with the fictional example profile

```bash
npm start -- --example
```

Open http://127.0.0.1:8090. Example mode uses `examples/resume.md` and `examples/preferences.json` with an in-memory database, so nothing is saved, and auto-search is off because it would screen real jobs against a fictional resume. `npm run open -- --example` also opens your browser.

### Use your own profile

Everything personal goes in `data/`, which git ignores. When `data/resume.md` is missing or empty, the app shows the example profile.

1. Put your resume in `data/resume.md` (Markdown), or paste it in the Resume tab and save.
2. Copy the example preferences and edit them:

   ```bash
   cp examples/preferences.json data/preferences.json
   ```

   `targetTitles` lists the roles you want ("AI Solutions Consultant"). `titleFamilies` widens the search gate with broader title phrases ("Implementation", "Customer Success"). Auto-search keeps only jobs whose title contains one of them as a phrase; words in the description never decide. `excludeTitles` is checked against the title only. `location` accepts `remote`, `remoteOnly`, `usOnly`, `hybridNear` and `maxCommuteMiles`. `dealbreakers` and `salaryFloor` cap the fit score.

3. Set your home for the screening's on-site check. It lives in `SCREEN.home` and `SCREEN.nearHome` in `src/config.mjs`, or set `SCREEN_HOME` ("Riverton, NY") and `SCREEN_NEAR` (a comma separated list of places within a daily commute).
4. For auto-search, copy the starter watchlist and list Greenhouse, Lever or Ashby boards, search terms, `ycRoles`, `"discover": true` and `"apis": ["himalayas", "jobicy", "remoteok"]` as you want them:

   ```bash
   cp examples/watchlist.starter.json data/watchlist.json
   ```

   Found boards can start from a list in `DISCOVERY.seeds` in `src/config.mjs`, empty by default.

5. Start the app (it reads `data/`):

   ```bash
   npm start
   ```

### Auto-search from the command line

```bash
npm run search
```

Needs `data/resume.md` and `data/watchlist.json`, sends requests to the job boards, and needs the big model for screening. If it is not answering, the search checks again every minute for up to an hour, then leaves the rest for the next search; it never screens with the small model. A screening that times out skips that job for the next search, and 3 in a row stop the batch.

`npm run search -- --no-score` only fetches and filters. `npm run search -- --log-postings=FILE` writes every fetched posting with its filter verdict, for the screening eval. `npm run search -- --max-score=5` changes how many are scored this run (default 50). After changing titles, `npm run search -- --refilter` dismisses unscored inbox jobs the new titles would skip, and `--recheck-seen` checks filtered postings once more.

Optional daily run on Windows: `tools\schedule-search.cmd 08:00` creates a scheduled task that runs `tools\run-search.cmd` (`/print` shows the command, `/remove` deletes it). On macOS or Linux, add a cron line yourself:

```bash
0 8 * * * cd /path/to/job-copilot && node src/search.mjs >> data/search.log 2>&1
```

### Evaluation

Screening: put labels in `data/eval/screen-labels.json` (`meets_all`, `one_gap` or `drop`, with each posting's text saved so the eval still runs after a role closes), then:

```bash
node eval/screen.mjs --old-score
```

It screens each open label with the big model and prints exact and keep or drop agreement, every disagreement with its quotes, and how many labeled roles the old fit score puts under 70. `--log=FILE` with a search log reports how many still-open labeled roles the search reached, and `--report` reprints from the saved results.

Fit score: copy `eval/labels.example.json` to `data/labels.json`, label analyzed jobs with your fit (1 to 5) and `apply` or `skip`, then run `npm run eval`.

### Other command line tools

```bash
node src/analyze.mjs examples/postings/ai-engineer-lumenfield.md --example --no-save
node src/resume-review.mjs examples/resume-weak.md
```

### Test and check

```bash
npm test
npm run lint
```

On Windows, `tools\check.cmd` runs both.

### Environment variables

The app reads these from the process environment only; it does not load a `.env` file.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `OLLAMA_PC_URL` | No | `http://localhost:11434` | Ollama with the big model, used first and the only one for screening |
| `OLLAMA_URL` | No | `http://127.0.0.1:11434` | Ollama with the small fallback model |
| `SCREEN_HOME`, `SCREEN_NEAR` | No | values in `SCREEN` in `src/config.mjs` | Home for the on-site check, and the places near enough to it |
| `ANTHROPIC_API_KEY` | No | unset (Claude off) | Enables Claude as the second choice for tasks, and in the Resume tab with name and contact lines removed first |
| `ADZUNA_APP_ID`, `ADZUNA_APP_KEY` | No, both together | unset (Adzuna skipped) | Adzuna developer keys. Never logged |
| `JOB_ALERTS_IMAP_USER`, `JOB_ALERTS_IMAP_PASSWORD` | No, both together | unset (alerts skipped) | Mailbox with your LinkedIn and Indeed job alert emails; for Gmail, an app password. Never logged |
| `JOB_ALERTS_IMAP_HOST`, `JOB_ALERTS_IMAP_FOLDER` | No | `imap.gmail.com`, `INBOX` | IMAP server (port 993 with TLS) and folder |
| `PUBLIC_HOSTS` | No | unset | Extra host names the app answers on, for running it behind your own HTTPS proxy |
| `DEMO_MODE` | No | unset | `1` with `demo.mjs` runs the public demo |

## Known limitations

- The screening agreement is on 48 roles labeled by Claude, not by the job seeker, and 13 of the 48 exact verdicts still differ. Treat a drop as a reason to look, not a final answer; "Keep anyway" brings a job back.
- Screening needs the big model. With only a small model it waits and then leaves jobs unscreened; it never screens with the small one.
- Screening reads at most 24,000 characters of a posting and screens at most 40 jobs a search; the rest wait for the next one.
- The on-site check knows only the places listed in `SCREEN.nearHome`. A town not in the list counts as away from home.
- Quote checks match normalized text. A model that rewords a resume line loses that duty to "new", which can turn a good job into one gap or a drop.
- The fit score has no published eval results yet: `npm run eval` needs your own labels.
- Letter claim checks only see the claims the model lists and numbers written as digits.
- Duplicates are matched on normalized company and title, so the same title in two cities at one company becomes one job.
- Title and dealbreaker filters match whole words and a trailing "s" only; no synonyms.
- Jobs from alert emails carry only the title, company, location and sometimes pay. Open the link and paste the full posting for a complete read.
- Background runs and resume reviews live in memory and are lost when the server stops.
- Host and port are fixed at 127.0.0.1:8090 in `server.mjs`.
- A pasted link from a site other than Greenhouse or Lever is fetched once as plain HTML; login pages and bot checks are refused with a request to paste the text. LinkedIn, Indeed and Glassdoor links are always refused.
- The daily scheduled task helper is Windows only. `npm run lint` is a syntax check, not a style linter.

## Further docs

- [docs/architecture.md](docs/architecture.md): components, request lifecycle, auto-search and screening pipeline, data model, trust boundaries and configuration.
- [docs/decisions.md](docs/decisions.md): design decisions and their trade-offs.
- [docs/writeup.md](docs/writeup.md): problem, method, observations while building and limits.
- [docs/STATUS.md](docs/STATUS.md): what is live, what is being measured and what is open.
- [SPEC.md](SPEC.md): the project spec and milestones.

## License

MIT, see [LICENSE](LICENSE).
