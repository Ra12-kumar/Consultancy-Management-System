import type { Request } from 'express';
import { env } from '../config/env.js';
import { mailHealth } from '../config/mail.js';
import { prisma, type Prisma } from '../config/database.js';
import { EMAIL_STATUSES } from '../models/EmailDelivery.js';
import { PERMISSIONS, toPublicUser, type Permission } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { isObjectId } from '../utils/ids.js';
import { actorFrom, audit, type Actor } from './audit.service.js';
import { catalogCounts } from './catalog.service.js';
import { enquiryCounts, type DashboardFilter } from './enquiryAdmin.service.js';
import { scholarshipCounts } from './scholarship.service.js';
import { platformTotals } from './enquiryReports.service.js';
import { enqueueEmail } from './email.service.js';
import { endAllSessions } from './session.service.js';
import { issueToken } from './token.service.js';

const frontend = (path: string) => `${env.FRONTEND_URL.replace(/\/+$/, '')}${path}`;

// ---- Admin provisioning ----

// Creates an admin with no usable password and emails a single-use "set your password" link.
async function inviteAdmin({ name, email, permissions }: { name: string; email: string; permissions: Permission[] }, actor: Actor, req?: Request) {
  if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) throw new ApiError(409, 'EMAIL_IN_USE', 'An account with this email already exists');
  const user = await prisma.user.create({ data: { name, email, role: 'admin', permissions, passwordHash: null } });
  const { token, id } = await issueToken(user.id, 'set_password');
  const setLink = `${frontend('/set-password')}?token=${encodeURIComponent(token)}`;
  await enqueueEmail({ to: email, template: 'admin_invite', params: { name, invitedBy: actor.role === 'system' ? env.APP_NAME : actor.label.replace(/ <.*>$/, '') }, secretParams: { link: setLink }, dedupeKey: `invite:${id}` });
  await audit(actor, 'admin.invited', { type: 'user', id: user.id }, req, { email, permissions });
  return { user: toPublicUser(user), setLink };
}

// First administrator (CLI only, see database/scripts/bootstrap-admin.ts): refused once any admin exists.
export async function bootstrapFirstAdmin({ name, email }: { name: string; email: string }) {
  if (await prisma.user.findFirst({ where: { role: 'admin' }, select: { id: true } })) throw new ApiError(409, 'ADMIN_EXISTS', 'An administrator already exists. Invite further admins from the admin dashboard.');
  return inviteAdmin({ name, email, permissions: [...PERMISSIONS] }, { user: null, role: 'system', label: 'Bootstrap script' });
}

// Further admins: only by an admin holding admins.manage, and only with permissions the inviter holds.
export async function inviteAdminByAdmin(input: { name: string; email: string; permissions: Permission[] }, req: Request) {
  const missing = input.permissions.filter((p) => !req.user!.permissions.includes(p));
  if (missing.length) throw new ApiError(403, 'PERMISSION_NOT_HELD', 'You cannot grant permissions you do not have');
  const { user } = await inviteAdmin(input, actorFrom(req), req);
  return user;
}

export async function listAdmins() {
  return (await prisma.user.findMany({ where: { role: 'admin' }, orderBy: { createdAt: 'asc' } })).map(toPublicUser);
}

export async function setAdminPermissions(id: string, permissions: Permission[], req: Request) {
  if (id === req.user!.id) throw new ApiError(403, 'OWN_PERMISSIONS', 'You cannot change your own permissions');
  const missing = permissions.filter((p) => !req.user!.permissions.includes(p));
  if (missing.length) throw new ApiError(403, 'PERMISSION_NOT_HELD', 'You cannot grant permissions you do not have');
  if (!isObjectId(id)) throw ApiError.notFound('Administrator not found');
  const before = await prisma.user.findFirst({ where: { id, role: 'admin' } });
  if (!before) throw ApiError.notFound('Administrator not found');
  const user = await prisma.user.update({ where: { id }, data: { permissions } });
  // Privilege changes take effect at once: their sessions end.
  await endAllSessions(id);
  await audit(actorFrom(req), 'admin.permissions_changed', { type: 'user', id }, req, { before: before.permissions, after: permissions });
  return toPublicUser(user);
}

