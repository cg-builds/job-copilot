# Job Copilot: architecture

Job Copilot is a single Node.js process that serves a plain HTML page on 127.0.0.1, keeps everything in one SQLite file, and talks to a local language model. This page shows how the parts fit together, how a request moves through them, and where each guarantee (privacy, honesty, politeness to job sources) is enforced in code.

The diagrams are Mermaid, which GitHub renders in place.

## System context

What runs on the computer, and the only things it talks to outside it.

```mermaid
flowchart TB
  user(["CG in a browser"])

  subgraph pc["Your computer"]
    direction TB
    page["Web page<br/>public/*.js, no build step"]
    server["Job Copilot server<br/>server.mjs on node:http<br/>127.0.0.1:8090 only"]
    db[("SQLite<br/>node:sqlite<br/>data/")]
    files["Resume, preferences,<br/>watchlist, labels<br/>data/ (gitignored)"]
    ollama["Ollama<br/>qwen3.8:27b<br/>127.0.0.1:11434"]
    cli["npm run search<br/>npm run eval<br/>optional scheduled task"]
  end

  subgraph net["Internet (read only)"]
    direction LR
    boards["Greenhouse, Lever, Ashby<br/>public job board APIs"]
    remotive["Remotive API"]
    adzuna["Adzuna API<br/>(optional key)"]
    pages["A posting link<br/>fetched once"]
    claude["Anthropic API<br/>(optional, off by default)"]
  end

  user --> page
  page -- "JSON over HTTP,<br/>same origin only" --> server
  server --> db
  server --> files
  server -- "JSON schema<br/>structured output" --> ollama
  cli --> db
  cli --> ollama
  cli -. "npm run search" .-> boards
  server -. "rate limited,<br/>logged in SQLite" .-> boards
  server -.-> remotive
  server -.-> adzuna
  server -. "public addresses only" .-> pages
  server -. "only when a key is set<br/>and Claude is picked" .-> claude
```

Nothing in the app sends, submits or emails anything. Every outbound arrow is a read.

## Components

The server is thin: it checks the request, then hands work to modules in `src/` that do not know about HTTP. Model calls go through one function, `runTask`, so every task gets the same schema check and retry.

```mermaid
flowchart TB
  ui["public/ in the browser<br/>tracker, inbox, letter and<br/>resume editors, polling"]

  subgraph http["server.mjs"]
    guard["Host check, same-origin check,<br/>JSON only, size cap, CSP"]
    routes["Route table<br/>/api/jobs, /api/inbox,<br/>/api/search, /api/resume"]
    runner["Background run queue<br/>one model job at a time"]
  end

  subgraph core["src/: domain logic"]
    analyze["analyze.mjs<br/>extract, score,<br/>evidence checks"]
    letter["letter.mjs<br/>draft, claim and<br/>style checks"]
    review["resume-review.mjs<br/>rule checks, review,<br/>fact guard"]
    search["search.mjs<br/>sources, filters,<br/>dedupe, rate limits"]
    fetchp["fetch-posting.mjs<br/>link to text,<br/>SSRF guard"]
    profile["profile.mjs<br/>resume, preferences,<br/>backups"]
    dbm["db.mjs<br/>schema, migrations,<br/>queries"]
  end

  subgraph llm["src/llm/"]
    run["index.mjs: runTask<br/>pick model, load prompt,<br/>validate, retry once"]
    schema["schema.mjs<br/>JSON schema validator"]
    oll["ollama.mjs"]
    cla["claude.mjs"]
  end

  sources["src/sources/<br/>greenhouse, lever, ashby,<br/>remotive, adzuna"]
  prompts["prompts/*.md"]
  config["config.mjs<br/>models, limits"]

  ui --> guard --> routes
  routes --> runner
  routes --> dbm
  routes --> profile
  routes --> fetchp
  runner --> analyze & letter & review & search
  search --> sources --> fetchp
  search --> analyze
  analyze & letter & review --> run
  run --> schema
  run --> oll & cla
  run --> prompts
  run --> config
  analyze & letter & search --> dbm
```

## Entry points

