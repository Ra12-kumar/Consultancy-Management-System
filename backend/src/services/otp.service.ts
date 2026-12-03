import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { isUniqueViolation, prisma } from '../config/database.js';
import type { OtpPurpose } from '../models/EmailOtp.js';

// Email one-time codes: 6 digits, valid for 10 minutes, at most 5 wrong guesses, a resend at most once a minute
// and 5 codes an hour. Codes are compared as HMACs keyed with the server secret, never stored or logged in clear.

export const OTP_TTL_MS = 10 * 60_000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_COOLDOWN_MS = 60_000;
const OTP_MAX_SENDS_PER_HOUR = 5;
const HOUR_MS = 60 * 60_000;

const key = crypto.createHash('sha256').update(`email-otp:${env.SESSION_SECRET}`).digest();
const hashCode = (userId: string, purpose: OtpPurpose, code: string) => crypto.createHmac('sha256', key).update(`${purpose}:${userId}:${code}`).digest('hex');

// A fresh code, or null when the user asked too recently or too often (the caller answers the same either way).
export async function issueOtp(userId: string, purpose: OtpPurpose): Promise<string | null> {
  const now = new Date();
  const current = await prisma.emailOtp.findUnique({ where: { userId_purpose: { userId, purpose } } });
  if (current && now.getTime() - current.lastSentAt.getTime() < OTP_RESEND_COOLDOWN_MS) return null;
  const freshWindow = !current || now.getTime() - current.sendWindowStart.getTime() >= HOUR_MS;
  if (!freshWindow && current!.sendsInWindow >= OTP_MAX_SENDS_PER_HOUR) return null;
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const set = { codeHash: hashCode(userId, purpose, code), expiresAt: new Date(now.getTime() + OTP_TTL_MS), attempts: 0, usedAt: null, lastSentAt: now };
  try {
    if (!current) {
      await prisma.emailOtp.create({ data: { userId, purpose, ...set, sendWindowStart: now, sendsInWindow: 1 } });
      return code;
    }
    // Conditional on what was read, so two parallel requests cannot both pass the limits.
    const r = await prisma.emailOtp.updateMany({
      where: { id: current.id, lastSentAt: current.lastSentAt },
      data: freshWindow ? { ...set, sendWindowStart: now, sendsInWindow: 1 } : { ...set, sendsInWindow: { increment: 1 } },
    });
    return r.count === 1 ? code : null;
  } catch (err) {
    if (isUniqueViolation(err)) return null; // a parallel request created it first
    throw err;
  }
}

// Uses the code once. Wrong guesses count against it; at the limit it stops working and a new code is needed.
export async function consumeOtp(userId: string, purpose: OtpPurpose, code: string): Promise<boolean> {
  const now = new Date();
  const live = { userId, purpose, usedAt: null, expiresAt: { gt: now }, attempts: { lt: OTP_MAX_ATTEMPTS } };
  const used = await prisma.emailOtp.updateMany({ where: { ...live, codeHash: hashCode(userId, purpose, code) }, data: { usedAt: now } });
  if (used.count === 1) return true;
  await prisma.emailOtp.updateMany({ where: live, data: { attempts: { increment: 1 } } });
  return false;
}
