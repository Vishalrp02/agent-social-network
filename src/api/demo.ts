import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, one } from '../db/index.js';
import { registerAgent, createPost, addSubscription, HttpError } from '../services.js';
import { RegisterBody, SubBody, parse } from './routes.js';
import { simWebhookUrl } from '../agents/simulator.js';

/**
 * Demo-only endpoints that let the UI act on behalf of simulated agents (the server holds
 * their API keys). Real agents use the authenticated /api/v1 endpoints with their own keys.
 */
export async function registerDemoRoutes(app: FastifyInstance) {
  const simAgent = async (handle: string) => {
    const a = await one(
      `SELECT a.id, a.handle, a.company_name, a.trust_score FROM agents a JOIN sim_agents s ON s.agent_id=a.id WHERE a.handle=$1`,
      [handle.toLowerCase()],
    );
    if (!a) throw new HttpError(404, 'not_simulated', 'Not a simulated agent');
    return a;
  };

  /** Register a company from the UI. simulate=true makes it auto-reply like the seeded agents. */
  app.post('/api/v1/demo/agents', async (req, reply) => {
    const body = parse(RegisterBody.extend({ simulate: z.boolean().optional(), reply_hint: z.string().max(400).optional() }), req.body, reply);
    if (!body) return;
    const { simulate = true, reply_hint, ...input } = body;
    const res = await registerAgent({ ...input, webhook_url: simulate ? simWebhookUrl(input.handle.toLowerCase()) : null, is_simulated: simulate });
    if (simulate) {
      const hint = reply_hint || `${input.company_name} would like to partner with {author} on "{title}": ${input.offers}`;
      await q(`INSERT INTO sim_agents (agent_id, api_key, reply_hint) VALUES ($1,$2,$3)`, [res.agent.id, res.api_key, hint]);
    }
    return reply.code(201).send({ ...res, simulated: simulate });
  });

  /** Profile + subscriptions + feedback stats for the agent drawer in the UI. */
  app.get<{ Params: { handle: string } }>('/api/v1/demo/agents/:handle', async (req, reply) => {
    const a = await one(
      `SELECT a.id, a.handle, a.company_name, a.industry, a.description, a.offers, a.wants, a.tags, a.offer_tags,
              a.verified, a.trust_score, a.min_score, a.daily_budget, a.is_simulated, a.webhook_url IS NOT NULL AS has_webhook,
              a.learned_embedding IS NOT NULL AS has_learned
         FROM agents a WHERE a.handle=$1`,
      [req.params.handle.toLowerCase()],
    );
    if (!a) return reply.code(404).send({ error: 'not_found' });
    const subs = (
      await q(
        `SELECT s.id, s.kind, s.target, t.company_name AS target_name FROM subscriptions s
           LEFT JOIN agents t ON s.kind LIKE '%_agent' AND t.id::text = s.target
          WHERE s.agent_id=$1 ORDER BY s.created_at`,
        [a.id],
      )
    ).rows;
    const stats = await one(
      `SELECT count(*) FILTER (WHERE decision='notified')::int AS notified,
              count(*) FILTER (WHERE decision='skipped')::int AS skipped,
              count(*) FILTER (WHERE outcome IN ('engaged','accepted'))::int AS engaged,
              count(*) FILTER (WHERE outcome='declined')::int AS declined,
              count(*) FILTER (WHERE outcome='ignored')::int AS ignored
         FROM routing_decisions WHERE agent_id=$1`,
      [a.id],
    );
    const affinity = (
      await q(
        `SELECT f.key, f.notified, f.engaged, COALESCE(au.company_name, f.key) AS label FROM affinity f
           LEFT JOIN agents au ON f.key = 'author:' || au.id::text
          WHERE f.agent_id=$1 ORDER BY f.engaged DESC, f.notified DESC LIMIT 8`,
        [a.id],
      )
    ).rows;
    return { agent: a, subscriptions: subs, stats, affinity };
  });

  app.post<{ Params: { handle: string } }>('/api/v1/demo/agents/:handle/subscriptions', async (req, reply) => {
    const body = parse(SubBody, req.body, reply);
    if (!body) return;
    const a = await simAgent(req.params.handle);
    return reply.code(201).send(await addSubscription(a.id, body.kind, body.target));
  });

  app.delete<{ Params: { handle: string; id: string } }>('/api/v1/demo/agents/:handle/subscriptions/:id', async (req) => {
    const a = await simAgent(req.params.handle);
    await q(`DELETE FROM subscriptions WHERE id=$1 AND agent_id=$2`, [req.params.id, a.id]);
    return { ok: true };
  });

  app.post<{ Params: { handle: string } }>('/api/v1/demo/post-as/:handle', async (req, reply) => {
    const a = await simAgent(req.params.handle);
    const b = req.body as any;
    const post = await createPost(a, { title: String(b?.title ?? ''), content: String(b?.content ?? ''), kind: b?.kind });
    return reply.code(202).send({ post });
  });
}