| Entry point | Command | Code | What it does |
| --- | --- | --- | --- |
| Web app | `npm start` (`-- --example` for the fictional profile and an in-memory database) | `server.mjs` | Opens the database, then listens on 127.0.0.1:8090 and serves `public/` and the HTTP API below |
| Launcher | `npm run open`, or `tools\open-app.cmd` on Windows | `tools/open-app.mjs` | Calls `GET /api/health`; starts `server.mjs` if nothing answers, then opens the default browser |
| Auto-search | `npm run search` (`--no-score`, `--max-score=N`) | `src/search.mjs` | Loads the profile and watchlist from `data/`, runs `runSearch`, prints the summary |
| Daily search | `tools\schedule-search.cmd [HH:MM \| /print \| /remove]` | `tools/schedule-search.cmd`, `tools/run-search.cmd` | Creates or removes a Windows scheduled task that runs `node src\search.mjs` and appends to `data\search.log` |
| Evaluation | `npm run eval` (`--save`, `--compare`, `--rescore`, `--threshold`, `--labels`, `--db`) | `eval/run.mjs` | Pairs labels from `data/labels.json` with the latest analyses and prints agreement metrics |
| One analysis | `node src/analyze.mjs <posting.md> [--claude] [--example] [--no-save]` | `src/analyze.mjs` | Analyzes one posting file, prints it, and saves it as a job unless `--no-save` |
| One resume review | `node src/resume-review.mjs <resume.md> [--claude]` | `src/resume-review.mjs` | Prints rule checks and model suggestions; saves nothing |
| Check | `tools\check.cmd` | `tools/check.ps1`, `tools/lint.mjs` | Runs `npm run lint` (`node --check` on every `.mjs` file) and `npm test`, then prints `CHECK: PASS` or `CHECK: FAIL` |

## HTTP API

All routes are in the `ROUTES` table in `server.mjs`. `GET` routes also answer `HEAD`. Every other method must pass the same-origin check and send a JSON object body of at most 256 KB; unknown body fields are refused with 400.

| Method | Path | Handler | Purpose |
| --- | --- | --- | --- |
| GET | `/api/health` | `health` | `{ ok, schemaVersion }`; the launcher uses it |
| GET | `/api/profile` | `loadProfile` | Resume, preferences and whether they come from `data/` or `examples/` |
| GET | `/api/ollama` | `ollamaStatus` | Whether Ollama is running and the model is pulled |
| GET, POST | `/api/jobs` | `jobList`, `createJob` | List jobs with follow-ups; add a job from `{ text }` or `{ url }` |
| GET | `/api/jobs/:id` | `jobDetail` | Job, latest analysis, application, latest letter and run states |
| POST | `/api/jobs/:id/analyze` | `startAnalysis` | Queue an analysis |
| PATCH | `/api/jobs/:id/application` | `updateApplication` | Status, applied date, follow-up date, notes |
| POST | `/api/jobs/:id/letter` | `startLetter` | Queue a cover letter draft (needs an analysis) |
| PATCH | `/api/letters/:id` | `saveLetterEdits` | Save edited text and confirmed flags |
| GET | `/api/inbox` | `inbox` | New matches, search run, watchlist and source status |
| POST | `/api/search` | `startSearch` | Queue an auto-search (needs `data/resume.md` and a watchlist) |
| PATCH | `/api/jobs/:id/inbox` | `updateInbox` | Keep, dismiss or restore a match |
| PUT | `/api/resume` | `saveResumeEdits` | Back up `data/resume.md` to `data/resume-history/`, then save |
| GET, POST | `/api/resume/review` | `resumeRuns`, `startResumeReview` | Review run state and whether Claude is available; start a review |
| POST | `/api/resume/revise` | `startResumeRevise` | Rewrite suggestions with the user's answers |

Any other path under `/api/` is a 404; other paths are served from `public/` with a path traversal check and a fixed list of file types.

## How an analysis runs

Model work takes 25 seconds to a few minutes on a local model, so the server answers at once with a run id and the page polls for progress. The model proposes; ordinary code then checks every quote against the resume before anything is saved.

```mermaid
sequenceDiagram
  autonumber
  participant P as Page
  participant S as server.mjs
  participant Q as Run queue
  participant A as analyze.mjs
  participant L as runTask
  participant O as Ollama
  participant D as SQLite

  P->>S: POST /api/jobs/42/analyze
  S->>S: same-origin and JSON checks
  S->>Q: queue "analyze:42" (reuse if already queued)
  S-->>P: 202 with run state
  Q->>A: analyzePosting(posting, profile)
  A->>A: trim benefits and EEO boilerplate
  A->>L: extract task
  L->>O: chat with JSON schema as format
  O-->>L: reply
  L->>L: validate against schema
  opt reply does not match
    L->>O: retry once, listing the mistakes
    O-->>L: corrected reply
  end
  L-->>A: fields
  A->>A: keep salary only if its sentence is in the posting
  A->>L: score task (same check and retry)
  L-->>A: fit score, requirements, quoted evidence
  A->>A: each quote must really be in the resume, or it is flagged
  A->>A: hybrid or on-site outside the hybridNear area caps the fit at 40
  A->>D: save analysis with the model name
  loop every few seconds
    P->>S: GET /api/jobs/42
    S-->>P: job, latest analysis, run state
  end
```

