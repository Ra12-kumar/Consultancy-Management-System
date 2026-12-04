import { defineConfig } from 'vitest/config';
import { testDatabaseUrls } from './tests/testDatabase.js';

// The PostgreSQL test database (its name always ends in _test; see tests/testDatabase.ts).
const db = testDatabaseUrls();

export default defineConfig({
  test: {
    environment: 'node',
    // Tests always use the dedicated test database and quiet logs, whatever the root .env says.
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: db.pooled,
      DIRECT_URL: db.direct,
      // The in-memory PGlite serves one connection at a time (parallel connections would interleave on its single
      // backend), so local runs use a pool of one; requests then simply queue, as they would for a busy pool.
      DATABASE_POOL_SIZE: db.local ? '1' : '5',
      MONGODB_URI: '',
      SESSION_SECRET: 'test-session-secret-that-is-long-enough-0123456789',
      LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
      METRICS_TOKEN: 'test-metrics-token-0123456789abcdef',
      FRONTEND_URL: 'http://localhost:3000',
      CORS_ORIGINS: 'http://localhost:3000',
      // Real emails are never sent by tests (a stub transport captures them).
      SMTP_HOST: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      EMAIL_FROM: '',
      ADMIN_NOTIFY_EMAILS: '',
      // Tests never call the real CollegeDB API (a stub client is injected where needed).
      COLLEGEDB_API_KEY: '',
      // Generous limits so only the dedicated tests hit them.
      LOGIN_RATE_LIMIT: '1000',
      AUTH_RATE_LIMIT: '1000',
      API_RATE_LIMIT: '100000',
      // A separate, disposable folder for files uploaded by tests.
      UPLOAD_DIR: 'storage/test-uploads',
    },
    // Applies the database migrations to the test database once before the tests.
    globalSetup: ['./tests/globalSetup.ts'],
    fileParallelism: false,
    // Integration tests hash several passwords (argon2) and talk to a remote PostgreSQL; 5 s is too tight.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
