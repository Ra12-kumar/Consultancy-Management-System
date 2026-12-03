// Full, read-only backup of this project's MongoDB database (`npm run db:backup`).
// Writes storage/backups/<UTC time>/<collection>.json (Extended JSON, one document per line, so ObjectIds and
// dates survive exactly) plus manifest.json with record counts, index definitions and SHA-256 checksums.
// storage/ is git-ignored: the backup holds personal data and password hashes, so keep it private.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PROJECT_ROOT } from '../../backend/src/config/env.js';
import { BSON, MongoClient } from 'mongodb';

// Loads and checks the project-root .env (the same settings the API uses).
const root = PROJECT_ROOT;

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set');
  const client = new MongoClient(uri);
  await client.connect();
  try {
    const db = client.db();
    const dir = path.join(root, 'storage', 'backups', new Date().toISOString().replace(/[:.]/g, '-'));
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const manifest: { database: string; createdAt: string; collections: Array<{ name: string; count: number; file: string; sha256: string; indexes: unknown[] }> } = { database: db.databaseName, createdAt: new Date().toISOString(), collections: [] };
    for (const { name, type } of await db.listCollections().toArray()) {
      if (type === 'view' || name.startsWith('system.')) continue;
      const file = `${name}.json`;
      const handle = await fs.open(path.join(dir, file), 'wx', 0o600);
      const hash = crypto.createHash('sha256');
      let count = 0;
      for await (const doc of db.collection(name).find().sort({ _id: 1 })) {
        const line = `${BSON.EJSON.stringify(doc, { relaxed: false })}\n`;
        hash.update(line);
        await handle.write(line);
        count += 1;
      }
      await handle.close();
      const expected = await db.collection(name).countDocuments();
      if (count !== expected) throw new Error(`${name}: wrote ${count} records but the collection has ${expected}`);
      manifest.collections.push({ name, count, file, sha256: hash.digest('hex'), indexes: await db.collection(name).indexes() });
    }
    await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
    const total = manifest.collections.reduce((n, c) => n + c.count, 0);
    console.error(`Backup of "${db.databaseName}": ${manifest.collections.length} collections, ${total} records -> ${path.relative(root, dir)}`);
  } finally {
    await client.close();
  }
}

main().catch((err: Error) => {
  console.error(`Backup failed: ${err.name}: ${err.message.replace(/mongodb(\+srv)?:\/\/[^\s]+/g, '[connection string]')}`);
  process.exitCode = 1;
});
