import path from 'node:path';
import dotenv from 'dotenv';

// The PostgreSQL database the tests use: the database in the project .env with its name replaced by
// education_consultancy_test (DATABASE_URL_TEST overrides it). Tests empty every table, so they refuse to run against a
// database whose name does not end in "_test".
export function testDatabaseUrls() {
  const fromEnv = dotenv.config({ path: path.resolve(import.meta.dirname, '../../.env'), quiet: true, processEnv: {} }).parsed ?? {};
  const explicit = process.env.DATABASE_URL_TEST ?? fromEnv.DATABASE_URL_TEST;
  const base = explicit ?? fromEnv.DATABASE_URL ?? process.env.DATABASE_URL;
  if (!base) throw new Error('Tests need a PostgreSQL database: set DATABASE_URL (or DATABASE_URL_TEST) in the project .env');
  const pooled = new URL(base);
  if (!explicit) pooled.pathname = '/education_consultancy_test';
  // A local in-memory PGlite (fast tests, nothing to lose) is allowed by its address; helpers.ts checks again.
  const local = ['127.0.0.1', 'localhost'].includes(pooled.hostname);
  if (!local && !decodeURIComponent(pooled.pathname).endsWith('_test')) throw new Error('The test database name must end in "_test"');
  // Migrations use the direct (non-pooled) Neon host.
  const direct = new URL(pooled.toString());
  direct.hostname = direct.hostname.replace('-pooler', '');
  return { pooled: pooled.toString(), direct: direct.toString(), local };
}