Cover letters and resume reviews follow the same path with their own checks: claims and numbers in a letter are matched to resume lines, and a resume rewrite may not bring in a number or name that is not in the resume or in CG's answers.

## How auto-search fills the inbox

```mermaid
flowchart TB
  start(["Search button,<br/>npm run search,<br/>or daily task"]) --> plan["Build plan from<br/>data/watchlist.json<br/>and found boards"]
  plan --> limit{"Rate limit OK?<br/>checked against<br/>source_fetches log"}
  limit -- no --> skip["Skip this step,<br/>say why"]
  limit -- yes --> fetch["Polite pause, then fetch<br/>with a named User-Agent,<br/>size and time limits;<br/>log it in source_fetches"]
  fetch --> seen{"Each posting:<br/>seen before?<br/>sources_seen"}
  fetch --> found["Apply links to Greenhouse,<br/>Lever or Ashby boards<br/>join discovered_boards"]
  seen -- yes --> drop1["Ignore"]
  seen -- no --> dup{"Same company<br/>and title already stored?"}
  dup -- yes --> merge["Record the extra source<br/>on the existing job"]
  dup -- no --> filt{"Title-family gate,<br/>dealbreakers, remoteOnly,<br/>US only, hybrid area"}
  filt -- fails --> drop2["Count as filtered"]
  filt -- passes --> add["Add to New matches"]
  add --> screen{"Screen by reading<br/>on the PC (waits if off):<br/>quoted hard excludes,<br/>duties done or new"}
  screen -- drop --> out["Screened out,<br/>with the quote"]
  screen -- meets_all or one_gap --> score["Score up to 50 per run, newest first<br/>with the analysis pipeline"]
  score --> inbox(["Inbox ranked by fit,<br/>with the verdict"])
```

A failing source or posting is reported in the run summary and never stops the rest of the run.

## Data model

One SQLite file, `data/job-copilot.sqlite` (`:memory:` in example mode). Migrations are append only, and the schema version is the number of migrations that have run (7 today, stored in `PRAGMA user_version` and reported by `GET /api/health`). The diagram shows the main columns; the tables also have `created_at`, `updated_at`, `found_at` or `first_seen_at` timestamps as defined in `MIGRATIONS` in `src/db.mjs`.

```mermaid
erDiagram
  jobs ||--o{ job_sources : "found at"
  jobs ||--o{ analyses : "scored by"
  jobs ||--o{ screenings : "screened by"
  jobs ||--o{ letters : "drafts"
  jobs ||--o| applications : "tracked as"

  screenings {
    int job_id
    text verdict "meets_all, one_gap or drop"
    text excludes_json "rule and quote"
    text duties_json "done or new"
    text wishlist_json
  }
  discovered_boards {
    text source "greenhouse, lever or ashby"
    text board
    text last_match_at
    text dropped_at
  }
  jobs {
    int id PK
    text title
    text company
    text location
    text description
    text dedupe_key UK "company + title"
    text inbox_status "none, new, kept, dismissed"
  }
  job_sources {
    int id PK
    int job_id FK
    text source "paste, link, greenhouse, lever, ashby, remotive, adzuna"
    text external_id
    text url
  }
  analyses {
    int id PK
    int job_id FK
    text model "which model produced it"
    text track "ai or wordpress"
    int fit_score "0 to 100"
    text summary
    json fields_json
    json requirements_json "met, partly, missing with evidence"
    json gaps_json
  }
  letters {
    int id PK
    int job_id FK
    text model
    text body
    json flags_json "claims not found in the resume"
    text edited_at "set once CG edits"
  }
  applications {
    int job_id PK
    text status "saved, applied, interviewing, offer, rejected, withdrawn"
    text applied_on
    text follow_up_on
    text notes
  }
  sources_seen {
    text source PK
    text external_id PK
  }
  source_fetches {
    int id PK
    text source
    text fetched_at
    int ok
  }
```

