import pg from 'pg';

/**
 * All app queries go through withTenant / withPlatform. Both open a
 * transaction and set the context row-level security reads, so a query that
 * forgets a `WHERE clinic_id = …` still cannot see another clinic's rows.
 */

// bigint counts and numerics as JS numbers.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

const globalForPg = globalThis as unknown as { crmPool?: pg.Pool };

export function pool(): pg.Pool {
  if (!globalForPg.crmPool) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
    globalForPg.crmPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  }
  return globalForPg.crmPool;
}

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
}

function wrap(c: pg.PoolClient): Db {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      return (await c.query(sql, params)).rows as T[];
    },
    async one<T>(sql: string, params: unknown[] = []) {
      return ((await c.query(sql, params)).rows[0] as T) ?? null;
    },
  };
}

export interface TenantContext {
  clinicId: string | null;
  userId: string | null;
}

async function inTransaction<T>(setup: (c: pg.PoolClient) => Promise<unknown>, fn: (db: Db) => Promise<T>): Promise<T> {
  const c = await pool().connect();
  try {
    await c.query('BEGIN');
    await setup(c);
    const out = await fn(wrap(c));
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export function withTenant<T>(ctx: TenantContext, fn: (db: Db) => Promise<T>): Promise<T> {
  return inTransaction(
    (c) =>
      c.query("SELECT set_config('app.clinic_id', $1, true), set_config('app.user_id', $2, true)", [
        ctx.clinicId ?? '',
        ctx.userId ?? '',
      ]),
    fn,
  );
}

/** No clinic context: only users/sessions and the caller's own memberships are reachable. */
export function withAuthDb<T>(userId: string | null, fn: (db: Db) => Promise<T>) {
  return withTenant({ clinicId: null, userId }, fn);
}

/** Super-admin console. Runs as crm_platform, which can read no client tables at all. */
export function withPlatform<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return inTransaction((c) => c.query('SET LOCAL ROLE crm_platform'), fn);
}
