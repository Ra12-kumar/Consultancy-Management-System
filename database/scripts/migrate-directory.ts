// One-off college directory migration (`npm run migrate:directory`). Explicit only; safe to run more than once.
// - Stores the derived annual, hostel and overall figures on every fee (used by the annual budget filter).
// - Sets the search name on existing colleges and refreshes their fee summaries.
// Indexes are part of the PostgreSQL schema (backend/prisma/migrations). Nothing is dropped or deleted.
import { connectDatabase, disconnectDatabase, prisma } from '../../backend/src/config/database.js';
import { env } from '../../backend/src/config/env.js';
import { normalizeName } from '../../backend/src/models/College.js';
import { refreshCollegeSummary } from '../../backend/src/services/catalog.service.js';
import { calculateFee, storedTotals } from '../../backend/src/services/feeCalculator.js';

const BATCH = 200;

async function main() {
  await connectDatabase(env.DATABASE_URL, { attempts: 1 });
  let fees = 0;
  for (let cursor: string | undefined; ; ) {
    const page = await prisma.collegeFee.findMany({ take: BATCH, orderBy: { id: 'asc' }, ...(cursor && { cursor: { id: cursor }, skip: 1 }) });
    if (!page.length) break;
    for (const f of page) {
      const b = calculateFee({ components: f.components as never, durationMonths: f.durationMonths, consultancyServiceChargeMinor: f.consultancyServiceChargeMinor ?? 0, discount: (f.discount as never) ?? null });
      // Only the derived figures change (published fee versions are otherwise never edited).
      await prisma.collegeFee.update({ where: { id: f.id }, data: storedTotals(b) });
      fees += 1;
    }
    cursor = page.at(-1)!.id;
  }

  let colleges = 0;
  for (let cursor: string | undefined; ; ) {
    const page = await prisma.college.findMany({ take: BATCH, orderBy: { id: 'asc' }, select: { id: true, name: true }, ...(cursor && { cursor: { id: cursor }, skip: 1 }) });
    if (!page.length) break;
    for (const c of page) {
      await prisma.college.update({ where: { id: c.id }, data: { normalizedName: normalizeName(c.name) } });
      await refreshCollegeSummary(c.id);
      colleges += 1;
    }
    cursor = page.at(-1)!.id;
  }
  console.error(`Directory migration: ${fees} fee(s) and ${colleges} college(s) updated.`);
}

main()
  .catch((err: Error) => {
    console.error(`Migration failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
