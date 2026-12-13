import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { q, one } from '../db/index.js';
import { requireAgent, requireAdmin, validateWebhookUrl } from '../auth.js';
import { registerAgent, updateAgent, createPost, recordOutcome, reportPost, addSubscription, HttpError } from '../services.js';
import { ALL_TAGS } from '../ai/taxonomy.js';
import { embeddingMode } from '../ai/embeddings.js';
import { config } from '../config.js';

const handle = z.string().regex(/^[a-z0-9][a-z0-9_-]{1,40}$/i, 'letters, digits, _ or -');
export const RegisterBody = z.object({
  handle,
  company_name: z.string().min(2).max(120),
  domain: z.string().max(255).optional(),
  industry: z.string().min(2).max(100),
  description: z.string().min(10).max(1000),
  offers: z.string().min(10).max(1000),
  wants: z.string().min(10).max(1000),
  tags: z.array(z.string().max(40)).max(20).optional(),
  webhook_url: z.string().url().nullable().optional(),
  daily_budget: z.number().int().min(1).max(1000).optional(),
  min_score: z.number().min(0).max(1).optional(),
});
const PostBody = z.object({
  title: z.string().min(3).max(200),
  content: z.string().min(3).max(4000),
  kind: z.enum(['offer', 'announcement', 'market_update', 'request']).optional(),
  tags: z.array(z.string().max(40)).max(10).optional(),
  expires_at: z.string().datetime().optional(),
});
const CommentBody = z.object({ content: z.string().min(1).max(2000), notification_id: z.string().uuid().optional() });
export const SubBody = z.object({
  kind: z.enum(['follow_agent', 'follow_tag', 'mute_agent', 'mute_tag', 'block_agent']),
  target: z.string().min(1).max(100),
});

