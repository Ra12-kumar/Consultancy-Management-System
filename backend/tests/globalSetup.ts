import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { testDatabaseUrls } from './testDatabase.js';

// Brings the test database's schema up to date once before the tests run (the same migrations production uses).
export default function setup() {
  const { direct } = testDatabaseUrls();
  const cli = path.resolve(import.meta.dirname, '../../node_modules/prisma/build/index.js');
  execFileSync(process.execPath, [cli, 'migrate', 'deploy'], { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, DIRECT_URL: direct, DATABASE_URL: direct }, stdio: 'pipe' });
}
