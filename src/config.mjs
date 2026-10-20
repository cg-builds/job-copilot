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
};

// Cover letters: the style check flags anything longer than this many words.
export const LETTER_MAX_WORDS = 350;
