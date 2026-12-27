// The one place for model names and AI settings. Change models here, not in code.

// Every task tries these in order (provider 'auto'):
//   1. the desktop PC's Ollama, which has the big GPU (OLLAMA_PC)
//   2. Claude, only when ANTHROPIC_API_KEY is set (CLAUDE)
//   3. this server's own Ollama with a small model, as the last resort (OLLAMA)
// The server's GPU has 4 GB, so a bigger model there runs mostly on the CPU and overheats it.

// The public demo (DEMO_MODE=1, see demo.mjs) uses only the small model (OLLAMA.model) through
// the demo model gate (OLLAMA_URL), which runs it on the desktop PC, or on the server when the PC
// is off. It never asks Claude.
export const DEMO = process.env.DEMO_MODE === '1';

export const OLLAMA_PC = {
  label: 'Desktop PC',
  // Where the big model runs: set OLLAMA_PC_URL to that machine's Ollama, for example
  // http://gpu-pc:11434. Unset, it is this machine's own Ollama, named localhost so a PC that is
  // down is skipped without also skipping OLLAMA below.
  url: process.env.OLLAMA_PC_URL || 'http://localhost:11434',
  model: 'qwen3.8:27b',
  // Room for the resume, a trimmed posting and the reply.
  options: { num_ctx: 16384 },
  timeoutMs: 5 * 60 * 1000,
  // A PC that is switched off answers nothing at all, so give up on it quickly and
  // skip it for a minute instead of asking again for every task.
  checkMs: 3000,
  skipMs: 60 * 1000,
};

export const OLLAMA = {
  label: 'Server',
  url: process.env.OLLAMA_URL || 'http://127.0.0.1:11434',
  model: 'qwen3:4b',
  // Small enough to stay on the server's GPU. Reasoning stays off here to keep replies short.
  options: { num_ctx: 8192 },
  think: false,
  timeoutMs: 5 * 60 * 1000,
};

// Optional. Only used when ANTHROPIC_API_KEY is set and Claude is picked for a task.
export const CLAUDE = {
  url: 'https://api.anthropic.com/v1/messages',
  model: 'claude-opus-5-5',
  effort: 'medium',
  maxTokens: 16000,
  timeoutMs: 5 * 60 * 1000,
};

// Default provider per task: 'auto' (PC, Claude, server), 'ollama' (PC, then server; nothing
// leaves home) or 'claude' (Claude only). think turns the PC model's reasoning on or off.
export const TASKS = {
  extract: { provider: 'auto', think: false },
  score: { provider: 'auto', think: true },
  letter: { provider: 'auto', think: true },
  resumeReview: { provider: 'auto', think: true },
  resumeRevise: { provider: 'auto', think: false },
  // Screening reads each whole posting with the PC's big model only ('pc'): when the PC is off the
  // search waits for it (SCREEN below) instead of handing the job to the server's small model.
  screen: { provider: 'pc', think: true },
};

// Screening (src/screen.mjs, prompts/screen.md).
export const SCREEN = {
  // The job seeker's home, a made-up town by default: set your own here or with SCREEN_HOME and
  // SCREEN_NEAR. Hybrid or on-site work counts only within commuting distance of it: these places
  // (and nothing else) are near enough. New York City is not. The public demo sets SCREEN_HOME and
  // SCREEN_NEAR (comma separated) to its fictional job seeker's town.
  home: process.env.SCREEN_HOME || 'Maplewick, NY',
  nearHome: process.env.SCREEN_NEAR ? process.env.SCREEN_NEAR.split(',').map((s) => s.trim()).filter(Boolean) : ['Maplewick', 'Quillby', 'Torrey Hollow', 'Wrenfield Falls', 'Ashcombe Valley', 'Bellmere County'],
  // Seniority words checked against the title in code before the model reads anything.
  seniorTitles: ['Senior', 'Sr', 'Staff', 'Principal', 'Lead'],
  // Travel above this share of the time is a hard exclude.
  maxTravelPercent: 10,
  // The whole posting is read, up to this many characters (about 6,000 tokens).
  maxPostingChars: 24000,
  // At most this many matches are screened in one search; the rest wait for the next one.
  maxPerRun: 40,
  // When the PC is off: check again every pollMs, for at most maxWaitMs, then leave the rest for later.
  pollMs: 60 * 1000,
  maxWaitMs: 60 * 60 * 1000,
  // A screening slower than the model timeout skips that job; this many in a row stop the batch.
  maxTimeoutsInRow: 3,
  // This many new main duties drop a job; fewer new (1 or more) is one gap, none is meets all.
  dropNewDuties: 4,
};