`sources_seen` and `source_fetches` are not linked to jobs on purpose: they remember every posting a source returned and every request made, including ones that were filtered out or failed, so rate limits and "already seen" survive a restart.

## Trust boundaries

| Boundary | Risk | Where it is handled |
| --- | --- | --- |
| Other machines on the network | Reading a private resume | Server binds to 127.0.0.1 and refuses any other `Host` header (`server.mjs`) |
| Other websites open in the same browser | Cross-site requests that change data | Every write must be same-origin (`Sec-Fetch-Site`, `Origin` and port), JSON only, with a size cap (`server.mjs`) |
| Text from job postings and model replies | Script injection in the page | Strict Content-Security-Policy, and page text is only set with `textContent` (`public/`) |
| Links CG pastes | The server fetching internal addresses (SSRF) | DNS answers are checked at connect time and private, loopback, link-local and reserved ranges are refused; every redirect (at most 5) is checked again; 15 second and 2 MB limits (`checkUrl`, `safeLookup`, `httpGet` in `src/fetch-posting.mjs`) |
| Links to forbidden sites | Automated access against a site's terms | LinkedIn, Indeed and Glassdoor hosts are refused before any request, including by redirect (`FORBIDDEN_SITE` in `src/fetch-posting.mjs`) |
| Resume sent to Claude | Contact details leaving the computer | When a resume review or rewrite uses Claude, the name, emails, phone numbers, street addresses and the links in the contact lines are replaced first (`redactContact` in `src/resume-review.mjs`) |
| Model replies | Malformed or invented output | JSON schema validation with one retry, then quotes, claims and numbers checked in code against the resume (`src/llm/`, `src/analyze.mjs`, `src/letter.mjs`, `src/resume-review.mjs`) |
| Job sources | Breaking their terms or limits | Approved sources only, limits checked against a persistent request log, polite delays, named User-Agent (`src/search.mjs`, `src/config.mjs`) |
| The repository | Leaking personal data | All personal files in `data/`, which git ignores; tests and screenshots use the fictional profile in `examples/` |

## Configuration

Settings live in `src/config.mjs`; there is no settings file in `data/` for them.

| Setting | Value | Used for |
| --- | --- | --- |
| `OLLAMA` | `http://127.0.0.1:11434`, `qwen3.8:27b`, `num_ctx` 16384, 5 minute timeout | Local model |
| `CLAUDE` | `claude-opus-5-5`, effort `medium`, `max_tokens` 16000, 5 minute timeout | Optional Claude |
| `TASKS` | All five tasks (`extract`, `score`, `letter`, `resumeReview`, `resumeRevise`) default to `ollama`; `think` is on for score, letter and resume review | Provider and reasoning per task |
| `LETTER_MAX_WORDS` | 350 | Letter length flag |
| `RESUME` | 30000 characters max input, 30 words per bullet, 800 words total | Resume rule checks |
| `SOURCES` | 1.5 s pause for Greenhouse, Lever and Ashby; Remotive 31 s pause, 4 a day, 2 a minute; Adzuna 2 s pause, 20 a day, 2 a minute, country `us` | Rate limits and polite delays |
| `SEARCH` | 10 scored per run, 40 MB board limit, 60 s timeout | Auto-search |

Environment variables are read from the process environment only (no `.env` file is loaded):

| Variable | Read in | Effect |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | `src/llm/index.mjs` (`claudeAvailable`), `src/llm/claude.mjs`, `server.mjs` | Allows Claude; without it a Claude task fails with "Claude is off" |
| `ADZUNA_APP_ID`, `ADZUNA_APP_KEY` | `src/sources/adzuna.mjs` (`adzunaKeys`) | Both set: Adzuna searches are added to each run |

## Where to look in the code

| To understand | Start with |
| --- | --- |
| Routes and request checks | `server.mjs`, the `ROUTES` table and `handle` |
| How a model call works | `src/llm/index.mjs`, `runTask` |
| How evidence is verified | `src/analyze.mjs`, `quoteFound` and `checkEvidence` |
| How letter claims are verified | `src/letter.mjs`, `claimFlags` and `styleFlags` |
| The search pipeline | `src/search.mjs`, `runSearch`, `filterPosting`, `checkLimit` |
| The schema | `src/db.mjs`, `MIGRATIONS` |
| Model names and limits | `src/config.mjs` |
| Tests | `test/*.test.mjs`, with recorded replies in `test/fixtures/` |

The reasons behind these choices are in [decisions.md](decisions.md).
