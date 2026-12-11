// Checks that this project's PostgreSQL database is reachable (`npm run db:check`). Prints the database name, the
// server version, the applied migrations and the tables, never the connection string or credentials. Read-only.
import { connectDatabase, disconnectDatabase, prisma } from '../../backend/src/config/database.js';
import { env } from '../../backend/src/config/env.js';

async function main() {
  await connectDatabase(env.DATABASE_URL, { attempts: 1 });
  const [info] = await prisma.$queryRaw<Array<{ db: string; version: string }>>`SELECT current_database() AS db, split_part(version(), ' ', 2) AS version`;
  const tables = await prisma.$queryRaw<Array<{ name: string }>>`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;
  const migrations = await prisma.$queryRaw<Array<{ name: string }>>`SELECT migration_name AS name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name`.catch(() => []);
  console.error(`Connected to database "${info!.db}" (PostgreSQL ${info!.version}).`);
  console.error(`Applied migrations: ${migrations.map((m) => m.name).join(', ') || '(none: run npm run prisma:deploy)'}`);
  console.error(`Tables: ${tables.map((t) => t.name).filter((n) => n !== '_prisma_migrations').join(', ') || '(none yet)'}`);
}

main()
  .catch((err: Error) => {
    console.error(`Database check failed: ${err.name}: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
