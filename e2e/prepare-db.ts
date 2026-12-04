import { execFileSync } from "node:child_process";
import path from "node:path";
import pg from "pg";
import { e2eDatabaseUrls } from "./db";

// Run before the e2e API starts (Playwright starts the web servers before its global setup, and the API exits if
// its database is missing): creates the e2e database on first use and applies the migrations.
//
// The database is created (from the server's default database; nothing else is touched).
async function ensureDatabase(direct: string) {
  const url = new URL(direct);
  const name = decodeURIComponent(url.pathname.slice(1));
  url.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (!exists.rowCount) await admin.query(`CREATE DATABASE "${name.replace(/"/g, '""')}"`);
  } finally {
    await admin.end();
  }
}

async function main() {
  const db = e2eDatabaseUrls();
  await ensureDatabase(db.direct);
  execFileSync("npx prisma migrate deploy", { cwd: path.resolve(__dirname, "../backend"), env: { ...process.env, DIRECT_URL: db.direct, DATABASE_URL: db.pooled }, stdio: "inherit", shell: true });
}

main().catch((err: Error) => {
  console.error(`Could not prepare the e2e database: ${err.message}`);
  process.exitCode = 1;
});
