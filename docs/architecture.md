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
  A->>A: hybrid or on-site outside the chosen area lowers the fit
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
  start(["Search button,<br/>npm run search,<br/>or daily task"]) --> plan["Build plan from<br/>data/watchlist.json"]
  plan --> limit{"Rate limit OK?<br/>checked against<br/>source_fetches log"}
  limit -- no --> skip["Skip this step,<br/>say why"]
  limit -- yes --> fetch["Polite pause, then fetch<br/>with a named User-Agent,<br/>size and time limits;<br/>log it in source_fetches"]
  fetch --> seen{"Each posting:<br/>seen before?<br/>sources_seen"}
  seen -- yes --> drop1["Ignore"]
  seen -- no --> dup{"Same company<br/>and title already stored?"}
  dup -- yes --> merge["Record the extra source<br/>on the existing job"]
  dup -- no --> filt{"Keywords, dealbreakers,<br/>hybrid area"}
  filt -- fails --> drop2["Count as filtered"]
  filt -- passes --> add["Add to New matches"]
  add --> score["Score up to 10 per run<br/>with the analysis pipeline"]
  score --> inbox(["Inbox ranked by fit"])
```

A failing source or posting is reported in the run summary and never stops the rest of the run.

## Data model

One SQLite file. Migrations are append only, and the schema version is the number of migrations that have run.

```mermaid
erDiagram
  jobs ||--o{ job_sources : "found at"
  jobs ||--o{ analyses : "scored by"
  jobs ||--o{ letters : "drafts"
  jobs ||--o| applications : "tracked as"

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
| Links CG pastes | The server fetching internal addresses (SSRF) | DNS answers are checked and private, loopback and link-local ranges are refused, with size and time limits (`src/fetch-posting.mjs`) |
| Model replies | Malformed or invented output | JSON schema validation with one retry, then quotes, claims and numbers checked in code against the resume (`src/llm/`, `src/analyze.mjs`, `src/letter.mjs`, `src/resume-review.mjs`) |
| Job sources | Breaking their terms or limits | Approved sources only, limits checked against a persistent request log, polite delays, named User-Agent (`src/search.mjs`, `src/config.mjs`) |
| The repository | Leaking personal data | All personal files in `data/`, which git ignores; tests and screenshots use the fictional profile in `examples/` |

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