// Cover letters: the style check flags anything longer than this many words.
export const LETTER_MAX_WORDS = 350;

// Resume editor: the largest input accepted, and the rule check limits for one bullet and the whole resume.
export const RESUME = {
  maxChars: 30000,
  maxBulletWords: 30,
  maxWords: 800,
};

// Auto-search sources (SPEC.md, "Job sources"). delayMs is the pause between two requests to the
// same source; perDay and perMinute are checked against the fetch log in the database.
export const SOURCES = {
  greenhouse: { name: 'Greenhouse', delayMs: 1500 },
  lever: { name: 'Lever', delayMs: 1500 },
  ashby: { name: 'Ashby', delayMs: 1500 },
  // Y Combinator's public job board: one listing page per role in the watchlist's ycRoles, then the
  // public page of each new job whose title and location pass the filters (src/sources/ycombinator.mjs).
  // YC publishes no limits, so the app keeps to one request every 3 seconds and caps the day.
  ycombinator: { name: 'Y Combinator', delayMs: 3000, perDay: 300, perMinute: 20 },
  remotive: { name: 'Remotive', delayMs: 31000, perDay: 4, perMinute: 2 },
  // Cross-company job APIs whose terms allow an app like this one, each linked back as they ask.
  // minGapMs is the shortest time between two requests, across searches.
  // Himalayas caches search results for an hour, so a term is asked at most once an hour.
  himalayas: { name: 'Himalayas', delayMs: 2000, perDay: 120, perMinute: 10 },
  // Jobicy: "start automated passes no more than once per hour". One request is one pass.
  jobicy: { name: 'Jobicy', delayMs: 0, perDay: 24, minGapMs: 61 * 60 * 1000 },
  // Remote OK publishes no limit, so the app keeps to one request every 6 hours.
  remoteok: { name: 'Remote OK', delayMs: 0, perDay: 4, minGapMs: 6 * 60 * 60 * 1000 },
  adzuna: { name: 'Adzuna', delayMs: 2000, perDay: 20, perMinute: 2, country: 'us' },
  // LinkedIn and Indeed job alert emails in CG's own mailbox, read over IMAP (src/sources/email-alerts.mjs).
  // Each run reads the alerts of the last `days` days, at most maxMessages emails.
  alerts: { name: 'Email alerts', delayMs: 0, perDay: 48, host: 'imap.gmail.com', days: 7, maxMessages: 60 },
};

// Boards found in postings' apply links (src/boards.mjs), searched on later runs like watchlist
// companies. Seeds start the list. A board with no target-title posting for
// dropAfterDays is dropped; at most maxBoards are searched in one run, latest match first.
export const DISCOVERY = {
  maxBoards: 400,
  dropAfterDays: 60,
  // Board names to start the found list with, as { source: 'ashby' | 'lever' | 'greenhouse', board }.
  seeds: [],
};

export const SEARCH = {
  // Scoring takes about 25 seconds a job, so each run scores at most this many, newest first; the rest wait.
  maxScorePerRun: 50,
  // A big company's Greenhouse board with full descriptions is around 10 MB.
  maxBoardBytes: 40 * 1024 * 1024,
  timeoutMs: 60 * 1000,
};
