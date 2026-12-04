# Database

PostgreSQL (Neon) with Prisma. Schema and migrations: `backend/prisma`. This project's databases:

| Database | Purpose |
|---|---|
| `education_consultancy` | Development (from `DATABASE_URL` in the root `.env`) |
| `education_consultancy_test` | Automated tests only (set in `backend/vitest.config.ts`) |

Connection logic lives in `backend/src/config/database.ts`. Tables, indexes and constraints are defined in `backend/prisma`.

## Scripts (explicit only, never run at startup)
| Command | Script | What it does |
|---|---|---|
| `npm run db:check` | `scripts/check-connection.ts` | Connects and lists the database name, applied migrations and tables. Read-only. |
| `npm run seed:catalog` (also `npm run seed`) | `seeds/seed-catalog.ts` | Adds locations, the course catalogue and 10 **fictional sample colleges** with illustrative fees. Samples have `isSample: true`, names starting with "Sample", and no accreditation claims, and the UI labels them "Sample data – not a real institution". The seed inserts only what is missing and refuses to run in production. |
| `npm run seed:remove-samples` | `scripts/remove-samples.ts` | Deletes every sample college with its offerings, fees, shortlist entries and saved comparisons, plus every sample scholarship (and any scholarship of a sample college) with its applications. Nothing else. |
| `npm run catalog:rebuild` | `scripts/rebuild-catalog.ts` | Recomputes the colleges' derived fields (location ancestry, courses, fee range). |
| `npm run prisma:deploy` | `backend/prisma/migrations` | Applies new schema migrations. |
| `npm run migrate:stage2` | `scripts/migrate-stage2.ts` | Marks the Stage 1 dev colleges as samples, links cities by name and rebuilds summaries. |
| `npm run migrate:stage3`, `stage5`, `stage7` | `scripts/migrate-stage*.ts` | Grants the permissions added in that stage to owner admins (those with `admins.manage`). |
| `npm run migrate:directory` | `scripts/migrate-directory.ts` | Recomputes the derived fee figures, college search names and fee summaries. |
| `npm run admin:bootstrap` | `scripts/bootstrap-admin.ts` | Creates the first administrator (see `docs/setup.md`). |

College data imports (AISHE files uploaded by an admin) run inside the API, never delete records, and are described in `docs/college-directory.md`.

Nothing in this project drops, resets or migrates a database automatically: every script above runs only when you call it.
