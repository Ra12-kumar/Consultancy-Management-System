# MongoDB → Neon PostgreSQL: analysis and migration plan

Status (3 December 2026): **phases 0–2 done and tested; the app still runs on MongoDB, which is untouched.** Waiting for: the Neon connection strings in `.env`, then phase 3.

| Done | Where |
|---|---|
| Full MongoDB backup (33 collections, 1,058 records, checksums) | `npm run db:backup` → `storage/backups/` |
| PostgreSQL schema: 43 tables, 82 foreign keys, 159 indexes, CHECK constraints, partial unique indexes, append-only triggers, trigram search | `backend/prisma/schema.prisma`, `backend/prisma/migrations/20261203000000_init/` |
| Data migration with validation and verification | `npm run db:migrate-to-postgres` (`-- --dry-run` to test) |
| Prisma 7.10.1 client with the `pg` driver adapter | `npm run prisma:generate` (generated into `backend/src/generated/`, git-ignored) |

Tested on a temporary local PostgreSQL with the real data: every table and child list matched MongoDB, all password hashes, roles and permissions were identical, a second run created no duplicates, and the constraints refused invalid data (wrong role, unknown permission, fractional amounts, links to missing records, changes to audit records).

## 1. What exists today

| | |
|---|---|
| Database | MongoDB on this computer, database `education_consultancy`, 33 collections, **1,058 records** |
| Data layer | Mongoose 8: 22 model files (1,377 lines) define 33 collections plus about 15 embedded sub-schemas |
| Code that talks to MongoDB | 82 backend source files (services, routes, middleware), 11 database scripts, 41 test files, the e2e helper `e2e/db.ts` |
| Frontend | **No direct database access.** It only calls the REST API, so it needs no change as long as the API keeps the same shapes and ids |

MongoDB features in use, which each need a PostgreSQL equivalent:

| Feature | Count | PostgreSQL / Prisma equivalent |
|---|---|---|
| Aggregations (`$group`, counts by status/day/college) | 35 in 9 services | Prisma `groupBy` or SQL `GROUP BY` (`$queryRaw`) |
| Atomic conditional updates (`findOneAndUpdate` with state checks: tokens, OTPs, payments, invite codes, appointments) | 41 | `UPDATE … WHERE … RETURNING` (Prisma `updateMany` + count, or raw SQL) |
| `updateOne` / `updateMany` | 77 | Prisma `update` / `updateMany` |
| Array operators (`$push`, `$pull`, `$addToSet`, `$inc`) | 16 | Child-table inserts/deletes, `array_append`, `+ 1` |
| Pipeline updates (`$$NOW`, `$ifNull`) | 9 | `COALESCE(col, now())` in SQL |
| Case-insensitive search (`new RegExp(…, 'i')`) | 18 | `ILIKE` with `pg_trgm` GIN indexes |
| Partial unique indexes (one published fee, one pending data request, …) | several | Native partial unique indexes (raw SQL in the Prisma migration; Prisma's schema language can't declare them) |
| TTL indexes (sessions, auth tokens, OTPs) | 3 | No TTL in PostgreSQL: a scheduled clean-up job |
| Free-form `Mixed` fields (audit metadata, email params, review values, event meta) | 5 | `JSONB` |
| Transactions (fee publishing) | 1 | Native PostgreSQL transactions (`prisma.$transaction`), now available everywhere |
| Counters for references (`ENQ-2026-000123`) | 1 collection | A counters table updated with `INSERT … ON CONFLICT … RETURNING` |

## 2. PostgreSQL design

**Ids.** Every record keeps its existing 24-character id as `CHAR(24)` primary key (new rows get the same kind of id). URLs, API answers, audit-log targets, stored file links and the frontend's id validation therefore stay valid, and migration needs no id mapping.

**Embedded data.**
- Lists that are searched, filtered or joined become child tables with foreign keys: enquiry courses/colleges/locations, enquiry documents and their files, scholarship eligibility courses/states, saved-comparison colleges, location parents, college images.
- Fee components stay `JSONB` (always read and written as a whole; searches use the computed totals). The colleges' `locationIds`/`courseIds` are derived lists, rebuilt by `npm run catalog:rebuild`, so they stay arrays with GIN indexes.
- Data that is only read back as a whole stays as `JSONB`: student/scholarship "snapshots", accreditations, status history, feedback threads, page revisions, FAQs, email params, audit metadata.
- Small fixed sub-objects (`organisation`, `testimonial`, `mfa`) are flattened into columns.

