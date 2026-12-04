import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { env } from '../config/env.js';
import { prisma } from '../config/database.js';
import { toPublicUser } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { decrypt, encrypt, hashToken } from '../utils/crypto.js';
import { verifyPassword } from '../utils/password.js';
import { newTotpSecret, otpauthUrl, verifyTotp } from '../utils/totp.js';
import { actorFrom, audit } from './audit.service.js';
import { safeEmail } from './enquiryShared.js';
import { recordFailedAttempt } from './lockout.service.js';
import { createSession } from './session.service.js';
import { consumeToken, issueToken, peekToken } from './token.service.js';

// Optional two-step sign-in for administrators (authenticator app codes, plus single-use recovery codes).

const recoveryCode = () => crypto.randomBytes(5).toString('hex').toUpperCase().replace(/(.{5})/, '$1-');
const normaliseRecovery = (c: string) => c.toUpperCase().replace(/[^A-F0-9]/g, '');

async function notify(userId: string, change: string) {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
  if (u) await safeEmail({ to: u.email, template: 'security_notice', params: { name: u.name, change }, dedupeKey: `mfa:${userId}:${change}:${Date.now()}` });
}

export async function startSetup(req: Request) {
  const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
  if (!user || user.role !== 'admin') throw ApiError.forbidden();
  if (user.mfaEnabled) throw new ApiError(409, 'MFA_ENABLED', 'Two-step sign-in is already on');
  const secret = newTotpSecret();
  await prisma.user.update({ where: { id: user.id }, data: { mfaPendingSecret: encrypt(secret) } });
  return { secret, otpauthUrl: otpauthUrl(secret, user.email, env.APP_NAME) };
}

export async function enable(req: Request, code: string) {
  const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
  if (!user?.mfaPendingSecret) throw new ApiError(409, 'MFA_NOT_STARTED', 'Start the setup first');
  const step = verifyTotp(decrypt(user.mfaPendingSecret), code);
  if (step === null) throw new ApiError(422, 'INVALID_CODE', 'That code is not right. Check the time on your phone and try again.', [{ field: 'code', message: 'Incorrect code' }]);
  const codes = Array.from({ length: 8 }, recoveryCode);
  await prisma.user.update({
    where: { id: user.id },
    data: { mfaEnabled: true, mfaSecret: user.mfaPendingSecret, mfaPendingSecret: null, mfaLastStep: step, mfaRecoveryHashes: codes.map((c) => hashToken(normaliseRecovery(c))) },
  });
  await audit(actorFrom(req), 'auth.mfa_enabled', { type: 'user', id: req.user!.id }, req);
  await notify(req.user!.id, 'Two-step sign-in was turned on');
  // Shown once; only hashes are stored.
  return { recoveryCodes: codes };
}

export async function disable(req: Request, input: { password: string; code: string }) {
  if (env.ADMIN_MFA_REQUIRED) throw new ApiError(409, 'MFA_REQUIRED', 'Two-step sign-in is required for administrators and cannot be turned off.');
  const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
  if (!user?.mfaEnabled) throw new ApiError(409, 'MFA_DISABLED', 'Two-step sign-in is not on');
  if (!(await verifyPassword(user.passwordHash, input.password))) throw new ApiError(422, 'WRONG_PASSWORD', 'Your password is not correct', [{ field: 'password', message: 'Incorrect password' }]);
  if (!(await checkSecondFactor(user.id, input.code))) throw new ApiError(422, 'INVALID_CODE', 'That code is not right', [{ field: 'code', message: 'Incorrect code' }]);
  await prisma.user.update({ where: { id: user.id }, data: { mfaEnabled: false, mfaSecret: null, mfaRecoveryHashes: [], mfaLastStep: 0 } });
  await audit(actorFrom(req), 'auth.mfa_disabled', { type: 'user', id: req.user!.id }, req);
  await notify(req.user!.id, 'Two-step sign-in was turned off');
  return toPublicUser((await prisma.user.findUnique({ where: { id: user.id } }))!);
}

// A 6-digit code (each time step usable once) or an unused recovery code (removed when used).
async function checkSecondFactor(userId: string, code: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user?.mfaEnabled || !user.mfaSecret) return false;
  const step = verifyTotp(decrypt(user.mfaSecret), code.trim());
  if (step !== null) {
    // Atomic replay protection: a step can only be used once.
    const r = await prisma.user.updateMany({ where: { id: userId, mfaLastStep: { lt: step } }, data: { mfaLastStep: step } });
    return r.count === 1;
  }
  const hash = hashToken(normaliseRecovery(code));
  if (!user.mfaRecoveryHashes.includes(hash)) return false;
  // Atomic: a recovery code is removed by the request that uses it, so it works only once.
  const used = await prisma.$queryRaw<Array<{ id: string }>>`
    UPDATE users SET "mfaRecoveryHashes" = array_remove("mfaRecoveryHashes", ${hash}), "updatedAt" = now()
    WHERE id = ${userId} AND ${hash} = ANY("mfaRecoveryHashes") RETURNING id`;
  return used.length === 1;
}

// Called by login after a correct password: no session yet, only a short-lived challenge.
export async function issueChallenge(userId: string) {
  const { token } = await issueToken(userId, 'mfa_challenge');
  return token;
}

export async function completeChallenge(input: { challenge: string; code: string }, req: Request, res: Response) {
  const userId = await peekToken(input.challenge, 'mfa_challenge');
  if (!userId) throw new ApiError(400, 'INVALID_TOKEN', 'Your sign-in expired. Please enter your password again.');
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.status !== 'active') throw new ApiError(400, 'INVALID_TOKEN', 'Your sign-in expired. Please enter your password again.');
  if (user.lockedUntil && user.lockedUntil > new Date()) throw new ApiError(429, 'ACCOUNT_LOCKED', 'Too many failed sign-ins. Please wait 15 minutes.');
  if (!(await checkSecondFactor(userId, input.code))) {
    await recordFailedAttempt(userId);
    throw new ApiError(422, 'INVALID_CODE', 'That code is not right', [{ field: 'code', message: 'Incorrect code' }]);
  }
  if (!(await consumeToken(input.challenge, 'mfa_challenge'))) throw new ApiError(400, 'INVALID_TOKEN', 'Your sign-in expired. Please enter your password again.');
  await prisma.user.update({ where: { id: userId }, data: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() } });
  await createSession(res, req, userId);
  await audit({ user: userId, role: user.role, label: user.email }, 'auth.admin_login', { type: 'user', id: userId }, req, { mfa: true });
  return toPublicUser(user);
}

