// Creates load-test accounts in a DISPOSABLE database: one admin (all permissions) and N verified students with
// a profile, all with the password in LOADTEST_PASSWORD. Refuses to run unless the database name ends in
// "_loadtest". Run from backend/ with DATABASE_URL pointing at that database:
//   LOADTEST_PASSWORD=... npx tsx ../loadtest/seed-loadtest.ts 200
import { connectDatabase, disconnectDatabase, prisma } from '../backend/src/config/database.js';
import { env } from '../backend/src/config/env.js';
import { PERMISSIONS } from '../backend/src/models/User.js';
import { hashPassword } from '../backend/src/utils/password.js';

async function main() {
  if (!new URL(env.DATABASE_URL).pathname.endsWith('_loadtest')) throw new Error('Refusing: DATABASE_URL is not a load-test database');
  const password = process.env.LOADTEST_PASSWORD ?? '';
  if (password.length < 12) throw new Error('Set LOADTEST_PASSWORD (12+ characters)');
  const count = Math.min(1000, Number(process.argv[2] ?? 200));
  await connectDatabase(env.DATABASE_URL, { attempts: 1 });
  const passwordHash = await hashPassword(password);
  const base = { passwordHash, emailVerifiedAt: new Date(), status: 'active' };
  const admin = { ...base, name: 'Load Test Admin', role: 'admin', permissions: [...PERMISSIONS] };
  await prisma.user.upsert({ where: { email: 'loadtest-admin@example.com' }, create: { email: 'loadtest-admin@example.com', ...admin }, update: admin });
  const student = { ...base, name: 'Load Test Student', role: 'student' };
  const profile = { city: 'Chennai', state: 'Tamil Nadu', preferredContact: 'email', academic: { highestQualification: 'class_12', passingYear: 2025, score: { type: 'percentage', value: 82, max: 100 }, percentage: 82 } };
  for (let i = 0; i < count; i += 1) {
    const email = `loadtest-student-${i}@example.com`;
    const u = await prisma.user.upsert({ where: { email }, create: { email, ...student }, update: student });
    await prisma.studentProfile.upsert({ where: { userId: u.id }, create: { userId: u.id, ...profile }, update: profile });
  }
  console.error(`Load-test accounts ready: 1 admin, ${count} students.`);
}

main()
  .catch((err: Error) => {
    console.error(`Seeding failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(() => disconnectDatabase());
