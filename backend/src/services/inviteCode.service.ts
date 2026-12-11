import crypto from 'node:crypto';
import type { Request } from 'express';
import { env } from '../config/env.js';
import { prisma, type Tx } from '../config/database.js';
import type { InviteRole } from '../models/InviteCode.js';
import { PERMISSIONS, type Permission } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { isObjectId } from '../utils/ids.js';
import { audit, actorFrom, type Actor } from './audit.service.js';

// Staff sign-up (Admin or Counsellor) needs a single-use invitation code made by an admin with admins.manage
// (or by the CLI, for someone with server access). The role always comes from the code, never from the request.

const DAY_MS = 24 * 60 * 60_000;
// Crockford-style alphabet without look-alikes (no 0/O, 1/I/L).
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const key = crypto.createHash('sha256').update(`invite-code:${env.SESSION_SECRET}`).digest();

// Codes are compared without dashes, spaces or case.
export const normaliseCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');
const hashCode = (code: string) => crypto.createHmac('sha256', key).update(normaliseCode(code)).digest('hex');

function newCode() {
  const chars = Array.from({ length: 16 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12)}`;
}

const invalid = () => new ApiError(403, 'INVITE_INVALID', 'This invitation code is not valid. It may be wrong, used, expired or meant for another email address or role.');

type NewInvite = { role: InviteRole; permissions?: Permission[]; email?: string | null; note?: string; days?: number };

async function create(input: NewInvite, actor: Actor, req?: Request) {
  const code = newCode();
  const doc = await prisma.inviteCode.create({
    data: {
      codeHash: hashCode(code),
      hint: normaliseCode(code).slice(-4),
      role: input.role,
      permissions: input.role === 'admin' ? (input.permissions ?? []) : [],
      email: input.email || null,
      note: input.note ?? '',
      expiresAt: new Date(Date.now() + (input.days ?? 7) * DAY_MS),
      createdById: actor.user && isObjectId(actor.user) ? actor.user : null,
      createdByLabel: actor.label.slice(0, 120),
    },
  });
  await audit(actor, 'invite.created', { type: 'invite', id: doc.id }, req, { role: doc.role, permissions: doc.permissions, email: doc.email });
  return { code, invite: view(doc) };
}

// From the admin dashboard: only admins.manage, and never permissions the creator does not hold.
export async function createInviteByAdmin(input: NewInvite, req: Request) {
  if (input.role === 'admin') {
    const missing = (input.permissions ?? []).filter((p) => !req.user!.permissions.includes(p));
    if (missing.length) throw new ApiError(403, 'PERMISSION_NOT_HELD', 'You cannot grant permissions you do not have');
  }
  return create(input, actorFrom(req), req);
}

// From the CLI (server access): admin codes carry every permission, like the first-admin bootstrap.
export async function createInviteFromCli(input: { role: InviteRole; email?: string | null; days?: number }) {
  return create({ ...input, permissions: input.role === 'admin' ? [...PERMISSIONS] : [], note: 'Created from the command line' }, { user: null, role: 'system', label: 'Invite CLI' });
}

type InviteDoc = { id: string; hint: string; role: string; permissions?: string[]; email?: string | null; note?: string; expiresAt: Date; usedAt?: Date | null; revokedAt?: Date | null; createdByLabel?: string; createdAt?: Date };
function view(d: InviteDoc) {
  const status = d.revokedAt ? 'revoked' : d.usedAt ? 'used' : d.expiresAt <= new Date() ? 'expired' : 'active';
  return { id: d.id, hint: d.hint, role: d.role, permissions: d.permissions ?? [], email: d.email ?? null, note: d.note ?? '', status, expiresAt: d.expiresAt, usedAt: d.usedAt ?? null, createdBy: d.createdByLabel ?? '', createdAt: d.createdAt ?? null };
}

export async function listInviteCodes() {
  return (await prisma.inviteCode.findMany({ orderBy: { createdAt: 'desc' }, take: 100 })).map(view);
}

export async function revokeInviteCode(id: string, req: Request) {
  if (!isObjectId(id)) throw ApiError.notFound('Invitation code not found');
  const r = await prisma.inviteCode.updateMany({ where: { id, usedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
  if (r.count !== 1) throw new ApiError(409, 'INVITE_NOT_ACTIVE', 'Only unused codes can be revoked');
  const doc = (await prisma.inviteCode.findUnique({ where: { id } }))!;
  await audit(actorFrom(req), 'invite.revoked', { type: 'invite', id }, req);
  return view(doc);
}

// Checks a code without using it (so a failed sign-up does not burn it).
export async function checkInviteCode(code: string, role: InviteRole, email: string) {
  const doc = await prisma.inviteCode.findFirst({ where: { codeHash: hashCode(code), usedAt: null, revokedAt: null, expiresAt: { gt: new Date() } } });
  if (!doc || doc.role !== role || (doc.email && doc.email !== email)) throw invalid();
  return doc;
}

// Uses the code once (atomic: two parallel sign-ups with one code create one account).
// Uses the code once, inside the caller's transaction (so the account and the used code are saved together, or
// neither is). Two parallel sign-ups with one code: only one UPDATE matches.
export async function redeemInviteCode(tx: Tx, id: string, userId: string) {
  const r = await tx.inviteCode.updateMany({ where: { id, usedAt: null, revokedAt: null, expiresAt: { gt: new Date() } }, data: { usedAt: new Date(), usedById: userId } });
  if (r.count !== 1) throw invalid();
}
