// The one place for model names and AI settings. Change models here, not in code.

export const OLLAMA = {
  url: 'http://127.0.0.1:11434',
  model: 'qwen3.8:27b',
  // Room for the resume, a trimmed posting and the reply.
  options: { num_ctx: 16384 },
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

// Default provider per task. think turns the local model's reasoning on or off (Ollama only).
export const TASKS = {
  extract: { provider: 'ollama', think: false },
  score: { provider: 'ollama', think: true },
  letter: { provider: 'ollama', think: true },
  resumeReview: { provider: 'ollama', think: true },
  resumeRevise: { provider: 'ollama', think: false },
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
  remotive: { name: 'Remotive', delayMs: 31000, perDay: 4, perMinute: 2 },
  adzuna: { name: 'Adzuna', delayMs: 2000, perDay: 20, perMinute: 2, country: 'us' },
};

export const SEARCH = {
  // Scoring takes about 25 seconds a job, so each run scores at most this many; the rest wait.
  maxScorePerRun: 10,
  // A big company's Greenhouse board with full descriptions is around 10 MB.
  maxBoardBytes: 40 * 1024 * 1024,
  timeoutMs: 60 * 1000,
};
