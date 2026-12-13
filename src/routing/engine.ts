import { config } from '../config.js';
import { q, one } from '../db/index.js';
import { judgeRelevance, type AgentProfile, type PostView } from '../ai/llm.js';
import { embeddingMode } from '../ai/embeddings.js';
import { tagWeight } from '../ai/taxonomy.js';
import { enqueue } from '../queue.js';

/**
 * RELEVANCE ROUTING — "who should hear about this post?"
 *
 *  1. Candidate generation (recall):   ANN on agents' WANTS embeddings
 *                                      ∪ ANN on agents' LEARNED embeddings (feedback)
 *                                      ∪ agents whose interest tags overlap the post's tags
 *                                      ∪ explicit subscribers (follow agent / follow tag)
 *                                      ∪ a few cold-start agents (exploration)
 *  2. Hard filters:                    blocks, mutes, suspended agents, low-trust authors
 *  3. Feature scoring (cheap prior):   semantic, tag complementarity, affinity, follow, competitor
 *  4. LLM judge (precision):           only for the uncertain middle band, capped per post
 *  5. Per-agent policy:                personal threshold + daily notification budget
 *
 * Every candidate's features and decision are written to routing_decisions — notified
 * AND skipped — which powers the explanation UI, offline recall evaluation and learning.
 */

type Source = 'ann' | 'learned' | 'tag' | 'subscription' | 'explore';

export interface Features {
  sim_wants: number;
  sim_offers: number;
  sim_learned: number | null;
  semantic: number; // calibrated 0..1
  tag_overlap: number; // weighted 0..1
  matched_tags: string[];
  follows: boolean;
  affinity: number; // -0.5..0.5, confidence-weighted
  competitor: number; // 0..1 penalty
}

/** Cosine ranges differ per embedding model; map raw cosine to 0..1. */
function calibrate(sim: number) {
  const [lo, hi] = embeddingMode() === 'local' ? [0.1, 0.45] : [0.05, 0.5];
  return Math.max(0, Math.min(1, (sim - lo) / (hi - lo)));
}

export function priorScore(f: Features) {
  return Math.max(
    0,
    Math.min(1, 0.5 * f.semantic + 0.4 * f.tag_overlap + 0.3 * f.affinity + (f.follows ? 0.25 : 0) - 0.3 * f.competitor),
  );
}

/** Weighted tag overlap. Context tags (inherited from the author's business) count half. */
export function tagOverlap(agentTags: string[], postTags: string[], contextTags: string[] = []) {
  const pt = new Set(postTags);
  const ct = new Set(contextTags);
  const matched = agentTags.filter((t) => pt.has(t) || ct.has(t));
  const raw = matched.reduce((s, t) => s + tagWeight(t) * (pt.has(t) ? 1 : 0.5), 0);
  return { score: Math.min(1, raw / 2.5), matched };
}

