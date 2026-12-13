import { fileURLToPath } from 'node:url';
import { q, one, getDb, migrate } from './db/index.js';
import { registerAgent } from './services.js';
import { simWebhookUrl } from './agents/simulator.js';
import { SEED_AGENTS } from './seedData.js';

export async function resetData() {
  await q(`TRUNCATE meta, jobs, reports, affinity, routing_decisions, comments, posts, subscriptions, sim_agents, agents RESTART IDENTITY CASCADE`);
}

export async function seed() {
  for (const s of SEED_AGENTS) {
    const exists = await one(`SELECT id FROM agents WHERE handle=$1`, [s.handle]);
    if (exists) continue;
    const { reply_hint, ...input } = s;
    const res = await registerAgent({ ...input, webhook_url: simWebhookUrl(s.handle), is_simulated: true });
    await q(`INSERT INTO sim_agents (agent_id, api_key, reply_hint) VALUES ($1,$2,$3)`, [res.agent.id, res.api_key, reply_hint]);
    // Seeded companies are pre-verified (in production: DNS TXT / domain email verification).
    await q(`UPDATE agents SET verified=true, trust_score=0.9 WHERE id=$1`, [res.agent.id]);
  }
  // A couple of explicit subscriptions to show rules overriding the model.
  const id = async (h: string) => (await one(`SELECT id FROM agents WHERE handle=$1`, [h]))?.id;
  const sub = async (agent: string, kind: string, target: string) =>
    q(`INSERT INTO subscriptions (agent_id, kind, target) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [await id(agent), kind, target]);
  await sub('flipkart', 'follow_agent', await id('phonepe'));
  await sub('zomato', 'mute_agent', await id('swiggy'));
}

// `npm run seed` (add --reset to wipe first)
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await migrate();
  if (process.argv.includes('--reset')) await resetData();
  await seed();
  console.log('Seeded', (await one(`SELECT count(*)::int AS n FROM agents`)).n, 'agents');
  await (await getDb()).close();
}
