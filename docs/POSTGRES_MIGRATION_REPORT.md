# MongoDB → Neon PostgreSQL migration report

**Switched on 2026-12-04: the application in `education-consultancy` now runs on Neon PostgreSQL.** MongoDB was only
read, never changed or deleted. A fresh backup was taken just before the switch
(`storage/backups/2026-12-04T07-37-29-300Z/`). Browser end-to-end tests: 16 passed.

**Do not run `npm run db:migrate-to-postgres` again** (except as `-- --dry-run`): it would overwrite newer data in
Neon with the old MongoDB values. The status tables and "Remaining" list below were written before the switch.

Still open: the CI workflow change to PostgreSQL is not committed (it is in the `education-consultancy-pg` folder),
and the Neon database is in US East, which is slow from India.

## Where things are

| Item | Location |
|---|---|
| PostgreSQL version of the app | git worktree `education-consultancy-pg`, branch `postgres-prisma` |
| Live (MongoDB) version | `education-consultancy`, branch `postgres-migration` (unchanged) |
| Schema | `backend/prisma/schema.prisma`, migrations in `backend/prisma/migrations/` (3, all applied on Neon) |
| MongoDB backup | `storage/backups/2026-12-03T16-02-54-605Z/` (33 collections, 1,058 records, SHA-256 manifest; private) |
| Plan and design | `docs/POSTGRES_MIGRATION_PLAN.md` |

## Completed

**Analysis and backup**
- All 33 collections, their relationships, indexes and every query were catalogued.
- A full MongoDB backup was taken before anything else (`npm run db:backup`). It holds exact ids and dates.

**Schema (Neon PostgreSQL 18, free plan)**
- 43 tables. The original ids are kept (24-character ObjectId format), so existing links, bookmarks and references keep working.
- Every reference is a foreign key.
- Unique and partial unique indexes reproduce the MongoDB ones. Examples: one account per email, one open enquiry per student and college, one running import.
- CHECK constraints cover statuses, roles and whole-paise amounts.
- Trigram indexes serve the searches.
- Audit logs and enquiry history are append-only, enforced by a database trigger. A student's personal-data deletion can still redact their own messages.

**Data**
- 1,110 rows were copied: 1,058 records plus 52 link rows. The copy is idempotent (upsert by id, so re-running creates no duplicates).
- Every record is validated, and counts and relationships are checked automatically.
- All 12 accounts have identical password hashes (argon2), roles and permissions.
- A dry-run re-check today found MongoDB and Neon still identical.

**Code**
- Every backend service, middleware and controller now uses Prisma.
- API responses keep exactly the same shape, so the frontend needed **no changes**: UI and features are unchanged.
- Multi-step writes use real transactions. Examples: fee publishing, imports, enquiry assignment, privacy deletion.
- Race conditions are handled in the database. Conditional updates and `SKIP LOCKED` queues are used, and unique constraints turn duplicates into clear 409 errors.
- Validation (zod), pagination, permissions, rate limits, sessions, two-step sign-in and the email outbox work as before.
- Seeds and admin scripts were converted: catalogue seed, remove samples, rebuild, permission grants, online universities import, bootstrap admin, invites and `db:check`.
- The end-to-end test setup was moved to PostgreSQL as well.

**Configuration and security**
- `DATABASE_URL` (pooled) and `DIRECT_URL` (migrations) are kept only in the git-ignored `.env`, with `sslmode=verify-full`.
- `.env.example` holds placeholders only, and no credentials are in any committed file.
- CI uses a throwaway PostgreSQL service. `docker-compose.yml` uses Neon and no longer contains MongoDB.

**Tests**

| Suite | Result |
|---|---|
| Backend (local PostgreSQL, PGlite) | 224 passed, 3 skipped (Redis tests: Redis is stopped) |
| Backend on the Neon test database | concurrency and transaction tests pass (the full suite is impractical from here: see below) |
| Frontend | 128 passed |
| Type checks and lint (backend and frontend) | clean (2 frontend lint warnings that were there before) |

## Remaining (in order)

1. **Browser end-to-end tests** (`npm run e2e`) on PostgreSQL. They create the `education_consultancy_e2e` database on first run.
2. **Switch-over (needs your go-ahead).**
   1. Pause writes briefly.
   2. Run `npm run db:migrate-to-postgres` once more to copy anything new.
   3. Deploy the `postgres-prisma` branch with the Neon `DATABASE_URL`/`DIRECT_URL`.
   4. Smoke-test sign-in, enquiry and admin.

   Going back is one `.env` change, because MongoDB stays untouched.
3. **After a stable period:**
   - Remove the `mongoose` dependency and the three MongoDB-only tools (backup, Atlas copy, MongoDB→PostgreSQL copy).
   - Retire MongoDB, keeping its backup.

## Neon test run and a fix it found

Running the tests against Neon found a real production issue. Some transactions used Prisma's default limits: 2 s to get a connection and 5 s to run. Over a slow link, opening a connection to Neon (or waking its suspended compute) takes longer, so parallel requests failed with HTTP 500 (`P2028`).

Every transaction now waits up to 10 s and runs up to 15 s (`backend/src/config/database.ts`). The parallel-request tests now pass on Neon.

**Region.** The Neon database is in **AWS US East (Ohio)**. From this computer each query takes about 300 ms, so a page that needs several queries is visibly slow, and the full test suite would take hours. Before going live, either:
- host the API in the same region (for example `us-east-2`), so each query takes about 1 ms, or
- create the Neon project in **AWS Asia Pacific (Singapore)**, closest to India and also free.

  To do this:
  1. Run `npm run prisma:deploy` on the new database.
  2. Re-run `npm run db:migrate-to-postgres`.
  3. Change the two URLs in `.env`.

## Known limitations

- **Neon free plan:**
  - Compute sleeps when idle, so the first request after a pause is slower (about 1 s).
  - Each query crosses the internet, so Neon is about 10× slower than local for the test suite. Tests normally use a local PostgreSQL.
- **Atomic counter for enquiry references:** it is now a single `INSERT … ON CONFLICT` statement. A reference used by a failed request is skipped, never reused, as before.
- **Sort order:** text sorting uses byte order (`COLLATE "C"`) where MongoDB's order must be reproduced exactly.