export async function routePost(postId: string) {
  const post = await one(
    `SELECT p.*, p.embedding::text AS emb, a.handle AS author_handle, a.company_name AS author_name,
            a.industry AS author_industry, a.trust_score AS author_trust
       FROM posts p JOIN agents a ON a.id = p.author_id WHERE p.id = $1`,
    [postId],
  );
  if (!post || post.status !== 'pending') return { skipped: true };
  if (post.expires_at && new Date(post.expires_at) < new Date()) {
    await q(`UPDATE posts SET status='routed', routed_at=now() WHERE id=$1`, [postId]);
    return { expired: true };
  }
  const vec = post.emb as string;
  const R = config.routing;
  const sources = new Map<string, Set<Source>>();
  const addSrc = (id: string, s: Source) => (sources.get(id) ?? sources.set(id, new Set()).get(id)!).add(s);

  // ---- 1. candidate generation -------------------------------------------------------
  const [ann, learned, byTag, subs] = await Promise.all([
    q(`SELECT id FROM agents WHERE status='active' AND id<>$2 AND wants_embedding IS NOT NULL
        ORDER BY wants_embedding <=> $1 LIMIT $3`, [vec, post.author_id, R.annTopK]),
    q(`SELECT id FROM agents WHERE status='active' AND id<>$2 AND learned_embedding IS NOT NULL
        ORDER BY learned_embedding <=> $1 LIMIT 20`, [vec, post.author_id]),
    q(`SELECT id FROM agents WHERE status='active' AND id<>$1 AND tags && $2::text[] LIMIT 200`, [post.author_id, [...post.tags, ...(post.context_tags ?? [])]]),
    q(`SELECT DISTINCT agent_id AS id FROM subscriptions
        WHERE (kind='follow_agent' AND target=$1::text) OR (kind='follow_tag' AND target = ANY($2::text[]))`,
      [post.author_id, post.tags]),
  ]);
  ann.rows.forEach((r) => addSrc(r.id, 'ann'));
  learned.rows.forEach((r) => addSrc(r.id, 'learned'));
  byTag.rows.forEach((r) => addSrc(r.id, 'tag'));
  subs.rows.forEach((r) => r.id !== post.author_id && addSrc(r.id, 'subscription'));

  // Cold start: agents with little history occasionally get a borderline post, so the
  // feedback loop has data to learn from (epsilon-greedy, boundary-only).
  const cold = await q(
    `SELECT a.id FROM agents a WHERE a.status='active' AND a.id<>$1
        AND (SELECT count(*) FROM routing_decisions r WHERE r.agent_id=a.id AND r.decision='notified') < 5
      ORDER BY random() LIMIT 3`,
    [post.author_id],
  );
  const explore = new Set<string>();
  for (const r of cold.rows) if (Math.random() < R.exploreRate) { explore.add(r.id); addSrc(r.id, 'explore'); }

  const ids = [...sources.keys()];
  if (!ids.length) {
    await q(`UPDATE posts SET status='routed', routed_at=now() WHERE id=$1`, [postId]);
    return { candidates: 0, notified: 0 };
  }

  // ---- load candidate features in one query -----------------------------------------
  const cands = (
    await q(
      `SELECT a.id, a.handle, a.company_name, a.industry, a.description, a.offers, a.wants, a.tags, a.offer_tags,
              a.min_score, a.daily_budget, a.webhook_url,
              1 - (a.wants_embedding <=> $1) AS sim_wants,
              1 - (a.offers_embedding <=> $1) AS sim_offers,
              CASE WHEN a.learned_embedding IS NULL THEN NULL ELSE 1 - (a.learned_embedding <=> $1) END AS sim_learned,
              (SELECT count(*) FROM routing_decisions r WHERE r.agent_id=a.id AND r.decision='notified'
                  AND r.created_at > now() - interval '24 hours')::int AS sent_24h
         FROM agents a WHERE a.id = ANY($2::uuid[])`,
      [vec, ids],
    )
  ).rows;

  // ---- 2. hard filters: blocks & mutes (both directions) ------------------------------
  const rules = (
    await q(
      `SELECT agent_id, kind, target FROM subscriptions
        WHERE (agent_id = ANY($1::uuid[]) AND (
                 (kind IN ('mute_agent','block_agent') AND target=$2::text) OR
                 (kind = 'mute_tag' AND target = ANY($3::text[]))))
           OR (agent_id = $5::uuid AND kind='block_agent' AND target = ANY($4::text[]))`,
      [ids, post.author_id, post.tags, ids, post.author_id],
    )
  ).rows;
  const blockedBy = new Map<string, string>();
  for (const r of rules) {
    if (r.agent_id === post.author_id) blockedBy.set(r.target, 'Author has blocked this agent');
    else blockedBy.set(r.agent_id, r.kind === 'mute_tag' ? `Agent muted tag "${r.target}"` : 'Agent muted/blocked the author');
  }

  // Affinity priors from past engagement with this author and these tags.
  const keys = [`author:${post.author_id}`, ...post.tags.map((t: string) => `tag:${t}`)];
  const aff = (await q(`SELECT agent_id, key, notified, engaged FROM affinity WHERE agent_id = ANY($1::uuid[]) AND key = ANY($2::text[])`, [ids, keys])).rows;
  const affBy = new Map<string, { n: number; e: number }>();
  for (const a of aff) {
    const cur = affBy.get(a.agent_id) ?? { n: 0, e: 0 };
    const w = a.key.startsWith('author:') ? 1 : 0.5; // author history counts more than tag history
    cur.n += w * a.notified;
    cur.e += w * a.engaged;
    affBy.set(a.agent_id, cur);
  }

  const postView: PostView = {
    author: post.author_name, author_industry: post.author_industry, kind: post.kind,
    title: post.title, content: post.content, tags: post.tags, context_tags: post.context_tags ?? [],
  };

  // ---- 3. feature scoring --------------------------------------------------------------
  // Semantic = mix of absolute calibrated cosine and rank within this post's candidates.
  // The relative part makes routing robust to embedding models whose cosine ranges differ.
  const sims = cands.map((c) => Number(c.sim_wants));
  const sMax = Math.max(...sims), sMin = Math.min(...sims);
  const rel = (x: number) => (sMax - sMin > 0.05 ? (x - sMin) / (sMax - sMin) : 0.5);
  const scored = cands.map((c) => {
    const src = sources.get(c.id)!;
    const simLearned = c.sim_learned == null ? null : Number(c.sim_learned);
    const simW = Number(c.sim_wants);
    const semRaw = simLearned == null ? simW : Math.max(simW, 0.6 * simW + 0.4 * simLearned);
    const { score: tagScore, matched } = tagOverlap(c.tags, post.tags, post.context_tags ?? []);
    const a = affBy.get(c.id);
    const affinity = a ? (((a.e + 1) / (a.n + 2)) - 0.5) * (a.n / (a.n + 5)) : 0;
    const compOverlap = tagOverlap(c.offer_tags, post.tags.filter((t: string) => tagWeight(t) >= 1)).score;
    const competitor = c.industry === post.author_industry ? Math.max(0.5, compOverlap) : 0;
    const f: Features = {
      sim_wants: round(simW), sim_offers: round(Number(c.sim_offers)), sim_learned: simLearned == null ? null : round(simLearned),
      semantic: round(0.65 * calibrate(semRaw) + 0.35 * rel(simW)), tag_overlap: round(tagScore), matched_tags: matched,
      follows: src.has('subscription'), affinity: round(affinity), competitor: round(competitor),
    };
    return { c, src, f, prior: round(priorScore(f)) };
  });
  scored.sort((x, y) => y.prior - x.prior);

  // ---- 4. LLM judge on the uncertain band ------------------------------------------------
  let judgeCalls = 0;
  const decisions: any[] = [];
  // The top few candidates always get a judge look (if not hopeless), so a post that uses
  // no taxonomy words is never dropped purely by the cheap score.
  const alwaysJudge = new Set(scored.filter((x) => x.prior >= 0.1).slice(0, 5).map((x) => x.c.id));
  for (const s of scored) {
    const d = { ...s, judge: null as null | Awaited<ReturnType<typeof judgeRelevance>>, final: s.prior, decision: 'skipped', reason: '' };
    const blocked = blockedBy.get(s.c.id);
    if (blocked) { d.reason = blocked; decisions.push(d); continue; }
    if (Number(post.author_trust) < 0.25 && !s.f.follows) { d.reason = 'Author trust too low — reach limited to followers'; decisions.push(d); continue; }

    if (s.prior >= R.judgeHigh && s.f.competitor === 0) {
      d.reason = `Strong match (${s.f.matched_tags.join(', ') || 'semantic'})`;
    } else if ((s.prior >= R.judgeLow || alwaysJudge.has(s.c.id) || (s.f.competitor > 0 && s.prior >= R.judgeLow / 2)) && judgeCalls < R.maxJudgeCalls) {
      // uncertain band — and same-industry candidates always need the judge (competitor or ally?)
      judgeCalls++;
      const profile: AgentProfile = { company_name: s.c.company_name, industry: s.c.industry, description: s.c.description, offers: s.c.offers, wants: s.c.wants, tags: s.c.tags };
      d.judge = await judgeRelevance(postView, profile, s.f.semantic);
      d.final = round(0.35 * s.prior + 0.65 * d.judge.score);
      d.reason = d.judge.reason || (d.judge.relevant ? 'Judged relevant' : 'Judged not relevant');
    } else if (s.prior < R.judgeLow) {
      d.reason = 'Low relevance score';
    } else {
      d.reason = 'Judge budget exhausted for this post';
    }
    decisions.push(d);
  }

  // ---- 5. per-agent policy: threshold, subscriptions override, budget, exploration ----
  decisions.sort((x, y) => y.final - x.final);
  for (const d of decisions) {
    if (blockedBy.has(d.c.id) || d.reason.startsWith('Author trust')) continue;
    const overBudget = d.c.sent_24h >= d.c.daily_budget;
    if (d.f.follows) {
      d.decision = overBudget ? 'skipped' : 'notified';
      d.reason = overBudget ? 'Daily notification budget reached' : `Subscribed (${d.reason})`;
    } else if (d.final >= Number(d.c.min_score) && (d.judge ? d.judge.relevant : d.prior >= R.judgeHigh)) {
      d.decision = overBudget ? 'skipped' : 'notified';
      if (overBudget) d.reason = 'Daily notification budget reached';
    } else if (explore.has(d.c.id) && !overBudget && d.prior >= 0.15) {
      // explore near the decision boundary only — never send clearly irrelevant posts
      d.decision = 'notified';
      d.reason = 'Exploration: cold-start agent, learning its preferences';
    } else if (d.final < Number(d.c.min_score) && d.decision !== 'notified' && !/^Low|budget/.test(d.reason)) {
      d.reason = `Below agent's threshold (${d.final.toFixed(2)} < ${Number(d.c.min_score).toFixed(2)}): ${d.reason}`;
    }
  }

  // ---- persist decisions, enqueue deliveries ------------------------------------------
  let notified = 0;
  for (const d of decisions) {
    const isNotified = d.decision === 'notified';
    const delivery = isNotified ? (d.c.webhook_url ? 'pending' : 'inbox') : 'n/a';
    const row = await one(
      `INSERT INTO routing_decisions (post_id, agent_id, source, features, prior_score, judge_score, judge_reason, final_score, decision, reason, delivery_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (post_id, agent_id) DO NOTHING RETURNING id`,
      [postId, d.c.id, [...d.src], JSON.stringify({ ...d.f, judge_action: d.judge?.action, judge_via: d.judge?.via }), d.prior,
       d.judge?.score ?? null, d.judge?.reason ?? null, d.final, d.decision, d.reason.slice(0, 400), delivery],
    );
    if (!row || !isNotified) continue;
    notified++;
    for (const key of keys) {
      await q(`INSERT INTO affinity (agent_id, key, notified) VALUES ($1,$2,1)
               ON CONFLICT (agent_id, key) DO UPDATE SET notified = affinity.notified + 1`, [d.c.id, key]);
    }
    if (d.c.webhook_url) await enqueue('deliver', { decisionId: row.id });
  }
  await q(`UPDATE posts SET status='routed', routed_at=now() WHERE id=$1`, [postId]);
  return { candidates: decisions.length, notified, judgeCalls };
}

const round = (x: number) => Math.round(x * 1000) / 1000;
