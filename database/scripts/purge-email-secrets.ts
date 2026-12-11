// Deletes the encrypted links and codes still stored on emails that are finished (sent, failed or not sent).
// New emails delete theirs by themselves; run this once for older records (`npm run email:purge-secrets`).
// Changes only that field: no record is removed.
import { connectDatabase, disconnectDatabase } from '../../backend/src/config/database.js';
import { env } from '../../backend/src/config/env.js';
import { purgeFinishedSecrets } from '../../backend/src/services/emailWorker.js';

async function main() {
  await connectDatabase(env.DATABASE_URL, { attempts: 1 });
  console.error(`Cleared stored links and codes from ${await purgeFinishedSecrets()} finished email record(s).`);
}

main()
  .catch((err: Error) => {
    console.error(`Purge failed: ${err.name}: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
