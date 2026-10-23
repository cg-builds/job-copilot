# Job Copilot

A private job-search assistant that runs on your own computer. It finds postings from approved job boards, scores how well you fit each one with a local AI model, explains the gaps, drafts a cover letter built only from facts in your resume, and tracks your applications.

Nothing is ever sent, submitted or emailed for you. With the optional Claude model switched off, nothing leaves your computer except requests to the job boards.

## At a glance

- **Stack:** Node.js 24 built-ins only (`node:http`, `node:sqlite`, `node:test`), plain HTML, CSS and JavaScript with no build step, a local LLM through Ollama with JSON-schema structured output, optional Claude.
- **Zero npm dependencies.** The JSON schema validator and the Word `.docx` reader are small modules written for this app.
- **The model proposes, code verifies.** Every quote, claim and number the model produces is checked against the resume in ordinary code, and problems are flagged for the user, never hidden.
- **Private and polite by design.** Listens on 127.0.0.1 only, with same-origin checks, a strict Content-Security-Policy and an SSRF guard. Job sources are limited to ones that allow automated access, with rate limits enforced from a request log in the database.
- **196 unit tests** that run in under a second, using recorded model replies and fictional data. No test calls a live model or a job board.
- **Measured, not claimed:** an evaluation script compares the app's fit scores with the author's own labels on real postings.

Read more: [architecture and diagrams](docs/architecture.md), [design decisions](docs/decisions.md), [write-up with method and results](docs/writeup.md).

All screenshots use the fictional example profile (Jordan Avery) and fictional companies.

