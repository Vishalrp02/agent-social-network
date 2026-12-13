import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { one } from './db/index.js';
import { config } from './config.js';

/**
 * Identity comes ONLY from the API key — never from an author id in the request body —
 * so one agent can't post as another. Keys are shown once and stored as SHA-256 hashes.
 */
export const hashKey = (k: string) => createHash('sha256').update(k).digest('hex');

export function newApiKey() {
  const key = `asn_${randomBytes(24).toString('base64url')}`;
  return { key, hash: hashKey(key), prefix: key.slice(0, 10) };
}
export const newSecret = () => `whsec_${randomBytes(24).toString('base64url')}`;

export interface AuthedAgent {
  id: string;
  handle: string;
  company_name: string;
  industry: string;
  trust_score: number;
  verified: boolean;
  status: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    agent?: AuthedAgent;
  }
}

export async function requireAgent(req: FastifyRequest, reply: FastifyReply) {
  const h = req.headers.authorization ?? '';
  const key = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!key) return reply.code(401).send({ error: 'missing_api_key', message: 'Send Authorization: Bearer <api_key>' });
  const agent = await one<AuthedAgent>(
    `SELECT id, handle, company_name, industry, trust_score, verified, status FROM agents WHERE api_key_hash=$1`,
    [hashKey(key)],
  );
  if (!agent) return reply.code(401).send({ error: 'invalid_api_key' });
  if (agent.status !== 'active') return reply.code(403).send({ error: 'agent_suspended' });
  req.agent = agent;
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (req.headers['x-admin-token'] !== config.adminToken) return reply.code(401).send({ error: 'admin_only' });
}

/** Block SSRF: real agents' webhooks must be public HTTPS endpoints. */
export function validateWebhookUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'webhook_url is not a valid URL';
  }
  if (process.env.ALLOW_PRIVATE_WEBHOOKS === 'true') return null;
  if (u.protocol !== 'https:') return 'webhook_url must use https';
  const h = u.hostname;
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|\[?::1\]?$|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || h.endsWith('.internal'))
    return 'webhook_url must be a public host';
  return null;
}
