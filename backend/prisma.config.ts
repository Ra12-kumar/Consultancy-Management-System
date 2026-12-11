import path from 'node:path';
import dotenv from 'dotenv';
import { defineConfig } from 'prisma/config';

// Prisma CLI settings (migrations, generate). Connection strings come only from the project-root .env, never from
// this file. The CLI uses the DIRECT (non-pooled) Neon connection; the running app uses the pooled DATABASE_URL.
dotenv.config({ path: path.resolve(import.meta.dirname, '../.env'), quiet: true });

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env.DIRECT_URL ?? process.env.DATABASE_URL ?? '' },
});
