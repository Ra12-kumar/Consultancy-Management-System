import { describe, expect, it } from 'vitest';
import { prisma } from '../src/config/database.js';
import { client, createAdmin, registerStudent, useTestDb } from './helpers.js';

useTestDb();

const PASSWORD = 'Str0ng-pass-2026';
let n = 0;
const person = (extra: object = {}) => {
  n += 1;
  return { name: 'Meera Nair', email: `staff${n}@example.com`, mobile: '9876512345', password: PASSWORD, ...extra };
};

// Only students sign up. The application has a single administrator: no admin sign-up, no invitation codes and
// no "invite an administrator" (counsellors are created by the admin, see counsellorAccounts.test.ts).
describe('student-only sign-up', () => {
  it('registers a student and refuses admin and counsellor sign-up, with or without an invitation code', async () => {
    expect((await client().post('/api/auth/register', person())).status).toBe(201);
    for (const extra of [{ accountType: 'admin' }, { accountType: 'admin', inviteCode: 'ABCD-EFGH-JKMN-PQRS' }, { accountType: 'counsellor' }]) {
      const res = await client().post('/api/auth/register', person(extra));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe(extra.accountType === 'admin' ? 'ADMIN_SIGNUP_DISABLED' : 'COUNSELLOR_SIGNUP_DISABLED');
    }
    expect((await client().post('/api/auth/register', person({ role: 'admin' }))).status).toBe(422);
    expect((await client().post('/api/auth/register', person({ accountType: 'superuser' }))).status).toBe(422);
    expect(await prisma.user.count({ where: { email: { startsWith: 'staff' }, role: { not: 'student' } } })).toBe(0);
  });

  it('refuses to create invitation codes or new administrators, even for the administrator', async () => {
    const boss = await createAdmin();
    const before = await prisma.user.count({ where: { role: 'admin' } });
    const code = await boss.c.post('/api/admin/invite-codes', { role: 'admin', permissions: ['enquiries.manage'], days: 3 });
    expect(code.status).toBe(403);
    expect(code.body.error.code).toBe('INVITE_CODES_DISABLED');
    const invited = await boss.c.post('/api/admin/admins', { name: 'Another Admin', email: 'another@example.com', permissions: ['email.view'] });
    expect(invited.status).toBe(403);
    expect(invited.body.error.code).toBe('ADMIN_CREATION_DISABLED');
    expect(await prisma.inviteCode.count()).toBe(0);
    expect(await prisma.user.count({ where: { role: 'admin' } })).toBe(before);
  });

  it('keeps the invitation endpoints closed to students and signed-out visitors', async () => {
    const { c } = await registerStudent();
    expect((await c.post('/api/admin/invite-codes', { role: 'admin' })).status).toBe(403);
    expect((await client().post('/api/admin/invite-codes', { role: 'admin' })).status).toBe(401);
  });
});
