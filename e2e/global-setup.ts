import { execFileSync } from "node:child_process";
import path from "node:path";
import argon2 from "argon2";
import { ADMIN, e2eDatabaseUrls, withDb } from "./db";

const PERMISSIONS = [
  "students.read",
  "students.write",
  "admins.manage",
  "email.view",
  "audit.read",
  "catalog.manage",
  "pricing.manage",
  "enquiries.manage",
  "admissions.confirm",
  "scholarships.manage",
  "scholarships.approve",
  "reports.export",
  "feedback.manage",
  "privacy.manage",
  "content.manage",
  "payments.manage",
  "settings.manage",
];

// Fresh e2e data for every run (the database and its schema are made ready by prepare-db.ts): empty it, add the catalogue (with
// its labelled sample colleges) and one administrator with every permission.
export default async function globalSetup() {
  const db = e2eDatabaseUrls();
  const root = path.resolve(__dirname, "..");
  await withDb(async (client) => {
    const { rows } = await client.query<{ name: string }>("SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'");
    // The append-only triggers refuse row deletes, not a whole-table reset of this disposable database.
    if (rows.length) await client.query(`TRUNCATE ${rows.map((r) => r.name).join(", ")} RESTART IDENTITY CASCADE`);
  });
  execFileSync("npx tsx database/seeds/seed-catalog.ts", {
    cwd: root,
    env: { ...process.env, NODE_ENV: "test", DATABASE_URL: db.pooled, DIRECT_URL: db.direct, MONGODB_URI: "", LOG_LEVEL: "warn", SESSION_SECRET: "e2e-session-secret-that-is-long-enough-0123456789" },
    stdio: "inherit",
    shell: true,
  });
  // Same Argon2id settings as backend/src/utils/password.ts.
  const passwordHash = await argon2.hash(ADMIN.password, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  await withDb((client) =>
    client.query(
      `INSERT INTO users (id, name, email, role, permissions, "passwordHash", status, "emailVerifiedAt", "failedLogins", "mfaEnabled", "createdAt", "updatedAt")
       VALUES (object_id(), $1, $2, 'admin', $3, $4, 'active', now(), 0, false, now(), now())`,
      [ADMIN.name, ADMIN.email, PERMISSIONS, passwordHash],
    ),
  );
}
