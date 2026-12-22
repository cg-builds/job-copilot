# Job Copilot

**See it and try the demo:** [cg-builds.com/tools/job-copilot](https://cg-builds.com/tools/job-copilot/)

Job Copilot is a private web app that runs on your own computer: it pulls postings from job boards that allow automated access, scores your fit against your resume with a local model, drafts cover letters and tracks applications, so a job search never means handing your resume to a third party. Every quote, claim and number the model returns is checked against the resume by ordinary code and flagged when it does not match, and the whole app runs on Node.js built-ins with zero npm dependencies.

## Demo

<a href="docs/media/job-copilot-reel.mp4"><img src="docs/media/job-copilot-reel-cover.png" width="270" alt="Job Copilot 30-second reel"></a>

**30-second reel:** [docs/media/job-copilot-reel.mp4](docs/media/job-copilot-reel.mp4) (1080x1920, captions, no sound). The cursor, zoom and captions are added over real screenshots of the live demo at cg-builds.com, with its made-up job seeker.

[![Job Copilot explainer: new matches, a fit analysis with resume quotes, a cover letter with a flagged claim, the tracker and the resume review](docs/media/job-copilot-explainer-preview.webp)](docs/media/job-copilot-explainer.mp4)

**One-minute explainer:** [docs/media/job-copilot-explainer.mp4](docs/media/job-copilot-explainer.mp4) (1920x1080, no sound, with captions).

The video and screenshots use the fictional example profile (Jordan Avery) from `examples/` and the fictional job boards recorded in `test/fixtures/sources/`. The scores, analyses, letter and resume review are real replies from `qwen3.8:27b` on Ollama.

| | |
| --- | --- |
| ![New matches found by auto-search, ranked by fit](docs/screenshots/new-matches.png) | ![Job list with a follow-up due today](docs/screenshots/jobs.png) |
| ![Fit analysis with resume evidence for each requirement](docs/screenshots/analysis.png) | ![Cover letter draft with a flagged claim](docs/screenshots/cover-letter.png) |
| ![Profile page with the preferences and resume the app scores against](docs/screenshots/profile.png) | ![Resume editor tailoring the resume to an analyzed job](docs/screenshots/resume.png) |

The app never submits an application, sends email or contacts anyone. With Claude left off, the only outbound requests are reads from job boards and posting links you paste.

## Tech stack

- **Runtime:** Node.js, `"engines": { "node": ">=24" }` in `package.json`. Verified here with Node v24.21.0 on Windows 11. ES modules (`"type": "module"`).
- **Languages:** JavaScript (`.mjs` on the server, plain `.js` modules in the browser), HTML, CSS. Prompts are Markdown files in `prompts/`. Windows helper scripts are `.cmd` and `.ps1`.
- **Frameworks and libraries:** none. `package.json` has no `dependencies` or `devDependencies` and there is no lockfile. The code uses Node built-ins: `node:http` and `node:https`, `node:sqlite`, `node:test`, `node:dns`, `node:net` (`BlockList`), `node:zlib`, `node:crypto`. Hand-written parts: a JSON schema validator (`src/llm/schema.mjs`), an HTML to text cleaner (`src/fetch-posting.mjs`) and a Word `.docx` reader that uses the browser's `DecompressionStream` (`public/docx.js`). The Archivo font ships in `public/fonts/` under the OFL.
- **Storage:** one SQLite file, `data/job-copilot.sqlite`, through `node:sqlite` (`DatabaseSync`), with 4 append-only migrations tracked in `PRAGMA user_version` (`src/db.mjs`). Personal files live in `data/`, which git ignores.
- **Models and providers:** Ollama at `http://127.0.0.1:11434` with `qwen3.8:27b` and `num_ctx` 16384, using Ollama's `format` field for JSON-schema structured output (`src/config.mjs`, `src/llm/ollama.mjs`). Optional Claude through the Messages API over plain `fetch` with no SDK: `claude-opus-5-5`, effort `medium`, `max_tokens` 16000, JSON-schema output (`src/llm/claude.mjs`).
- **Testing and tooling:** `node:test` with recorded model replies and fictional data (`test/`, `test/fixtures/`). `tools/lint.mjs` syntax-checks every `.mjs` file with `node --check`. `tools/check.cmd` runs lint and tests and prints `CHECK: PASS` or `CHECK: FAIL`.

## Architecture and data flow

One Node.js process serves the page in `public/` on 127.0.0.1:8090 and a small JSON API from a route table in `server.mjs`. Every request passes a Host check; every write must also be same-origin JSON under 256 KB. Reads and simple writes (tracker, inbox status, letter edits, resume save) go straight to `src/db.mjs` or `src/profile.mjs`. Model work (analysis, cover letter, resume review and rewrite, auto-search) is put on an in-memory queue that runs one job at a time, and the server answers at once with the run state, which the page polls.

Each model task goes through `runTask` in `src/llm/index.mjs`. It picks Ollama or Claude from `src/config.mjs`, loads the prompt from `prompts/`, sends the task's JSON schema, validates the reply and retries once with the list of mistakes. The domain modules then check the answer against the source text in code: analysis quotes must be in the resume, a salary must be quoted from the posting, letter claims must cite a resume line that holds their numbers, and resume rewrites may not bring in numbers or names that are not in the resume or the user's answers. Results are stored with the name of the model that produced them. Auto-search fetches watchlist boards and search terms through rate limits logged in SQLite, drops postings it has seen, merges duplicates, filters, and scores up to 10 new matches per run with the same analysis code.

| Step | Component | Files | Input | Output |
| --- | --- | --- | --- | --- |
| 1 | Page | `public/index.html`, `public/app.js`, `public/jobs.js`, `public/inbox.js`, `public/letter.js`, `public/resume.js`, `public/docx.js`, `public/ui.js` | Pasted posting or link, tracker edits, resume text or file | Same-origin JSON requests; polls run state |
| 2 | Request guard and routes | `server.mjs` (`handle`, `ROUTES`, `sameOrigin`, `readJsonBody`) | HTTP request | Handler call, or a JSON error (400, 403, 404, 405, 409, 413, 415) |
| 3 | Link fetch | `src/fetch-posting.mjs` | Posting URL | Posting text (Greenhouse or Lever API, else the page once), or a "paste the text" error |
| 4 | Run queue | `server.mjs` (`createRunner`, `TASK_RUNS`) | Job id or resume text | Run state: queued, running, done or failed |
| 5 | Domain logic | `src/analyze.mjs`, `src/letter.mjs`, `src/resume-review.mjs`, `src/search.mjs`, `src/sources/*.mjs` | Posting, profile, analysis, watchlist | Prompts for the model; postings for the inbox |
| 6 | Model call | `src/llm/index.mjs`, `src/llm/ollama.mjs`, `src/llm/claude.mjs`, `src/llm/schema.mjs`, `prompts/*.md` | System prompt, user text, JSON schema | Schema-valid JSON and the model name, or an `LlmError` with the raw reply |
| 7 | Checks in code | `src/analyze.mjs` (`quoteFound`, `checkEvidence`, `checkSalary`, `applyAreaRule`), `src/letter.mjs` (`claimFlags`, `styleFlags`), `src/resume-review.mjs` (`factFlags`) | Model JSON, resume, posting | Flags and corrected fields |
| 8 | Storage | `src/db.mjs`, `src/profile.mjs` | Analyses, letters, tracker rows, fetch log, resume | `data/job-copilot.sqlite`, `data/resume.md`, `data/resume-history/` |

```mermaid
flowchart LR
  page["1 Page<br/>public/"] -- "same-origin JSON" --> guard["2 Guard and routes<br/>server.mjs"]
  guard --> link["3 Link fetch<br/>fetch-posting.mjs"]
  guard --> queue["4 Run queue<br/>server.mjs"]
  queue --> core["5 Domain logic<br/>analyze, letter,<br/>resume-review, search"]
  core --> llm["6 runTask<br/>src/llm/"]
  llm --> ollama["Ollama"]
  llm -.-> claude["Claude, optional"]
  core --> checks["7 Checks in code"]
  checks --> db[("8 Storage<br/>node:sqlite, data/")]
  guard --> db
```

**Patterns in the code:**

- **One gateway for model calls with a single retry:** `src/llm/index.mjs`. `runTask` validates every reply against its schema, sends one retry that lists the mistakes, and then throws an error that carries the raw reply.
- **Model output verified by string matching:** `src/analyze.mjs`, `src/letter.mjs`, `src/resume-review.mjs`. Quotes, numbers and names from the model are compared with normalized resume and posting text, and mismatches become flags the user confirms or fixes.
- **Serial background queue with dedupe:** `server.mjs` (`createRunner`). Runs are keyed by kind and job id, executed one at a time on a promise chain, and a second start of an active run returns the existing one.
- **Persistent rate limits:** `src/search.mjs` (`checkLimit`) with `source_fetches` in `src/db.mjs`. Every source request is logged, and per-day and per-minute limits are counted from that log before the next request, so they hold across restarts and across the page, the CLI and the scheduled task.
- **Append-only migrations:** `src/db.mjs` (`MIGRATIONS`). The schema version is the number of migrations that have run, stored in `PRAGMA user_version`.
- **SSRF guard at connect time:** `src/fetch-posting.mjs` (`checkUrl`, `safeLookup`). The DNS lookup used by `http.request` refuses private, loopback, link-local and reserved addresses, and every redirect is checked again.
- **Injected I/O for tests:** `createApp` in `server.mjs` and `runSearch` in `src/search.mjs` take their model fetch, page fetch, environment, clock and sleep functions as arguments, so tests pass recorded replies and skip real delays.

## Results

No benchmark results published yet. `npm run eval` (`eval/run.mjs`) compares the app's fit scores with hand labels in `data/labels.json`, which is not committed, and no saved eval output is in the repository.

| Metric | Result | Conditions | Source |
| --- | --- | --- | --- |
| Unit tests passing | 196 of 196 | `npm test` on Node v24.21.0, Windows 11; recorded model replies, no network | `test/*.test.mjs` |

## Quickstart

### Prerequisites

- Node.js 24 or newer (see Known limitations about 24.0 and 24.1).
- For analysis, letters, resume review and search scoring: [Ollama](https://ollama.com/) running on 127.0.0.1:11434 with the model pulled:

  ```bash
  ollama pull qwen3.8:27b
  ```

There is nothing to install: the project has no npm dependencies. In Windows PowerShell, if `npm` is blocked by the script execution policy, use `npm.cmd` in place of `npm` in the commands below.

### Try it with the fictional example profile

```bash
npm start -- --example
```

Open http://127.0.0.1:8090. Example mode uses `examples/resume.md` and `examples/preferences.json` with an in-memory database, so nothing is saved, and auto-search is disabled because it would score real jobs against a fictional resume. `npm run open -- --example` does the same and also opens your browser.

### Use your own profile

Everything personal goes in `data/`, which git ignores. When `data/resume.md` is missing or empty, the app shows the example profile.

1. Put your resume in `data/resume.md` (Markdown), or paste it in the Resume tab and save.
2. Copy the example preferences and edit them (tracks `ai` and `wordpress`, `location`, `salaryFloor`, `dealbreakers`, `keywords`, and optional `priorities`):

   ```bash
   cp examples/preferences.json data/preferences.json
   ```

   ```powershell
   Copy-Item examples\preferences.json data\preferences.json
   ```

   `location` accepts `remote`, `remoteOnly`, `hybridNear` and `maxCommuteMiles`. With `remoteOnly: true`, auto-search drops postings whose location does not say remote, anywhere, worldwide, distributed or work from home; Remotive jobs, country-only locations and postings with no location are kept. A hybrid or on-site job outside the `hybridNear` area is filtered out of auto-search, and its analysis score is capped at 40.
3. For auto-search, copy the starter watchlist and list Greenhouse, Lever or Ashby boards and search terms for Remotive and Adzuna:

   ```bash
   cp examples/watchlist.starter.json data/watchlist.json
   ```

   ```powershell
   Copy-Item examples\watchlist.starter.json data\watchlist.json
   ```

4. Start the app (it reads `data/`):

   ```bash
   npm start
   ```

   `npm run open` starts the server if it is not running and opens the browser. On Windows, `tools\open-app.cmd` does the same from a double-click.

### Auto-search from the command line

Needs `data/resume.md` and `data/watchlist.json`, sends requests to the job boards, and needs Ollama for scoring.

```bash
npm run search
```

`npm run search -- --no-score` only fetches and filters. `npm run search -- --max-score=5` changes the number scored this run (default 10, from `SEARCH.maxScorePerRun` in `src/config.mjs`).

Optional daily run on Windows (creates a scheduled task named "Job Copilot daily search" that runs `tools\run-search.cmd` and appends to `data\search.log`; the app never creates it on its own):

```powershell
tools\schedule-search.cmd 08:00
```

`tools\schedule-search.cmd /print` shows the `schtasks` command without creating anything, and `/remove` deletes the task. On macOS or Linux, add a cron line yourself, for example:

```bash
0 8 * * * cd /path/to/job-copilot && node src/search.mjs >> data/search.log 2>&1
```

### Evaluation

Copy `eval/labels.example.json` to `data/labels.json` and label analyzed jobs with your fit (1 to 5) and `apply` or `skip`. Then:

```bash
npm run eval
```

The report shows the share within 1 point, exact matches, mean difference, apply or skip agreement (the app applies at a fit score of 70 or more) and Spearman rank correlation. Other flags: `--save=FILE`, `--compare=FILE`, `--rescore` (analyzes the labeled jobs again with the local model), `--threshold=N`, `--labels=FILE`, `--db=FILE`.

### Other command line tools

```bash
node src/analyze.mjs examples/postings/ai-engineer-lumenfield.md --example --no-save
```

```bash
node src/resume-review.mjs examples/resume-weak.md
```

Both need Ollama (or `--claude` with `ANTHROPIC_API_KEY`). Without `--no-save`, `analyze.mjs` stores the job and analysis in `data/job-copilot.sqlite`.

### Test and check

```bash
npm test
```

```bash
npm run lint
```

```powershell
tools\check.cmd
```

### Environment variables

The app reads these from the process environment only; it does not load a `.env` file. Set them in the shell that starts the app:

```bash
export ANTHROPIC_API_KEY="your-key-here"
export ADZUNA_APP_ID="your-app-id"
export ADZUNA_APP_KEY="your-app-key"
```

```powershell
$env:ANTHROPIC_API_KEY = "your-key-here"
$env:ADZUNA_APP_ID = "your-app-id"
$env:ADZUNA_APP_KEY = "your-app-key"
```

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` | No | unset (Claude off) | Enables Claude. The Resume tab then offers Claude, with name and contact lines removed first. For analysis and letters, also set that task's `provider` to `claude` in `TASKS` in `src/config.mjs`. Read in `src/llm/index.mjs`, `src/llm/claude.mjs`, `server.mjs`. |
| `ADZUNA_APP_ID` | No, but needed with `ADZUNA_APP_KEY` | unset (Adzuna skipped) | Adzuna developer app id for auto-search. Read in `src/sources/adzuna.mjs`. |
| `ADZUNA_APP_KEY` | No, but needed with `ADZUNA_APP_ID` | unset (Adzuna skipped) | Adzuna developer key. Never logged, because it is part of the request address. Read in `src/sources/adzuna.mjs`. |

## Known limitations

- `package.json` declares Node `>=24`, but the entry points start through `import.meta.main`, which Node added in v24.2.0. On 24.0 or 24.1, `npm start` would exit without starting the server.
- The fit score has not been validated: no labeled evaluation results exist in the repository yet.
- Letter claim checks only see the claims the model lists and numbers written as digits. An unlisted vague phrase is not caught, and edits to a letter re-run the style checks but not the claim checks.
- Duplicates are matched on normalized company and title (`dedupeKey` in `src/db.mjs`), so the same title in two cities at one company becomes one job.
- Keyword and dealbreaker filters match whole words and a trailing "s" only (`firstMatch` in `src/search.mjs`); no synonyms.
- The `hybridNear` area is matched on its last part (for example "NY"); only `NY` has extra names (`NYC`, `New York`) in `src/analyze.mjs`.
- Auto-search scores at most 10 new matches per run; the rest wait in the inbox unscored. Scoring stops early when Ollama is unreachable, the model is missing or a call times out.
- Background runs and resume reviews live in memory and are lost when the server stops.
- Host and port are fixed at 127.0.0.1:8090 in `server.mjs`; there is no setting to change them.
- Claude for analysis, letters and search scoring is chosen only by editing `TASKS` in `src/config.mjs` (or `--claude` on the `analyze.mjs` CLI). Only the Resume tab offers a model choice in the page.
- The resume editor opens `.docx`, `.txt` and `.md` files only. `.docx` reading keeps text, headings and bullets, and refuses encrypted, ZIP64 or unusual compression formats.
- A pasted link from a site other than Greenhouse or Lever is fetched once as plain HTML with no JavaScript run; login pages and bot checks are refused with a request to paste the text. LinkedIn, Indeed and Glassdoor links are always refused.
- The daily scheduled task helper is Windows only.
- `npm run lint` is a syntax check (`node --check`), not a style linter.

## Further docs

- [docs/architecture.md](docs/architecture.md): components, request lifecycle, auto-search pipeline, data model, trust boundaries and configuration.
- [docs/decisions.md](docs/decisions.md): design decisions and their trade-offs.
- [docs/writeup.md](docs/writeup.md): problem, method, observations while building and limits.
- [SPEC.md](SPEC.md): the project spec and milestones.
