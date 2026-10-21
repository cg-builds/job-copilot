# Job Copilot: design decisions

The choices that shaped the project, what each one cost, and why it was still worth it. Each entry is short on purpose; the code it points to has the details. For how the parts fit together, see [architecture.md](architecture.md).

## 1. A local model by default, Claude only on request

**Decision.** Every model task runs on Ollama (`qwen3.8:27b`) on the same computer. Claude can be picked per task in `src/config.mjs`, and only works when `ANTHROPIC_API_KEY` is set.

**Why.** A resume, salary floor and application history are private. With the local model, nothing leaves the computer except read requests to job boards. The page shows which model produced each result, so a switch is never silent.

**Cost.** A local model is slower (about 25 seconds to score a job, about a minute to draft a letter) and less capable than a frontier model. That is why model work runs in a background queue, and why the checks in decision 3 exist.

## 2. No npm dependencies

**Decision.** Node.js 24 built-ins only: `node:http` for the server, `node:sqlite` for storage, `node:test` for tests. The front end is plain HTML, CSS and JavaScript modules with no build step. Even the JSON schema validator and the Word `.docx` reader are small, purpose-built modules.

**Why.** No supply chain to audit, nothing to install, nothing to break on upgrade, and every line is readable in one repository. For an app that holds personal data, a small attack surface matters more than convenience.

**Cost.** Some things had to be written by hand: the schema validator (`src/llm/schema.mjs`), the HTML to text cleaner, the `.docx` reader (`public/docx.js`, using the browser's built-in decompression). Each is limited to what the app needs, and each is covered by tests.

## 3. The model proposes, code verifies

**Decision.** Every model task returns JSON matching a schema. Then ordinary code, not the model, checks the answer against the source documents:

- an analysis quote must really be in the resume, ignoring case, Markdown and curly quotes,
- a salary is kept only if its sentence is really in the posting,
- every cover letter claim must cite a resume line, and every number in it must appear in that line,
- a resume rewrite may not bring in a number or name that is not in the resume or in CG's own answers,
- em dashes and the 350 word limit are checked on every draft and every save.

**Why.** Asking a model to check itself repeats its blind spots. A string match against the resume is cheap, deterministic and testable. Problems are **flagged**, never silently removed, so the user decides and can see why.

**Cost.** The checks only see what the model lists and numbers it writes as digits; a vague phrase can still get through. The write-up says so plainly, and the letter prompt was tightened after reading drafts that did this.

## 4. Structured output, one retry, then show the raw reply

**Decision.** The schema is sent to Ollama as its required output format. A reply that still fails validation gets exactly one retry that lists the mistakes. A second failure is shown to the user with the raw reply (`src/llm/index.mjs`).

**Why.** Retrying forever hides problems and wastes minutes on a local model; guessing at a broken reply produces wrong data. One retry fixes most slips, and the raw reply makes the rest debuggable.

## 5. Rate limits live in the database

**Decision.** Every request to a job source is logged in `source_fetches`, and the limit is checked against that log before each request (for example, Remotive gets at most 4 fetches a day and 2 a minute). Every posting a source returns is recorded in `sources_seen`.

**Why.** Limits kept in memory reset on restart, and the search can run from the page, the command line or a scheduled task. A shared log makes the limit hold across all three. `sources_seen` means a posting is never scored twice, even if it was filtered out.

**Cost.** One small insert per request. The log is tiny next to the postings.

## 6. Only sources that allow automated access

**Decision.** Greenhouse, Lever and Ashby public board APIs for companies on a watchlist, Remotive, and optionally Adzuna with a developer key. No LinkedIn, Indeed or Glassdoor, and no logged-in pages. Attribution such as "via Remotive" and "Jobs by Adzuna" is shown as those sources ask.

**Why.** A tool that scrapes against a site's terms is not one to put in a portfolio, and it breaks without warning. The watchlist approach also matches how a targeted search actually works.

**Cost.** Fewer postings than a scraper would find. A pasted link from any other site still works once, as a best effort, with a clear "paste the text instead" when it cannot be read.

## 7. Background runs and polling, not streaming

**Decision.** Starting an analysis, letter, resume review or search returns at once with a run id. Runs execute one at a time in a queue, and the page polls for progress. Starting the same run twice reuses the one already queued.

**Why.** A local model can only do one thing well at a time, and a model call can take minutes. A queue keeps the server responsive and makes double clicks harmless. Polling is simpler than streaming and enough for progress that changes every few seconds.

## 8. Tests never call a live model or a job board

**Decision.** All unit tests (`node:test`) use recorded model replies and fictional postings from `examples/` and `test/fixtures/`. Network and model calls are injected as functions, so tests pass in fakes.

**Why.** Tests that call a model are slow, cost money or GPU time, and give different answers each run. Recorded replies make every check repeatable, including the failure paths: a reply that breaks the schema, Ollama not running, a source returning HTML instead of JSON.

**Cost.** Recorded replies do not catch a change in how a new model behaves. That is what `npm run eval` is for (decision 10).

## 9. Security for a localhost app

**Decision.** Even though only one person uses it, the server binds to 127.0.0.1, rejects other `Host` headers (against DNS rebinding), requires same-origin JSON for every write (against cross-site requests from other tabs), caps body size, sends a strict Content-Security-Policy, and only ever sets page text with `textContent`. Pasted links are fetched only after checking that every resolved address is public (against SSRF).

**Why.** "It only runs on localhost" is a common reason to skip these, and a common way for a malicious page in another tab to reach a local app. Posting text and model replies are untrusted input.

## 10. Measure agreement before claiming accuracy

**Decision.** `npm run eval` compares the app's fit scores with CG's own labels on 20 real postings: share within 1 point, apply or skip agreement, and Spearman rank correlation, with `--save` and `--compare` to measure a prompt change.

**Why.** A fit score from a model looks precise whether or not it is. Until the labels exist, the write-up reports the headline as pending rather than inventing a number.

## 11. Nothing is ever sent for the user

**Decision.** The app drafts, scores and tracks. It never submits an application, sends email or contacts anyone. The daily search task is created by the user running a script, not by the app.

**Why.** Applications carry the user's name. Every outward action stays a human decision, and the app is built so that adding one would be a visible, deliberate change.
