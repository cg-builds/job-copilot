# Job Copilot: write-up

## Headline

**Pending.** The headline result is how closely the app's fit scores agree with CG's own judgment on 20 real postings. It is filled in from `npm run eval` once those 20 postings are labeled (see Results). No number is reported here until it has been measured.

## Problem

A job search across two different tracks (AI roles, and salaried WordPress and web roles) means reading many postings that are mostly not a fit, rewriting the same cover letter facts again and again, and keeping track of who to follow up with. General chat assistants help with parts of this, but they send a private resume to a third party, they cannot remember which postings were already seen, and their cover letters are confident about experience the writer does not have.

The goal was a private, local tool that:

- reads only from job sources that allow automated access, within their limits,
- scores fit honestly and shows the evidence for every judgment,
- drafts letters that state only what the resume supports, and says so when they do not,
- never sends, submits or contacts anyone on its own.

## Method

**Local first.** Every model call goes to a local model (`qwen3.8:27b` through Ollama) unless Claude is chosen for a task and an API key is set. The resume, preferences, database and labels stay in `data/`, which is never committed. The app listens on 127.0.0.1 only.

**Structured output, then checks in code.** Each model task has a JSON schema, sent to Ollama as the required output format. A reply that does not match gets one retry that lists the mistakes; a second failure is shown to the user with the raw reply instead of being guessed at. The model's answers are then checked by ordinary code, not by asking the model again:

- *Analysis.* Each requirement comes back as met, partly met or missing, with one resume line quoted as evidence. The quote must really be in the resume (ignoring case, Markdown and curly quotes), or the requirement is flagged. A salary is only kept when its sentence is really in the posting; vague locations stay empty.
- *Cover letters.* The model returns the paragraphs plus a list of every factual claim, each with the resume line that supports it. Code checks that each line is in the resume, that every number in a claim appears in its line (so "30+ sites" cannot become "40 sites"), and that every number in the whole letter appears in the resume or the posting. Em dashes, dashes used as punctuation and the 350 word limit are checked on every draft and every save. Problems are flagged for the user to confirm or fix; nothing is removed silently. After the user edits the letter, the page says the claim flags come from the earlier draft and may be stale.

**Polite auto-search.** Greenhouse, Lever and Ashby boards come from a watchlist of companies; Remotive and Adzuna are searched by term. Every request is logged in the database, and the limits are checked against that log before each request (Remotive: at most 4 a day and 2 a minute), so restarting the app cannot reset them. Postings already seen are never scored again, the same job found on two boards becomes one job with both sources, dealbreakers are checked with benefits boilerplate removed, and each run scores at most 10 new matches so a large board cannot tie up the model for hours.

**Evaluation.** CG labels 20 analyzed postings with a fit from 1 to 5 and apply or skip. `npm run eval` maps the app's 0 to 100 score to 1 to 5 (`1 + round(score / 25)`) and reports the share within 1 point, exact matches, apply or skip agreement (the app applies at 70 or more) and Spearman rank correlation. The prompts are tuned once, and the report is run before and after with `--save` and `--compare`.

**Tests.** 196 unit tests run with recorded local-model replies and fictional postings only; no test calls a live model or a job board.

## Results

### Agreement with CG's judgment (pending)

To be filled in from `npm run eval` after the 20 labels exist:

| Measure | Before tuning | After tuning |
| --- | --- | --- |
| Within 1 point (1 to 5) | pending | pending |
| Apply or skip agreement | pending | pending |
| Rank correlation (Spearman) | pending | pending |

Minutes saved per application: pending a timed comparison by CG (writing a tailored letter by hand against reviewing a draft).

### Measured while building

These are small, real observations, not an evaluation:

- **Drafting time on the local model.** Six cover letter drafts for the three fictional postings took 53 to 101 seconds each with `qwen3.8:27b`, and one more draft through the app's background queue took 73 seconds. Each draft needed one model call (no schema retries).
- **The claim check found a real problem.** In one of three recorded drafts, the letter said the writer "wrote the studio's accessibility checklist (WCAG 2.1 AA)". The resume does mention WCAG 2.1 AA, but on a different line from the one quoted for that claim, so the number check flagged it for the user to confirm. That is strict by design: the user decides in one click.
- **What the checks cannot see.** With the first version of the letter prompt, one of three drafts added phrases the resume does not support ("for the past couple of years", "my whole career"). They contain no numbers and the model did not list them as claims, so no check caught them; they were found by reading. The prompt was changed to forbid time spans and sweeping statements and to write numbers as digits (so the number check can see them). In the three drafts recorded after that change, a read-through found no such phrases. This is a reading of 3 letters, not a measurement.
- **Real sources are big.** One large company's Greenhouse board, with full descriptions, was 9.6 MB and 666 postings in a single response, which is why board fetches have their own size limit and why each search scores only a batch.

### Manual checks

Three behaviors that unit tests cannot cover were checked by hand in the running app:

- **Download .txt in a normal browser.** In a desktop browser, Download .txt saved a file named `<company> <title> cover letter.txt`. Its size matched the saved letter byte for byte (1756 bytes), and its text matched the page. Where the file lands is the browser's choice, not the app's.
- **The cover letter page at phone width.** At 375 px wide, the page had no sideways scroll (`scrollWidth` equal to the viewport). The text was readable, and Save, Copy, Download .txt and Redraft wrapped onto two rows without overlapping. A test flag quoting a long URL pushed the page to 771 px, because flag text did not break inside long words. One line of CSS (`overflow-wrap: anywhere` on flags) fixed it, and the same test then stayed at 375 px.
- **Drafting while Ollama is stopped.** With Ollama shut down, starting a draft showed "Ollama is not running at http://127.0.0.1:11434. Start Ollama and try again." No letter was saved, and the server kept answering. After Ollama was started again, Try again produced a full draft in 110 seconds.

## Limits

- The agreement numbers do not exist yet; until they do, the fit score is a structured opinion with visible evidence, not a validated measure.
- The claim checks only see claims the model lists and numbers it writes as digits. A vague or unlisted embellishment can still get through, so the letter must be read before use. The page says the claim flags may be stale after edits, because edits are not re-checked against the resume.
- Duplicate detection matches company and title. The same title in two cities at one company is treated as one job.
- Keyword and dealbreaker filters match whole words and simple plurals only; they do not understand synonyms.
- Adzuna gives only a short snippet of each posting, so scores for Adzuna jobs rest on less text.
- Scoring takes about 25 seconds a job on the local model, so a first search of a large watchlist fills the inbox faster than it scores it.

## Next steps

1. Label 20 postings, run `npm run eval`, tune the scoring prompt once, and report before and after here, with the headline number.
2. Time a few applications with and without the draft to estimate minutes saved.
3. Re-check claims after edits with the model, as an optional step, so the stale flag can be cleared.
4. Done: quoted resume lines in the analysis view are now shown without Markdown markers (a quote used to show as `Back end:** PHP`).
