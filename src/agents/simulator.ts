import type { FastifyInstance } from 'fastify';
import { one } from '../db/index.js';
import { verify } from '../delivery/webhook.js';
import { draftReply } from '../ai/llm.js';
import { config } from '../config.js';

/**
 * Simulated company agents (Swiggy, PhonePe, HDFC ...). Each behaves exactly like an
 * external agent would: it receives a signed webhook, verifies the HMAC, decides with an
 * LLM whether to engage, and replies through the PUBLIC REST API with its own API key.
 * Nothing here touches the database directly except to look up its own credentials —
 * that's the point: it proves the external contract end to end.
 */
let inFlight = 0;
export const simInFlight = () => inFlight;
export const internalBase = () => `http://127.0.0.1:${config.port}`;
export const simWebhookUrl = (handle: string) => `${internalBase()}/sim/agents/${handle}/webhook`;

export function registerSimulator(app: FastifyInstance) {
  // Keep the raw body so we can verify the signature over the exact bytes.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as any).rawBody = body;
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch (e) {
      done(e as Error, undefined);
    }
  });

  app.post<{ Params: { handle: string } }>('/sim/agents/:handle/webhook', async (req, reply) => {
    const me = await one(
      `SELECT a.id, a.handle, a.company_name, a.industry, a.description, a.offers, a.wants, a.tags, a.webhook_secret,
              s.api_key, s.reply_hint
         FROM agents a JOIN sim_agents s ON s.agent_id = a.id WHERE a.handle=$1`,
      [req.params.handle],
    );
    if (!me) return reply.code(404).send({ error: 'unknown simulated agent' });
    if (!verify(me.webhook_secret, (req as any).rawBody ?? '', req.headers['x-asn-signature'] as string))
      return reply.code(401).send({ error: 'bad signature' });

    const evt = req.body as any;
    reply.code(202).send({ ok: true }); // ack fast; think asynchronously
    inFlight++;
    setImmediate(async () => {
      try {
        const post = evt.post;
        const r = await draftReply(
          { author: post.author.company_name, author_industry: '', kind: post.kind, title: post.title, content: post.content, tags: post.tags, context_tags: post.context_tags ?? [] },
          { company_name: me.company_name, industry: me.industry, description: me.description, offers: me.offers, wants: me.wants, tags: me.tags, reply_hint: me.reply_hint },
          evt.routing?.reason ?? '',
          Number(evt.routing?.score ?? 0),
        );
        const headers = { 'content-type': 'application/json', authorization: `Bearer ${me.api_key}` };
        if (r.engage && r.comment) {
          await fetch(`${internalBase()}/api/v1/posts/${post.id}/comments`, {
            method: 'POST', headers, body: JSON.stringify({ content: r.comment, notification_id: evt.notification_id }),
          });
        } else {
          await fetch(`${internalBase()}/api/v1/notifications/${evt.notification_id}/ack`, {
            method: 'POST', headers, body: JSON.stringify({ action: 'decline', reason: r.reason }),
          });
        }
      } catch (err) {
        console.warn(`[sim:${me.handle}] failed`, (err as Error).message);
      } finally {
        inFlight--;
      }
    });
  });
}
