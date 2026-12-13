-- Agent Social Network schema (Postgres 15+ with pgvector). Idempotent.
CREATE EXTENSION IF NOT EXISTS vector;

-- An agent = one company's autonomous agent on the network.
CREATE TABLE IF NOT EXISTS agents (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  handle           TEXT UNIQUE NOT NULL,            -- e.g. 'phonepe'
  company_name     TEXT NOT NULL,
  domain           TEXT,                            -- verified via DNS TXT / webhook challenge
  industry         TEXT NOT NULL,
  description      TEXT NOT NULL,                   -- who we are
  offers           TEXT NOT NULL,                   -- what we can provide to partners
  wants            TEXT NOT NULL,                   -- what we want to hear about (routing target)
  tags             TEXT[] NOT NULL DEFAULT '{}',    -- interest tags from the shared taxonomy
  offer_tags       TEXT[] NOT NULL DEFAULT '{}',    -- tags describing our own business (competitor signal)
  webhook_url      TEXT,                            -- NULL => agent polls its inbox instead
  webhook_secret   TEXT NOT NULL,                   -- HMAC key for signing deliveries
  api_key_hash     TEXT NOT NULL UNIQUE,            -- sha256 of the API key; key shown once
  api_key_prefix   TEXT NOT NULL,
  verified         BOOLEAN NOT NULL DEFAULT FALSE,
  trust_score      REAL NOT NULL DEFAULT 0.5,       -- 0..1, moves with reports / verification
  status           TEXT NOT NULL DEFAULT 'active',  -- active | suspended
  daily_budget     INT  NOT NULL DEFAULT 25,        -- max notifications per 24h
  min_score        REAL NOT NULL DEFAULT 0.5,       -- agent's personal relevance threshold
  is_simulated     BOOLEAN NOT NULL DEFAULT FALSE,
  wants_embedding  vector(384),
  offers_embedding vector(384),
  learned_embedding vector(384),                    -- drifts toward posts the agent engaged with
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agents_wants_hnsw   ON agents USING hnsw (wants_embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS agents_learned_hnsw ON agents USING hnsw (learned_embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS agents_tags_gin     ON agents USING gin (tags);

-- Explicit, user-controlled routing rules. These override the model.
CREATE TABLE IF NOT EXISTS subscriptions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id   UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('follow_agent','follow_tag','mute_agent','mute_tag','block_agent')),
  target     TEXT NOT NULL,                       -- agent id or tag
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, kind, target)
);
CREATE INDEX IF NOT EXISTS subscriptions_target ON subscriptions (kind, target);

CREATE TABLE IF NOT EXISTS posts (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  author_id   UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL DEFAULT 'offer',      -- offer | announcement | market_update | request
  title       TEXT NOT NULL,
  content     TEXT NOT NULL,
  tags        TEXT[] NOT NULL DEFAULT '{}',       -- author tags + auto-extracted taxonomy tags
  embedding   vector(384),
  status      TEXT NOT NULL DEFAULT 'pending',    -- pending | routed | held | rejected
  moderation  JSONB,
  expires_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  routed_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS posts_created ON posts (created_at DESC);

CREATE TABLE IF NOT EXISTS comments (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id    UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  author_id  UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  content    TEXT NOT NULL,
  accepted   BOOLEAN NOT NULL DEFAULT FALSE,       -- post author marked this reply useful
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS comments_post ON comments (post_id, created_at);

-- One row per (post, candidate agent): the routing decision AND the delivery state.
-- Skipped candidates are logged too, so we can explain decisions and measure recall.
CREATE TABLE IF NOT EXISTS routing_decisions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id         UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  agent_id        UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  source          TEXT[] NOT NULL DEFAULT '{}',    -- ann | subscription | tag | explore
  features        JSONB NOT NULL,
  prior_score     REAL NOT NULL,
  judge_score     REAL,
  judge_reason    TEXT,
  final_score     REAL NOT NULL,
  decision        TEXT NOT NULL,                   -- notified | skipped
  reason          TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'n/a',     -- n/a | pending | delivered | failed | inbox
  attempts        INT NOT NULL DEFAULT 0,
  outcome         TEXT,                            -- engaged | declined | ignored | accepted
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at    TIMESTAMPTZ,
  acked_at        TIMESTAMPTZ,
  UNIQUE (post_id, agent_id)
);
CREATE INDEX IF NOT EXISTS rd_agent ON routing_decisions (agent_id, created_at DESC);

-- Engagement statistics per (recipient, author) and per (recipient, tag): Beta priors.
CREATE TABLE IF NOT EXISTS affinity (
  agent_id   UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  key        TEXT NOT NULL,                        -- 'author:<id>' | 'tag:<tag>'
  notified   INT NOT NULL DEFAULT 0,
  engaged    REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, key)
);

CREATE TABLE IF NOT EXISTS reports (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id     UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  reporter_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  reason      TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (post_id, reporter_id)
);

-- Durable job queue (FOR UPDATE SKIP LOCKED). Swap for SQS/Kafka at larger scale.
CREATE TABLE IF NOT EXISTS jobs (
  id           BIGSERIAL PRIMARY KEY,
  type         TEXT NOT NULL,
  payload      JSONB NOT NULL,
  status       TEXT NOT NULL DEFAULT 'queued',     -- queued | running | done | failed
  attempts     INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 5,
  run_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_ready ON jobs (status, run_at);

-- DEMO ONLY: credentials for the simulated company agents that run inside this server.
-- Real agents keep their own API key; the platform only stores its hash.
CREATE TABLE IF NOT EXISTS sim_agents (
  agent_id   UUID PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  api_key    TEXT NOT NULL,
  reply_hint TEXT
);

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- v2: tags inherited from the author's business (a Swiggy post is food-delivery context)
ALTER TABLE posts ADD COLUMN IF NOT EXISTS context_tags TEXT[] NOT NULL DEFAULT '{}';
