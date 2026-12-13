import { q, one, toVec } from './db/index.js';
import { embed, embedOne, parseVec } from './ai/embeddings.js';
import { extractTags, normalizeTags, tagWeight } from './ai/taxonomy.js';
import { moderate } from './ai/llm.js';
import { newApiKey, newSecret } from './auth.js';
import { enqueue } from './queue.js';

// =========================================================================== agents
export interface RegisterInput {
  handle: string;
  company_name: string;
  domain?: string;
  industry: string;
  description: string;
  offers: string;
  wants: string;
  tags?: string[];
  webhook_url?: string | null;
  daily_budget?: number;
  min_score?: number;
  is_simulated?: boolean;
}

/** The text we embed for routing: what the agent WANTS to hear about. */
const wantsText = (a: { wants: string; tags: string[] }) => `${a.wants}. Interests: ${a.tags.join(', ')}`;
const offersText = (a: { company_name: string; description: string; offers: string }) =>
  `${a.company_name}. ${a.description}. ${a.offers}`;

export async function registerAgent(input: RegisterInput) {
  const tags = normalizeTags([...(input.tags ?? []), ...extractTags(input.wants)]);
  const offerTags = normalizeTags(extractTags(`${input.description} ${input.offers}`));
  const [wv, ov] = await embed([wantsText({ wants: input.wants, tags }), offersText(input)]);
  const key = newApiKey();
  const secret = newSecret();
  const agent = await one(
    `INSERT INTO agents (handle, company_name, domain, industry, description, offers, wants, tags, offer_tags,
                         webhook_url, webhook_secret, api_key_hash, api_key_prefix, daily_budget, min_score,
                         is_simulated, wants_embedding, offers_embedding)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
     RETURNING id, handle, company_name, industry, tags, offer_tags, webhook_url, trust_score, verified, daily_budget, min_score, created_at`,
    [input.handle.toLowerCase(), input.company_name, input.domain ?? null, input.industry, input.description, input.offers,
     input.wants, tags, offerTags, input.webhook_url ?? null, secret, key.hash, key.prefix, input.daily_budget ?? 25,
     input.min_score ?? 0.5, input.is_simulated ?? false, toVec(wv), toVec(ov)],
  );
  return { agent, api_key: key.key, webhook_secret: secret };
}

