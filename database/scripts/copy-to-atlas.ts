// One-time copy of this project's local database to MongoDB Atlas (`npm run db:copy-to-atlas`).
// Source: MONGODB_URI (the current, local database). Target: MONGODB_URI_ATLAS (added to .env by you).
// Copies every collection with its indexes. Refuses to write into a target that already holds data, and never
// changes or deletes anything in the source. Prints names and counts only, never connection strings.
import '../../backend/src/config/env.js';
import { MongoClient } from 'mongodb';

// Loads and checks the project-root .env (the same settings the API uses).

async function main() {
  const sourceUri = process.env.MONGODB_URI;
  const targetUri = process.env.MONGODB_URI_ATLAS;
  if (!sourceUri) throw new Error('MONGODB_URI (the local database) is not set in .env');
  if (!targetUri || !/^mongodb(\+srv)?:\/\//.test(targetUri)) throw new Error('Add MONGODB_URI_ATLAS=<your Atlas connection string> to .env first');
  const source = new MongoClient(sourceUri);
  const target = new MongoClient(targetUri, { serverSelectionTimeoutMS: 15_000 });
  await Promise.all([source.connect(), target.connect()]);
  try {
    const from = source.db();
    const to = target.db(new URL(targetUri.replace(/^mongodb\+srv:/, 'http:').replace(/^mongodb:/, 'http:')).pathname.slice(1) || from.databaseName);
    if (to.databaseName === 'test') throw new Error('Put the database name in MONGODB_URI_ATLAS, e.g. ...mongodb.net/education_consultancy?...');
    const existing = await to.listCollections().toArray();
    for (const c of existing) {
      if ((await to.collection(c.name).estimatedDocumentCount()) > 0) throw new Error(`Atlas database "${to.databaseName}" already has data (${c.name}); nothing was copied`);
    }
    console.error(`Copying "${from.databaseName}" (local) -> "${to.databaseName}" (Atlas)`);
    for (const { name, type } of await from.listCollections().toArray()) {
      if (type === 'view' || name.startsWith('system.')) continue;
      const docs = from.collection(name).find();
      const dest = to.collection(name);
      let n = 0;
      let batch: object[] = [];
      for await (const d of docs) {
        batch.push(d);
        if (batch.length === 1000) {
          await dest.insertMany(batch, { ordered: false });
          n += batch.length;
          batch = [];
        }
      }
      if (batch.length) {
        await dest.insertMany(batch, { ordered: false });
        n += batch.length;
      }
      const indexes = (await from.collection(name).indexes()).filter((i) => i.name !== '_id_');
      for (const { key, v: _v, ns: _ns, ...options } of indexes as Array<Record<string, unknown> & { key: Record<string, 1 | -1> }>) {
        await dest.createIndex(key, options);
      }
      const copied = await dest.countDocuments();
      const original = await from.collection(name).countDocuments();
      console.error(`  ${name.padEnd(28)} ${String(copied).padStart(7)} of ${original}${copied === original ? '' : '  <-- MISMATCH'}`);
      if (copied !== original || copied !== n) process.exitCode = 1;
    }
    console.error(process.exitCode ? 'Finished with mismatches: do not switch yet.' : 'All collections copied. Now set MONGODB_URI to the Atlas string and restart the server.');
  } finally {
    await Promise.all([source.close(), target.close()]);
  }
}

main().catch((err: Error) => {
  console.error(`Copy failed: ${err.name}: ${err.message.replace(/mongodb(\+srv)?:\/\/[^\s]+/g, '[connection string]')}`);
  process.exitCode = 1;
});
