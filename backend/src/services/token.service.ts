import { prisma } from '../config/database.js';
import type { TokenType } from '../models/AuthToken.js';
import { hashToken, newToken } from '../utils/crypto.js';

const LIFETIME_MS: Record<TokenType, number> = {
  verify_email: 24 * 60 * 60_000,
  reset_password: 30 * 60_000,
  set_password: 72 * 60 * 60_000,
  // Between a correct password and the authenticator code.
  mfa_challenge: 5 * 60_000,
};

// Cancels this user's unused tokens of the given types, so links already sent stop working.
export async function cancelTokens(userId: string, types: TokenType[]) {
  await prisma.authToken.updateMany({ where: { userId, type: { in: types }, usedAt: null }, data: { usedAt: new Date() } });
}

// Issues a new single-use token and cancels any earlier unused one of the same type for this user.
export async function issueToken(userId: string, type: TokenType) {
  const now = new Date();
  await cancelTokens(userId, [type]);
  const token = newToken(32);
  const doc = await prisma.authToken.create({ data: { userId, type, tokenHash: hashToken(token), expiresAt: new Date(now.getTime() + LIFETIME_MS[type]) } });
  return { token, id: doc.id };
}

// Checks a token without using it up (for steps that may be retried, like a mistyped authenticator code).
export async function peekToken(token: string, type: TokenType): Promise<string | null> {
  const doc = await prisma.authToken.findFirst({ where: { tokenHash: hashToken(token), type, usedAt: null, expiresAt: { gt: new Date() } }, select: { userId: true } });
  return doc?.userId ?? null;
}

// Uses a token exactly once (atomic: one conditional UPDATE). Returns the user id, or null for unknown, used or
// expired tokens.
export async function consumeToken(token: string, type: TokenType): Promise<string | null> {
  const now = new Date();
  const rows = await prisma.$queryRaw<Array<{ userId: string }>>`
    UPDATE auth_tokens SET "usedAt" = ${now}, "updatedAt" = ${now}
    WHERE "tokenHash" = ${hashToken(token)} AND type = ${type} AND "usedAt" IS NULL AND "expiresAt" > ${now}
    RETURNING "userId"`;
  return rows[0]?.userId ?? null;
}
