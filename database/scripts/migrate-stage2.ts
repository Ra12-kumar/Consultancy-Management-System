// One-off Stage 2 migration (`npm run migrate:stage2`). Explicit only; safe to run more than once.
// - The three fictional Stage 1 dev-seed colleges are marked as sample data.
// - Colleges without a city record are linked to a city Location by name where one exists.
// - Every college summary is rebuilt.
// (The Stage 1 `isActive` → `status` conversion was done on MongoDB before the move to PostgreSQL; the PostgreSQL
// schema has only `status`.)
import { connectDatabase, disconnectDatabase, prisma } from '../../backend/src/config/database.js';
import { env } from '../../backend/src/config/env.js';
import { rebuildAllSummaries } from '../../backend/src/services/catalog.service.js';

const STAGE1_SAMPLES = ['anna-institute-of-technology', 'western-ghats-college-of-engineering', 'deccan-school-of-management'];

async function main() {
  await connectDatabase(env.DATABASE_URL, { attempts: 1 });
  const samples = await prisma.college.updateMany({ where: { slug: { in: STAGE1_SAMPLES }, isSample: false }, data: { isSample: true } });
  // Link colleges to a city Location by name where one exists (run `npm run seed:catalog` first).
  const linked = await prisma.$executeRaw`
    UPDATE colleges c SET "locationId" = l.id, "updatedAt" = now()
    FROM locations l
    WHERE c."locationId" IS NULL AND c.city <> '' AND l.kind = 'city' AND lower(l.name) = lower(c.city)`;
  const rebuilt = await rebuildAllSummaries();
  console.error(`Stage 2 migration: ${samples.count} marked as sample, ${linked} linked to a city, ${rebuilt} summaries rebuilt.`);
}

main()
  .catch((err: Error) => {
    console.error(`Migration failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
