import crypto from "node:crypto";
import { MongoClient } from "mongodb";
import { E2E, E2E_SESSION_SECRET } from "./playwright.config";

// Direct access to the dedicated e2e database (used for setup and for steps a browser cannot do, such as clicking
// the emailed verification link, since emails are only logged in tests).
export async function withDb<T>(fn: (db: ReturnType<MongoClient["db"]>) => Promise<T>) {
  const client = new MongoClient(E2E.mongo);
  await client.connect();
  try {
    const db = client.db();
    if (!db.databaseName.endsWith("_e2e")) throw new Error(`Refusing to use database "${db.databaseName}" for e2e tests`);
    return await fn(db);
  } finally {
    await client.close();
  }
}

export const ADMIN = { email: "e2e-admin@example.com", password: "E2e-admin-pass-2026", name: "Esha Admin" };
export const STUDENT_PASSWORD = "E2e-student-pass-2026";

// A 6-digit code that works for `email`'s pending verification. Emails are not sent in tests and the stored copy of
// the code is deleted as soon as the app has dealt with the email, so the test sets a known code instead (stored the
// way the app stores it: a keyed hash, see backend/src/services/otp.service.ts).
export async function emailedCode(email: string) {
  const code = String(crypto.randomInt(100_000, 1_000_000));
  await withDb(async (db) => {
    const user = await db.collection("users").findOne({ email });
    if (!user || !(await db.collection("emailDeliveryLogs").findOne({ to: email, template: { $in: ["welcome_verify", "verify_email"] } }))) throw new Error(`No verification email to ${email}`);
    const key = crypto.createHash("sha256").update(`email-otp:${E2E_SESSION_SECRET}`).digest();
    const codeHash = crypto.createHmac("sha256", key).update(`verify_email:${String(user._id)}:${code}`).digest("hex");
    const r = await db.collection("emailOtps").updateOne({ user: user._id, purpose: "verify_email", usedAt: null }, { $set: { codeHash } });
    if (!r.matchedCount) throw new Error(`No pending verification code for ${email}`);
  });
  return code;
}
