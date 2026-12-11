// One-off Stage 7 migration (`npm run migrate:stage7`). Explicit only; safe to run more than once.
// - Grants the `content.manage` and `payments.manage` permissions to owner admins (those with admins.manage).
// - Indexes and constraints are part of the PostgreSQL schema (backend/prisma/migrations; `npm run prisma:deploy`).
import { connectDatabase, disconnectDatabase } from '../../backend/src/config/database.js';
import { env } from '../../backend/src/config/env.js';
import { grantToOwnerAdmins } from './grant-permissions.lib.js';

async function main() {
  await connectDatabase(env.DATABASE_URL, { attempts: 1 });
  const granted = await grantToOwnerAdmins(['content.manage', 'payments.manage']);
  console.error(`Stage 7 migration: new permissions granted to ${granted} owner admin(s).`);
}

main()
  .catch((err: Error) => {
    console.error(`Migration failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
