import { describe, expect, it, vi } from 'vitest';
import { timeStep, totpCode } from '../src/utils/totp.js';
import { PASSWORD, createAdmin, useTestDb } from './helpers.js';

// Set before the app reads its settings.
vi.hoisted(() => {
  process.env.ADMIN_MFA_REQUIRED = 'true';
});

useTestDb();

describe('ADMIN_MFA_REQUIRED', () => {
  it('blocks admin functions until two-step sign-in is on, and keeps it on', async () => {
    const { c } = await createAdmin();
    const blocked = await c.get('/api/admin/students');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('MFA_SETUP_REQUIRED');
    expect((await c.get('/api/auth/me')).body.data.user.mfaSetupRequired).toBe(true);

    const { secret } = (await c.post('/api/auth/mfa/setup')).body.data;
    expect((await c.post('/api/auth/mfa/enable', { code: totpCode(secret, timeStep()) })).status).toBe(200);
    expect((await c.get('/api/admin/students')).status).toBe(200);
    expect((await c.get('/api/auth/me')).body.data.user.mfaSetupRequired).toBeUndefined();

    const off = await c.post('/api/auth/mfa/disable', { password: PASSWORD, code: totpCode(secret, timeStep() + 1) });
    expect(off.body.error.code).toBe('MFA_REQUIRED');
  });
});