// ---- Students ----

export async function listStudents({ q, verified, sort, page, limit }: { q?: string; verified?: 'yes' | 'no'; sort: 'newest' | 'oldest' | 'name'; page: number; limit: number }) {
  const where: Prisma.UserWhereInput = { role: 'student' };
  if (q?.trim()) {
    // Case-insensitive "contains" (trigram-indexed), like the former regular expression.
    const t = q.trim();
    where.OR = [{ name: { contains: t, mode: 'insensitive' } }, { email: { contains: t, mode: 'insensitive' } }, { mobile: { contains: t } }];
  }
  if (verified === 'yes') where.emailVerifiedAt = { not: null };
  if (verified === 'no') where.emailVerifiedAt = null;
  const orderBy: Prisma.UserOrderByWithRelationInput[] = sort === 'name' ? [{ name: 'asc' }, { id: 'asc' }] : [{ createdAt: sort === 'oldest' ? 'asc' : 'desc' }, { id: 'asc' }];
  const [items, total] = await Promise.all([prisma.user.findMany({ where, orderBy, skip: (page - 1) * limit, take: limit }), prisma.user.count({ where })]);
  return { items: items.map(toPublicUser), meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

export async function dashboardSummary(filter: DashboardFilter = {}) {
  const weekAgo = new Date(Date.now() - 7 * 86_400_000);
  const [students, verified, newThisWeek, recent, emailCounts, catalog, enquiries, scholarships, totals] = await Promise.all([
    prisma.user.count({ where: { role: 'student' } }),
    prisma.user.count({ where: { role: 'student', emailVerifiedAt: { not: null } } }),
    prisma.user.count({ where: { role: 'student', createdAt: { gte: weekAgo } } }),
    prisma.user.findMany({ where: { role: 'student' }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 6 }),
    prisma.emailDelivery.groupBy({ by: ['status'], _count: { _all: true } }),
    catalogCounts(),
    enquiryCounts(filter),
    scholarshipCounts(filter),
    platformTotals(),
  ]);
  const email = Object.fromEntries(EMAIL_STATUSES.map((s) => [s, emailCounts.find((c) => c.status === s)?._count._all ?? 0]));
  return { students: { total: students, verified, unverified: students - verified, newThisWeek }, recentStudents: recent.map(toPublicUser), email: { ...email, mode: mailHealth().mode }, catalog, ...enquiries, scholarships, totals };
}

// ---- Email delivery log (no bodies, links or secrets) ----

export async function listDeliveries({ status, template, page, limit }: { status?: string; template?: string; page: number; limit: number }) {
  const where: Prisma.EmailDeliveryWhereInput = { ...(status && { status }), ...(template && { template }) };
  const [items, total] = await Promise.all([
    prisma.emailDelivery.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit, omit: { secretParams: true } }),
    prisma.emailDelivery.count({ where }),
  ]);
  return {
    items: items.map((d) => ({ id: d.id, to: d.to, template: d.template, subject: d.subject, status: d.status, attempts: d.attempts, lastError: d.lastError || null, providerMessageId: d.providerMessageId, sentAt: d.sentAt, nextAttemptAt: ['retrying', 'queued'].includes(d.status) ? d.nextAttemptAt : null, createdAt: d.createdAt })),
    meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

export function emailStatus() {
  const h = mailHealth();
  return { mode: h.mode, provider: env.brevoApi ? 'Brevo API' : (env.SMTP_HOST ?? null), sender: env.EMAIL_FROM ?? null, missing: h.missing, lastCheck: h.lastVerify };
}

// ---- Audit log ----

export async function listAuditLogs({ action, page, limit }: { action?: string; page: number; limit: number }) {
  const where = action ? { action } : {};
  const [items, total] = await Promise.all([prisma.auditLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit }), prisma.auditLog.count({ where })]);
  return {
    items: items.map((a) => ({ id: a.id, actor: a.actorLabel || 'System', role: a.actorRole || 'system', action: a.action, target: a.targetType ? `${a.targetType}:${a.targetId}` : null, ip: a.ip, metadata: a.metadata, at: a.createdAt })),
    meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}
