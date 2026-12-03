import { describe, expect, it } from 'vitest';
import { UserModel } from '../src/models/User.js';
import { scrubRequest, scrubUrl } from '../src/utils/logger.js';
import { PASSWORD, client, registerStudent, useTestDb } from './helpers.js';

useTestDb();

describe('logs never carry secrets from URLs', () => {
  it('removes the emailed token from the Referer header, the URL and the query', () => {
    const logged = scrubRequest({ url: '/api/auth/reset-password?token=SECRET123&x=1', query: { token: 'SECRET123', x: '1' }, headers: { referer: 'http://localhost:3000/reset-password?token=SECRET123', accept: 'application/json' } });
    expect(JSON.stringify(logged)).not.toContain('SECRET123');
    expect(logged.headers).toEqual({ referer: 'http://localhost:3000/reset-password', accept: 'application/json' });
    expect(logged.query).toEqual({ token: '[REDACTED]', x: '1' });
    expect(scrubUrl('/verify-email?email=a%40b.in#top')).toBe('/verify-email?email=[REDACTED]#top');
    expect(scrubUrl('/api/colleges?q=iit&page=2')).toBe('/api/colleges?q=iit&page=2');
  });
});

describe('API versioning', () => {
  it('serves the same API at /api/v1 and /api, with the same protections', async () => {
    const { c } = await registerStudent();
    for (const base of ['/api', '/api/v1']) {
      expect((await c.get(`${base}/health`)).status).toBe(200);
      expect((await c.get(`${base}/auth/me`)).status).toBe(200);
      expect((await c.get(`${base}/admin/students`)).status).toBe(403);
      expect((await client().get(`${base}/auth/me`)).status).toBe(401);
      // The cross-site write check applies to both addresses.
      expect((await c.agent.post(`${base}/auth/logout-all`).set('Origin', 'https://evil.example')).status).toBe(403);
    }
    expect((await c.get('/api/v1/nope')).status).toBe(404);
  });
});

describe('guessing protection', () => {
  it('counts wrong passwords sent in parallel, so they cannot slip past the lockout', async () => {
    const { email } = await registerStudent();
    await Promise.all(Array.from({ length: 6 }, () => client().post('/api/auth/login', { email, password: 'Wrong-pass-999' })));
    expect((await UserModel.findOne({ email }).select('+failedLogins').lean())!.failedLogins).toBe(6);
    await Promise.all(Array.from({ length: 4 }, () => client().post('/api/auth/login', { email, password: 'Wrong-pass-999' })));
    const locked = await client().post('/api/auth/login', { email, password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
  });

  it('limits current-password checks per account', async () => {
    const { c } = await registerStudent();
    const res = await c.post('/api/auth/change-password', { currentPassword: 'Wrong-pass-999', newPassword: 'An0ther-pass-2026' });
    expect(res.status).toBe(422);
    // The test environment allows 1000 attempts; the dedicated limiter is advertised next to the overall one.
    expect(res.headers['ratelimit-policy']).toContain('q=1000');
  });
});
