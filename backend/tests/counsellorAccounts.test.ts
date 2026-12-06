import { describe, expect, it } from 'vitest';
import { prisma } from '../src/config/database.js';
import { PASSWORD, client, createAdmin, createCounsellor, createLimitedAdmin, outbox, registerStudent, tokenFromEmail, useTestDb } from './helpers.js';

useTestDb();

const NEW_PASSWORD = 'An0ther-pass-2026';
const EMAIL = 'meera.c@example.com';
const BASE = '/api/admin/team/counsellors';

async function adminWithNewCounsellor() {
  const admin = await createAdmin();
  const res = await admin.c.post(BASE, { name: 'Meera Nair', email: EMAIL, mobile: '9876512345' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { admin, id: res.body.data.id as string, temp: res.body.data.temporaryPassword as string, body: res.body.data };
}
const actions = async () => (await prisma.auditLog.findMany()).map((a) => a.action);

describe('admin creates counsellor accounts', () => {
  it('returns a temporary password once and stores only its hash', async () => {
    const { admin, id, temp, body } = await adminWithNewCounsellor();
    expect(temp).toMatch(/^[A-Za-z0-9]{16}$/);
    expect(body).toMatchObject({ role: 'counsellor', permissions: [], mustChangePassword: true });
    expect(body).not.toHaveProperty('passwordHash');
    const stored = (await prisma.user.findUnique({ where: { id } }))!;
    expect(stored.passwordHash).toMatch(/^\$argon2id\$/);
    expect(JSON.stringify(stored)).not.toContain(temp);
    expect(JSON.stringify((await admin.c.get(BASE)).body)).not.toContain(temp);
    expect(JSON.stringify(await prisma.auditLog.findMany())).not.toContain(temp);
    await tokenFromEmail(EMAIL, '/set-password');
    expect(outbox.some((m) => m.text.includes(temp))).toBe(false);
    expect(await actions()).toContain('counsellor.created');
    expect((await admin.c.post(BASE, { name: 'Second', email: EMAIL })).body.error.code).toBe('EMAIL_IN_USE');
    expect((await admin.c.post(BASE, { name: 'Sneaky', email: 'sneaky@example.com', role: 'admin' })).status).toBe(422);
  });

  it('forces the counsellor to replace the temporary password before anything else', async () => {
    const { temp } = await adminWithNewCounsellor();
    const c = client();
    const login = await c.post('/api/auth/login', { email: EMAIL, password: temp });
    expect(login.body.data.user).toMatchObject({ role: 'counsellor', mustChangePassword: true });
    expect(String(login.headers['set-cookie'])).toMatch(/HttpOnly.*SameSite=Lax/i);
    const blocked = await c.get('/api/counsellor/summary');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await c.get('/api/auth/me')).status).toBe(200);
    expect((await c.post('/api/auth/change-password', { currentPassword: temp, newPassword: temp })).status).toBe(422);
    expect((await c.post('/api/auth/change-password', { currentPassword: temp, newPassword: NEW_PASSWORD })).status).toBe(200);
    expect((await c.get('/api/counsellor/summary')).status).toBe(200);
    expect((await client().post('/api/auth/login', { email: EMAIL, password: temp })).status).toBe(401);
  });

  it('an expired temporary password no longer signs in, but a reset does', async () => {
    const { id, temp } = await adminWithNewCounsellor();
    await prisma.user.update({ where: { id }, data: { tempPasswordExpiresAt: new Date(Date.now() - 1000) } });
    const res = await client().post('/api/auth/login', { email: EMAIL, password: temp });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('TEMP_PASSWORD_EXPIRED');
    await client().post('/api/auth/forgot-password', { email: EMAIL });
    expect((await client().post('/api/auth/reset-password', { token: await tokenFromEmail(EMAIL, '/reset-password'), password: NEW_PASSWORD })).status).toBe(200);
    expect((await client().post('/api/auth/login', { email: EMAIL, password: NEW_PASSWORD })).body.data.user).not.toHaveProperty('mustChangePassword');
  });
});

