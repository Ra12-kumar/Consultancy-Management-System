import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { prisma } from '../src/config/database.js';
import { applyServerLimits } from '../src/utils/serverLimits.js';
import { passwordSchema } from '../src/validators/common.js';
import { PASSWORD, client, registerStudent, useTestDb } from './helpers.js';

useTestDb();

const signUp = (extra: object) => client().post('/api/auth/register', { name: 'Kiran Rao', email: 'kiran@example.com', mobile: '9876512345', password: PASSWORD, ...extra });

describe('abuse limits', () => {
  it('limits how much one signed-in student can submit, with a clear message and Retry-After', async () => {
    const { c } = await registerStudent();
    let last = await c.post('/api/feedback', {});
    for (let i = 0; i < 60; i += 1) last = await c.post('/api/feedback', {});
    expect(last.status).toBe(429);
    expect(last.body.error).toMatchObject({ code: 'RATE_LIMITED', message: expect.stringMatching(/too many requests/i) });
    expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
    // Another student is not affected.
    expect((await (await registerStudent()).c.post('/api/feedback', {})).status).toBe(422);
  });

  it('closes slow requests', () => {
    const server = applyServerLimits(createServer());
    expect(server).toMatchObject({ headersTimeout: 30_000, requestTimeout: 120_000, maxHeadersCount: 100 });
  });
});

describe('strong passwords', () => {
  it.each(['Password@123', 'Welcome@2026', 'qwerty123456', 'admin1234567'])('refuses the easily guessed %s', (p) => {
    expect(passwordSchema.safeParse(p).success).toBe(false);
  });

  it('accepts other passwords that meet the rules', () => {
    expect(passwordSchema.safeParse(PASSWORD).success).toBe(true);
    expect(passwordSchema.safeParse('correct-horse-battery-7').success).toBe(true);
  });
});

describe('consent', () => {
  it('records when the terms were accepted, and which version', async () => {
    expect((await signUp({ acceptTerms: true })).status).toBe(201);
    const u = await prisma.user.findUnique({ where: { email: 'kiran@example.com' } });
    expect(u!.termsAcceptedAt).toBeInstanceOf(Date);
    expect(u!.termsVersion).toBe('2026-12');
  });

  it('refuses a registration that says the terms were not accepted', async () => {
    const r = await signUp({ acceptTerms: false });
    expect(r.status).toBe(422);
    expect(r.body.error.details[0]).toMatchObject({ field: 'acceptTerms', message: 'Please accept the terms to continue' });
  });

  it('serves the cookie policy page slug', async () => {
    expect((await client().get('/api/pages/cookies')).body.error?.code).not.toBe('VALIDATION_ERROR');
  });
});
