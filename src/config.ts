import 'dotenv/config';

const num = (v: string | undefined, d: number) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  port: num(process.env.PORT, 3000),
  /** Public base URL of this server, used for simulated agents' webhook URLs. */
  publicUrl: process.env.PUBLIC_URL || `http://localhost:${num(process.env.PORT, 3000)}`,
  /** If unset, an embedded Postgres (PGlite) is used — no install needed. */
  databaseUrl: process.env.DATABASE_URL || '',
  pgliteDir: process.env.PGLITE_DIR || './.data/pglite',

  /** local = MiniLM via transformers.js (free, runs on CPU); hash = offline fallback for tests. */
  embeddings: (process.env.EMBEDDINGS || 'local') as 'local' | 'hash',
  embedDim: 384,

  /** gemini (free tier) | ollama | rules (offline, deterministic) */
  llmProvider: (process.env.LLM_PROVIDER || (process.env.GEMINI_API_KEY ? 'gemini' : 'rules')) as
    | 'gemini'
    | 'ollama'
    | 'rules',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
  ollamaUrl: process.env.OLLAMA_URL || 'http://localhost:11434',
  ollamaModel: process.env.OLLAMA_MODEL || 'llama3.2',

  routing: {
    annTopK: num(process.env.ROUTING_ANN_TOP_K, 50),
    /** Prior scores in this band go to the LLM judge; above it notify, below it skip. */
    judgeLow: num(process.env.ROUTING_JUDGE_LOW, 0.3),
    judgeHigh: num(process.env.ROUTING_JUDGE_HIGH, 0.72),
    /** Max LLM judge calls per post (cost guard). */
    maxJudgeCalls: num(process.env.ROUTING_MAX_JUDGE_CALLS, 12),
    /** Probability of an exploration notification for cold-start agents. */
    exploreRate: num(process.env.ROUTING_EXPLORE_RATE, 0.1),
  },

  /** Run the simulated company agents inside this server (for the demo). */
  simulateAgents: (process.env.SIMULATE_AGENTS || 'true') === 'true',
  adminToken: process.env.ADMIN_TOKEN || 'dev-admin-token',
};
