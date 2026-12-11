import crypto from "node:crypto";
import path from "node:path";
import dotenv from "dotenv";
import pg from "pg";

// The dedicated e2e PostgreSQL database: E2E_DATABASE_URL, or the project .env's DATABASE_URL with the database name
// replaced by education_consultancy_e2e. The e2e setup empties it, so it refuses any other database name.
export function e2eDatabaseUrls() {
  const fromEnv = dotenv.config({ path: path.resolve(__dirname, "../.env"), quiet: true, processEnv: {} }).parsed ?? {};
  const explicit = process.env.E2E_DATABASE_URL ?? fromEnv.E2E_DATABASE_URL;
  const base = explicit ?? fromEnv.DATABASE_URL ?? process.env.DATABASE_URL;
  if (!base) throw new Error("e2e tests need a PostgreSQL database: set DATABASE_URL (or E2E_DATABASE_URL) in the project .env");
  const pooled = new URL(base);
  if (!explicit) pooled.pathname = "/education_consultancy_e2e";
  if (!decodeURIComponent(pooled.pathname).endsWith("_e2e")) throw new Error("The e2e database name must end in \"_e2e\"");
  // Migrations and the setup use the direct (non-pooled) Neon host.
  const direct = new URL(pooled.toString());
  direct.hostname = direct.hostname.replace("-pooler", "");
  return { pooled: pooled.toString(), direct: direct.toString() };
}

// Direct access to the e2e database (used for setup and for steps a browser cannot do, such as reading the emailed
// verification code, since emails are only logged in tests).
export async function withDb<T>(fn: (db: pg.Client) => Promise<T>) {
  const client = new pg.Client({ connectionString: e2eDatabaseUrls().direct });
  await client.connect();
  try {
    const { rows } = await client.query<{ db: string }>("SELECT current_database() AS db");
    if (!rows[0]!.db.endsWith("_e2e")) throw new Error(`Refusing to use database "${rows[0]!.db}" for e2e tests`);
    return await fn(client);
  } finally {
    await client.end();
  }
}

// Shared with playwright.config.ts (the e2e API's session secret), used to store a known verification code.
export const E2E_SESSION_SECRET = "e2e-session-secret-that-is-long-enough-0123456789";

export const ADMIN = { email: "e2e-admin@example.com", password: "E2e-admin-pass-2026", name: "Esha Admin" };
export const STUDENT_PASSWORD = "E2e-student-pass-2026";

// A 6-digit code that works for `email`'s pending verification. Emails are not sent in tests and the stored copy of
// the code is deleted as soon as the app has dealt with the email, so the test sets a known code instead (stored the
// way the app stores it: a keyed hash, see backend/src/services/otp.service.ts).
export async function emailedCode(email: string) {
  const code = String(crypto.randomInt(100_000, 1_000_000));
  await withDb(async (db) => {
    const user = (await db.query<{ id: string }>("SELECT id FROM users WHERE email = $1", [email])).rows[0];
    const sent = await db.query("SELECT 1 FROM email_delivery_logs WHERE \"to\" = $1 AND template = ANY($2::text[]) LIMIT 1", [email, ["welcome_verify", "verify_email"]]);
    if (!user || !sent.rowCount) throw new Error(`No verification email to ${email}`);
    const key = crypto.createHash("sha256").update(`email-otp:${E2E_SESSION_SECRET}`).digest();
    const codeHash = crypto.createHmac("sha256", key).update(`verify_email:${user.id}:${code}`).digest("hex");
    const r = await db.query("UPDATE email_otps SET \"codeHash\" = $1 WHERE \"userId\" = $2 AND purpose = 'verify_email' AND \"usedAt\" IS NULL", [codeHash, user.id]);
    if (!r.rowCount) throw new Error(`No pending verification code for ${email}`);
  });
  return code;
}
