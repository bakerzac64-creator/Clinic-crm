/**
 * Runs SQL migrations in db/migrations in order, once each.
 *   npm run db:migrate            apply pending migrations
 *   npm run db:migrate -- --reset drop everything first (refused in production)
 * Uses DATABASE_ADMIN_URL (the schema owner). Sets the crm_app login password
 * from CRM_APP_PASSWORD when given.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { loadEnv } from './env';

loadEnv();
const url = process.env.DATABASE_ADMIN_URL;
if (!url) throw new Error('DATABASE_ADMIN_URL is not set');

const client = new pg.Client({ connectionString: url });
await client.connect();

if (process.argv.includes('--reset')) {
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing --reset in production');
  console.log('Resetting schema public…');
  await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
}

await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
  name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));

const dir = join(import.meta.dirname, '..', 'db', 'migrations');
for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
  if (done.has(file)) continue;
  console.log(`Applying ${file}`);
  await client.query('BEGIN');
  try {
    await client.query(readFileSync(join(dir, file), 'utf8'));
    await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(`Failed on ${file}`);
    throw e;
  }
}

if (process.env.CRM_APP_PASSWORD) {
  await client.query(`ALTER ROLE crm_app PASSWORD ${client.escapeLiteral(process.env.CRM_APP_PASSWORD)}`);
}
await client.end();
console.log('Migrations up to date.');
