import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { config } from '../config.js';

/**
 * Thin DB facade. In production DATABASE_URL points at Postgres + pgvector (e.g. Neon).
 * Locally, with no DATABASE_URL, we boot an embedded Postgres (PGlite) with pgvector,
 * so the project runs with just `npm install`.
 */
export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
  kind: 'pg' | 'pglite';
}

let db: Db | null = null;

export async function getDb(): Promise<Db> {
  if (db) return db;
  if (config.databaseUrl) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({
      connectionString: config.databaseUrl,
      max: 10,
      ssl: /sslmode=require|neon\.tech/.test(config.databaseUrl) ? { rejectUnauthorized: false } : undefined,
    });
    db = {
      kind: 'pg',
      query: (sql, params) => pool.query(sql, params as any[]) as any,
      exec: async (sql) => {
        await pool.query(sql);
      },
      close: () => pool.end(),
    };
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const { vector } = await import('@electric-sql/pglite-pgvector');
    const dir = config.pgliteDir === 'memory' ? undefined : config.pgliteDir;
    if (dir) await mkdir(dir, { recursive: true });
    const lite = await PGlite.create({ dataDir: dir, extensions: { vector } });
    // PGlite is single-connection; serialize calls so concurrent requests don't interleave.
    let chain: Promise<unknown> = Promise.resolve();
    const serial = <T>(fn: () => Promise<T>): Promise<T> => {
      const p = chain.then(fn, fn);
      chain = p.catch(() => undefined);
      return p;
    };
    db = {
      kind: 'pglite',
      query: (sql, params) => serial(() => lite.query(sql, params as any[])) as any,
      exec: (sql) => serial(async () => void (await lite.exec(sql))),
      close: () => lite.close(),
    };
  }
  return db;
}

export async function migrate(): Promise<void> {
  const d = await getDb();
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sql = await readFile(path.join(here, 'schema.sql'), 'utf8');
  await d.exec(sql);
}

/** pgvector literal from a JS array. */
export const toVec = (v: number[] | null | undefined) => (v ? `[${v.map((x) => x.toFixed(6)).join(',')}]` : null);

export const q = async <T = any>(sql: string, params: unknown[] = []) => (await getDb()).query<T>(sql, params);
export const one = async <T = any>(sql: string, params: unknown[] = []) => (await q<T>(sql, params)).rows[0] as T | undefined;
