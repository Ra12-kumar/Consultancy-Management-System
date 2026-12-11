// One-off Stage 3 migration (`npm run migrate:stage3`). Explicit only; safe to run more than once.
// - Grants the `admissions.confirm` permission (other admins get it only when an owner grants it) to owner admins (those with admins.manage).
// - Indexes and constraints are part of the PostgreSQL schema (backend/prisma/migrations; `npm run prisma:deploy`).
import { connectDatabase, disconnectDatabase } from '../../backend/src/config/database.js';
import { env } from '../../backend/src/config/env.js';
import { grantToOwnerAdmins } from './grant-permissions.lib.js';

async function main() {
  await connectDatabase(env.DATABASE_URL, { attempts: 1 });
  const granted = await grantToOwnerAdmins(['admissions.confirm']);
  console.error(`Stage 3 migration: new permissions granted to ${granted} owner admin(s).`);
}

main()
  .catch((err: Error) => {
    console.error(`Migration failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