**Tables** (collection → table):

| Area | Tables |
|---|---|
| Accounts and security | users, student_profiles (+ entrance exams JSONB), sessions, auth_tokens, email_otps, invite_codes, audit_logs (append-only, enforced by a trigger) |
| Catalogue | locations (self-reference for state/district), courses, colleges (+ college_images), college_courses, college_fees (+ fee_components), shortlists, saved_comparisons |
| Enquiries | enquiries (+ enquiry_courses, enquiry_colleges, enquiry_locations, enquiry_documents, enquiry_document_files), enquiry_events, counters, admission_applications, counselling_appointments, callback_leads |
| Scholarships | scholarships (+ eligibility link tables), scholarship_applications |
| Support and content | stored_files, feedback, data_requests, site_settings, email_template_overrides, content_pages, announcements, payments, email_delivery_logs |
| Directory imports | college_import_jobs, directory_review_items |

Column names are the application's field names (camelCase) so services change as little as possible. Amounts stay whole paise, stored as double precision exactly as MongoDB stored them, with CHECK constraints for whole, non-negative values (a `BIGINT` would turn every amount into a JavaScript BigInt across the code).

Every reference becomes a foreign key (`ON DELETE RESTRICT`, or `SET NULL` where the app already treats a missing record as optional). Every existing index becomes a PostgreSQL index; enum fields become `CHECK` constraints or PostgreSQL enums; amounts stay integers in paise (`BIGINT`).

**Connection.** Prisma with Neon's pooled connection string (`DATABASE_URL`, used by the app) and the direct string (`DIRECT_URL`, used only for migrations). Both live only in `.env`.

**Neon free plan.** 0.5 GB storage is far more than this data needs (about 1 MB today). Compute suspends when idle, so the first request after a pause takes a little longer. Neon's free "branches" give a separate test database at no cost.

## 3. Migration plan (each phase is checked before the next starts)

| Phase | Work | Changes the running app? |
|---|---|---|
| 0 | Analysis, full MongoDB backup (`npm run db:backup`) | No (done) |
| 1 | Prisma schema and SQL migrations; create the tables on a Neon **branch** | No |
| 2 | Data migration script: MongoDB → PostgreSQL, idempotent (upsert by id, so re-running creates no duplicates), validation of every record, then record counts and foreign-key checks against the backup manifest | No (MongoDB is only read) |
| 3 | Replace the data layer service by service with Prisma, on a separate git branch; move the test helpers to a PostgreSQL test database; run all backend, frontend and browser tests | Only on the branch |
| 4 | Cut-over: short write freeze, final re-run of the migration, switch `.env` to Neon, smoke tests. MongoDB stays as it is, so going back is one `.env` change | Yes, after your approval |

Pagination, validation (zod), permissions, rate limits, password hashes (argon2), roles, sessions and two-step sign-in keep working the same way; only their storage changes.

## 4. Size and risk

- **The data is the easy part** (1,058 records). **The code is the large part:** about 130 files hold MongoDB-specific queries, and every one must be rewritten and re-tested. Expect several working sessions, not one.
- Behaviour that depends on MongoDB specifics (atomic state checks, case-insensitive search, sort orders, TTL clean-up) must be reproduced exactly; the existing 360+ tests are the safety net, so they must all pass on PostgreSQL before cut-over.
- Running the tests against a remote Neon database is slower; a Neon test branch works, and a local PostgreSQL is faster.

## 5. Needed from the project owner

1. Confirm the migration should go ahead (see the alternative below).
2. Create a Neon project (free plan), then add to `.env` yourself, never in chat or git:
   `DATABASE_URL=` (pooled string) and `DIRECT_URL=` (direct string), each ending in `/education_consultancy?sslmode=require`.
3. Optionally a second Neon branch for tests: `DATABASE_URL_TEST=`.

**Alternative.** If the goal is an online, managed, free database, MongoDB Atlas's free M0 cluster gives that with **no code changes**: `npm run db:copy-to-atlas` is ready and waits only for the Atlas connection string in `.env`.

## Backup

`storage/backups/2026-12-03T16-02-54-605Z/`: 33 collections, 1,058 records, Extended JSON (exact ids and dates), with a manifest of counts, indexes and SHA-256 checksums. `storage/` is git-ignored. The backup holds personal data and password hashes: keep it private and do not share it.

## Status (2026-12-04)

Phases 0–3 are done; phase 4 (cut-over) waits for approval. See `docs/POSTGRES_MIGRATION_REPORT.md`.
