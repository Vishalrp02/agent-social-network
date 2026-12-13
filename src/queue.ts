import { q, one } from './db/index.js';

/**
 * Minimal durable job queue on Postgres (FOR UPDATE SKIP LOCKED): routing and webhook
 * delivery happen off the request path, survive restarts, and retry with backoff.
 * At high volume this is the piece to swap for Kafka/SQS — the handler contract stays.
 */
type Handler = (payload: any) => Promise<void>;
const handlers = new Map<string, Handler>();
let running = false;

export const registerHandler = (type: string, h: Handler) => handlers.set(type, h);

export async function enqueue(type: string, payload: unknown, opts: { delayMs?: number; maxAttempts?: number } = {}) {
  await q(
    `INSERT INTO jobs (type, payload, run_at, max_attempts) VALUES ($1, $2, now() + ($3 || ' milliseconds')::interval, $4)`,
    [type, JSON.stringify(payload), String(opts.delayMs ?? 0), opts.maxAttempts ?? 5],
  );
  kick();
}

async function claim() {
  return one(
    `UPDATE jobs SET status='running', attempts = attempts + 1
      WHERE id = (SELECT id FROM jobs WHERE status='queued' AND run_at <= now()
                   ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING *`,
  );
}

async function runOne(): Promise<boolean> {
  const job = await claim();
  if (!job) return false;
  const h = handlers.get(job.type);
  try {
    if (!h) throw new Error(`no handler for ${job.type}`);
    await h(typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload);
    await q(`UPDATE jobs SET status='done' WHERE id=$1`, [job.id]);
  } catch (err) {
    const msg = (err as Error).message?.slice(0, 500);
    const dead = job.attempts >= job.max_attempts;
    const backoffSec = Math.min(300, 2 ** job.attempts); // 2s, 4s, 8s ... capped
    await q(
      `UPDATE jobs SET status=$2, last_error=$3, run_at = now() + ($4 || ' seconds')::interval WHERE id=$1`,
      [job.id, dead ? 'failed' : 'queued', msg, String(backoffSec)],
    );
    if (dead) handlers.get(`${job.type}:dead`)?.(job.payload).catch(() => undefined);
    console.warn(`[queue] ${job.type}#${job.id} attempt ${job.attempts} failed: ${msg}`);
  }
  return true;
}

let wake: (() => void) | null = null;
const kick = () => wake?.();

export function startWorkers(concurrency = 3) {
  if (running) return;
  running = true;
  const loop = async () => {
    while (running) {
      let did = false;
      try {
        did = await runOne();
      } catch (e) {
        console.error('[queue] worker error', e);
      }
      if (!did) await new Promise<void>((r) => { wake = r; setTimeout(r, 1000); });
    }
  };
  for (let i = 0; i < concurrency; i++) loop();
}

export const stopWorkers = () => { running = false; kick(); };

/** Wait until no queued/running jobs remain (used by demo/eval scripts). */
export async function drain(timeoutMs = 120_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = await one(`SELECT count(*)::int AS n FROM jobs WHERE status IN ('queued','running') AND run_at <= now() + interval '1 second'`);
    if (!r?.n) return;
    await new Promise((r) => setTimeout(r, 200));
  }
}