describe('only admins manage counsellor accounts', () => {
  it('refuses public sign-up, visitors, students, counsellors and admins without the permission', async () => {
    const admin = await createAdmin();
    const counsellor = await createCounsellor(admin);
    const other = await createCounsellor(admin);
    const student = await registerStudent();
    const limited = await createLimitedAdmin(['enquiries.manage']);

    const signup = await client().post('/api/auth/register', { name: 'Intruder', email: 'intruder@example.com', mobile: '9876500000', password: PASSWORD, accountType: 'counsellor' });
    expect(signup.body.error.code).toBe('COUNSELLOR_SIGNUP_DISABLED');

    for (const [c, status] of [[client(), 401], [student.c, 403], [counsellor.c, 403], [limited.c, 403]] as const) {
      expect((await c.get(BASE)).status).toBe(status);
      expect((await c.post(BASE, { name: 'Intruder', email: 'intruder@example.com' })).status).toBe(status);
      expect((await c.patch(`${BASE}/${other.id}`, { name: 'Changed' })).status).toBe(status);
      expect((await c.post(`${BASE}/${other.id}/deactivate`)).status).toBe(status);
      expect((await c.del(`${BASE}/${other.id}`)).status).toBe(status);
      expect((await c.post('/api/admin/invite-codes', { role: 'admin' })).status).toBe(status);
    }
    expect(await prisma.user.count({ where: { email: 'intruder@example.com' } })).toBe(0);
    expect(await prisma.user.findUnique({ where: { id: other.id } })).toMatchObject({ name: 'Meera Nair', status: 'active' });
  });

  it('deactivating ends sessions and blocks sign-in until activated again', async () => {
    const admin = await createAdmin();
    const { c, email, id } = await createCounsellor(admin);
    expect((await admin.c.post(`${BASE}/${id}/deactivate`)).status).toBe(200);
    expect((await c.get('/api/counsellor/summary')).status).toBe(401);
    expect((await client().post('/api/auth/login', { email, password: PASSWORD })).status).toBeGreaterThanOrEqual(401);
    expect((await admin.c.post(`${BASE}/${id}/activate`)).status).toBe(200);
    expect((await client().post('/api/auth/login', { email, password: PASSWORD })).status).toBe(200);
  });

  it('deleting removes the sign-in for good, ends sessions and links, and frees the email', async () => {
    const admin = await createAdmin();
    const { c, email, id } = await createCounsellor(admin);
    await client().post('/api/auth/forgot-password', { email });
    const token = await tokenFromEmail(email, '/reset-password');
    const res = await admin.c.del(`${BASE}/${id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await c.get('/api/counsellor/summary')).status).toBe(401);
    expect((await client().post('/api/auth/login', { email, password: PASSWORD })).status).toBe(401);
    expect((await client().post('/api/auth/reset-password', { token, password: NEW_PASSWORD })).status).toBe(400);
    expect(await prisma.user.findUnique({ where: { id } })).toMatchObject({ status: 'deleted', passwordHash: null, mobile: null });
    expect((await admin.c.get(BASE)).body.data).toHaveLength(0);
    expect((await admin.c.post(`${BASE}/${id}/activate`)).status).toBe(404);
    expect((await admin.c.del(`${BASE}/${id}`)).status).toBe(404);
    expect((await admin.c.del(`${BASE}/${admin.id}`)).status).toBe(404);
    expect((await admin.c.post(BASE, { name: 'Meera Again', email })).status).toBe(201);
    expect(await actions()).toContain('counsellor.deleted');
  });
});

describe('counsellor password reset', () => {
  it('is hashed, single-use, replaces earlier links and ends every session', async () => {
    const admin = await createAdmin();
    const { c, email, id } = await createCounsellor(admin);
    const unknown = await client().post('/api/auth/forgot-password', { email: 'nobody@example.com' });
    const first = await client().post('/api/auth/forgot-password', { email });
    expect(first.body.data).toEqual(unknown.body.data);
    const older = await tokenFromEmail(email, '/reset-password');
    await client().post('/api/auth/forgot-password', { email });
    const token = await tokenFromEmail(email, '/reset-password');
    const rows = await prisma.authToken.findMany({ where: { userId: id } });
    expect(JSON.stringify(rows)).not.toContain(token);
    const live = rows.find((r) => r.type === 'reset_password' && !r.usedAt && r.expiresAt > new Date())!;
    expect(live.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(30 * 60_000);

    expect((await client().post('/api/auth/reset-password', { token, password: NEW_PASSWORD })).status).toBe(200);
    expect((await c.get('/api/counsellor/summary')).status).toBe(401);
    expect(await prisma.session.count({ where: { userId: id } })).toBe(0);
    for (const used of [token, older]) expect((await client().post('/api/auth/reset-password', { token: used, password: 'Th1rd-pass-2026' })).status).toBe(400);
    expect((await client().post('/api/auth/login', { email, password: PASSWORD })).status).toBe(401);
    expect((await client().post('/api/auth/login', { email, password: NEW_PASSWORD })).status).toBe(200);
    const log = await actions();
    for (const a of ['auth.password_reset_requested', 'auth.password_reset', 'auth.login_failed']) expect(log).toContain(a);
    expect(JSON.stringify(await prisma.auditLog.findMany())).not.toContain(token);
  });

  it('refuses an expired link', async () => {
    const admin = await createAdmin();
    const { email, id } = await createCounsellor(admin);
    await client().post('/api/auth/forgot-password', { email });
    const token = await tokenFromEmail(email, '/reset-password');
    await prisma.authToken.updateMany({ where: { userId: id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await client().post('/api/auth/reset-password', { token, password: NEW_PASSWORD })).status).toBe(400);
    expect((await client().post('/api/auth/login', { email, password: PASSWORD })).status).toBe(200);
  });
});
