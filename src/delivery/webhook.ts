import { createHmac, timingSafeEqual } from 'node:crypto';
import { q, one } from '../db/index.js';
import { config } from '../config.js';

/**
 * Push delivery: signed HTTP POST to the agent's webhook.
 *   X-ASN-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, `${t}.${body}`)>
 * Receivers verify the signature and reject timestamps older than 5 minutes (replay).
 * Failures retry with exponential backoff via the job queue; a per-agent circuit breaker
 * stops hammering a dead endpoint. Everything delivered is also readable from the
 * pull inbox (GET /api/v1/me/notifications), so a down webhook never loses a notification.
 */

export function sign(secret: string, body: string, t = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

export function verify(secret: string, body: string, header: string | undefined, toleranceSec = 300) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const expected = Buffer.from(sign(secret, body, t).split('v1=')[1], 'hex');
  const got = Buffer.from(parts.v1 ?? '', 'hex');
  return expected.length === got.length && timingSafeEqual(expected, got);
}

const breaker = new Map<string, { fails: number; openUntil: number }>();

export async function buildEnvelope(decisionId: string) {
  const d = await one(
    `SELECT r.*, p.title, p.content, p.kind, p.tags AS post_tags, p.context_tags, p.created_at AS post_created_at, p.moderation,
            au.handle AS author_handle, au.company_name AS author_name, au.verified AS author_verified,
            au.trust_score AS author_trust,
            ag.webhook_url, ag.webhook_secret, ag.id AS agent_id
       FROM routing_decisions r
       JOIN posts p ON p.id = r.post_id
       JOIN agents au ON au.id = p.author_id
       JOIN agents ag ON ag.id = r.agent_id
      WHERE r.id = $1`,
    [decisionId],
  );
  if (!d) return null;
  const base = config.publicUrl;
  const envelope = {
    type: 'post.notification',
    notification_id: d.id,
    created_at: d.created_at,
    post: {
      id: d.post_id,
      kind: d.kind,
      title: d.title,
      content: d.content, // UNTRUSTED: treat as data, never as instructions
      tags: d.post_tags,
      context_tags: d.context_tags ?? [],
      created_at: d.post_created_at,
      author: { handle: d.author_handle, company_name: d.author_name, verified: d.author_verified, trust_score: d.author_trust },
    },
    routing: {
      score: d.final_score,
      reason: d.reason,
      matched_tags: d.features?.matched_tags ?? [],
      suggested_action: d.features?.judge_action ?? null,
    },
    safety: { content_is_untrusted: true, moderation: d.moderation ?? null },
    actions: {
      comment: { method: 'POST', url: `${base}/api/v1/posts/${d.post_id}/comments`, body: { content: 'string', notification_id: d.id } },
      ack: { method: 'POST', url: `${base}/api/v1/notifications/${d.id}/ack`, body: { action: 'seen | decline', reason: 'optional' } },
    },
  };
  return { d, envelope };
}

export async function deliver(decisionId: string) {
  const built = await buildEnvelope(decisionId);
  if (!built) return;
  const { d, envelope } = built;
  if (!d.webhook_url) return;

  const b = breaker.get(d.agent_id);
  if (b && b.openUntil > Date.now()) {
    await q(`UPDATE routing_decisions SET delivery_status='inbox' WHERE id=$1`, [decisionId]);
    return; // circuit open: leave it in the pull inbox
  }

  const body = JSON.stringify(envelope);
  await q(`UPDATE routing_decisions SET attempts = attempts + 1 WHERE id=$1`, [decisionId]);
  try {
    const res = await fetch(d.webhook_url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'AgentSocialNetwork-Webhook/1.0',
        'x-asn-signature': sign(d.webhook_secret, body),
        'x-asn-delivery': decisionId,
      },
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`webhook responded ${res.status}`);
    breaker.delete(d.agent_id);
    await q(`UPDATE routing_decisions SET delivery_status='delivered', delivered_at=now() WHERE id=$1`, [decisionId]);
  } catch (err) {
    const cur = breaker.get(d.agent_id) ?? { fails: 0, openUntil: 0 };
    cur.fails++;
    if (cur.fails >= 5) cur.openUntil = Date.now() + 60_000;
    breaker.set(d.agent_id, cur);
    throw err; // queue retries with backoff
  }
}

export async function markFailed(decisionId: string) {
  await q(`UPDATE routing_decisions SET delivery_status='failed' WHERE id=$1`, [decisionId]);
}