| | |
| --- | --- |
| ![New matches found by auto-search, ranked by fit](docs/screenshots/new-matches.png) | ![Job list with a follow-up due today](docs/screenshots/jobs.png) |
| ![Fit analysis with resume evidence for each requirement](docs/screenshots/analysis.png) | ![Cover letter draft with a flagged claim](docs/screenshots/cover-letter.png) |
| ![Profile page with the preferences and resume the app scores against](docs/screenshots/profile.png) | ![Resume editor tailoring the resume to an analyzed job, with questions for the job's missing skills](docs/screenshots/resume.png) |

## What it does

- **Add a job** by pasting the posting or a link. Greenhouse and Lever links are read through their public APIs; other pages are fetched once as a best effort, with a clear "paste the text instead" when a site needs a login or blocks robots.
- **Analyze** the posting with a local model: title, company, location, salary (only when the posting states it), a track (AI or WordPress/web), a fit score from 0 to 100, and every requirement marked met, partly met or missing with the resume line that supports it. Quotes that are not really in the resume are flagged.
- **Draft a cover letter** in your voice from the resume, your preferences and the analysis. Before you see it, every claim is checked against the resume, numbers are checked against their source line, and em dashes and the 350 word limit are checked. Problems are flagged for you to confirm or fix, never silently removed. Edit, save, copy or download it as a `.txt`.
- **Track** each application: saved, applied, interviewing, offer, rejected or withdrawn, with applied and follow-up dates and notes. Follow-ups due today are shown at the top.
- **Improve your resume** in the Resume tab: paste it, use the saved one, or open a Word `.docx`, `.txt` or `.md` file (the review starts as soon as it opens; `.docx` is read in the browser, text, headings and bullets only). Rule checks based on the Harvard and Indeed resume guides show at once (pronouns, passive phrases, bullets without an action verb or a result, missing contact details, date problems and more); the local model then suggests a better version of each weak line. When a line needs a fact the resume does not give, it asks you instead of guessing, and a rewrite that brings in a number or name your resume and answers do not have is flagged. Pick an analyzed job to tailor the resume to it, or press "Tailor my resume to this job" on the job itself: the model asks whether you have the skills that job lists and your resume does not show, and adds nothing you have not confirmed. Accept, edit or skip each suggestion ("Accept all safe ones" takes every rewrite with nothing to check in one step), preview the changes and save; the old version is kept in `data/resume-history/`. The preview can also be downloaded as `.md` or plain `.txt`, saved or not.
- **Auto-search** pulls new postings from your watchlist of Greenhouse, Lever and Ashby boards, Remotive, and (optionally) Adzuna. It skips postings it has already seen, merges duplicates found on two boards, filters by your keywords and dealbreakers, drops hybrid or on-site jobs outside your `hybridNear` area (or every job whose location does not say remote, with `remoteOnly`), and scores the rest into a "New matches" inbox ranked by fit.
- **Evaluate** how closely the app's scores agree with your own judgment (`npm run eval`).

## Requirements

- [Node.js](https://nodejs.org/) 24 or newer. There are no npm dependencies to install.
- [Ollama](https://ollama.com/) running locally with the model pulled:

  ```bash
  ollama pull qwen3.8:27b
  ```

- Optional: `ANTHROPIC_API_KEY` to use Claude for a task instead of the local model (set that task's `provider` to `claude` in `src/config.mjs`), and `ADZUNA_APP_ID` plus `ADZUNA_APP_KEY` (a free developer key) to add Adzuna to auto-search.

Runs on Windows, macOS and Linux.

## Try it with the example profile

```bash
npm start -- --example
```

Then open http://127.0.0.1:8090, or use `npm run open -- --example` to start the server and open the browser in one step. Example mode uses the fictional profile in `examples/` and an in-memory database, so nothing is saved. Auto-search is turned off in example mode, because it would score real jobs against a fictional resume.

## Use it for real

Everything personal lives in `data/`, which git ignores.

1. Put your resume in `data/resume.md` (Markdown).
2. Copy `examples/preferences.json` to `data/preferences.json` and edit it: tracks, remote or hybrid location, salary floor, dealbreakers and keywords. Two optional fields fine tune the results:
   - `priorities`: plain sentences, most important first, such as "Fully remote" or "Small team". A job that matches an early priority scores up to 10 points higher, one that goes against a priority scores lower and the conflict is named in the gaps. Priorities never make up for missing required skills.
   - `location.remoteOnly`: set to `true` to have auto-search drop any posting whose location does not say remote, anywhere, worldwide, distributed or work from home. Remotive jobs, locations that name only the country (such as "United States") and postings with no location are still scored. It is off by default.
3. For auto-search, copy `examples/watchlist.starter.json` to `data/watchlist.json`. List the companies whose Greenhouse, Lever or Ashby boards you want watched (the board name is the part of the board's address after the domain, for example `anthropic` in `job-boards.greenhouse.io/anthropic` or `openai` in `jobs.ashbyhq.com/openai`) and the search terms for Remotive and Adzuna.
4. Start the app:

   ```bash
   npm start
   ```

   Or run `npm run open`, which starts the server when it is not already running and opens the app in your browser. On Windows, `tools\open-app.cmd` does the same and works from a double-click or a desktop shortcut.

The app only listens on 127.0.0.1, so other machines cannot reach it.

### Auto-search from the command line, or every day

```bash
npm run search
```

Each run scores up to 10 new matches with the local model (about 25 seconds each); the rest are scored on the next run. `npm run search -- --no-score` only fetches and filters.

Every source's limits are kept in the database and checked before each request: Remotive gets at most 4 fetches a day and never more than 2 a minute, and every source gets a polite pause between requests and a User-Agent naming the app. Results show "via Remotive" and "Jobs by Adzuna" with links to the original postings, as those sources ask.

To run it once a day on Windows, create a scheduled task (run it yourself; the app never does):

```bash
tools\schedule-search.cmd 08:00
```

Use `tools\schedule-search.cmd /print` to see the command first and `/remove` to delete the task. The output goes to `data\search.log`. On macOS or Linux, add a cron line instead:

```bash
0 8 * * * cd /path/to/job-copilot && node src/search.mjs >> data/search.log 2>&1
```

## Evaluation

Label 20 postings you have analyzed with your own fit (1 to 5) and whether you would apply. Copy `eval/labels.example.json` to `data/labels.json` and fill it in. Then:

```bash
npm run eval
```

The report shows the share of jobs where the app's fit is within 1 point of yours, exact matches, apply or skip agreement (the app "applies" at a fit score of 70 or more), and the rank correlation between your fit and the app's score. To measure a prompt change, save the numbers first:

```bash
npm run eval -- --save=data/eval-before.json
```

Change the prompt in `prompts/`, then analyze the labeled jobs again and compare:

```bash
npm run eval -- --rescore --compare=data/eval-before.json
```

## How it is built

```mermaid
flowchart LR
  page["Browser page<br/>public/"] -- "same-origin JSON" --> server["server.mjs<br/>127.0.0.1 only"]
  server --> queue["Run queue"]
  queue --> core["analyze, letter,<br/>resume review, search"]
  core --> llm["runTask<br/>schema check, one retry"]
  llm --> ollama["Ollama<br/>local model"]
  llm -.-> claude["Claude<br/>optional"]
  core --> checks["Checks in code<br/>against the resume"]
  core --> db[("node:sqlite")]
  core -. "rate limited" .-> boards["Greenhouse, Lever, Ashby,<br/>Remotive, Adzuna"]
```

More diagrams (request sequence, search pipeline, data model, trust boundaries) are in [docs/architecture.md](docs/architecture.md).

- `server.mjs`: the local web app on `node:http`, with a same-origin check, JSON-only bodies with a size cap and a strict Content-Security-Policy. Model work runs in a background queue the page polls for progress.
- `src/llm/`: Ollama with JSON-schema structured output (one retry that shows the model its mistakes, then the raw reply is shown) and an optional Claude client. Model names live in `src/config.mjs`; prompts live in `prompts/*.md`.
- `src/analyze.mjs`, `src/letter.mjs`: analysis and cover letters, with every quote and claim checked in code against the resume.
- `src/search.mjs`, `src/sources/`: auto-search, filters, duplicates and rate limits.
- `src/db.mjs`: storage in the built-in `node:sqlite`.
- `public/`: plain HTML, CSS and JavaScript with no build step. Page text is only ever set with `textContent`.
- `test/`: `node:test` unit tests using recorded model replies and fictional data only. No test calls a live model or a job board.

## Development

```bash
npm test
```

```bash
npm run lint
```

On Windows, `tools\check.cmd` runs the lint and the tests in one step and ends with `CHECK: PASS` or `CHECK: FAIL`.

More background, the method and the results are in [docs/writeup.md](docs/writeup.md).
