import pg from 'pg';

/**
 * All app queries go through withTenant / withPlatform. Both open a
 * transaction and set the context row-level security reads, so a query that
 * forgets a `WHERE clinic_id = …` still cannot see another clinic's rows.
 */

// bigint counts and numerics as JS numbers.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const globalForPg = globalThis as unknown as { crmPool?: pg.Pool };

export function pool(): pg.Pool {
  if (!globalForPg.crmPool) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
    globalForPg.crmPool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      max: envInt('DB_POOL_MAX', 10),
      // Fail fast when the database is unreachable or every connection is busy,
      // rather than leaving the page spinning.
      connectionTimeoutMillis: envInt('DB_CONNECT_TIMEOUT_MS', 10_000),
      idleTimeoutMillis: 30_000,
      // Safety limits on every connection: one slow query or a transaction left
      // open by a bug can't hold rows (or a connection) for everyone else. The idle
      // limit is generous because payment syncs call Square/NAB mid-transaction.
      statement_timeout: envInt('DB_STATEMENT_TIMEOUT_MS', 15_000),
      idle_in_transaction_session_timeout: envInt('DB_IDLE_TX_TIMEOUT_MS', 120_000),
      lock_timeout: envInt('DB_LOCK_TIMEOUT_MS', 5_000),
    });
    // A dropped idle connection (database restart, failover) must not crash the server.
    globalForPg.crmPool.on('error', (e) => console.error('database pool error', e.message));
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
  /** Read-only support access: the database itself refuses any write. */
  readOnly?: boolean;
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
  return inTransaction(async (c) => {
    if (ctx.readOnly) await c.query('SET TRANSACTION READ ONLY');
    await c.query("SELECT set_config('app.clinic_id', $1, true), set_config('app.user_id', $2, true)", [
      ctx.clinicId ?? '',
      ctx.userId ?? '',
    ]);
  }, fn);
}

/** No clinic context: only users/sessions and the caller's own memberships are reachable. */
export function withAuthDb<T>(userId: string | null, fn: (db: Db) => Promise<T>) {
  return withTenant({ clinicId: null, userId }, fn);
}

/** Super-admin console. Runs as crm_platform, which can read no client tables at all. */
export function withPlatform<T>(fn: (db: Db) => Promise<T>, userId: string | null = null): Promise<T> {
  return inTransaction(async (c) => {
    await c.query("SELECT set_config('app.user_id', $1, true)", [userId ?? '']);
    await c.query('SET LOCAL ROLE crm_platform');
  }, fn);
}