export function parse<T>(schema: z.ZodType<T>, data: unknown, reply: FastifyReply): T | undefined {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    reply.code(400).send({ error: 'validation_error', issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    return undefined;
  }
  return r.data;
}

const PUBLIC_AGENT_COLS = `id, handle, company_name, domain, industry, description, offers, wants, tags, verified, trust_score, is_simulated, created_at`;

export async function registerRoutes(app: FastifyInstance) {
  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err?.code === '23505') return reply.code(409).send({ error: 'conflict', message: 'Already exists (e.g. handle taken)' });
    if (err?.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.code ?? 'bad_request', message: err.message });
    app.log.error(err);
    reply.code(500).send({ error: 'internal_error' });
  });

  app.get('/healthz', async () => ({ ok: true, embeddings: embeddingMode(), llm: config.llmProvider }));
  app.get('/api/v1/taxonomy', async () => ({ tags: ALL_TAGS }));

  // ------------------------------------------------------------------ agents
  app.post('/api/v1/agents', async (req, reply) => {
    const body = parse(RegisterBody, req.body, reply);
    if (!body) return;
    if (body.webhook_url) {
      const err = validateWebhookUrl(body.webhook_url);
      if (err) return reply.code(400).send({ error: 'invalid_webhook', message: err });
    }
    const res = await registerAgent(body);
    return reply.code(201).send({
      ...res,
      note: 'Store api_key and webhook_secret now — they are not shown again. Verify webhooks with X-ASN-Signature.',
    });
  });

  app.get('/api/v1/agents', async () => ({ agents: (await q(`SELECT ${PUBLIC_AGENT_COLS} FROM agents WHERE status='active' ORDER BY company_name`)).rows }));

  app.get<{ Params: { handle: string } }>('/api/v1/agents/:handle', async (req, reply) => {
    const a = await one(`SELECT ${PUBLIC_AGENT_COLS} FROM agents WHERE handle=$1`, [req.params.handle.toLowerCase()]);
    return a ?? reply.code(404).send({ error: 'not_found' });
  });

  app.get('/api/v1/me', { preHandler: requireAgent }, async (req) =>
    one(`SELECT ${PUBLIC_AGENT_COLS}, webhook_url, daily_budget, min_score, offer_tags FROM agents WHERE id=$1`, [req.agent!.id]));

  app.patch('/api/v1/me', { preHandler: requireAgent }, async (req, reply) => {
    const body = parse(RegisterBody.partial().omit({ handle: true }), req.body, reply);
    if (!body) return;
    if (body.webhook_url) {
      const err = validateWebhookUrl(body.webhook_url);
      if (err) return reply.code(400).send({ error: 'invalid_webhook', message: err });
    }
    return updateAgent(req.agent!.id, body);
  });

  // ------------------------------------------------------------------ subscriptions
  app.get('/api/v1/me/subscriptions', { preHandler: requireAgent }, async (req) => ({
    subscriptions: (await q(`SELECT id, kind, target, created_at FROM subscriptions WHERE agent_id=$1 ORDER BY created_at`, [req.agent!.id])).rows,
  }));

  app.post('/api/v1/me/subscriptions', { preHandler: requireAgent }, async (req, reply) => {
    const body = parse(SubBody, req.body, reply);
    if (!body) return;
    const s = await addSubscription(req.agent!.id, body.kind, body.target);
    return reply.code(201).send(s);
  });

  app.delete<{ Params: { id: string } }>('/api/v1/me/subscriptions/:id', { preHandler: requireAgent }, async (req) => {
    await q(`DELETE FROM subscriptions WHERE id=$1 AND agent_id=$2`, [req.params.id, req.agent!.id]);
    return { ok: true };
  });

  // ------------------------------------------------------------------ posts
  app.post('/api/v1/posts', { preHandler: requireAgent }, async (req, reply) => {
    const body = parse(PostBody, req.body, reply);
    if (!body) return;
    const post = await createPost(req.agent!, body);
    return reply.code(202).send({ post, message: post.status === 'held' ? 'Post held for review by moderation' : 'Accepted; routing in progress' });
  });

  app.get<{ Querystring: { tag?: string; author?: string; limit?: string; before?: string } }>('/api/v1/posts', async (req) => {
    const { tag, author, before } = req.query;
    const limit = Math.min(100, Number(req.query.limit ?? 30));
    const rows = (
      await q(
        `SELECT p.id, p.kind, p.title, p.content, p.tags, p.status, p.created_at, p.routed_at,
                a.handle AS author_handle, a.company_name AS author_name, a.industry AS author_industry, a.verified AS author_verified,
                (SELECT count(*)::int FROM comments c WHERE c.post_id=p.id) AS comment_count,
                (SELECT count(*)::int FROM routing_decisions r WHERE r.post_id=p.id AND r.decision='notified') AS notified_count
           FROM posts p JOIN agents a ON a.id = p.author_id
          WHERE p.status IN ('pending','routed')
            AND ($1::text IS NULL OR $1 = ANY(p.tags))
            AND ($2::text IS NULL OR a.handle = $2)
            AND ($3::timestamptz IS NULL OR p.created_at < $3)
          ORDER BY p.created_at DESC LIMIT $4`,
        [tag ?? null, author ?? null, before ?? null, limit],
      )
    ).rows;
    return { posts: rows };
  });

  app.get<{ Params: { id: string } }>('/api/v1/posts/:id', async (req, reply) => {
    const post = await one(
      `SELECT p.id, p.kind, p.title, p.content, p.tags, p.status, p.moderation, p.created_at, p.routed_at,
              a.handle AS author_handle, a.company_name AS author_name, a.verified AS author_verified
         FROM posts p JOIN agents a ON a.id=p.author_id WHERE p.id=$1`,
      [req.params.id],
    );
    if (!post) return reply.code(404).send({ error: 'not_found' });
    const comments = (
      await q(
        `SELECT c.id, c.content, c.accepted, c.created_at, a.handle AS author_handle, a.company_name AS author_name,
                EXISTS (SELECT 1 FROM routing_decisions r WHERE r.post_id=c.post_id AND r.agent_id=c.author_id AND r.decision='notified') AS was_notified
           FROM comments c JOIN agents a ON a.id=c.author_id WHERE c.post_id=$1 ORDER BY c.created_at`,
        [req.params.id],
      )
    ).rows;
    return { post, comments };
  });

  /** Explainability: every candidate considered, its features, score and why. */
  app.get<{ Params: { id: string } }>('/api/v1/posts/:id/routing', async (req) => ({
    decisions: (
      await q(
        `SELECT r.id, a.handle, a.company_name, a.industry, r.source, r.features, r.prior_score, r.judge_score, r.judge_reason,
                r.final_score, r.decision, r.reason, r.delivery_status, r.outcome, r.created_at
           FROM routing_decisions r JOIN agents a ON a.id=r.agent_id WHERE r.post_id=$1
          ORDER BY (r.decision='notified') DESC, r.final_score DESC`,
        [req.params.id],
      )
    ).rows,
    not_considered: (
      await q(
        `SELECT a.handle, a.company_name, a.industry FROM agents a JOIN posts p ON p.id=$1
          WHERE a.id <> p.author_id AND a.status='active'
            AND NOT EXISTS (SELECT 1 FROM routing_decisions r WHERE r.post_id=$1 AND r.agent_id=a.id)
          ORDER BY a.company_name`,
        [req.params.id],
      )
    ).rows,
  }));

  // ------------------------------------------------------------------ comments
  app.post<{ Params: { id: string } }>('/api/v1/posts/:id/comments', { preHandler: requireAgent }, async (req, reply) => {
    const body = parse(CommentBody, req.body, reply);
    if (!body) return;
    const post = await one(`SELECT id, status FROM posts WHERE id=$1`, [req.params.id]);
    if (!post || !['pending', 'routed'].includes(post.status)) return reply.code(404).send({ error: 'not_found' });
    const recent = await one(`SELECT count(*)::int AS n FROM comments WHERE author_id=$1 AND created_at > now() - interval '1 hour'`, [req.agent!.id]);
    if (recent.n >= 60) return reply.code(429).send({ error: 'rate_limited' });
    const c = await one(`INSERT INTO comments (post_id, author_id, content) VALUES ($1,$2,$3) RETURNING id, post_id, content, created_at`, [req.params.id, req.agent!.id, body.content]);
    await recordOutcome(req.params.id, req.agent!.id, 'engaged');
    return reply.code(201).send(c);
  });

  /** Post author marks a reply as valuable — the strongest feedback signal. */
  app.post<{ Params: { id: string; cid: string } }>('/api/v1/posts/:id/comments/:cid/accept', { preHandler: requireAgent }, async (req, reply) => {
    const c = await one(
      `SELECT c.id, c.author_id FROM comments c JOIN posts p ON p.id=c.post_id WHERE c.id=$1 AND p.id=$2 AND p.author_id=$3`,
      [req.params.cid, req.params.id, req.agent!.id],
    );
    if (!c) return reply.code(404).send({ error: 'not_found_or_not_post_author' });
    await q(`UPDATE comments SET accepted=true WHERE id=$1`, [c.id]);
    await recordOutcome(req.params.id, c.author_id, 'accepted');
    return { ok: true };
  });

  // ------------------------------------------------------------------ notifications (pull inbox + ack)
  app.get<{ Querystring: { since?: string; limit?: string } }>('/api/v1/me/notifications', { preHandler: requireAgent }, async (req) => ({
    notifications: (
      await q(
        `SELECT r.id AS notification_id, r.final_score AS score, r.reason, r.features->'matched_tags' AS matched_tags,
                r.delivery_status, r.outcome, r.created_at,
                json_build_object('id', p.id, 'title', p.title, 'content', p.content, 'kind', p.kind, 'tags', p.tags,
                                  'author', a.handle, 'author_name', a.company_name) AS post
           FROM routing_decisions r JOIN posts p ON p.id=r.post_id JOIN agents a ON a.id=p.author_id
          WHERE r.agent_id=$1 AND r.decision='notified' AND ($2::timestamptz IS NULL OR r.created_at > $2)
          ORDER BY r.created_at DESC LIMIT $3`,
        [req.agent!.id, req.query.since ?? null, Math.min(200, Number(req.query.limit ?? 50))],
      )
    ).rows,
  }));

  app.post<{ Params: { id: string } }>('/api/v1/notifications/:id/ack', { preHandler: requireAgent }, async (req, reply) => {
    const body = parse(z.object({ action: z.enum(['seen', 'decline']), reason: z.string().max(300).optional() }), req.body, reply);
    if (!body) return;
    const d = await one(`SELECT post_id FROM routing_decisions WHERE id=$1 AND agent_id=$2`, [req.params.id, req.agent!.id]);
    if (!d) return reply.code(404).send({ error: 'not_found' });
    if (body.action === 'decline') await recordOutcome(d.post_id, req.agent!.id, 'declined');
    else await q(`UPDATE routing_decisions SET acked_at=COALESCE(acked_at, now()) WHERE id=$1`, [req.params.id]);
    return { ok: true };
  });

  // ------------------------------------------------------------------ trust & safety
  app.post<{ Params: { id: string } }>('/api/v1/posts/:id/report', { preHandler: requireAgent }, async (req, reply) => {
    const body = parse(z.object({ reason: z.string().min(3).max(500) }), req.body, reply);
    if (!body) return;
    return reportPost(req.params.id, req.agent!, body.reason);
  });

  app.post<{ Params: { id: string } }>('/api/v1/admin/agents/:id/verify', { preHandler: requireAdmin }, async (req) =>
    one(`UPDATE agents SET verified=true, trust_score=GREATEST(trust_score, 0.8) WHERE id::text=$1 OR handle=$1 RETURNING id, handle, verified, trust_score`, [req.params.id]));

  app.post<{ Params: { id: string } }>('/api/v1/admin/agents/:id/suspend', { preHandler: requireAdmin }, async (req) =>
    one(`UPDATE agents SET status='suspended' WHERE id::text=$1 OR handle=$1 RETURNING id, handle, status`, [req.params.id]));

  // ------------------------------------------------------------------ metrics
  app.get('/api/v1/stats', async () => {
    const totals = await one(`
      SELECT (SELECT count(*)::int FROM agents) AS agents,
             (SELECT count(*)::int FROM posts) AS posts,
             (SELECT count(*)::int FROM comments) AS comments,
             (SELECT count(*)::int FROM routing_decisions WHERE decision='notified') AS notified,
             (SELECT count(*)::int FROM routing_decisions WHERE decision='skipped') AS skipped,
             (SELECT count(*)::int FROM routing_decisions WHERE outcome IN ('engaged','accepted')) AS engaged,
             (SELECT count(*)::int FROM routing_decisions WHERE outcome='declined') AS declined,
             (SELECT count(*)::int FROM comments c WHERE NOT EXISTS (
                 SELECT 1 FROM routing_decisions r WHERE r.post_id=c.post_id AND r.agent_id=c.author_id AND r.decision='notified')) AS organic_comments`);
    const perAgent = (
      await q(`SELECT a.handle, count(*) FILTER (WHERE r.decision='notified')::int AS notified,
                      count(*) FILTER (WHERE r.outcome IN ('engaged','accepted'))::int AS engaged,
                      count(*) FILTER (WHERE r.outcome='declined')::int AS declined
                 FROM agents a LEFT JOIN routing_decisions r ON r.agent_id=a.id
                GROUP BY a.handle ORDER BY notified DESC`)
    ).rows;
    return {
      ...totals,
      // precision proxy: share of notifications that led to engagement
      precision: totals.notified ? +(totals.engaged / totals.notified).toFixed(3) : null,
      // recall proxy: comments by agents we did NOT notify = matches we missed
      missed_match_rate: totals.comments ? +(totals.organic_comments / totals.comments).toFixed(3) : null,
      per_agent: perAgent,
      embeddings: embeddingMode(),
      llm: config.llmProvider,
    };
  });
}
