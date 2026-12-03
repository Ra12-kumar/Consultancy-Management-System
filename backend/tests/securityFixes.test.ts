import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import type { Response } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { setMailTransport } from '../src/config/mail.js';
import { EmailDeliveryModel } from '../src/models/EmailDelivery.js';
import { enqueueEmail } from '../src/services/email.service.js';
import { MAX_ATTEMPTS, processEmailQueue, purgeFinishedSecrets } from '../src/services/emailWorker.js';
import { sendFile } from '../src/services/files.service.js';
import { PASSWORD, app, client, failSends, registerStudent, tokenFromEmail, useTestDb } from './helpers.js';

useTestDb();

describe('sign-in from another website', () => {
  it('refuses a write from a foreign origin even without a session cookie', async () => {
    const { email } = await registerStudent();
    const forged = await request(app).post('/api/auth/login').set('Origin', 'https://evil.example').type('form').send({ email, password: PASSWORD });
    expect(forged.status).toBe(403);
    expect(forged.body.error.code).toBe('CSRF_REJECTED');
    expect(forged.headers['set-cookie']).toBeUndefined();
    // Server-to-server callers send no Origin and are not affected.
    expect((await request(app).post('/api/auth/login').send({ email, password: PASSWORD })).status).toBe(200);
  });
});

describe('emailed links and codes', () => {
  const queue = () => enqueueEmail({ to: 'meera@example.com', template: 'verify_email', params: { name: 'Meera' }, secretParams: { link: 'http://localhost:3000/verify-email?token=SECRET' }, dedupeKey: 'secret:1' });
  const stored = async () => (await EmailDeliveryModel.findOne().select('+secretParams').lean())!;

  it('are deleted once the email is sent', async () => {
    await queue();
    await processEmailQueue();
    expect(await stored()).toMatchObject({ status: 'sent', secretParams: null });
  });

  it('are kept while retrying and deleted when sending finally fails', async () => {
    await queue();
    failSends(100);
    let now = new Date();
    for (let i = 0; i < MAX_ATTEMPTS; i += 1) {
      await processEmailQueue(now);
      const d = await stored();
      expect(Boolean(d.secretParams)).toBe(d.status === 'retrying');
      now = new Date(d.nextAttemptAt.getTime() + 1);
    }
    expect(await stored()).toMatchObject({ status: 'failed', secretParams: null });
  });

  it('are deleted when email is not configured', async () => {
    setMailTransport(null);
    await queue();
    await processEmailQueue();
    expect(await stored()).toMatchObject({ status: 'not_sent_unconfigured', secretParams: null });
  });

  it('can be purged from finished emails stored earlier, leaving waiting ones alone', async () => {
    await EmailDeliveryModel.create([
      { to: 'a@example.com', template: 'reset_password', subject: 's', secretParams: 'old', status: 'sent', dedupeKey: 'old:1' },
      { to: 'b@example.com', template: 'reset_password', subject: 's', secretParams: 'waiting', status: 'queued', dedupeKey: 'old:2' },
    ]);
    expect(await purgeFinishedSecrets()).toBe(1);
    expect((await EmailDeliveryModel.find().sort({ to: 1 }).select('+secretParams').lean()).map((d) => d.secretParams)).toEqual([null, 'waiting']);
  });
});

describe('password equal to the email address', () => {
  const email = 'meera2026@example.com';

  it('is refused on reset without using up the link', async () => {
    await registerStudent({ email });
    await client().post('/api/auth/forgot-password', { email });
    const token = await tokenFromEmail(email, '/reset-password');
    const refused = await client().post('/api/auth/reset-password', { token, password: 'Meera2026@example.com' });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details[0].field).toBe('password');
    expect((await client().post('/api/auth/reset-password', { token, password: 'New-pass-2026x' })).status).toBe(200);
  });

  it('is refused on change password', async () => {
    const { c } = await registerStudent({ email });
    const refused = await c.post('/api/auth/change-password', { currentPassword: PASSWORD, newPassword: email });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details[0].field).toBe('newPassword');
  });
});

describe('file downloads', () => {
  it('finishes and releases the file when the reader goes away part-way', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ec-send-'));
    const file = path.join(dir, 'big.bin');
    await writeFile(file, Buffer.alloc(5 * 1024 * 1024));
    const res = new Writable({
      write() {
        this.destroy();
      },
    });
    await expect(sendFile(file, res as unknown as Response)).resolves.toBeUndefined();
    await rm(dir, { recursive: true });
  });
});