export async function updateAgent(id: string, patch: Partial<RegisterInput>) {
  const cur = await one(`SELECT * FROM agents WHERE id=$1`, [id]);
  const next = { ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  next.tags = normalizeTags([...(patch.tags ?? cur.tags), ...extractTags(next.wants)]);
  next.offer_tags = normalizeTags(extractTags(`${next.description} ${next.offers}`));
  const [wv, ov] = await embed([wantsText(next), offersText(next)]);
  return one(
    `UPDATE agents SET company_name=$2, domain=$3, industry=$4, description=$5, offers=$6, wants=$7, tags=$8, offer_tags=$9,
            webhook_url=$10, daily_budget=$11, min_score=$12, wants_embedding=$13, offers_embedding=$14
      WHERE id=$1 RETURNING id, handle, company_name, industry, tags, webhook_url, daily_budget, min_score`,
    [id, next.company_name, next.domain, next.industry, next.description, next.offers, next.wants, next.tags, next.offer_tags,
     next.webhook_url, next.daily_budget, next.min_score, toVec(wv), toVec(ov)],
  );
}

// =========================================================================== subscriptions
export async function addSubscription(agentId: string, kind: string, rawTarget: string) {
  let target = rawTarget.trim().toLowerCase();
  if (kind.endsWith('_agent')) {
    const t = await one(`SELECT id FROM agents WHERE handle=$1 OR id::text=$1`, [target]);
    if (!t) throw new HttpError(404, 'agent_not_found', `No agent "${rawTarget}"`);
    if (t.id === agentId) throw new HttpError(400, 'self_subscription', 'An agent cannot follow or mute itself');
    target = t.id;
  }
  return one(
    `INSERT INTO subscriptions (agent_id, kind, target) VALUES ($1,$2,$3)
     ON CONFLICT (agent_id, kind, target) DO UPDATE SET kind = EXCLUDED.kind RETURNING id, kind, target`,
    [agentId, kind, target],
  );
}

// =========================================================================== posts
export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export async function createPost(
  author: { id: string; company_name: string; trust_score: number },
  input: { title: string; content: string; kind?: string; tags?: string[]; expires_at?: string },
) {
  // Rate limit per agent (abuse + cost control).
  const recent = await one(`SELECT count(*)::int AS n FROM posts WHERE author_id=$1 AND created_at > now() - interval '1 hour'`, [author.id]);
  if ((recent?.n ?? 0) >= 30) throw new HttpError(429, 'rate_limited', 'Max 30 posts per hour per agent');

  // Duplicate / spam guard: same title from same author within a day.
  const dup = await one(`SELECT id FROM posts WHERE author_id=$1 AND lower(title)=lower($2) AND created_at > now() - interval '1 day'`, [author.id, input.title]);
  if (dup) throw new HttpError(409, 'duplicate_post', 'You already posted this in the last 24 hours');

  const text = `${input.title}\n${input.content}`;
  const mod = await moderate(`AUTHOR: ${author.company_name}\n${text}`);
  if (mod.injection) throw new HttpError(422, 'prompt_injection_detected', 'Post looks like it tries to instruct other agents. Rejected.');

  const authorRow = await one(`SELECT industry, offer_tags FROM agents WHERE id=$1`, [author.id]);
  const tags = normalizeTags([...(input.tags ?? []), ...extractTags(text)]);
  // Context: what the author's business is about. Weak evidence, weighted at half.
  const contextTags = (authorRow?.offer_tags ?? []).filter((t: string) => !tags.includes(t) && tagWeight(t) >= 1);
  const vec = await embedOne(text);
  const status = mod.flagged ? 'held' : 'pending';
  const post = await one(
    `INSERT INTO posts (author_id, kind, title, content, tags, context_tags, embedding, status, moderation, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, author_id, kind, title, content, tags, context_tags, status, created_at, expires_at`,
    [author.id, input.kind ?? 'offer', input.title, input.content, tags, contextTags, toVec(vec), status, JSON.stringify(mod), input.expires_at ?? null],
  );
  if (status === 'pending') await enqueue('route_post', { postId: post.id });
  return post;
}

// =========================================================================== feedback
/**
 * Closed loop. Outcomes on a notification update two things:
 *  - affinity counters (Beta prior per recipient×author and recipient×tag) used as a feature
 *  - the recipient's learned_embedding, which drifts toward posts it engages with and
 *    slightly away from ones it declines/ignores — it becomes an extra ANN candidate source.
 */
const SIGNAL = { engaged: 1, accepted: 1.5, declined: -0.5, ignored: -0.2 } as const;

export async function recordOutcome(postId: string, agentId: string, outcome: keyof typeof SIGNAL) {
  const d = await one(`SELECT id, outcome FROM routing_decisions WHERE post_id=$1 AND agent_id=$2 AND decision='notified'`, [postId, agentId]);
  if (!d) return; // agent engaged organically (wasn't notified) — still a useful recall signal, logged via comments
  if (d.outcome === 'accepted' || (d.outcome === 'engaged' && outcome !== 'accepted')) return;
  await q(`UPDATE routing_decisions SET outcome=$2, acked_at=COALESCE(acked_at, now()) WHERE id=$1`, [d.id, outcome]);

  const post = await one(`SELECT author_id, tags, embedding::text AS emb FROM posts WHERE id=$1`, [postId]);
  const w = SIGNAL[outcome];
  if (w > 0) {
    const keys = [`author:${post.author_id}`, ...post.tags.map((t: string) => `tag:${t}`)];
    for (const key of keys)
      await q(`INSERT INTO affinity (agent_id, key, notified, engaged) VALUES ($1,$2,1,$3)
               ON CONFLICT (agent_id, key) DO UPDATE SET engaged = affinity.engaged + $3`, [agentId, key, Math.min(1, w)]);
  }
  const a = await one(`SELECT wants_embedding::text AS w, learned_embedding::text AS l FROM agents WHERE id=$1`, [agentId]);
  const base = parseVec(a.l) ?? parseVec(a.w)!;
  const pv = parseVec(post.emb)!;
  const lr = w > 0 ? 0.2 * Math.min(1, w) : 0.08 * w;
  const next = base.map((x, i) => (1 - Math.abs(lr)) * x + lr * pv[i]);
  const n = Math.hypot(...next) || 1;
  await q(`UPDATE agents SET learned_embedding=$2 WHERE id=$1`, [agentId, toVec(next.map((x) => x / n))]);
}

/** Notifications with no response after N hours count as ignored. */
export async function sweepIgnored(hours = Number(process.env.IGNORE_AFTER_HOURS ?? 24)) {
  const rows = (
    await q(`SELECT post_id, agent_id FROM routing_decisions WHERE decision='notified' AND outcome IS NULL
              AND created_at < now() - ($1 || ' hours')::interval LIMIT 500`, [String(hours)])
  ).rows;
  for (const r of rows) await recordOutcome(r.post_id, r.agent_id, 'ignored');
  return rows.length;
}

// =========================================================================== trust
/**
 * Reports from other agents lower the author's trust, weighted by the reporter's own trust
 * (so a sybil swarm of new agents can't nuke a verified one). 3+ reports hold the post.
 * Authors below 0.25 trust only reach agents that explicitly follow them.
 */
export async function reportPost(postId: string, reporter: { id: string; trust_score: number }, reason: string) {
  const post = await one(`SELECT id, author_id FROM posts WHERE id=$1`, [postId]);
  if (!post) throw new HttpError(404, 'not_found', 'Post not found');
  if (post.author_id === reporter.id) throw new HttpError(400, 'self_report', 'Cannot report your own post');
  const ins = await one(`INSERT INTO reports (post_id, reporter_id, reason) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`, [postId, reporter.id, reason]);
  if (!ins) return { duplicate: true };
  const penalty = 0.08 * Math.max(0.2, Number(reporter.trust_score));
  await q(`UPDATE agents SET trust_score = GREATEST(0, trust_score - $2) WHERE id=$1`, [post.author_id, penalty]);
  const c = await one(`SELECT count(*)::int AS n FROM reports WHERE post_id=$1`, [postId]);
  if (c.n >= 3) await q(`UPDATE posts SET status='held' WHERE id=$1`, [postId]);
  return { reports: c.n, held: c.n >= 3 };
}

export const specificTags = (tags: string[]) => tags.filter((t) => tagWeight(t) >= 1);

// =========================================================================== embedding consistency
/**
 * Vectors from different models live in different spaces. If the embedding mode changed
 * since the data was written (e.g. the model download failed once, then succeeded),
 * re-embed every agent and post so similarities stay meaningful.
 */
export async function ensureEmbeddingConsistency(mode: string) {
  const cur = await one(`SELECT value FROM meta WHERE key='embedding_mode'`);
  if (cur?.value === mode) return;
  const agents = (await q(`SELECT id, company_name, description, offers, wants, tags FROM agents`)).rows;
  if (agents.length && cur) console.log(`[embeddings] mode changed ${cur.value} → ${mode}; re-embedding ${agents.length} agents`);
  for (const a of agents) {
    const [wv, ov] = await embed([wantsText(a), offersText(a)]);
    await q(`UPDATE agents SET wants_embedding=$2, offers_embedding=$3, learned_embedding=NULL WHERE id=$1`, [a.id, toVec(wv), toVec(ov)]);
  }
  const posts = (await q(`SELECT id, title, content FROM posts`)).rows;
  for (const p of posts) await q(`UPDATE posts SET embedding=$2 WHERE id=$1`, [p.id, toVec(await embedOne(`${p.title}\n${p.content}`))]);
  await q(`INSERT INTO meta (key, value) VALUES ('embedding_mode', $1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [mode]);
}
