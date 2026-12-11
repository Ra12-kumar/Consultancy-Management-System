import type { CookieOptions, Request, Response } from 'express';
import { env } from '../config/env.js';
import { prisma } from '../config/database.js';
import { hashToken, newToken } from '../utils/crypto.js';

export const SESSION_COOKIE = 'ec_sid';
const DAY_MS = 86_400_000;

function cookieOptions(expires?: Date): CookieOptions {
  return { httpOnly: true, secure: env.isProduction, sameSite: 'lax', path: '/', ...(expires && { expires }) };
}

// Starts a new session (a fresh random id every sign-in, so an old id can never be reused).
export async function createSession(res: Response, req: Request, userId: string) {
  const token = newToken(32);
  const now = Date.now();
  const expiresAt = new Date(now + env.SESSION_TTL_DAYS * DAY_MS);
  await prisma.session.create({
    data: {
      tokenHash: hashToken(token),
      userId,
      expiresAt,
      absoluteExpiresAt: new Date(now + env.SESSION_MAX_DAYS * DAY_MS),
      lastSeenAt: new Date(now),
      userAgent: (req.get('user-agent') ?? '').slice(0, 300),
      ip: (req.ip ?? '').slice(0, 60),
    },
  });
  res.cookie(SESSION_COOKIE, token, cookieOptions(expiresAt));
}

// The user behind a request's session cookie (null when absent, expired, or the account is disabled).
// Extends the sliding expiry at most once an hour.
export async function sessionUser(req: Request) {
  const token = req.cookies?.[SESSION_COOKIE];
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const now = new Date();
  const session = await prisma.session.findFirst({ where: { tokenHash: hashToken(token), expiresAt: { gt: now }, absoluteExpiresAt: { gt: now }, user: { status: 'active' } }, include: { user: true } });
  if (!session) return null;
  if (now.getTime() - session.lastSeenAt.getTime() > 60 * 60_000) {
    const expiresAt = new Date(Math.min(now.getTime() + env.SESSION_TTL_DAYS * DAY_MS, session.absoluteExpiresAt.getTime()));
    await prisma.session.update({ where: { id: session.id }, data: { lastSeenAt: now, expiresAt } });
  }
  return { user: session.user, sessionId: session.id };
}

export async function endSession(req: Request, res: Response) {
  const token = req.cookies?.[SESSION_COOKIE];
  if (typeof token === 'string') await prisma.session.deleteMany({ where: { tokenHash: hashToken(token) } });
  res.clearCookie(SESSION_COOKIE, cookieOptions());
}

export async function endAllSessions(userId: string) {
  await prisma.session.deleteMany({ where: { userId } });
}
